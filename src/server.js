// BolhaScraper server: fast search over bolha.com + job-based Excel/CSV export.

import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { bolha, mapPool, DETAIL_CONCURRENCY, MAX_PAGES } from './bolha.js';
import { normalizeSearchItem, normalizeDetail, buildExportRow, sortListings } from './normalize.js';
import * as store from './store.js';
import { buildCsv, buildXlsx } from './exporter.js';
import * as jobs from './jobs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4780);
const HOST = process.env.HOST || '127.0.0.1';
const PAGE_CONCURRENCY = Number(process.env.PAGE_CONCURRENCY || 5);
const IMAGE_CONCURRENCY = 6;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

function toNumberOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(String(v).replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
function toIntOrNull(v) {
  const n = toNumberOrNull(v);
  return n === null ? null : Math.trunc(n);
}

// Bolha's search has no date parameter; we scan its date-sorted (sort=new) pages and stop at the cutoff.
const DATE_RANGES = {
  '24h': 24 * 3600 * 1000,
  '7d': 7 * 24 * 3600 * 1000,
  '30d': 30 * 24 * 3600 * 1000,
  '90d': 90 * 24 * 3600 * 1000,
};

const flag = (v) => v === true || v === '1' || v === 'true' || v === 'on';

function parseFilters(src = {}) {
  const q = String(src.q ?? src.keywords ?? '').trim().slice(0, 200);
  const sort = ['relevance', 'new', 'old', 'cheap', 'expensive', 'distance'].includes(src.sort)
    ? src.sort
    : 'relevance';
  let condition = [];
  if (Array.isArray(src.condition)) condition = src.condition.map(String);
  else if (typeof src.condition === 'string' && src.condition.trim()) condition = src.condition.split(',');
  condition = [...new Set(condition.filter((c) => ['new', 'used', 'defective'].includes(c)))].sort();
  const dateRange = Object.hasOwn(DATE_RANGES, src.dateRange) ? src.dateRange : '';
  return {
    q,
    sort,
    priceMin: toNumberOrNull(src.priceMin ?? src.price_min),
    priceMax: toNumberOrNull(src.priceMax ?? src.price_max),
    condition,
    imagesOnly: flag(src.imagesOnly),
    categoryId: toIntOrNull(src.categoryId),
    dateRange,
    titleOnly: flag(src.titleOnly),
    onlinePayment: flag(src.onlinePayment),
    locationId: toIntOrNull(src.locationId),
  };
}

function filtersKey(f) {
  return JSON.stringify([
    f.q,
    f.sort,
    f.priceMin,
    f.priceMax,
    f.condition,
    f.imagesOnly,
    f.categoryId,
    f.dateRange,
    f.titleOnly,
    f.onlinePayment,
    f.locationId,
  ]);
}

function assertFilters(f) {
  if (!f.q && !f.categoryId) {
    const err = new Error('Missing search query (q)');
    err.status = 400;
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function normalizePageData(pd, page) {
  const seen = new Set();
  const items = [];
  for (const raw of pd.promotedListings || []) {
    const n = normalizeSearchItem(raw, { promoted: true });
    if (!seen.has(n.id)) {
      seen.add(n.id);
      items.push(n);
    }
  }
  for (const raw of pd.regularListings || []) {
    const n = normalizeSearchItem(raw, { promoted: false });
    if (!seen.has(n.id)) {
      seen.add(n.id);
      items.push(n);
    }
  }
  return {
    items,
    regularCount: (pd.regularListings || []).length,
    promotedCount: (pd.promotedListings || []).length,
    total: Number(pd.listingsCount) || 0,
    totalPages: Number(pd.totalPageCount) || 0,
    page,
  };
}

// ---------------------------------------------------------------------------
// Date-range filtering
// Bolha has no date parameter, but `sort=new` returns listings strictly newest-first,
// so we scan pages until we hit listings older than the cutoff, then sort/paginate locally.
// ---------------------------------------------------------------------------

async function collectDateWindow(filters, { isCancelled, onProgress } = {}) {
  const cutoff = Date.now() - DATE_RANGES[filters.dateRange];
  const scanFilters = { ...filters, sort: 'new' };
  const map = new Map();

  const addRaw = (raw, promoted) => {
    const ts = raw.createdAt ? new Date(raw.createdAt).getTime() : NaN;
    if (!Number.isFinite(ts) || ts < cutoff) return false;
    const n = normalizeSearchItem(raw, { promoted });
    const existing = map.get(n.id);
    if (!existing) map.set(n.id, n);
    else if (promoted && !existing.isPromoted) existing.isPromoted = true;
    return true;
  };
  // Returns true when this page reached listings older than the cutoff (scan can stop).
  const processPage = (pd) => {
    // Promoted listings are injected separately and can be older than the cutoff.
    for (const raw of pd.promotedListings || []) addRaw(raw, true);
    let boundary = false;
    for (const raw of pd.regularListings || []) {
      if (!addRaw(raw, false)) boundary = true;
    }
    return boundary;
  };
  const fetchPage = async (p) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await bolha.searchRaw(scanFilters, p);
      } catch (e) {
        if (attempt === 1) throw new Error(`Failed to fetch result page ${p}: ${e.message}`);
        await sleep(300);
      }
    }
  };

  const first = await fetchPage(1);
  const totalPages = Math.min(Number(first.totalPageCount) || 1, MAX_PAGES);
  let stop = processPage(first);
  let done = 1;
  if (onProgress) onProgress({ done, total: totalPages });

  for (let start = 2; start <= totalPages && !stop; start += PAGE_CONCURRENCY) {
    if (isCancelled && isCancelled()) return { cancelled: true, items: [], total: 0 };
    const wave = [];
    for (let p = start; p < start + PAGE_CONCURRENCY && p <= totalPages; p++) wave.push(p);
    const results = await Promise.all(
      wave.map(async (p) => {
        try {
          return { p, pd: await fetchPage(p) };
        } catch (e) {
          return { p, error: e.message };
        }
      }),
    );
    for (const r of results.sort((a, b) => a.p - b.p)) {
      if (r.error) throw new Error(r.error);
      done = r.p;
      if (processPage(r.pd)) {
        stop = true;
        break;
      }
    }
    if (onProgress) onProgress({ done, total: totalPages });
    if (!stop && start + PAGE_CONCURRENCY <= totalPages) await sleep(60);
  }

  const items = sortListings([...map.values()], filters.sort);
  return { items, total: items.length };
}

