// Normalization of Bolha search items and listing details into one flat shape
// used by the UI and by CSV/XLSX exports.

import { ORIGIN } from './bolha.js';

const PLACEHOLDER_RE = /nema-slika/i;

/** Parse Slovenian-formatted price strings ("1.200,50 €" -> 1200.5). */
export function parsePrice(formatted) {
  if (formatted === null || formatted === undefined) return null;
  if (typeof formatted === 'number') return Number.isFinite(formatted) ? formatted : null;
  const s = String(formatted).trim();
  if (!s) return null;
  // Strip currency and spaces; Slovenian: '.' thousands, ',' decimals
  const cleaned = s.replace(/[^\d.,-]/g, '').trim();
  if (!cleaned) return null;
  let normalized;
  if (cleaned.includes(',')) {
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else {
    normalized = cleaned.replace(/\./g, '');
  }
  const n = Number.parseFloat(normalized);
  return Number.isFinite(n) ? n : null;
}

export function htmlToText(html) {
  if (!html) return '';
  let s = String(html);
  s = s.replace(/<\s*br\s*\/?\s*>/gi, '\n');
  s = s.replace(/<\s*\/\s*(p|div|li|tr|h\d)\s*>/gi, '\n');
  s = s.replace(/<\s*(p|div|li|tr|h\d)[^>]*>/gi, '');
  s = s.replace(/<[^>]+>/g, '');
  const entities = {
    '&nbsp;': ' ',
    '&amp;': '&',
    '&lt;': '<',
    '&gt;': '>',
    '&quot;': '"',
    '&#39;': "'",
    '&apos;': "'",
    '&scaron;': 'š',
    '&Scaron;': 'Š',
    '&ccaron;': 'č',
    '&Ccaron;': 'Č',
    '&zcaron;': 'ž',
    '&Zcaron;': 'Ž',
    '&euro;': '€',
    '&hellip;': '…',
    '&ndash;': '–',
    '&mdash;': '—',
  };
  s = s.replace(/&[a-zA-Z#0-9]+;/g, (m) => entities[m] ?? entities[m.toLowerCase()] ?? ' ');
  s = s.replace(/\r\n?/g, '\n');
  s = s
    .split('\n')
    .map((line) => line.replace(/[ \t\u00a0]+/g, ' ').trim())
    .filter((line, i, arr) => line || (i > 0 && arr[i - 1]))
    .join('\n')
    .trim();
  return s;
}

function absoluteUrl(pathOrUrl) {
  if (!pathOrUrl) return null;
  if (/^https?:\/\//i.test(pathOrUrl)) return pathOrUrl;
  return ORIGIN + (pathOrUrl.startsWith('/') ? pathOrUrl : '/' + pathOrUrl);
}

function upgradeBolhaImage(url) {
  if (!url) return null;
  return url.replace('/image-360x360c/', '/image-w920x690/').replace('/image-w185/', '/image-w920x690/');
}

function priceFromSearchItem(raw) {
  if (raw.isPriceOnRequest || raw.hidePrice) return null;
  if (raw.priceMinFormatted || raw.priceMaxFormatted) {
    const min = parsePrice(raw.priceMinFormatted);
    const max = parsePrice(raw.priceMaxFormatted);
    if (min !== null || max !== null) return min ?? max;
  }
  return parsePrice(raw.priceFormatted);
}

function ownerToSeller(owner) {
  if (!owner) return { sellerName: null, sellerType: null, sellerUrl: null, sellerRating: null, sellerReviews: null };
  const name = owner.profileName || owner.userName || null;
  const type = owner.isStore ? 'store' : owner.isSeller || owner.isResidentialSeller ? 'private' : null;
  return {
    sellerName: name,
    sellerType: type,
    sellerUrl: owner.profileUrl ? absoluteUrl(owner.profileUrl) : null,
    sellerRating: owner.averageRatingAsSeller ?? null,
    sellerReviews: owner.numberOfReviewsAsSeller ?? null,
    sellerPhoneVerified: owner.isPhoneVerified ?? null,
  };
}

/** Normalize a listing from a search result payload. */
export function normalizeSearchItem(raw, { promoted = false } = {}) {
  const image = raw.image || null;
  const hasImage = Boolean(image && !PLACEHOLDER_RE.test(image));
  const seller = ownerToSeller(raw.owner);
  const location =
    raw.location ||
    (raw.abstracts || []).find((a) => /lokacija/i.test(a.caption || ''))?.value ||
    null;
  const priceNote = raw.isPriceOnRequest
    ? 'on_request'
    : raw.hidePrice
      ? 'hidden'
      : raw.priceMinFormatted || raw.priceMaxFormatted
        ? `range ${raw.priceMinFormatted || ''}–${raw.priceMaxFormatted || ''}`.trim()
        : 'fixed';
  return {
    id: Number(raw.id),
    title: raw.title || '',
    url: absoluteUrl(raw.url),
    price: priceFromSearchItem(raw),
    priceFormatted: raw.priceFormatted || null,
    priceMin: parsePrice(raw.priceMinFormatted),
    priceMax: parsePrice(raw.priceMaxFormatted),
    priceNote,
    location,
    condition: raw.condition || null,
    createdAt: raw.createdAt || null,
    createdAtFormatted: raw.createdAtFormatted || null,
    image: hasImage ? image : null,
    imageLarge: hasImage ? upgradeBolhaImage(image) : null,
    hasImage,
    isPromoted: Boolean(promoted || raw.isPromoted),
    sellerName: seller.sellerName,
    sellerType: seller.sellerType,
    sellerUrl: seller.sellerUrl,
  };
}

/** Collect label/value attribute pairs from all the detail boxes that carry them. */
function extractAttributes(boxes) {
  const out = [];
  const seen = new Set();
  if (!boxes) return out;
  for (const box of Object.values(boxes)) {
    const items = box && Array.isArray(box.items) ? box.items : [];
    for (const it of items) {
      if (!it || !it.label || it.definition === undefined || it.definition === null || it.definition === '') continue;
      const label = String(it.label).trim();
      const value = Array.isArray(it.definition) ? it.definition.join(', ') : String(it.definition).trim();
      if (!value) continue;
      // Location/condition have their own dedicated columns.
      if (/^(lokacija|stanje|location|condition)$/i.test(label)) continue;
      const key = label.toLowerCase();
      if (seen.has(`${key}\u0000${value}`)) continue;
      seen.add(`${key}\u0000${value}`);
      out.push({ label, value });
    }
  }
  return out;
}

/** Normalize a listing-detail pageData payload. */
export function normalizeDetail(pd) {
  const listing = pd?.listing || {};
  const boxes = pd?.boxes || {};
  const photosRaw = pd?.media?.photos || [];
  const photos = [];
  for (const p of photosRaw) {
    const u = p.previewUrl || p.fullUrl || p.url || null;
    if (u && !photos.includes(u)) photos.push(u);
  }
  const attributes = extractAttributes(boxes);
  const basicItems = boxes?.basicDetailsBox?.items || [];
  const locItem = basicItems.find((it) => /lokacija|location/i.test(it.fieldName || it.label || ''));
  const condItem = basicItems.find((it) => /condition/i.test(it.fieldName || ''));
  const location = locItem?.definition || null;
  let region = null;
  let city = null;
  if (location) {
    const parts = String(location).split(',').map((s) => s.trim());
    if (parts.length >= 3) {
      region = parts[0];
      city = parts[parts.length - 1];
    } else if (parts.length === 2) {
      region = parts[0];
      city = parts[1];
    } else {
      city = parts[0];
    }
  }
  const seller = ownerToSeller(listing.owner);
  const owner = listing.owner || {};
  const description = htmlToText(boxes?.detailDescriptionBox?.text || '');

  const priceNote = listing.isPriceOnRequest
    ? 'on_request'
    : listing.priceMin !== null && listing.priceMin !== undefined
      ? `range ${listing.priceMinFormatted || listing.priceMin}–${listing.priceMaxFormatted || listing.priceMax || ''}`.trim()
      : 'fixed';

  return {
    detailOk: true,
    description,
    attributes,
    photos,
    photoCount: photos.length,
    category: listing.category?.title || null,
    categoryId: listing.category?.id ?? null,
    price: listing.price ?? null,
    priceFormatted: listing.priceFormatted ?? null,
    priceMin: listing.priceMin ?? null,
    priceMax: listing.priceMax ?? null,
    priceNote,
    isPriceOnRequest: Boolean(listing.isPriceOnRequest),
    state: listing.state || null,
    location,
    region,
    city,
    condition: condItem?.definition || null,
    views: listing.viewCount ?? null,
    expiresAt: listing.expiresAt || null,
    createdAt: listing.createdAt || null,
    lat: listing.coordinates?.latitude ?? null,
    lng: listing.coordinates?.longitude ?? null,
    sellerName: seller.sellerName,
    sellerType: seller.sellerType,
    sellerUrl: seller.sellerUrl,
    sellerRating: seller.sellerRating,
    sellerReviews: seller.sellerReviews,
    sellerPhoneVerified: seller.sellerPhoneVerified,
    sellerRegion: owner.address?.region || null,
    sellerCountry: owner.address?.country || null,
  };
}

/** Sort normalized search listings the way Bolha's sort options do. */
export function sortListings(items, sort) {
  const arr = [...items];
  const ts = (x) => (x.createdAt ? new Date(x.createdAt).getTime() : 0);
  const price = (x) => (typeof x.price === 'number' && Number.isFinite(x.price) ? x.price : null);
  const byNewest = (a, b) => ts(b) - ts(a);
  if (sort === 'old') {
    arr.sort((a, b) => ts(a) - ts(b));
  } else if (sort === 'cheap' || sort === 'expensive') {
    const dir = sort === 'cheap' ? 1 : -1;
    arr.sort((a, b) => {
      const pa = price(a);
      const pb = price(b);
      if (pa === null && pb === null) return byNewest(a, b);
      if (pa === null) return 1; // price on request / hidden go last
      if (pb === null) return -1;
      return (pa - pb) * dir || byNewest(a, b);
    });
  } else {
    // 'new', 'relevance' and 'distance' (without a geo origin) use newest-first.
    arr.sort(byNewest);
  }
  return arr;
}

/** Export column order. */
export const EXPORT_COLUMNS = [
  { key: 'id', header: 'id', width: 11 },
  { key: 'title', header: 'title', width: 42 },
  { key: 'price_eur', header: 'price_eur', width: 11 },
  { key: 'price_raw', header: 'price_raw', width: 14 },
  { key: 'price_note', header: 'price_note', width: 11 },
  { key: 'condition', header: 'condition', width: 11 },
  { key: 'location', header: 'location', width: 28 },
  { key: 'region', header: 'region', width: 18 },
  { key: 'category', header: 'category', width: 22 },
  { key: 'description', header: 'description', width: 60 },
  { key: 'attributes', header: 'attributes', width: 45 },
  { key: 'seller_name', header: 'seller_name', width: 20 },
  { key: 'seller_type', header: 'seller_type', width: 11 },
  { key: 'seller_url', header: 'seller_url', width: 30 },
  { key: 'seller_rating', header: 'seller_rating', width: 12 },
  { key: 'seller_reviews', header: 'seller_reviews', width: 13 },
  { key: 'image_url', header: 'image_url', width: 46 },
  { key: 'photos', header: 'photos', width: 60 },
  { key: 'photo_count', header: 'photo_count', width: 11 },
  { key: 'listing_url', header: 'listing_url', width: 46 },
  { key: 'published_at', header: 'published_at', width: 22 },
  { key: 'expires_at', header: 'expires_at', width: 22 },
  { key: 'views', header: 'views', width: 9 },
  { key: 'lat', header: 'lat', width: 11 },
  { key: 'lng', header: 'lng', width: 11 },
  { key: 'promoted', header: 'promoted', width: 9 },
  { key: 'detail_ok', header: 'detail_ok', width: 9 },
  { key: 'search_query', header: 'search_query', width: 20 },
];

/** Build a flat export row from a normalized search listing + optional normalized detail. */
export function buildExportRow(listing, detail, searchQuery) {
  const d = detail || null;
  const attributes = d?.attributes?.length
    ? d.attributes.map((a) => `${a.label}: ${a.value}`).join('; ')
    : '';
  const photos = d?.photos?.length ? d.photos : listing.imageLarge ? [listing.imageLarge] : [];
  const imageUrl = photos[0] || listing.imageLarge || '';
  const description = d?.description || '';
  return {
    id: listing.id,
    title: listing.title,
    price_eur: d?.price ?? listing.price ?? null,
    price_raw: d?.priceFormatted ?? listing.priceFormatted ?? null,
    price_note: d?.priceNote ?? listing.priceNote ?? null,
    condition: d?.condition ?? listing.condition ?? null,
    location: d?.location ?? listing.location ?? null,
    region: d?.region ?? null,
    category: d?.category ?? null,
    description: description.length > 30000 ? description.slice(0, 30000) + '…' : description,
    attributes,
    seller_name: d?.sellerName ?? listing.sellerName ?? null,
    seller_type: d?.sellerType ?? listing.sellerType ?? null,
    seller_url: d?.sellerUrl ?? listing.sellerUrl ?? null,
    seller_rating: d?.sellerRating ?? null,
    seller_reviews: d?.sellerReviews ?? null,
    image_url: imageUrl,
    photos: photos.join(' | '),
    photo_count: photos.length,
    listing_url: listing.url,
    published_at: d?.createdAt ?? listing.createdAt ?? null,
    expires_at: d?.expiresAt ?? null,
    views: d?.views ?? null,
    lat: d?.lat ?? null,
    lng: d?.lng ?? null,
    promoted: listing.isPromoted ? 'yes' : 'no',
    detail_ok: d?.detailOk ? 'yes' : 'no',
    search_query: searchQuery || '',
  };
}
