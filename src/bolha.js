// Bolha.com client.
//
// Bolha sits behind Radware Bot Manager (perfdrive), which challenges plain
// HTTP clients with a JS captcha. Instead of fighting the fingerprint we launch
// a real Chrome via Playwright, let it pass the check on www.bolha.com, and
// then issue the site's own JSON API calls ( /papi/pages/... ) from inside that
// page context, where the session cookies and TLS fingerprint are valid.
//
// Discovered endpoints (used by bolha.com's own Vue frontend):
//   GET /papi/pages/search?keywords=...&page=2&sort=...
//   GET /papi/pages/listing-detail/<id>?categorySlug=..&titleSlug=..&trackView=false
// Both require header: Authorization: Bearer <reversed token below> + X-Web-Service-Api: client.

import fs from 'node:fs';
import { chromium } from 'playwright-core';

const API_TOKEN = '1$NukaPapiAuthToken!2'.split('').reverse().join('');
const ORIGIN = 'https://www.bolha.com';
const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/155.0.0.0 Safari/537.36';

const SESSION_TTL_MS = 15 * 60 * 1000; // reload homepage periodically to refresh bot cookies
const MAX_PAGES = Number(process.env.MAX_PAGES || 3000); // hard safety cap for "all results"
const PAGE_CONCURRENCY = Number(process.env.PAGE_CONCURRENCY || 5);
const DETAIL_CONCURRENCY = Number(process.env.DETAIL_CONCURRENCY || 8);

