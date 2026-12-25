// End-to-end smoke test: spawns its own server (temp data dir, port 4971), then checks
// health, search, load-all, CSV export and XLSX export with embedded photos.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import ExcelJS from 'exceljs';

const PORT = Number(process.env.SMOKE_PORT || 4971);
const BASE = `http://127.0.0.1:${PORT}`;
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bolha-smoke-'));
const verbose = Boolean(process.env.SMOKE_VERBOSE);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
function check(name, cond, extra = '') {
  if (cond) console.log(`  ok   ${name}${extra ? ' — ' + extra : ''}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`);
  }
}

const server = spawn(process.execPath, ['src/server.js'], {
  env: { ...process.env, PORT: String(PORT), DATA_DIR: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
if (verbose) {
  server.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  server.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
}

async function getJson(pathname) {
  const r = await fetch(BASE + pathname);
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${pathname} -> HTTP ${r.status}: ${j?.error || ''}`);
  return j;
}
async function postJson(pathname, body) {
  const r = await fetch(BASE + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => null);
  if (!r.ok) throw new Error(`${pathname} -> HTTP ${r.status}: ${j?.error || ''}`);
  return j;
}
async function waitJob(id, timeoutMs = 180000) {
  const t0 = Date.now();
  let lastPhase = '';
  while (Date.now() - t0 < timeoutMs) {
    const j = await getJson(`/api/jobs/${id}`);
    if (verbose && j.phase !== lastPhase) {
      lastPhase = j.phase;
      console.log(`    [job] ${j.status} ${j.phase} ${j.done}/${j.total} ${j.message || ''}`);
    }
    if (j.status !== 'running') return j;
    await sleep(250);
  }
  throw new Error('job timed out');
}

async function main() {
  // Wait for server + browser session.
  let health = null;
  const bootDeadline = Date.now() + 90000;
  while (Date.now() < bootDeadline) {
    try {
      health = await getJson('/api/health');
      if (health.ok && health.browser?.ready) break;
    } catch {}
    await sleep(500);
  }
  check('server + browser session ready', Boolean(health?.browser?.ready));

  const filters = { q: 'iphone', priceMin: 300, priceMax: 400, condition: ['used'], imagesOnly: true };
  const qs = new URLSearchParams({ q: 'iphone', priceMin: '300', priceMax: '400', condition: 'used', imagesOnly: '1' });

  // 1) Search
  let t0 = Date.now();
  const search = await getJson(`/api/search?${qs}`);
  const coldMs = Date.now() - t0;
  check('search returns listings', search.total > 0 && search.items.length > 0, `${search.total} results, ${search.items.length} on page, ${coldMs} ms`);
  const first = search.items[0];
  check(
    'listing has core fields',
    first && first.id && first.title && first.url?.startsWith('https://www.bolha.com/') && first.price !== undefined,
    first ? `"${first.title}" ${first.priceFormatted || ''}` : '',
  );
  t0 = Date.now();
  const cached = await getJson(`/api/search?${qs}`);
  check('repeat search served from cache', cached.cached === true && Date.now() - t0 < 200, `${Date.now() - t0} ms`);

  // 1a) In-app listing detail endpoint
  const detailRes = first?.id && first?.url
    ? await getJson(`/api/listing/${first.id}?url=${encodeURIComponent(first.url)}`)
    : null;
  const det = detailRes?.detail;
  check(
    'listing detail returns description and photos',
    Boolean(det && det.detailOk && Array.isArray(det.photos) && typeof det.description === 'string' && (det.description.length > 0 || det.photos.length > 0)),
    det ? `photos=${det.photos.length}, description=${det.description.length} chars, attributes=${(det.attributes || []).length}` : 'no detail',
  );
  let badDetail = 0;
  try {
    await getJson('/api/listing/not-a-number');
  } catch (e) {
    badDetail = Number(String(e.message).match(/HTTP (\d+)/)?.[1] || 0);
  }
  check('invalid listing id rejected with 400', badDetail === 400);

  // 1b) Filters: title-only, online payment, date range
  const baseAll = await getJson('/api/search?q=iphone');
  const titleOnly = await getJson(`/api/search?q=iphone&titleOnly=1`);
  check(
    'title-only filter narrows results',
    titleOnly.total > 0 && titleOnly.total < baseAll.total,
    `titleOnly=${titleOnly.total} vs base=${baseAll.total}`,
  );
  const onlinePay = await getJson(`/api/search?q=iphone&onlinePayment=1`);
  check('online payment filter returns listings', onlinePay.total > 0, `${onlinePay.total} results`);
  const cutoff7d = Date.now() - 7 * 24 * 3600 * 1000;
  const dateSearch = await getJson(`/api/search?q=${encodeURIComponent('iphone')}&dateRange=7d&sort=cheap`);
  const dateItems = dateSearch.items || [];
  const allWithin7d = dateItems.length > 0 && dateItems.every((it) => it.createdAt && new Date(it.createdAt).getTime() >= cutoff7d);
  const pricesAsc = dateItems
    .map((it) => it.price)
    .filter((p) => typeof p === 'number')
    .every((p, i, arr) => i === 0 || arr[i - 1] <= p);
  check(
    'date range filter (7d) + sort by price',
    allWithin7d && pricesAsc && dateSearch.total > 0 && dateSearch.total < baseAll.total,
    `${dateSearch.total} listings within 7 days (base ${baseAll.total}), price ascending=${pricesAsc}`,
  );

  // 2) Load all
  t0 = Date.now();
  const allJob = await postJson('/api/jobs/all', filters);
  const allDone = await waitJob(allJob.id);
  const items = allDone.result?.items || [];
  const uniqueIds = new Set(items.map((i) => i.id));
  check(
    'load-all job returns unique listings',
    allDone.status === 'done' && items.length > 0 && uniqueIds.size === items.length,
    `${items.length} unique listings in ${((Date.now() - t0) / 1000).toFixed(1)} s`,
  );

  // 3) CSV export
  t0 = Date.now();
  const csvJob = await postJson('/api/jobs/export', { ...filters, format: 'csv' });
  const csvDone = await waitJob(csvJob.id);
  const csvBuf = Buffer.from(await (await fetch(BASE + csvDone.downloadUrl)).arrayBuffer());
  const csv = csvBuf.toString('utf8');
  const csvRows = csv.split('\r\n');
  const header = csvRows[0].replace(/^\uFEFF/, '');
  const hasBom = csvBuf[0] === 0xef && csvBuf[1] === 0xbb && csvBuf[2] === 0xbf;
  check(
    'CSV export has columns + BOM',
    csvDone.status === 'done' && hasBom && header.includes('price_eur') && header.includes('photos') && header.includes('description'),
    `${csvDone.result?.count} rows in ${((Date.now() - t0) / 1000).toFixed(1)} s, ${csvDone.result?.fileSize} bytes`,
  );
  check('CSV export details fetched', csvDone.result?.failedDetails === 0, `failedDetails=${csvDone.result?.failedDetails}`);
  check('CSV rows contain photo URLs', csv.includes('image-w920x690'), '');

  // 4) XLSX export (limit 6, embed photos)
  t0 = Date.now();
  const xlsxJob = await postJson('/api/jobs/export', { ...filters, format: 'xlsx', embedImages: true, limit: 6 });
  const xlsxDone = await waitJob(xlsxJob.id);
  const xlsxBuf = Buffer.from(await (await fetch(BASE + xlsxDone.downloadUrl)).arrayBuffer());
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(xlsxBuf);
  const ws = wb.getWorksheet('Listings');
  const images = ws ? ws.getImages().length : 0;
  check(
    'XLSX export valid with rows',
    xlsxDone.status === 'done' && ws && ws.rowCount === 7 && xlsxDone.result?.count === 6,
    `rows=${ws?.rowCount}, ${((Date.now() - t0) / 1000).toFixed(1)} s`,
  );
  check('XLSX embeds product photos', images >= 1, `${images} images embedded, ${xlsxDone.result?.fileSize} bytes`);
  check('XLSX has Export info sheet', Boolean(wb.getWorksheet('Export info')));

  // 5) Error handling
  let badStatus = 0;
  try {
    await getJson('/api/search');
  } catch (e) {
    badStatus = Number(String(e.message).match(/HTTP (\d+)/)?.[1] || 0);
  }
  check('missing query rejected with 400', badStatus === 400);
}

try {
  await main();
} catch (e) {
  failures++;
  console.log('  FAIL unhandled error — ' + (e && e.stack ? e.stack : e));
} finally {
  server.kill('SIGTERM');
  await sleep(300);
  try {
    fs.rmSync(dataDir, { recursive: true, force: true });
  } catch {}
}
console.log(failures === 0 ? '\nSMOKE PASS' : `\nSMOKE FAIL (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
