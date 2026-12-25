// BolhaScraper frontend: instant search over /api/search, in-app listing details, "load all" job, and Excel/CSV export jobs.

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
  pendingListing: null,
  detail: {
    open: false,
    item: null,
    seq: 0,
    pushed: false,
    lastFocus: null,
    galleryIndex: 0,
  },
};

const BATCH = 80;

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const fmtNum = (n) => Number(n || 0).toLocaleString('en-US');
const dateFmt = new Intl.DateTimeFormat('sl-SI', { day: 'numeric', month: 'numeric', year: 'numeric' });
const numFmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function formatDate(value, formattedFallback) {
  if (formattedFallback) return formattedFallback;
  if (!value) return '';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? '' : dateFmt.format(d);
}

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
  updateFilterControls();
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
  updateSearchFieldState();
  updateFilterControls();
}

// ---------------------------------------------------------------------------
// Filter controls helpers
// ---------------------------------------------------------------------------

function activeFilterCount() {
  let n = 0;
  if ($('#sort').value !== 'relevance') n++;
  if ($('#price-min').value.trim() !== '' || $('#price-max').value.trim() !== '') n++;
  if ($('#date-range').value !== '') n++;
  if ($$('input[name="condition"]:checked').length > 0) n++;
  if ($('#images-only').checked) n++;
  if ($('#category').value !== '') n++;
  if ($('#location').value !== '') n++;
  if ($('#title-only').checked) n++;
  if ($('#online-payment').checked) n++;
  return n;
}

function hasActiveFilters() {
  return activeFilterCount() > 0;
}

function updateFilterControls() {
  const count = activeFilterCount();
  const clear = $('#clear-filters');
  if (clear) clear.hidden = count === 0;
  const pill = $('#filters-count');
  if (pill) {
    pill.hidden = count === 0;
    pill.textContent = String(count);
  }
  const toggle = $('#filters-toggle');
  if (toggle) toggle.setAttribute('aria-label', count ? `Filters, ${count} active` : 'Filters');
}

function clearFilters() {
  $('#sort').value = 'relevance';
  $('#price-min').value = '';
  $('#price-max').value = '';
  $('#date-range').value = '';
  for (const el of $$('input[name="condition"]')) el.checked = false;
  $('#images-only').checked = false;
  $('#category').value = '';
  $('#location').value = '';
  $('#title-only').checked = false;
  $('#online-payment').checked = false;
  updateFilterControls();
  if ($('#q').value.trim()) doSearch({ page: 1 });
}

