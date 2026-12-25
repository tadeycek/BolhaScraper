// BolhaScraper frontend: instant search over /api/search, "load all" job, and Excel/CSV export jobs.

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  filters: {
    q: '',
    sort: 'relevance',
    priceMin: null,
    priceMax: null,
    condition: [],
    imagesOnly: false,
    dateRange: '',
    categoryId: null,
    locationId: null,
    titleOnly: false,
    onlinePayment: false,
  },
  page: 1,
  total: 0,
  totalPages: 0,
  items: [],
  allItems: null,
  allLoaded: false,
  allRendered: 0,
  tookMs: null,
  loading: false,
  seq: 0,
  activeJob: null,
  jobKind: null,
  jobTimer: null,
  observer: null,
};

const BATCH = 80;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const fmtNum = (n) => Number(n || 0).toLocaleString('en-US');

const categoryNames = new Map();
const locationNames = new Map();
let aggLoadedFor = '';

function fillFilterSelects(data) {
  const catSel = $('#category');
  const locSel = $('#location');
  const prevCat = catSel.value;
  const prevLoc = locSel.value;

  for (const g of data.categories || []) {
    for (const c of g.choices || []) {
      if (c.id != null) categoryNames.set(String(c.id), c.title || `Category #${c.id}`);
    }
  }
  for (const l of data.locations || []) {
    if (l.id != null) locationNames.set(String(l.id), l.label || `Location #${l.id}`);
  }

  const catParts = ['<option value="">All categories</option>'];
  for (const g of data.categories || []) {
    const choices = (g.choices || []).filter((c) => c.id != null);
    if (!choices.length) continue;
    if (g.title) catParts.push(`<optgroup label="${esc(g.title)}">`);
    for (const c of choices) {
      const count = c.listingsCountFormatted ? ` (${esc(c.listingsCountFormatted)})` : '';
      catParts.push(`<option value="${esc(c.id)}">${esc(c.title || 'Category')}${count}</option>`);
    }
    if (g.title) catParts.push('</optgroup>');
  }
  catSel.innerHTML = catParts.join('');
  setSelectWithFallback(catSel, prevCat, categoryNames.get(prevCat));

  const locParts = ['<option value="">All locations</option>'];
  for (const l of data.locations || []) {
    if (l.id == null) continue;
    const count = l.listingsCountFormatted ? ` (${esc(l.listingsCountFormatted)})` : '';
    locParts.push(`<option value="${esc(l.id)}">${esc(l.label || 'Location')}${count}</option>`);
  }
  locSel.innerHTML = locParts.join('');
  setSelectWithFallback(locSel, prevLoc, locationNames.get(prevLoc));
}

async function ensureAggregations(q) {
  if (!q || q === aggLoadedFor) return;
  aggLoadedFor = q;
  try {
    const r = await fetch(`/api/aggregations?q=${encodeURIComponent(q)}`);
    if (!r.ok) {
      if (aggLoadedFor === q) aggLoadedFor = '';
      return;
    }
    const data = await r.json();
    if ($('#q').value.trim() !== q) return; // stale response
    fillFilterSelects(data);
  } catch {
    if (aggLoadedFor === q) aggLoadedFor = '';
  }
}

function numOrNull(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}

function readFilters() {
  const cat = $('#category').value;
  const loc = $('#location').value;
  return {
    q: $('#q').value.trim(),
    sort: $('#sort').value,
    priceMin: numOrNull($('#price-min').value),
    priceMax: numOrNull($('#price-max').value),
    condition: $$('input[name="condition"]:checked').map((el) => el.value),
    imagesOnly: $('#images-only').checked,
    dateRange: $('#date-range').value || '',
    categoryId: cat ? Number(cat) : null,
    locationId: loc ? Number(loc) : null,
    titleOnly: $('#title-only').checked,
    onlinePayment: $('#online-payment').checked,
  };
}

function setSelectWithFallback(sel, value, label) {
  sel.value = '';
  if (value === null || value === undefined || value === '') return;
  const v = String(value);
  if (![...sel.options].some((o) => o.value === v)) {
    const o = document.createElement('option');
    o.value = v;
    o.textContent = label || `Selected #${v}`;
    sel.appendChild(o);
  }
  sel.value = v;
}

