# BolhaScraper

Fast product search over [bolha.com](https://www.bolha.com/) with one-click export of the **entire result set** — titles, prices, descriptions, attributes, sellers, all photo URLs, and embedded thumbnails — to **Excel (.xlsx)** or **CSV**, ready to hand to an AI to pick the best listings.

Not affiliated with bolha.com. For personal use.

## Features

- **Live search** — type a query, get bolha.com listing results in a card grid (photo, title, price, location, condition, date, seller).
- **In-app listing view** — click any card to read the full listing without leaving the app: description, photo gallery (all photos), attributes (year, mileage, brand…), seller info, location, views, published/expiry dates, and a clear **Open on bolha.com** link to the original post — so you only visit bolha.com when you actually want to contact the seller. Closes with Esc / Back / backdrop click; deep-linkable (`?q=…&listing=ID`).
- **Filters** — price min/max, **published date range** (last 24 h / 7 days / 30 days / 90 days), condition (`novo` / `rabljeno` / `pokvarjeno`), with images only, **category**, **location/region**, **search title only** (don't match description), and **online payment** ("Brez skrbi"). Prices, condition, category and location use Bolha's own search parameters; the date range scans Bolha's date-sorted pages and stops at the cutoff (Bolha's search has no native date parameter), then sorts/paginates the window locally and caches it. On narrow screens the filters collapse behind a **Filters** button showing the active count.
- **Sort** — relevance, newest first, oldest first, cheapest first, most expensive first.
- **Pagination** — browse page by page, or **Load all results** to pull every matching listing (Bolha's own API pages 25 at a time; we fetch them in parallel, dedupe, and cache).
- **Export everything** — one click exports *all* results of the current search:
  - **Excel (.xlsx)** — styled sheet, frozen header, autofilter, clickable links, an "Export info" sheet, and (optionally) the main product photo embedded next to each row.
  - **CSV** — UTF-8 with BOM, comma separated, image URLs included (formula-injection safe).
  - Progress panel with live counters (pages → details → photos → build), cancel button, and auto-download when ready.
- **Details per listing** — fetched from Bolha's listing-detail API: full description (HTML stripped), all photos (920×690 URLs), category, location/region, coordinates, attributes (year, mileage, brand…), seller name/type/rating/profile link, views, publish/expiry dates.
- **Fast & polite** — local SQLite cache for search pages (10 min) and listing details (24 h); parallel fetches with modest concurrency; dedupe of Bolha's duplicate search entries.

## Quick start

Requirements: Node.js ≥ 22.5 and a Chrome/Chromium install (used headlessly to pass Bolha's Radware bot check).

```bash
npm install
npm start
# open http://127.0.0.1:4780
```

Search something (e.g. `iphone`, `kolo`, `smuči`, `passat`), then **Export Excel** or **Export CSV**. For broad queries, use **Load all results** to inspect everything before exporting.

Optional smoke test (spawns its own server on a temp dir and verifies search, load-all, CSV and XLSX export):

```bash
npm run smoke
```

## How it works

`www.bolha.com` sits behind **Radware Bot Manager** (perfdrive), which challenges plain HTTP clients with a JS captcha. Instead of fighting TLS/JS fingerprints, the server launches a real headless Chrome via Playwright, loads `https://www.bolha.com/` once so it passes the check, and then calls the site's own JSON API **from inside that page context** (valid cookies + TLS fingerprint):

| Purpose | Endpoint |
| --- | --- |
| Search | `GET /papi/pages/search?keywords=…&page=…&sort=…&price[min]=…&price[max]=…&condition[new\|used\|defective]=1&adsWithImages=1&categoryId=…` |
| Listing details | `GET /papi/pages/listing-detail/<id>?categorySlug=…&titleSlug=…&trackView=false` |
| Category suggestions | `GET /papi/pages/search/aggregations?keywords=…` |
| Photos | public `https://www.bolha.com/image-w920x690/…` URLs (no bot check) |

The API requires `Authorization: Bearer <token>` (the token is a static value baked into Bolha's frontend bundle) plus `X-Web-Service-Api: client`. If the session expires or is challenged, the client reloads a fresh browser session and retries automatically. If the detail API fails, it falls back to fetching the listing HTML page and parsing its embedded state.

### Why Node instead of Rust?

The bottleneck is not CPU or our HTTP stack — it is Bolha's anti-bot check (needs a real browser session) and the remote API's latency (~150–250 ms per listing detail). A Rust rewrite would still have to drive Chrome to pass Radware, and would add a dependency on an immature browser-automation ecosystem with little gain. Instead, efficiency comes from:

- in-page `fetch` (no extra HTTP/TLS stack to fingerprint),
- parallel page + detail + image fetching with bounded concurrency,
- SQLite caching (search pages 10 min, details 24 h), so re-searches and re-exports are near-instant,
- batched frontend rendering (80 cards per batch, lazy images).

Measured on a cold cache: a search request ~0.3–0.5 s (cached: ~1–2 ms); loading all 73 pages of `iphone` (1,469 unique listings) ~6 s; CSV export with details for 1,469 listings ~42 s (warm: ~1.5 s); 59-listing XLSX with 59 embedded photos ~2 s once details are cached. Date-range searches need to scan newest-first pages up to the cutoff: `iphone` last 24 h ~1.5 s (12 pages), last 7 days ~2.1 s (22 pages), last 30 days ~4.2 s (48 pages) cold; cached window afterwards is instant.

## Export columns

`id`, `title`, `price_eur`, `price_raw`, `price_note` (`fixed` / `range min–max` / `on_request` / `hidden`), `condition`, `location`, `region`, `category`, `description`, `attributes` (`label: value; …`), `seller_name`, `seller_type` (`private` / `store`), `seller_url`, `seller_rating`, `seller_reviews`, `image_url` (main photo), `photos` (all photo URLs, separated by ` | `), `photo_count`, `listing_url`, `published_at`, `expires_at`, `views`, `lat`, `lng`, `promoted`, `detail_ok`, `search_query`, and in Excel an optional embedded `photo` column.

`detail_ok = no` means the detail request failed for that listing; only search-result fields are filled in. `price_raw` is the display price from Bolha (EUR); `price_eur` is numeric when parseable.

## API

- `GET /api/search?q=&page=&sort=&priceMin=&priceMax=&condition=new,used,defective&imagesOnly=1&dateRange=24h|7d|30d|90d&categoryId=&locationId=&titleOnly=1&onlinePayment=1` — one page of normalized listings + `total`, `totalPages`. `sort` is one of `relevance`, `new`, `old`, `cheap`, `expensive`, `distance`.
- `GET /api/listing/:id?url=<listingUrl>` — full details for one listing (description, all photo URLs, attributes, seller, views, dates, location), cached 24 h. `url` enables the API slug and the HTML fallback; only `https://www.bolha.com/...` URLs are accepted.
- `GET /api/aggregations?q=` — category and location choices (with counts) from Bolha, used to populate the Category/Location dropdowns.
- `POST /api/jobs/all` — body: filters (`q`, `sort`, `priceMin`, `priceMax`, `condition[]`, `imagesOnly`, `dateRange`, `categoryId`, `locationId`, `titleOnly`, `onlinePayment`) → background job that collects all matching listings; returns job object.
- `POST /api/jobs/export` — body: filters + `format` (`xlsx` | `csv`) + `embedImages` (default true) + optional `limit` → export job.
- `GET /api/jobs/:id` — progress (`phase`, `done`, `total`, `message`) and, when done, `downloadUrl`.
- `POST /api/jobs/:id/cancel` — cancel a running job.
- `GET /api/download/:id` — download the finished file (kept 30 minutes).
- `GET /api/health` — server and browser-session status.

## Configuration

| Env | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4780` | HTTP port |
| `HOST` | `127.0.0.1` | bind address |
| `CHROME_PATH` | auto-detected | Chrome/Chromium executable |
| `DATA_DIR` | `./data` | SQLite cache location |
| `CACHE_TTL_SECONDS` | `600` | search-page cache TTL |
| `DETAIL_TTL_SECONDS` | `86400` | detail cache TTL |
| `MAX_PAGES` | `3000` | safety cap on pages per query |
| `PAGE_CONCURRENCY` | `5` | parallel result-page fetches |
| `DETAIL_CONCURRENCY` | `8` | parallel detail fetches |

## UI & accessibility

CSS design tokens define the light and dark themes; all text meets WCAG 2.2 AA contrast (4.5:1 body, 3:1 large), controls are keyboard accessible with visible focus rings, the listing dialog traps focus and closes with Esc/Back, cards are a single tab stop, and the layout reflows down to 320 px without horizontal scrolling. Measured with the `design-qa` rendered audit across desktop, 320 px, mobile, dark mode and the open dialog: zero blockers or high findings (only deliberate 2-line title / seller ellipsis warnings on mobile, with the full text in the listing view).

## Notes & limitations

- Bolha's reported result count can exceed the number of unique listings (its search index repeats some ads across pages); duplicates are removed by listing id, so "loaded" may be lower than "reported".
- Listings disappear/change over time; cached details are reused for 24 h. Delete `data/cache.db` to force a fresh crawl (or lower `DETAIL_TTL_SECONDS`).
- Seller phone/email are not exposed by the public listing API; only what Bolha renders publicly is included (seller name, type, profile, rating).
- The headless Chrome session is shared and serialized for safety; keep queries reasonable. You are responsible for complying with bolha.com's terms and not hammering the site — the concurrency knobs exist for that.
- Image URLs point at bolha.com; embedded Excel thumbnails are a snapshot at export time.

## Project layout

```
src/bolha.js       Bolha client: Chrome session, /papi search & detail calls, retries, image fetch
src/normalize.js   Search + detail normalization, export row builder & column list
src/store.js       SQLite cache (node:sqlite)
src/exporter.js    CSV & XLSX builders (exceljs, embedded photos, hyperlinks)
src/jobs.js        In-memory job registry with progress, cancel, file expiry
src/server.js      Express API + job runners + static hosting
public/            Vanilla JS/CSS frontend (no build step)
scripts/smoke.mjs  End-to-end smoke test (spawns its own server)
```

## License

Copyright (c) 2026 tadeycek. BolhaScraper is available under the [MIT License](LICENSE).
This license covers the software, not third-party listings, descriptions, or photos.