function updateSearchFieldState() {
  const field = document.querySelector('.search-field');
  if (field) field.classList.toggle('has-value', $('#q').value.length > 0);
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

function buildUrlParams(listingId) {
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
  if (listingId) p.set('listing', String(listingId));
  return p;
}

function syncUrl() {
  const qs = buildUrlParams(null).toString();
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
    listing: Number(p.get('listing')) || null,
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
  const prog = $('#job-progress');
  prog.classList.remove('indeterminate');
  prog.removeAttribute('aria-valuenow');
  $('#job-download').hidden = true;
  $('#job-cancel').hidden = false;
  $('#job-dismiss').hidden = true;
}

function updateJobPanel(job, kind) {
  const msg = $('#job-message');
  const prog = $('#job-progress');
  $('#job-cancel').hidden = job.status !== 'running';
  $('#job-dismiss').hidden = job.status === 'running';
  if (job.status === 'running') {
    msg.className = 'job-message';
    msg.textContent = job.message || 'Working…';
    if (job.total > 0) {
      prog.classList.remove('indeterminate');
      const pct = Math.max(2, Math.min(100, Math.round((job.done / job.total) * 100)));
      $('#job-bar').style.width = pct + '%';
      prog.setAttribute('aria-valuenow', String(pct));
    } else {
      prog.classList.add('indeterminate');
      prog.removeAttribute('aria-valuenow');
    }
  } else if (job.status === 'done') {
    const res = job.result || {};
    $('#job-title').textContent = kind === 'all' ? 'All results loaded' : 'Export ready';
    prog.classList.remove('indeterminate');
    $('#job-bar').style.width = '100%';
    prog.setAttribute('aria-valuenow', '100');
    if (kind === 'export-xlsx' || kind === 'export-csv') {
      const kb = res.fileSize ? `${(res.fileSize / 1024).toFixed(0)} KB` : '';
      let extra = '';
      if (kind === 'export-xlsx') {
        extra = res.embeddedPhotos ? ', photos embedded' : '';
      }
      if (res.failedDetails) extra += `, ${res.failedDetails} without details`;
      msg.className = 'job-message ok';
      msg.textContent = `Done: ${fmtNum(res.count)} listings → ${res.fileName || job.fileName} (${kb}${extra})`;
      const dl = $('#job-download');
      dl.href = job.downloadUrl;
      dl.download = job.fileName || 'export';
      dl.hidden = false;
    } else {
      msg.className = 'job-message ok';
      msg.textContent = `Loaded ${fmtNum(res.count)} listings`;
    }
  } else if (job.status === 'cancelled') {
    msg.className = 'job-message';
    msg.textContent = 'Cancelled';
    prog.classList.remove('indeterminate');
    prog.removeAttribute('aria-valuenow');
  } else if (job.status === 'error') {
    msg.className = 'job-message error';
    msg.textContent = job.error || 'Something went wrong';
    $('#job-title').textContent = 'Job failed';
    prog.classList.remove('indeterminate');
    prog.removeAttribute('aria-valuenow');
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
// Cards & results rendering
// ---------------------------------------------------------------------------

function priceHtml(item, cls = 'card-price') {
  if (item.priceFormatted) return `<span class="${cls}">${esc(item.priceFormatted)}</span>`;
  if (item.priceNote === 'on_request') return `<span class="${cls} note">Price on request</span>`;
  if (item.priceNote === 'hidden') return `<span class="${cls} note">Price hidden</span>`;
  return `<span class="${cls} note">—</span>`;
}

function cardHtml(it) {
  const url = `/?listing=${encodeURIComponent(it.id)}`;
  const title = esc(it.title || '(no title)');
  const id = esc(it.id);
  const photo = it.image
    ? `<img src="${esc(it.image)}" alt="" width="460" height="345" loading="lazy" decoding="async" onerror="this.remove()">`
    : '';
  const placeholder = `<span class="thumb-ph" aria-hidden="true">
      <svg viewBox="0 0 24 24"><path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v9.2l3.9-3.9 2.6 2.6 2.8-2.8L18 14.6V7H5Zm3 2.2a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6Z" /></svg>
      <span>No photo</span>
    </span>`;
  const badge = it.condition ? `<span class="badge">${esc(it.condition)}</span>` : '';
  const promo = it.isPromoted ? `<span class="promo">Promoted</span>` : '';
  const date = formatDate(it.createdAt, it.createdAtFormatted);
  const metas = [];
  if (it.location) metas.push(`<span>${esc(it.location)}</span>`);
  if (date) metas.push(`<span>${esc(date)}</span>`);
  const seller = it.sellerName ? esc(it.sellerName) : 'Private / n/a';
  return `<article class="card">
    <div class="thumb">
      ${placeholder}${photo}${badge}
    </div>
    <div class="card-body">
      <h2 class="card-title"><a href="${url}" data-listing="${id}">${title}</a></h2>
      <div class="card-price-row">${priceHtml(it)}${promo}</div>
      <div class="card-meta">${metas.join('')}</div>
      <div class="card-foot">
        <span class="card-seller">${seller}</span>
        <span class="card-open" aria-hidden="true">Details
          <svg viewBox="0 0 24 24"><path d="M9.3 5.3 7.9 6.7 13.2 12l-5.3 5.3 1.4 1.4L16 12 9.3 5.3Z" /></svg>
        </span>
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
  grid.innerHTML = Array.from(
    { length: n },
    () => `<div class="skeleton" aria-hidden="true">
      <div class="skeleton-thumb"></div>
      <div class="skeleton-body">
        <span class="skeleton-line w-80"></span>
        <span class="skeleton-line w-50"></span>
        <span class="skeleton-line w-65"></span>
      </div>
    </div>`,
  ).join('');
  $('#pager').innerHTML = '';
}

function wireEmptyActions() {
  const clearBtn = $('#empty-clear');
  if (clearBtn) clearBtn.addEventListener('click', clearFilters);
  const editBtn = $('#empty-edit');
  if (editBtn) {
    editBtn.addEventListener('click', () => {
      const q = $('#q');
      q.focus();
      q.select();
    });
  }
}

function renderEmptyState() {
  const grid = $('#results');
  grid.innerHTML = `<div class="empty-state">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10.5 3a7.5 7.5 0 1 0 4.73 13.32l4.72 4.73 1.42-1.42-4.73-4.72A7.5 7.5 0 0 0 10.5 3Zm0 2a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11Z" /></svg>
    <strong>No listings found</strong>
    <p>Try different keywords or loosen the filters${state.filters.q ? ` for “${esc(state.filters.q)}”` : ''}.</p>
    <div class="empty-actions">
      ${hasActiveFilters() ? '<!-- design-qa: allow BUTTON_NO_ACTION (wired in wireEmptyActions) --><button type="button" class="btn" id="empty-clear">Clear filters</button>' : ''}
      <!-- design-qa: allow BUTTON_NO_ACTION (wired in wireEmptyActions) --><button type="button" class="btn btn-primary" id="empty-edit">Edit search</button>
    </div>
  </div>`;
  wireEmptyActions();
}

function renderErrorState(message, page) {
  const grid = $('#results');
  $('#landing').hidden = true;
  grid.innerHTML = `<div class="empty-state error-state">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 2 1 21h22L12 2Zm0 4 7.5 13h-15L12 6Zm-1 4v5h2v-5h-2Zm0 6v2h2v-2h-2Z" /></svg>
    <strong>Search failed</strong>
    <p>${esc(message || 'Could not reach the server.')}</p>
    <div class="empty-actions">
      <!-- design-qa: allow BUTTON_NO_ACTION (wired below) --><button type="button" class="btn btn-primary" id="retry-search">Try again</button>
    </div>
  </div>`;
  const retry = $('#retry-search');
  if (retry) retry.addEventListener('click', () => doSearch({ page: page || state.page || 1 }));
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
  if (state.items.length === 0) {
    landing.hidden = true;
    renderEmptyState();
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
    el.innerHTML = `<div class="summary-text"><span class="stat-pill">Searching…${dateNote}</span></div>`;
    return;
  }
  if (!state.filters.q && !state.total) {
    el.innerHTML = '';
    return;
  }
  if (!total && !state.allLoaded) {
    el.innerHTML = `<div class="summary-text"><strong>0</strong> listings</div>`;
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
    if (state.tookMs !== null) {
      left.push(`<span class="stat-pill">${state.tookMs < 25 ? 'cached' : `${state.tookMs} ms`}</span>`);
    }
  }
  const right = [];
  if (!state.allLoaded && state.total > 0) {
    right.push(
      `<!-- design-qa: allow BUTTON_NO_ACTION (wired below) --><button id="load-all" class="btn btn-primary" type="button">Load all ${fmtNum(state.total)} results</button>`,
    );
  }
  el.innerHTML = `<div class="summary-text">${left.join(' · ')}</div><div class="summary-actions">${right.join('')}</div>`;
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
    <!-- design-qa: allow BUTTON_NO_ACTION (wired below) --><button class="btn pager-btn" type="button" id="page-prev" aria-label="Previous page" ${prevDisabled}>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 5.3 8 12l6.7 6.7 1.4-1.4L10.8 12l5.3-5.3-1.4-1.4Z" /></svg>
      Prev
    </button>
    <span>Page <strong>${state.page}</strong> of ${fmtNum(state.totalPages)}</span>
    <!-- design-qa: allow BUTTON_NO_ACTION (wired below) --><button class="btn pager-btn" type="button" id="page-next" aria-label="Next page" ${nextDisabled}>
      Next
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9.3 5.3 7.9 6.7 13.2 12l-5.3 5.3 1.4 1.4L16 12 9.3 5.3Z" /></svg>
    </button>
  `;
  const prev = $('#page-prev');
  const next = $('#page-next');
  if (prev) prev.addEventListener('click', () => doSearch({ page: state.page - 1 }));
  if (next) next.addEventListener('click', () => doSearch({ page: state.page + 1 }));
}

// ---------------------------------------------------------------------------
// In-app listing detail dialog
// ---------------------------------------------------------------------------

function findItem(id) {
  const num = Number(id);
  return (
    state.items.find((x) => x.id === num) ||
    (state.allItems || []).find((x) => x.id === num) ||
    null
  );
}

function setBackgroundInert(on) {
  for (const el of document.body.children) {
    if (el.id === 'detail-backdrop' || el.id === 'toast' || el.id === 'job-panel') continue;
    if (on) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  }
}

function getFocusableInDialog() {
  const dialog = $('#detail-dialog');
  if (!dialog) return [];
  return [...dialog.querySelectorAll('a[href], button:not([disabled]), input, select, textarea, [tabindex]:not([tabindex="-1"])')].filter(
    (el) => el.getClientRects().length > 0,
  );
}

function onDialogKeydown(e) {
  if (e.key === 'Escape') {
    e.preventDefault();
    closeDetail();
    return;
  }
  if (e.key !== 'Tab') return;
  const focusables = getFocusableInDialog();
  if (!focusables.length) {
    e.preventDefault();
    $('#detail-dialog').focus();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || active === $('#detail-dialog'))) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

function openDetailFromHistory(id) {
  const item = findItem(id);
  if (!item) return;
  openDetail(item, { push: false });
}

function openDetail(item, { push = true } = {}) {
  if (!item) return;
  const backdrop = $('#detail-backdrop');
  if (!backdrop) return;

  if (state.detail.open && state.detail.item && state.detail.item.id === item.id) return;
  if (!state.detail.open) state.detail.lastFocus = document.activeElement;

  state.detail.open = true;
  state.detail.item = item;
  state.detail.seq++;
  const seq = state.detail.seq;
  state.detail.galleryIndex = 0;

  fillDetailShell(item);
  backdrop.hidden = false;
  document.body.classList.add('modal-open');
  setBackgroundInert(true);

  if (push) {
    state.detail.pushed = true;
    const qs = buildUrlParams(item.id).toString();
    history.pushState({ listing: item.id }, '', `/?${qs}`);
  } else {
    state.detail.pushed = false;
  }

  $('#detail-close').focus();
  loadDetail(item, seq);
}

function closeDetail({ fromHistory = false } = {}) {
  if (!state.detail.open) return;
  state.detail.seq++;
  state.detail.open = false;
  state.detail.item = null;
  $('#detail-backdrop').hidden = true;
  document.body.classList.remove('modal-open');
  setBackgroundInert(false);
  const last = state.detail.lastFocus;
  state.detail.lastFocus = null;
  if (last && typeof last.focus === 'function') {
    try {
      last.focus({ preventScroll: true });
    } catch {}
  }
  if (!fromHistory && state.detail.pushed) {
    state.detail.pushed = false;
    history.back();
  } else {
    state.detail.pushed = false;
    if (!fromHistory) syncUrl();
  }
}

function detailSubHtml(item) {
  const bits = [];
  if (item.location) bits.push(esc(item.location));
  const date = formatDate(item.createdAt, item.createdAtFormatted);
  if (date) bits.push(`Published ${esc(date)}`);
  return bits.join(' · ');
}

function detailGalleryHtml(item) {
  const placeholder = `<span class="thumb-ph" aria-hidden="true">
      <svg viewBox="0 0 24 24"><path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v9.2l3.9-3.9 2.6 2.6 2.8-2.8L18 14.6V7H5Zm3 2.2a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6Z" /></svg>
      <span>No photo</span>
    </span>`;
  const src = item.imageLarge || item.image || '';
  return `<div class="detail-main-photo" id="detail-main-photo">
      ${placeholder}
      ${src ? `<img id="detail-main-img" src="${esc(src)}" alt="" width="920" height="690" onerror="this.remove()">` : ''}
    </div>
    <div class="detail-thumbs" id="detail-thumbs"></div>`;
}

function fillDetailShell(item) {
  const title = item.title || '(no title)';
  $('#detail-title').textContent = title;
  $('#detail-sub').innerHTML = detailSubHtml(item);
  const original = $('#detail-original');
  original.href = item.url || '#';
  $('#detail-media').innerHTML = detailGalleryHtml(item);
  $('#detail-info').innerHTML = `
    <div class="detail-price-row">${priceHtml(item, 'detail-price')}</div>
    <div class="detail-loading"><span class="spinner" aria-hidden="true"></span> Loading description, photos and details…</div>
    <section class="detail-section">
      <h3>Description</h3>
      <p class="detail-desc muted">Loading description…</p>
    </section>
  `;
}

function detailPriceHtml(item, detail) {
  const formatted = detail?.priceFormatted || item.priceFormatted;
  if (formatted) return `<span class="detail-price">${esc(formatted)}</span>`;
  if (detail?.isPriceOnRequest || item.priceNote === 'on_request') {
    return '<span class="detail-price note">Price on request</span>';
  }
  if (item.priceNote === 'hidden') return '<span class="detail-price note">Price hidden</span>';
  if (detail && detail.priceMin != null && detail.priceMax != null) {
    return `<span class="detail-price">${esc(numFmt.format(detail.priceMin))} – ${esc(numFmt.format(detail.priceMax))} €</span>`;
  }
  if (detail && detail.price != null) return `<span class="detail-price">${esc(numFmt.format(detail.price))} €</span>`;
  return '<span class="detail-price note">—</span>';
}

function metaItem(label, value) {
  if (value === null || value === undefined || value === '') return '';
  return `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;
}

function sellerHtml(item, detail) {
  const name = detail?.sellerName || item.sellerName;
  if (!name) return '';
  const bits = [];
  if (detail?.sellerType === 'store' || item.sellerType === 'store') bits.push('Business seller');
  else if (detail?.sellerType === 'private' || item.sellerType === 'private') bits.push('Private seller');
  if (detail?.sellerRating) bits.push(`★ ${detail.sellerRating}${detail.sellerReviews ? ` (${fmtNum(detail.sellerReviews)} reviews)` : ''}`);
  if (detail?.sellerPhoneVerified) bits.push('Phone verified');
  return `<div class="detail-seller">
    <strong>${esc(name)}</strong>
    ${bits.map((b) => `<span>${esc(b)}</span>`).join('')}
  </div>`;
}

function renderDetailContent(item, detail) {
  const title = item.title || '(no title)';
  $('#detail-title').textContent = title;
  $('#detail-sub').innerHTML = detailSubHtml(item);

  const photos = [];
  for (const u of detail?.photos || []) if (u && !photos.includes(u)) photos.push(u);
  if (!photos.length && (item.imageLarge || item.image)) photos.push(item.imageLarge || item.image);
  state.detail.galleryIndex = 0;

  const placeholder = `<span class="thumb-ph" aria-hidden="true">
      <svg viewBox="0 0 24 24"><path d="M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Zm1 2v9.2l3.9-3.9 2.6 2.6 2.8-2.8L18 14.6V7H5Zm3 2.2a1.3 1.3 0 1 0 0 2.6 1.3 1.3 0 0 0 0-2.6Z" /></svg>
      <span>No photo</span>
    </span>`;
  const mainSrc = photos[0] || '';
  $('#detail-media').innerHTML = `<div class="detail-main-photo" id="detail-main-photo">
      ${placeholder}
      ${mainSrc ? `<img id="detail-main-img" src="${esc(mainSrc)}" alt="Photo of ${esc(title)}" width="920" height="690" onerror="this.remove()">` : ''}
    </div>
    <div class="detail-thumbs" id="detail-thumbs" role="group" aria-label="Photos">
      ${photos
        .map(
          (u, i) =>
            `<!-- design-qa: allow BUTTON_NO_ACTION (delegated listener in renderDetailContent) --><button type="button" class="gallery-thumb" data-photo-index="${i}" aria-label="Show photo ${i + 1} of ${photos.length}" aria-current="${i === 0 ? 'true' : 'false'}">
              <img src="${esc(u)}" alt="" width="72" height="54" loading="lazy" onerror="this.remove()">
            </button>`,
        )
        .join('')}
    </div>`;

  // Gallery wiring
  const thumbs = $('#detail-thumbs');
  if (thumbs) {
    thumbs.addEventListener('click', (e) => {
      const btn = e.target.closest('.gallery-thumb');
      if (!btn) return;
      const idx = Number(btn.dataset.photoIndex);
      if (!Number.isFinite(idx) || !photos[idx]) return;
      state.detail.galleryIndex = idx;
      const img = $('#detail-main-img');
      if (img) img.src = photos[idx];
      for (const b of thumbs.querySelectorAll('.gallery-thumb')) {
        b.setAttribute('aria-current', b === btn ? 'true' : 'false');
      }
    });
  }

  const tags = [];
  const condition = detail?.condition || item.condition;
  if (condition) tags.push(`<span class="pill">${esc(condition)}</span>`);
  if (detail?.category) tags.push(`<span class="pill">${esc(detail.category)}</span>`);

  const metaParts = [
    metaItem('Location', detail?.location || item.location),
    metaItem('Published', formatDate(detail?.createdAt || item.createdAt, detail ? null : item.createdAtFormatted)),
    metaItem('Views', detail?.views != null ? `${fmtNum(detail.views)} views` : null),
    metaItem('Expires', detail?.expiresAt ? formatDate(detail.expiresAt) : null),
  ].join('');

  const description = detail?.description || '';
  const attrs = detail?.attributes || [];

  $('#detail-info').innerHTML = `
    <div class="detail-price-row">
      ${detailPriceHtml(item, detail)}
      ${item.isPromoted ? '<span class="pill pill-accent">Promoted</span>' : ''}
    </div>
    ${tags.length ? `<div class="detail-tags">${tags.join('')}</div>` : ''}
    <dl class="detail-meta">${metaParts || metaItem('Listing', '# ' + item.id)}</dl>
    ${sellerHtml(item, detail)}
    <section class="detail-section">
      <h3>Description</h3>
      <p class="detail-desc${description ? '' : ' muted'}">${description ? esc(description) : 'No description provided by the seller.'}</p>
    </section>
    ${
      attrs.length
        ? `<section class="detail-section">
            <h3>Details</h3>
            <dl class="detail-attrs">
              ${attrs
                .slice(0, 40)
                .map((a) => `<div><dt>${esc(a.label)}</dt><dd>${esc(a.value)}</dd></div>`)
                .join('')}
            </dl>
          </section>`
        : ''
    }
    <div class="detail-foot">
      <span class="detail-foot-note">Details loaded from bolha.com. Go to the original post only when you want to contact the seller.</span>
      <a class="btn btn-small" href="${esc(item.url || '#')}" target="_blank" rel="noopener noreferrer">
        Open original post on bolha.com
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6h-2V7.41l-6.29 6.3-1.42-1.42 6.3-6.29H14V4ZM5 6h6v2H7v9h9v-4h2v6H5V6Z" /></svg>
      </a>
    </div>
  `;
}

function renderDetailError(item, message, seq) {
  const info = $('#detail-info');
  if (!info) return;
  info.insertAdjacentHTML(
    'beforeend',
    `<div class="detail-error" role="status">
      <span>Could not load full details: ${esc(message || 'unknown error')}</span>
      <!-- design-qa: allow BUTTON_NO_ACTION (wired below) --><button type="button" class="btn btn-small" id="detail-retry">Retry</button>
    </div>`,
  );
  const retry = $('#detail-retry');
  if (retry) {
    retry.addEventListener('click', () => {
      if (state.detail.seq !== seq || !state.detail.open) return;
      fillDetailShell(item);
      loadDetail(item, seq);
    });
  }
}

async function loadDetail(item, seq) {
  try {
    const params = new URLSearchParams();
    if (item.url) params.set('url', item.url);
    const res = await fetch(`/api/listing/${encodeURIComponent(item.id)}?${params.toString()}`);
    const data = await res.json().catch(() => null);
    if (seq !== state.detail.seq || !state.detail.open) return;
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    renderDetailContent(item, data.detail || {});
  } catch (e) {
    if (seq !== state.detail.seq || !state.detail.open) return;
    const info = $('#detail-info');
    if (info) {
      const loading = info.querySelector('.detail-loading');
      if (loading) loading.remove();
      const desc = info.querySelector('.detail-desc.muted');
      if (desc) desc.textContent = 'Description unavailable.';
    }
    renderDetailError(item, e.message, seq);
  }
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

function setSearching(on) {
  const form = $('#search-form');
  form.classList.toggle('is-loading', on);
  const btn = form.querySelector('.search-submit');
  if (btn) {
    btn.disabled = on;
    btn.setAttribute('aria-busy', on ? 'true' : 'false');
  }
}

async function doSearch({ page = 1 } = {}) {
  debouncedSearch.cancel();
  debouncedFilterSearch.cancel();
  const filters = readFilters();
  state.filters = filters;
  resetAllState();

  if (!filters.q) {
    setSearching(false);
    state.loading = false;
    state.total = 0;
    state.totalPages = 0;
    state.items = [];
    state.page = 1;
    $('#results').innerHTML = '';
    $('#landing').hidden = false;
    renderSummary();
    renderPager();
    syncUrl();
    document.title = 'BolhaScraper — search & export bolha.com listings';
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
  setSearching(true);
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
    setSearching(false);
    state.items = data.items || [];
    state.total = data.total || 0;
    state.totalPages = data.totalPages || 0;
    state.page = data.page || page;
    state.tookMs = data.tookMs ?? null;
    renderResults();
    renderSummary();
    renderPager();
    syncUrl();
    updateFilterControls();
    ensureAggregations(filters.q);
    document.title = state.total
      ? `${filters.q} — ${fmtNum(state.total)} listings · BolhaScraper`
      : `${filters.q} — no listings · BolhaScraper`;

    if (state.pendingListing) {
      const wanted = state.pendingListing;
      state.pendingListing = null;
      const item = findItem(wanted);
      if (item) openDetail(item, { push: false });
      else syncUrl();
    }
  } catch (e) {
    if (seq !== state.seq) return;
    state.loading = false;
    setSearching(false);
    state.total = 0;
    state.items = [];
    state.totalPages = 0;
    renderErrorState(e.message, page);
    renderSummary();
    $('#pager').innerHTML = '';
    syncUrl();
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
  updateSearchFieldState();
  updateFilterControls();

  $('#search-form').addEventListener('submit', (e) => {
    e.preventDefault();
    doSearch({ page: 1 });
  });

  $('#q').addEventListener('input', () => {
    updateSearchFieldState();
    debouncedSearch();
  });
  $('#sort').addEventListener('change', () => {
    updateFilterControls();
    if ($('#q').value.trim()) doSearch({ page: 1 });
  });
  $('#price-min').addEventListener('input', () => {
    updateFilterControls();
    debouncedFilterSearch();
  });
  $('#price-max').addEventListener('input', () => {
    updateFilterControls();
    debouncedFilterSearch();
  });
  for (const el of $$('input[name="condition"]')) {
    el.addEventListener('change', () => {
      updateFilterControls();
      debouncedFilterSearch();
    });
  }
  $('#images-only').addEventListener('change', () => {
    updateFilterControls();
    debouncedFilterSearch();
  });
  for (const id of ['#date-range', '#category', '#location', '#title-only', '#online-payment']) {
    $(id).addEventListener('change', () => {
      updateFilterControls();
      if ($('#q').value.trim()) doSearch({ page: 1 });
    });
  }
  $('#clear-filters').addEventListener('click', clearFilters);
  $('#filters-toggle').addEventListener('click', () => {
    const panel = $('#filters-panel');
    const open = !panel.classList.contains('open');
    panel.classList.toggle('open', open);
    $('#filters-toggle').setAttribute('aria-expanded', String(open));
  });

  for (const el of $$('.example')) {
    el.addEventListener('click', () => {
      $('#q').value = el.dataset.q || '';
      updateSearchFieldState();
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

  // Open in-app listing details instead of leaving for bolha.com.
  document.addEventListener('click', (e) => {
    const link = e.target && e.target.closest ? e.target.closest('[data-listing]') : null;
    if (!link) return;
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
    const item = findItem(link.dataset.listing);
    if (!item) return; // let the in-app URL load normally
    e.preventDefault();
    openDetail(item, { push: true });
  });

  // Dialog wiring
  $('#detail-close').addEventListener('click', () => closeDetail());
  $('#detail-backdrop').addEventListener('mousedown', (e) => {
    if (e.target === $('#detail-backdrop')) closeDetail();
  });
  $('#detail-dialog').addEventListener('keydown', onDialogKeydown);

  window.addEventListener('popstate', () => {
    const p = new URLSearchParams(location.search);
    const lid = Number(p.get('listing')) || null;
    if (lid && !state.detail.open) openDetailFromHistory(lid);
    else if (!lid && state.detail.open) closeDetail({ fromHistory: true });
  });

  // Keyboard shortcut: "/" focuses the search box.
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (state.detail.open) return;
    const t = e.target;
    const tag = t && t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    e.preventDefault();
    const q = $('#q');
    q.focus();
    q.select();
  });

  if (url.listing) state.pendingListing = url.listing;

  if (url.q) {
    doSearch({ page: url.page || 1 });
  } else if (url.listing) {
    // Listing link with no search query: nothing to resolve against.
    state.pendingListing = null;
    syncUrl();
  }
}

init();