function applyFiltersToInputs(f) {
  $('#q').value = f.q || '';
  $('#sort').value = f.sort || 'relevance';
  $('#price-min').value = f.priceMin ?? '';
  $('#price-max').value = f.priceMax ?? '';
  $('#images-only').checked = Boolean(f.imagesOnly);
  $('#date-range').value = f.dateRange || '';
  $('#title-only').checked = Boolean(f.titleOnly);
  $('#online-payment').checked = Boolean(f.onlinePayment);
  for (const el of $$('input[name="condition"]')) {
    el.checked = (f.condition || []).includes(el.value);
  }
  setSelectWithFallback($('#category'), f.categoryId ?? '', categoryNames.get(String(f.categoryId)) || `Category #${f.categoryId}`);
  setSelectWithFallback($('#location'), f.locationId ?? '', locationNames.get(String(f.locationId)) || `Location #${f.locationId}`);
}

function filtersToApiParams(filters, page) {
  const p = new URLSearchParams();
  p.set('q', filters.q);
  p.set('sort', filters.sort);
  if (filters.priceMin !== null) p.set('priceMin', String(filters.priceMin));
  if (filters.priceMax !== null) p.set('priceMax', String(filters.priceMax));
  if (filters.condition.length) p.set('condition', filters.condition.join(','));
  if (filters.imagesOnly) p.set('imagesOnly', '1');
  if (filters.dateRange) p.set('dateRange', filters.dateRange);
  if (filters.categoryId) p.set('categoryId', String(filters.categoryId));
  if (filters.locationId) p.set('locationId', String(filters.locationId));
  if (filters.titleOnly) p.set('titleOnly', '1');
  if (filters.onlinePayment) p.set('onlinePayment', '1');
  if (page !== undefined) p.set('page', String(page));
  return p;
}

function syncUrl() {
  const f = state.filters;
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.sort && f.sort !== 'relevance') p.set('sort', f.sort);
  if (f.priceMin !== null) p.set('priceMin', String(f.priceMin));
  if (f.priceMax !== null) p.set('priceMax', String(f.priceMax));
  if (f.condition.length) p.set('condition', f.condition.join(','));
  if (f.imagesOnly) p.set('imagesOnly', '1');
  if (f.dateRange) p.set('dateRange', f.dateRange);
  if (f.categoryId) p.set('categoryId', String(f.categoryId));
  if (f.locationId) p.set('locationId', String(f.locationId));
  if (f.titleOnly) p.set('titleOnly', '1');
  if (f.onlinePayment) p.set('onlinePayment', '1');
  if (state.page > 1) p.set('page', String(state.page));
  const qs = p.toString();
  history.replaceState(null, '', qs ? `/?${qs}` : '/');
}

function readUrl() {
  const p = new URLSearchParams(location.search);
  return {
    q: p.get('q') || '',
    sort: p.get('sort') || 'relevance',
    priceMin: numOrNull(p.get('priceMin')),
    priceMax: numOrNull(p.get('priceMax')),
    condition: (p.get('condition') || '').split(',').filter(Boolean),
    imagesOnly: p.get('imagesOnly') === '1',
    dateRange: p.get('dateRange') || '',
    categoryId: numOrNull(p.get('categoryId')),
    locationId: numOrNull(p.get('locationId')),
    titleOnly: p.get('titleOnly') === '1',
    onlinePayment: p.get('onlinePayment') === '1',
    page: Math.max(1, Number(p.get('page')) || 1),
  };
}

// ---------------------------------------------------------------------------
// Toast / job panel
// ---------------------------------------------------------------------------

let toastTimer = null;
function toast(msg) {
  const el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.hidden = true;
  }, 4200);
}

const JOB_TITLES = {
  all: 'Loading all results',
  'export-xlsx': 'Preparing Excel export',
  'export-csv': 'Preparing CSV export',
};

function showJobPanel(kind, jobId) {
  const panel = $('#job-panel');
  panel.hidden = false;
  panel.dataset.jobId = jobId || '';
  $('#job-title').textContent = JOB_TITLES[kind] || 'Working…';
  $('#job-message').className = 'job-message';
  $('#job-message').textContent = 'Starting…';
  $('#job-bar').style.width = '0%';
  $('#job-progress').classList.remove('indeterminate');
  $('#job-download').hidden = true;
  $('#job-cancel').hidden = false;
  $('#job-dismiss').hidden = true;
}