async function getDateWindow(filters, opts = {}) {
  const key = `${filtersKey(filters)}|window`;
  const cached = store.getPageCache(key);
  if (cached) return { window: cached, cached: true };
  const win = await collectDateWindow(filters, opts);
  if (!win.cancelled) store.setPageCache(key, win);
  return { window: win, cached: false };
}

async function searchDateWindowPage(filters, page) {
  const { window: win, cached } = await getDateWindow(filters);
  const perPage = 25;
  const totalPages = Math.ceil(win.items.length / perPage);
  const start = (page - 1) * perPage;
  const items = win.items.slice(start, start + perPage);
  return {
    items,
    regularCount: items.length,
    promotedCount: 0,
    total: win.items.length,
    totalPages,
    page,
    cached,
  };
}

async function searchOnePage(filters, page) {
  if (filters.dateRange) return searchDateWindowPage(filters, page);
  const key = `${filtersKey(filters)}|page:${page}`;
  const cached = store.getPageCache(key);
  if (cached) return { ...cached, cached: true };
  const pd = await bolha.searchRaw(filters, page);
  const result = normalizePageData(pd, page);
  store.setPageCache(key, result);
  return { ...result, cached: false };
}

async function collectAllListings(filters, jobId) {
  if (filters.dateRange) {
    jobs.updateJob(jobId, {
      phase: 'listings',
      done: 0,
      total: 1,
      message: `Scanning listings from the selected date range (${filters.dateRange})`,
    });
    const { window: win } = await getDateWindow(filters, {
      isCancelled: () => jobs.isCancelled(jobId),
      onProgress: ({ done, total }) => {
        jobs.updateJob(jobId, {
          phase: 'listings',
          done: Math.min(done, total),
          total,
          message: `Scanning recent listings (page ${done}/${total})`,
        });
      },
    });
    if (win.cancelled) return { items: [], total: 0, totalPages: 0, lastPage: 0, cancelled: true };
    jobs.updateJob(jobId, {
      phase: 'listings',
      done: 1,
      total: 1,
      message: `Collected ${win.items.length} listings in the date range`,
    });
    return { items: win.items, total: win.items.length, totalPages: 1, lastPage: 1 };
  }

  const first = await searchOnePage(filters, 1);
  const totalPages = Math.min(first.totalPages || 1, MAX_PAGES);
  const map = new Map();
  const addPage = (res) => {
    for (const it of res.items) {
      const existing = map.get(it.id);
      if (!existing) map.set(it.id, it);
      else if (it.isPromoted && !existing.isPromoted) existing.isPromoted = true;
    }
  };
  addPage(first);
  jobs.updateJob(jobId, {
    phase: 'listings',
    done: 1,
    total: totalPages,
    message: `Collecting listings (page 1/${totalPages})`,
  });

  let lastPage = 1;
  let stopped = false;
  for (let start = 2; start <= totalPages && !stopped; start += PAGE_CONCURRENCY) {
    if (jobs.isCancelled(jobId)) break;
    const wave = [];
    for (let p = start; p < start + PAGE_CONCURRENCY && p <= totalPages; p++) wave.push(p);
    const results = await Promise.all(
      wave.map(async (p) => {
        try {
          return { p, res: await searchOnePage(filters, p) };
        } catch (e) {
          return { p, error: e.message };
        }
      }),
    );
    for (const r of results.sort((a, b) => a.p - b.p)) {
      if (r.error) {
        try {
          r.res = await searchOnePage(filters, r.p);
          r.error = null;
        } catch (e) {
          r.error = e.message;
        }
      }
      if (r.error) throw new Error(`Failed to fetch result page ${r.p}: ${r.error}`);
      addPage(r.res);
      lastPage = r.p;
      if ((r.res.regularCount ?? 0) === 0) {
        stopped = true;
        break;
      }
    }
    jobs.updateJob(jobId, {
      phase: 'listings',
      done: Math.min(lastPage, totalPages),
      total: totalPages,
      message: `Collecting listings (page ${lastPage}/${totalPages})`,
    });
    if (!stopped && start + PAGE_CONCURRENCY <= totalPages) await sleep(60);
  }
  return {
    items: [...map.values()],
    total: first.total,
    totalPages,
    lastPage,
  };
}