function findChrome() {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = [
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
  ];
  for (const c of candidates) {
    try {
      fs.accessSync(c, fs.constants.X_OK);
      return c;
    } catch {}
  }
  return null; // fall back to Playwright channel
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class BolhaClient {
  constructor() {
    this.browser = null;
    this.context = null;
    this.page = null;
    this.bootedAt = 0;
    this.bootPromise = null;
    this.lastError = null;
  }

  status() {
    return {
      ready: Boolean(this.page && !this.page.isClosed()),
      bootedAt: this.bootedAt ? new Date(this.bootedAt).toISOString() : null,
      lastError: this.lastError,
    };
  }

  async _launch() {
    if (this.browser && this.browser.isConnected()) return;
    const executablePath = findChrome();
    const opts = {
      headless: true,
      args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--disable-dev-shm-usage'],
    };
    if (executablePath) opts.executablePath = executablePath;
    else opts.channel = 'chrome';
    this.browser = await chromium.launch(opts);
    this.browser.on('disconnected', () => {
      this.browser = null;
      this.context = null;
      this.page = null;
      this.bootedAt = 0;
    });
  }

  async _openSession() {
    if (this.context) await this.context.close().catch(() => {});
    this.context = await this.browser.newContext({
      locale: 'sl-SI',
      timezoneId: 'Europe/Ljubljana',
      viewport: { width: 1366, height: 900 },
      userAgent: USER_AGENT,
    });
    this.page = await this.context.newPage();
    this.page.on('dialog', (d) => d.dismiss().catch(() => {}));

    await this.page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded', timeout: 60000 });
    // Wait out the Radware challenge, if any.
    const deadline = Date.now() + 40000;
    let passed = false;
    while (Date.now() < deadline) {
      await sleep(500);
      try {
        const st = await this.page.evaluate(() => ({
          href: location.href,
          title: document.title,
          cookies: document.cookie,
        }));
        const challenge =
          /perfdrive|radware/i.test(st.href) ||
          /captcha|radware|just a moment/i.test(st.title || '') ||
          !st.cookies.includes('__uzm');
        if (!challenge) {
          passed = true;
          break;
        }
      } catch {}
    }
    if (!passed) {
      // The page may still work; the first API probe will confirm.
    }
    await sleep(700);
    this.bootedAt = Date.now();
    this.lastError = null;
  }

  /** Ensure a live session page. Serialized; reloads after TTL or errors. */
  async ensureSession({ force = false } = {}) {
    if (this.bootPromise) {
      await this.bootPromise.catch(() => {});
      if (!force && this.page && !this.page.isClosed() && Date.now() - this.bootedAt < SESSION_TTL_MS) {
        return;
      }
    }
    if (!force && this.page && !this.page.isClosed() && Date.now() - this.bootedAt < SESSION_TTL_MS) {
      return;
    }
    if (this.bootPromise) return this.bootPromise;
    this.bootPromise = (async () => {
      try {
        await this._launch();
        await this._openSession();
      } catch (err) {
        this.lastError = err.message;
        throw err;
      } finally {
        this.bootPromise = null;
      }
    })();
    return this.bootPromise;
  }

  /** Low-level: run fetch() inside the bolha.com page context. */
  async _pageFetch(pathOrUrl, { timeoutMs = 30000 } = {}) {
    await this.ensureSession();
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : ORIGIN + pathOrUrl;
    const result = await Promise.race([
      this.page.evaluate(
        async ({ url, token }) => {
          try {
            const res = await fetch(url, {
              credentials: 'include',
              headers: {
                Accept: 'application/json, text/plain, */*',
                'X-Web-Service-Api': 'client',
                Authorization: `Bearer ${token}`,
              },
            });
            const text = await res.text();
            return {
              status: res.status,
              redirected: res.redirected,
              finalUrl: res.url,
              contentType: res.headers.get('content-type') || '',
              text,
            };
          } catch (e) {
            return { error: String(e && e.message ? e.message : e) };
          }
        },
        { url, token: API_TOKEN },
      ),
      new Promise((_, rej) => setTimeout(() => rej(new Error('bolha fetch timeout')), timeoutMs)),
    ]);
    return result;
  }

  /** Fetch JSON from the PAPI API with automatic session recovery. */
  async apiJson(path) {
    let lastFailure = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) {
        // Force a new browser session (cookies/validation expired or challenged).
        await this.ensureSession({ force: true }).catch(() => {});
      }
      let r;
      try {
        r = await this._pageFetch(path);
      } catch (e) {
        lastFailure = e.message;
        continue;
      }
      if (r.error) {
        lastFailure = r.error;
        continue;
      }
      const text = r.text || '';
      const looksJson = text.trim().startsWith('{') || text.trim().startsWith('[');
      if (r.status === 200 && looksJson) {
        try {
          return JSON.parse(text);
        } catch (e) {
          lastFailure = 'invalid JSON: ' + e.message;
          continue;
        }
      }
      // 401/403 (missing bearer?), 302->HTML challenge page, or HTML challenge with 200.
      lastFailure = `HTTP ${r.status} ${r.contentType || ''} ${text.slice(0, 120).replace(/\s+/g, ' ')}`;
      if (r.status === 404 || r.status === 410) break;
    }
    this.lastError = lastFailure;
    throw new Error(`Bolha API request failed (${path}): ${lastFailure}`);
  }

  // ---------------------------------------------------------------------------
  // Search
  // ---------------------------------------------------------------------------

  static buildSearchQuery(filters, page = 1) {
    const p = new URLSearchParams();
    const q = (filters.q || '').trim();
    if (q) p.set('keywords', q);
    if (filters.categoryId) p.set('categoryId', String(filters.categoryId));
    if (filters.sort && filters.sort !== 'relevance') p.set('sort', filters.sort);
    if (filters.priceMin !== undefined && filters.priceMin !== null && filters.priceMin !== '')
      p.set('price[min]', String(filters.priceMin));
    if (filters.priceMax !== undefined && filters.priceMax !== null && filters.priceMax !== '')
      p.set('price[max]', String(filters.priceMax));
    if (Array.isArray(filters.condition)) {
      for (const c of filters.condition) {
        if (['new', 'used', 'defective'].includes(c)) p.set(`condition[${c}]`, '1');
      }
    }
    if (filters.imagesOnly) p.set('adsWithImages', '1');
    if (filters.titleOnly) p.set('dontMatchAdDescription', '1');
    if (filters.onlinePayment) p.set('isOnlinePaymentEnabled', '1');
    if (filters.locationId) p.set('geo[locationIds]', String(filters.locationId));
    p.set('page', String(Math.max(1, Number(page) || 1)));
    return p.toString();
  }

  /** One search page (raw pageData from bolha). */
  async searchRaw(filters, page = 1) {
    const qs = BolhaClient.buildSearchQuery(filters, page);
    const json = await this.apiJson(`/papi/pages/search?${qs}`);
    if (!json || !json.pageData) throw new Error('Unexpected search response from Bolha');
    return json.pageData;
  }

  /** Category suggestions for a query (used for optional category filter). */
  async aggregations(filters) {
    const p = new URLSearchParams();
    if (filters.q) p.set('keywords', filters.q);
    if (filters.categoryId) p.set('categoryId', String(filters.categoryId));
    const json = await this.apiJson(`/papi/pages/search/aggregations?${p.toString()}`);
    return json;
  }

  /**
   * Fetch all result pages for a query.
   * @param {object} filters
   * @param {(info:{done:number,total:number,count:number})=>void} onProgress
   * @param {(item:object)=>void} onItems  called once per page wave with raw listings
   * @param {()=>boolean} isCancelled
   */
  async searchAllRaw(filters, { onProgress, onItems, isCancelled } = {}) {
    const first = await this.searchRaw(filters, 1);
    const totalPages = Math.min(Number(first.totalPageCount) || 1, MAX_PAGES);
    const totalCount = Number(first.listingsCount) || 0;

    const pages = new Map();
    pages.set(1, first);
    if (onItems) onItems(1, first);
    if (onProgress) onProgress({ done: 1, total: totalPages, count: totalCount });

    let lastPage = 1;
    let stopped = false;
    for (let start = 2; start <= totalPages && !stopped; start += PAGE_CONCURRENCY) {
      if (isCancelled && isCancelled()) break;
      const wave = [];
      for (let p = start; p < start + PAGE_CONCURRENCY && p <= totalPages; p++) wave.push(p);
      const results = await Promise.all(
        wave.map(async (p) => {
          for (let attempt = 0; attempt < 2; attempt++) {
            try {
              return { p, data: await this.searchRaw(filters, p) };
            } catch (e) {
              if (attempt === 1) return { p, error: e.message };
              await sleep(400);
            }
          }
        }),
      );
      for (const r of results.sort((a, b) => a.p - b.p)) {
        if (r.error) throw new Error(`Failed page ${r.p}: ${r.error}`);
        pages.set(r.p, r.data);
        if (onItems) onItems(r.p, r.data);
        lastPage = r.p;
        const regular = r.data.regularListings || [];
        // Bolha returns an empty page at the end of deep result sets; stop there.
        if (regular.length === 0) {
          stopped = true;
          break;
        }
      }
      if (onProgress) {
        onProgress({
          done: Math.min(lastPage, totalPages),
          total: totalPages,
          count: totalCount,
        });
      }
      if (onProgress && start + PAGE_CONCURRENCY <= totalPages && !stopped) await sleep(80);
    }
    return { pages, totalPages, totalCount };
  }

  // ---------------------------------------------------------------------------
  // Listing detail
  // ---------------------------------------------------------------------------

  static parseListingUrl(url) {
    // e.g. /apple-iphone/iphone-13-256gb-oglas-17007721
    // or  https://www.bolha.com/apple-iphone/iphone-13-256gb-oglas-17007721
    const pathname = String(url || '').replace(/^https?:\/\/[^/]+/i, '');
    const m = pathname.match(/^\/([^/?#]+)\/(.+?)-oglas-(\d+)(?:[/?#]|$)/);
    if (m) return { categorySlug: m[1], titleSlug: m[2], id: Number(m[3]) };
    const onlyId = String(url || '').match(/-oglas-(\d+)/);
    if (onlyId) return { categorySlug: '', titleSlug: '', id: Number(onlyId[1]) };
    return null;
  }

  /**
   * Full detail pageData for one listing (JSON API, with HTML fallback).
   * @returns {Promise<object>} pageData { listing, boxes, media, ... }
   */
  async detail(listingId, listingUrl) {
    const parsed = BolhaClient.parseListingUrl(listingUrl);
    const categorySlug = parsed?.categorySlug || '';
    const titleSlug = parsed?.titleSlug || '';
    if (categorySlug && titleSlug) {
      try {
        const qs = new URLSearchParams({
          categorySlug,
          titleSlug,
          trackView: 'false',
        });
        const json = await this.apiJson(`/papi/pages/listing-detail/${listingId}?${qs}`);
        if (json?.pageData?.listing) return json.pageData;
      } catch {
        // fall through to HTML fallback
      }
    }
    // Fallback: fetch the listing HTML page in-session and parse its embedded state.
    if (listingUrl) {
      const r = await this._pageFetch(listingUrl);
      if (r && r.status === 200 && r.text) {
        const m = r.text.match(/window\.__INITIAL_STATE__=(\{[\s\S]*?\});?\s*<\/script>/);
        if (m) {
          try {
            const st = JSON.parse(m[1]);
            if (st?.listingDetail?.pageData?.listing) return st.listingDetail.pageData;
          } catch {}
        }
      }
    }
    throw new Error(`Could not fetch detail for listing ${listingId}`);
  }

  // ---------------------------------------------------------------------------
  // Images (served publicly, no bot check)
  // ---------------------------------------------------------------------------

  async fetchImageBuffer(url, { timeoutMs = 20000 } = {}) {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        signal: ctrl.signal,
        headers: { 'User-Agent': USER_AGENT, Accept: 'image/avif,image/webp,image/*,*/*;q=0.8' },
      });
      if (!res.ok) throw new Error(`image HTTP ${res.status}`);
      const ct = res.headers.get('content-type') || '';
      const buf = Buffer.from(await res.arrayBuffer());
      let ext = 'jpeg';
      if (ct.includes('png')) ext = 'png';
      else if (ct.includes('webp')) ext = 'webp';
      else if (ct.includes('gif')) ext = 'gif';
      return { buffer: buf, ext };
    } finally {
      clearTimeout(t);
    }
  }

  async close() {
    if (this.context) await this.context.close().catch(() => {});
    if (this.browser) await this.browser.close().catch(() => {});
    this.context = null;
    this.browser = null;
    this.page = null;
    this.bootedAt = 0;
  }
}

export const bolha = new BolhaClient();
export { DETAIL_CONCURRENCY, MAX_PAGES, ORIGIN, USER_AGENT };

/** Simple concurrency-limited async map that reports progress. */
export async function mapPool(items, concurrency, worker, { onProgress, isCancelled } = {}) {
  const out = new Array(items.length);
  let next = 0;
  let done = 0;
  const workers = [];
  const n = Math.max(1, Math.min(concurrency, items.length));
  for (let w = 0; w < n; w++) {
    workers.push(
      (async () => {
        while (true) {
          if (isCancelled && isCancelled()) return;
          const idx = next++;
          if (idx >= items.length) return;
          out[idx] = await worker(items[idx], idx);
          done++;
          if (onProgress) onProgress(done, items.length);
        }
      })(),
    );
  }
  await Promise.all(workers);
  return { results: out, done };
}