function updateJobPanel(job, kind) {
  const msg = $('#job-message');
  $('#job-cancel').hidden = job.status !== 'running';
  $('#job-dismiss').hidden = job.status === 'running';
  if (job.status === 'running') {
    msg.className = 'job-message';
    msg.textContent = job.message || 'Working…';
    const prog = $('#job-progress');
    if (job.total > 0) {
      prog.classList.remove('indeterminate');
      const pct = Math.max(2, Math.min(100, Math.round((job.done / job.total) * 100)));
      $('#job-bar').style.width = pct + '%';
    } else {
      prog.classList.add('indeterminate');
    }
  } else if (job.status === 'done') {
    const res = job.result || {};
    $('#job-title').textContent = kind === 'all' ? 'All results loaded' : 'Export ready';
    if (kind === 'export-xlsx' || kind === 'export-csv') {
      const kb = res.fileSize ? `${(res.fileSize / 1024).toFixed(0)} KB` : '';
      let extra = '';
      if (kind === 'export-xlsx') {
        extra = res.embeddedPhotos ? ', photos embedded' : '';
      }
      if (res.failedDetails) extra += `, ${res.failedDetails} without details`;
      msg.className = 'job-message ok';
      msg.textContent = `Done: ${fmtNum(res.count)} listings → ${res.fileName || job.fileName} (${kb}${extra})`;
      $('#job-bar').style.width = '100%';
      $('#job-progress').classList.remove('indeterminate');
      const dl = $('#job-download');
      dl.href = job.downloadUrl;
      dl.download = job.fileName || 'export';
      dl.hidden = false;
    } else {
      msg.className = 'job-message ok';
      msg.textContent = `Loaded ${fmtNum(res.count)} listings`;
      $('#job-bar').style.width = '100%';
      $('#job-progress').classList.remove('indeterminate');
    }
  } else if (job.status === 'cancelled') {
    msg.className = 'job-message';
    msg.textContent = 'Cancelled';
    $('#job-progress').classList.remove('indeterminate');
  } else if (job.status === 'error') {
    msg.className = 'job-message error';
    msg.textContent = job.error || 'Something went wrong';
    $('#job-title').textContent = 'Job failed';
    $('#job-progress').classList.remove('indeterminate');
  }
}

function stopJobPolling() {
  if (state.jobTimer) {
    clearTimeout(state.jobTimer);
    state.jobTimer = null;
  }
  state.activeJob = null;
}

async function watchJob(job, kind, onDone) {
  stopJobPolling();
  state.activeJob = job;
  state.jobKind = kind;
  showJobPanel(kind, job.id);
  updateJobPanel(job, kind);

  const tick = async () => {
    if (!state.activeJob || state.activeJob.id !== job.id) return;
    let j;
    try {
      const r = await fetch(`/api/jobs/${encodeURIComponent(job.id)}`);
      if (!r.ok) throw new Error('Job not found');
      j = await r.json();
    } catch (e) {
      updateJobPanel({ status: 'error', error: e.message || 'Connection lost' }, kind);
      stopJobPolling();
      return;
    }
    if (!state.activeJob || state.activeJob.id !== job.id) return;
    state.activeJob = j;
    updateJobPanel(j, kind);
    if (j.status === 'running') {
      state.jobTimer = setTimeout(tick, 350);
    } else if (j.status === 'done') {
      try {
        onDone && onDone(j);
      } catch (e) {
        console.error(e);
      }
      state.jobTimer = null;
      if (kind === 'all') {
        const jobId = j.id;
        setTimeout(() => {
          const panel = $('#job-panel');
          if (panel.dataset.jobId === jobId && !panel.hidden) {
            panel.hidden = true;
            if (state.activeJob && state.activeJob.id === jobId) stopJobPolling();
          }
        }, 3000);
      }
    } else {
      state.jobTimer = null;
    }
  };
  state.jobTimer = setTimeout(tick, 300);
}