// ---------------------------------------------------------------------------
// Jobs
// ---------------------------------------------------------------------------

async function runAllJob(job, filters) {
  try {
    const { items, total, totalPages } = await collectAllListings(filters, job.id);
    if (job.cancelled) return;
    jobs.updateJob(job.id, {
      status: 'done',
      phase: 'done',
      message: `Loaded ${items.length} listings`,
      result: { items, count: items.length, total, totalPages, query: filters.q },
    });
  } catch (err) {
    if (job.cancelled) return;
    jobs.updateJob(job.id, { status: 'error', phase: 'error', error: err.message || String(err) });
  }
}

function slugify(s) {
  const map = { č: 'c', ć: 'c', š: 's', ž: 'z', đ: 'd', Č: 'c', Š: 's', Ž: 'z' };
  const ascii = String(s || '')
    .replace(/[čćšžđČŠŽ]/g, (m) => map[m] || m)
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');
  return ascii
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

async function runExportJob(job, filters, opts) {
  const { format, embedImages, limit } = opts;
  try {
    // 1) Collect all listing pages.
    const collected = await collectAllListings(filters, job.id);
    if (job.cancelled) return;
    let listings = collected.items;
    if (limit && Number.isFinite(limit) && limit > 0) listings = listings.slice(0, limit);
    if (listings.length === 0) {
      const err = new Error('No listings matched the search');
      err.status = 400;
      throw err;
    }

    // 2) Details (description, photos, attributes, seller) with cache.
    jobs.updateJob(job.id, {
      phase: 'details',
      done: 0,
      total: listings.length,
      message: `Fetching listing details (0/${listings.length})`,
    });
    const details = new Map();
    await mapPool(
      listings,
      DETAIL_CONCURRENCY,
      async (listing) => {
        let detail = store.getDetailCache(listing.id);
        if (!detail) {
          try {
            const pd = await bolha.detail(listing.id, listing.url);
            detail = normalizeDetail(pd);
            store.setDetailCache(listing.id, detail);
          } catch {
            detail = null;
          }
        }
        details.set(listing.id, detail);
      },
      {
        onProgress: (done, total) => {
          jobs.updateJob(job.id, {
            phase: 'details',
            done,
            total,
            message: `Fetching listing details (${done}/${total})`,
          });
        },
        isCancelled: () => jobs.isCancelled(job.id),
      },
    );
    if (job.cancelled) return;

    // 3) Rows.
    const rows = listings.map((l) => buildExportRow(l, details.get(l.id) || null, filters.q));
    const failedDetails = rows.filter((r) => r.detail_ok !== 'yes').length;

    // 4) Images for XLSX embedding.
    let imageBuffers = null;
    if (format === 'xlsx' && embedImages) {
      imageBuffers = new Array(rows.length).fill(null);
      jobs.updateJob(job.id, {
        phase: 'images',
        done: 0,
        total: rows.length,
        message: `Downloading photos (0/${rows.length})`,
      });
      await mapPool(
        rows,
        IMAGE_CONCURRENCY,
        async (row, idx) => {
          if (!row.image_url) {
            imageBuffers[idx] = null;
            return;
          }
          try {
            imageBuffers[idx] = await bolha.fetchImageBuffer(row.image_url);
          } catch {
            imageBuffers[idx] = null;
          }
        },
        {
          onProgress: (done, total) => {
            jobs.updateJob(job.id, {
              phase: 'images',
              done,
              total,
              message: `Downloading photos (${done}/${total})`,
            });
          },
          isCancelled: () => jobs.isCancelled(job.id),
        },
      );
      if (job.cancelled) return;
    }

    // 5) Build the file.
    jobs.updateJob(job.id, {
      phase: 'build',
      done: 0,
      total: 1,
      message: format === 'xlsx' ? 'Building Excel file' : 'Building CSV file',
    });
    let buffer;
    let mime;
    let ext;
    if (format === 'xlsx') {
      buffer = await buildXlsx(rows, { query: filters.q, filters, imageBuffers });
      mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
      ext = 'xlsx';
    } else {
      buffer = Buffer.from(buildCsv(rows), 'utf8');
      mime = 'text/csv; charset=utf-8';
      ext = 'csv';
    }
    const date = new Date().toISOString().slice(0, 10);
    const slug = slugify(filters.q) || 'bolha';
    const fileName = `bolha_${slug}_${date}_${rows.length}.${ext}`;
    const filePath = path.join(os.tmpdir(), `bolhascraper_${job.id}.${ext}`);
    await fs.promises.writeFile(filePath, buffer);

    if (job.cancelled) {
      fs.promises.unlink(filePath).catch(() => {});
      return;
    }
    jobs.updateJob(job.id, {
      status: 'done',
      phase: 'done',
      fileName,
      filePath,
      fileSize: buffer.length,
      mime,
      message: `Ready: ${rows.length} listings`,
      result: {
        count: rows.length,
        failedDetails,
        format,
        embeddedPhotos: Boolean(imageBuffers),
        fileName,
        fileSize: buffer.length,
        query: filters.q,
        total: collected.total,
      },
    });
  } catch (err) {
    if (job.cancelled) return;
    jobs.updateJob(job.id, { status: 'error', phase: 'error', error: err.message || String(err) });
  }
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '1mb' }));