async function cancelActiveJob() {
  const job = state.activeJob;
  if (!job || job.status !== 'running') return;
  try {
    await fetch(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' });
  } catch {}
  // Polling will pick up the cancelled state on its next tick.
}

function triggerDownload(url, fileName) {
  const a = document.createElement('a');
  a.href = url;
  if (fileName) a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function cardHtml(it) {
  const url = esc(it.url || '#');
  const title = esc(it.title || '(no title)');
  let thumbInner = '<div class="thumb-ph">no photo</div>';
  if (it.image) {
    thumbInner = `<img src="${esc(it.image)}" alt="" loading="lazy" decoding="async" onerror="this.remove()">`;
  }
  const badge = it.condition ? `<span class="badge">${esc(it.condition)}</span>` : '';
  let price;
  if (it.priceFormatted) {
    price = `<span class="card-price">${esc(it.priceFormatted)}</span>`;
  } else if (it.priceNote === 'on_request') {
    price = `<span class="card-price note">Price on request</span>`;
  } else if (it.priceNote === 'hidden') {
    price = `<span class="card-price note">Price hidden</span>`;
  } else {
    price = `<span class="card-price note">—</span>`;
  }
  const promo = it.isPromoted ? `<span class="promo">promoted</span>` : '';
  const date = it.createdAtFormatted || (it.createdAt ? new Date(it.createdAt).toLocaleDateString('sl-SI') : '');
  const metas = [];
  if (it.location) metas.push(esc(it.location));
  if (date) metas.push(esc(date));
  const seller = it.sellerName ? esc(it.sellerName) : 'Private / n/a';
  return `<article class="card">
    <a class="thumb" href="${url}" target="_blank" rel="noopener noreferrer" aria-label="${title}">
      ${thumbInner}${badge}
    </a>
    <div class="card-body">
      <a class="card-title" href="${url}" target="_blank" rel="noopener noreferrer">${title}</a>
      <div class="card-price-row">${price}${promo}</div>
      <div class="card-meta">${metas.map((m) => `<span>${m}</span>`).join('')}</div>
      <div class="card-foot">
        <span class="card-seller">${seller}</span>
        <a class="card-open" href="${url}" target="_blank" rel="noopener noreferrer">View ↗</a>
      </div>
    </div>
  </article>`;
}

function cleanupObserver() {
  if (state.observer) {
    state.observer.disconnect();
    state.observer = null;
  }
}

function renderSkeletons(n = 8) {
  cleanupObserver();
  $('#landing').hidden = true;
  const grid = $('#results');
  grid.innerHTML = Array.from({ length: n }, () => '<div class="skeleton" aria-hidden="true"></div>').join('');
  $('#pager').innerHTML = '';
}

function renderResults() {
  cleanupObserver();
  const grid = $('#results');
  const landing = $('#landing');
  const more = $('#more-wrap');
  if (more) more.remove();

  if (state.allLoaded && state.allItems) {
    grid.innerHTML = '';
    state.allRendered = 0;
    landing.hidden = true;
    appendAllBatch(BATCH);
    return;
  }
  landing.hidden = state.items.length > 0;
  if (state.items.length === 0) {
    grid.innerHTML = `<div class="empty-state"><strong>No listings found</strong>Try different keywords or loosen the filters.</div>`;
    return;
  }
  grid.innerHTML = state.items.map(cardHtml).join('');
  landing.hidden = true;
}

function appendAllBatch(n) {
  const grid = $('#results');
  const items = state.allItems;
  const end = Math.min(items.length, state.allRendered + n);
  if (end <= state.allRendered) return;
  const html = items.slice(state.allRendered, end).map(cardHtml).join('');
  grid.insertAdjacentHTML('beforeend', html);
  state.allRendered = end;
  renderMoreControls();
  renderSummary();
}

function renderMoreControls() {
  const old = $('#more-wrap');
  if (old) old.remove();
  cleanupObserver();
  const items = state.allItems || [];
  if (state.allRendered >= items.length) return;
  const wrap = document.createElement('div');
  wrap.id = 'more-wrap';
  wrap.className = 'more-wrap';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn';
  btn.textContent = `Show more (${fmtNum(items.length - state.allRendered)} remaining)`;
  btn.addEventListener('click', () => appendAllBatch(BATCH));
  wrap.appendChild(btn);
  $('#pager').before(wrap);

  if ('IntersectionObserver' in window) {
    state.observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          appendAllBatch(BATCH);
        }
      },
      { rootMargin: '600px 0px' },
    );
    state.observer.observe(wrap);
  }
}