app.get('/api/health', (req, res) => {
  res.json({ ok: true, browser: bolha.status(), maxPages: MAX_PAGES });
});

app.get('/api/search', async (req, res) => {
  const t0 = Date.now();
  const filters = parseFilters(req.query);
  assertFilters(filters);
  const page = Math.max(1, Math.min(Number(req.query.page) || 1, MAX_PAGES));
  const result = await searchOnePage(filters, page);
  res.json({
    q: filters.q,
    filters,
    page,
    total: result.total,
    totalPages: result.totalPages,
    items: result.items,
    regularCount: result.regularCount,
    cached: Boolean(result.cached),
    tookMs: Date.now() - t0,
  });
});

// Single listing details for the in-app listing view (description, photos, attributes, seller).
app.get('/api/listing/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Invalid listing id' });
  const rawUrl = typeof req.query.url === 'string' ? req.query.url : '';
  // Only allow bolha.com listing URLs (used for the API slug and the HTML fallback fetch).
  const url = /^https:\/\/www\.bolha\.com\//.test(rawUrl) ? rawUrl : '';
  try {
    let detail = store.getDetailCache(id);
    const cached = Boolean(detail);
    if (!detail) {
      const pd = await bolha.detail(id, url);
      detail = normalizeDetail(pd);
      store.setDetailCache(id, detail);
    }
    res.json({ id, cached, detail });
  } catch (e) {
    res.status(502).json({ error: e.message || 'Could not fetch listing details' });
  }
});