function renderSummary() {
  const el = $('#summary');
  const total = state.allLoaded && state.allItems ? state.allItems.length : state.total;
  if (state.loading) {
    const dateNote = $('#date-range').value ? ' — scanning newest listings for the date range' : '';
    el.innerHTML = `<span>Searching bolha.com…${dateNote}</span>`;
    return;
  }
  if (!state.filters.q && !state.total) {
    el.innerHTML = '';
    return;
  }
  if (!total && !state.allLoaded) {
    el.innerHTML = `<span>No listings found for “<strong>${esc(state.filters.q)}</strong>”.</span>`;
    return;
  }
  const left = [];
  if (state.allLoaded) {
    left.push(
      `<strong>${fmtNum(state.allItems.length)}</strong> listings loaded${state.total > state.allItems.length ? ` of ${fmtNum(state.total)} reported` : ''}`,
    );
  } else {
    left.push(`<strong>${fmtNum(state.total)}</strong> listings`);
    if (state.totalPages > 1) left.push(`page ${state.page} of ${fmtNum(state.totalPages)}`);
    if (state.tookMs !== null) left.push(state.tookMs < 25 ? 'cached' : `${state.tookMs} ms`);
  }
  const right = [];
  if (!state.allLoaded && state.total > 0) {
    right.push(
      `<button id="load-all" class="btn btn-primary" type="button">Load all ${fmtNum(state.total)} results</button>`,
    );
  }
  el.innerHTML = `<div>${left.join(' · ')}</div><div class="summary-actions">${right.join('')}</div>`;
  const loadAllBtn = $('#load-all');
  if (loadAllBtn) loadAllBtn.addEventListener('click', loadAll);
}