app.get('/api/aggregations', async (req, res) => {
  const filters = parseFilters(req.query);
  const key = `agg:${JSON.stringify([filters.q, filters.categoryId])}`;
  let agg = store.getPageCache(key, 3600 * 1000);
  if (!agg) {
    agg = await bolha.aggregations(filters);
    store.setPageCache(key, agg);
  }
  res.json(agg);
});

app.post('/api/jobs/all', (req, res) => {
  const filters = parseFilters(req.body || {});
  assertFilters(filters);
  const job = jobs.createJob('all');
  runAllJob(job, filters);
  res.status(202).json(jobs.publicJob(job));
});

app.post('/api/jobs/export', (req, res) => {
  const body = req.body || {};
  const filters = parseFilters(body);
  assertFilters(filters);
  const format = body.format === 'csv' ? 'csv' : 'xlsx';
  const embedImages = body.embedImages !== false && body.embedImages !== '0' && body.embedImages !== 'false';
  const limit = toIntOrNull(body.limit);
  const job = jobs.createJob('export');
  runExportJob(job, filters, { format, embedImages, limit });
  res.status(202).json(jobs.publicJob(job));
});

app.get('/api/jobs/:id', (req, res) => {
  const job = jobs.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  res.json(jobs.publicJob(job));
});

app.post('/api/jobs/:id/cancel', (req, res) => {
  const job = jobs.getJob(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job not found' });
  jobs.cancelJob(job.id);
  res.json(jobs.publicJob(job));
});

app.get('/api/download/:id', (req, res) => {
  const job = jobs.getJob(req.params.id);
  if (!job || !job.filePath || job.status !== 'done') return res.status(404).json({ error: 'File not available' });
  if (!fs.existsSync(job.filePath)) return res.status(410).json({ error: 'File expired, please export again' });
  res.setHeader('Content-Type', job.mime || 'application/octet-stream');
  res.setHeader('Content-Disposition', `attachment; filename="${job.fileName}"`);
  res.setHeader('Content-Length', String(job.fileSize));
  fs.createReadStream(job.filePath).pipe(res);
});

app.use(express.static(path.join(__dirname, '..', 'public'), { extensions: ['html'] }));

app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({ error: err.message || 'Internal server error' });
});

const server = app.listen(PORT, HOST, () => {
  console.log(`BolhaScraper running at http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`);
  bolha
    .ensureSession()
    .then(() => console.log('Bolha browser session ready'))
    .catch((e) => console.error('Bolha session warm-up failed:', e.message));
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  server.close();
  await bolha.close();
  store.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