function renderPager() {
  const pager = $('#pager');
  if (state.allLoaded || state.loading || !state.total || state.totalPages <= 1) {
    pager.innerHTML = '';
    return;
  }
  const prevDisabled = state.page <= 1 ? 'disabled' : '';
  const nextDisabled = state.page >= state.totalPages ? 'disabled' : '';
  pager.innerHTML = `
    <button class="btn" type="button" id="page-prev" ${prevDisabled}>← Prev</button>
    <span>Page <strong>${state.page}</strong> of ${fmtNum(state.totalPages)}</span>
    <button class="btn" type="button" id="page-next" ${nextDisabled}>Next →</button>
  `;
  const prev = $('#page-prev');
  const next = $('#page-next');
  if (prev) prev.addEventListener('click', () => doSearch({ page: state.page - 1 }));
  if (next) next.addEventListener('click', () => doSearch({ page: state.page + 1 }));
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

function resetAllState() {
  state.allItems = null;
  state.allLoaded = false;
  state.allRendered = 0;
  cleanupObserver();
  const more = $('#more-wrap');
  if (more) more.remove();
}

async function doSearch({ page = 1 } = {}) {
  debouncedSearch.cancel();
  debouncedFilterSearch.cancel();
  const filters = readFilters();
  state.filters = filters;
  resetAllState();

  if (!filters.q) {
    state.total = 0;
    state.totalPages = 0;
    state.items = [];
    state.page = 1;
    state.loading = false;
    $('#results').innerHTML = '';
    $('#landing').hidden = false;
    renderSummary();
    renderPager();
    syncUrl();
    return;
  }

  // Changing the search invalidates a running "load all" job.
  if (state.activeJob && state.activeJob.kind === 'all' && state.activeJob.status === 'running') {
    await cancelActiveJob();
    stopJobPolling();
    $('#job-panel').hidden = true;
  }

  const seq = ++state.seq;
  state.loading = true;
  state.page = page;
  state.tookMs = null;
  renderSkeletons();
  renderSummary();
  renderPager();

  try {
    const p = filtersToApiParams(filters, page);
    const res = await fetch(`/api/search?${p.toString()}`);
    const data = await res.json();
    if (seq !== state.seq) return;
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    state.loading = false;
    state.items = data.items || [];
    state.total = data.total || 0;
    state.totalPages = data.totalPages || 0;
    state.page = data.page || page;
    state.tookMs = data.tookMs ?? null;
    renderResults();
    renderSummary();
    renderPager();
    syncUrl();
    if (!state.items.length) {
      $('#landing').hidden = true;
    }
    ensureAggregations(filters.q);
  } catch (e) {
    if (seq !== state.seq) return;
    state.loading = false;
    state.total = 0;
    state.items = [];
    $('#results').innerHTML = '';
    $('#summary').innerHTML = `<span style="color:var(--danger)">Search failed: ${esc(e.message)}</span>`;
    $('#pager').innerHTML = '';
    toast('Search failed: ' + e.message);
  }
}

// ---------------------------------------------------------------------------
// Load all / export
// ---------------------------------------------------------------------------

async function loadAll() {
  const filters = readFilters();
  if (!filters.q || !state.total) return;
  if (state.activeJob && state.activeJob.status === 'running') {
    toast('Another job is already running — wait or cancel it first.');
    return;
  }
  if (state.total > 1500) {
    const ok = window.confirm(
      `This search has ${fmtNum(state.total)} listings (${fmtNum(state.totalPages)} pages).\nLoading all of them may take a minute or two. Continue?`,
    );
    if (!ok) return;
  }
  try {
    const res = await fetch('/api/jobs/all', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(filters),
    });
    const job = await res.json();
    if (!res.ok) throw new Error(job.error || `HTTP ${res.status}`);
    watchJob(job, 'all', (done) => {
      const items = done.result?.items || [];
      state.allItems = items;
      state.allLoaded = true;
      state.items = [];
      renderResults();
      renderSummary();
      renderPager();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  } catch (e) {
    toast(e.message);
  }
}

async function runExport(format) {
  const filters = readFilters();
  if (!filters.q) {
    toast('Search for something first.');
    $('#q').focus();
    return;
  }
  if (state.loading) return;
  if (state.activeJob && state.activeJob.status === 'running') {
    toast('Another job is already running — wait or cancel it first.');
    return;
  }
  if (!state.total && !(state.allLoaded && state.allItems?.length)) {
    toast('This search has no results to export.');
    return;
  }
  const expected = state.allLoaded && state.allItems ? state.allItems.length : state.total;
  if (expected > 1500) {
    const ok = window.confirm(
      `Export will fetch details${format === 'xlsx' && $('#embed-images').checked ? ' and photos' : ''} for ${fmtNum(expected)} listings.\nThis can take a few minutes. Continue?`,
    );
    if (!ok) return;
  }
  const kind = format === 'xlsx' ? 'export-xlsx' : 'export-csv';
  const body = {
    ...filters,
    format,
    embedImages: format === 'xlsx' ? $('#embed-images').checked : false,
  };
  try {
    const res = await fetch('/api/jobs/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const job = await res.json();
    if (!res.ok) throw new Error(job.error || `HTTP ${res.status}`);
    watchJob(job, kind, (done) => {
      triggerDownload(done.downloadUrl, done.fileName);
    });
  } catch (e) {
    toast(e.message);
  }
}

// ---------------------------------------------------------------------------
// Events & init
// ---------------------------------------------------------------------------

function debounce(fn, ms) {
  let t = null;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => {
      t = null;
      fn(...args);
    }, ms);
  };
  wrapped.cancel = () => {
    clearTimeout(t);
    t = null;
  };
  return wrapped;
}

const debouncedSearch = debounce(() => {
  const q = $('#q').value.trim();
  if (q.length >= 2 || q.length === 0) {
    doSearch({ page: 1 });
  }
}, 450);

const debouncedFilterSearch = debounce(() => {
  if ($('#q').value.trim()) doSearch({ page: 1 });
}, 450);

function init() {
  const url = readUrl();
  if (url.q) applyFiltersToInputs(url);

  $('#search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    doSearch({ page: 1 });
  });

  $('#q').addEventListener('input', debouncedSearch);
  $('#sort').addEventListener('change', () => {
    if ($('#q').value.trim()) doSearch({ page: 1 });
  });
  $('#price-min').addEventListener('input', debouncedFilterSearch);
  $('#price-max').addEventListener('input', debouncedFilterSearch);
  for (const el of $$('input[name="condition"]')) el.addEventListener('change', debouncedFilterSearch);
  $('#images-only').addEventListener('change', debouncedFilterSearch);
  for (const id of ['#date-range', '#category', '#location', '#title-only', '#online-payment']) {
    $(id).addEventListener('change', () => {
      if ($('#q').value.trim()) doSearch({ page: 1 });
    });
  }

  for (const el of $$('.example')) {
    el.addEventListener('click', () => {
      $('#q').value = el.dataset.q || '';
      doSearch({ page: 1 });
    });
  }

  $('#export-xlsx').addEventListener('click', () => runExport('xlsx'));
  $('#export-csv').addEventListener('click', () => runExport('csv'));
  $('#job-cancel').addEventListener('click', cancelActiveJob);
  $('#job-dismiss').addEventListener('click', () => {
    $('#job-panel').hidden = true;
    stopJobPolling();
  });

  if (url.q) {
    doSearch({ page: url.page || 1 });
  }
}

init();
