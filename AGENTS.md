# DBA Gold

AI-powered deal finder and watchlist for [DBA.dk](https://www.dba.dk) (Denmark's largest second-hand marketplace), plus general retail/web price monitoring. Runs as a single Cloudflare Worker (`src/index.ts`) serving static frontend pages alongside a JSON/SSE API and an hourly cron trigger.

## Stack & Bindings

Configured in `wrangler.jsonc` (`compatibility_date: "2026-08-05"`, `nodejs_compat`) and `package.json`:

- **Cloudflare Worker** (`src/index.ts`) — HTTP router, HTML transforms, SSE streaming, and hourly `scheduled` handler (`0 * * * *`).
- **Static Assets** (`ASSETS` binding, `./public`, `run_worker_first: true`) — Worker runs first so `/`, `/index.html`, `/smart.html`, and `/manual.html` are intercepted before static serving.
- **Workers KV** (`DBA_GOLD_DATA`) — stores `history`, `recurring`, `watch:profiles`, `watch:state:<id>`, `itemwatch:items`, and `itemwatch:state:<id>`.
- **Browser Rendering** (`BROWSER` binding) — used via `quickAction("markdown", ...)` in `src/websearch.ts` for Smart Search retail price checks (`src/retail.ts`) and Web Watch (`src/adapters/webwatch.ts`). Note: `Env` in `src/shared.ts` does not declare `BROWSER` directly; callers extend it with `{ BROWSER?: BrowserBinding }`.
- **Anthropic SDK** (`@anthropic-ai/sdk`) — the only runtime dependency.
- **Frontend** (`public/`) — vanilla HTML/CSS/JS (`marked@14` via CDN on `smart.html` and `index.html`).

## Commands

- `npm run dev` — local dev (`wrangler dev`). Requires `.dev.vars` with `ANTHROPIC_API_KEY`.
- `npm run type-check` — `tsc --noEmit` (covers `src/**/*.ts`). Run before deploying.
- `npm run deploy` — `wrangler deploy`.
- `node tests/extract.test.mjs` — runs the Node test suite using `node:module` `stripTypeScriptTypes`. CI (`.github/workflows/checks.yml`) runs `npm ci`, `npm run type-check`, and `node tests/extract.test.mjs` on Node 24.

## Project Layout

- `src/index.ts` — request router, `/`/`/smart.html` and `/manual.html` HTML transforms, `scheduled` cron entrypoint.
- `src/shared.ts` — `Env`, shared types, constants, KV helpers, prompt constants, input normalizers.
- `src/dba.ts` — DBA search pagination (`fetchAllListings`), JSON-LD parsing (`extractListings`, `extractTotal`), prompt formatting.
- `src/smart.ts` — `POST /api/smart-analyze` (SSE): plans 3–6 DBA searches, merges/dedupes listings, invokes retail price checks, streams verdict.
- `src/retail.ts` & `src/websearch.ts` — retail price verification via Google/Bing markdown rendering (`BROWSER`).
- `src/analyze.ts` — `POST /api/analyze` (SSE), `POST /api/export`, and `doRecurring`.
- `src/extract.ts` — `POST /api/extract` for paginated collection and detail-page `Product` JSON-LD extraction.
- `src/watch.ts` — `/api/watchlists` API and `doWatchProfiles` (DBA Monitor).
- `src/itemwatch.ts` — `/api/itemwatch` API and `doItemWatches` (Watch & Web Watch).
- `src/adapters/` — `types.ts`, `maxgaming.ts`, `webwatch.ts`.
- `public/` — `smart.html` (served at `/`, `/index.html`, `/smart.html`), `index.html` (served at `/manual.html`), `watchlist.html` + `watchlist.js`, `itemwatch.html` + `itemwatch.js`, `webwatch.html` + `webwatch.js`, `nav.css`, `watchlist.css`.
- `tests/extract.test.mjs` — tests for DBA parsing, extraction, validation, and redirect handling.
- `docs/MOTORCYCLE_WATCHLIST_PLAN.md` — phased watchlist design notes.

## Architecture Notes

### Listing data comes from server-side scraping, not `web_fetch`
`web_fetch` only ever sees **page 1** of a DBA search, cannot paginate, and does not execute JavaScript. Multi-category searches looked artificially narrowed when relying on page-1 sampling.

Instead, `fetchAllListings` (`src/dba.ts`) fetches `&page=1..N` in parallel batches of `FETCH_CONCURRENCY` (`6`), capped at `MAX_PAGES` (`40`), and parses the **schema.org JSON-LD** (`CollectionPage` → `ItemList`) embedded in each page's HTML (`extractListings`). Listings are deduped by ID and passed to Claude as a compact `ID<TAB>PRICE_DKK<TAB>TITLE` block. If a URL yields zero listings (e.g., a single item page), `src/analyze.ts` falls back to `web_fetch` + `web_search`.

### Detail extraction & Workers limits
`src/extract.ts` fetches individual item pages (`DBA_ITEM_BASE + id`) for `Product` JSON-LD in batches of 5 concurrent requests (staying within Workers' 6-connection limit) and handles up to 3 manual redirects restricted to `https://dba.dk` / `https://www.dba.dk`. Source facts must never be synthesized by the model.

### Models & Haiku tool-calling constraint
`ALLOWED_MODELS` in `src/shared.ts`:
- `claude-haiku-4-5-20251001` (`DEFAULT_MODEL`)
- `claude-sonnet-4-6`
- `claude-opus-4-8` (stripped from the `/manual.html` `<select>` by `serveManualPage` in `src/index.ts`)

**Haiku does not support programmatic tool calling**, so the `web_fetch_20260209` and `web_search_20260209` server tools on the fallback path in `src/analyze.ts` must keep `allowed_callers: ["direct"]` or Haiku returns HTTP 400.

### Auth & Secrets
- **Cloudflare Access (Zero Trust):** There is no application-level login. The Worker assumes requests reaching it are already authenticated upstream. Logout links to `/cdn-cgi/access/logout`.
- **Secrets:** Only `ANTHROPIC_API_KEY` (deployed via `wrangler secret put ANTHROPIC_API_KEY`, or `.dev.vars` locally).

## Features & API Routes

- **DBA Smart** (`/`, `/smart.html`, `POST /api/smart-analyze`) — natural-language search planner + multi-query DBA scrape + `BROWSER` retail price research; saves runs to `/api/history` with `[Smart Search] ` prefix.
- **DBA Manual & Extract** (`/manual.html`, `POST /api/analyze`, `POST /api/export`, `POST /api/extract`) — full-search SSE analysis, raw export, or two-step (`action: "page"` / `"details"`) criteria-filtered JSON extraction.
- **History & Recurring** (`/api/history`, `/api/recurring`) — keeps the last 50 (`HISTORY_MAX`) full results with `.md` export; recurring searches run on the hourly cron (`daily`/`weekly`).
- **DBA Monitor / Watchlists** (`/watchlist.html`, `/api/watchlists`) — persistent KV baselines tracking `new`, `returned`, `price_drop`, `price_increase`, `unchanged`, and `removed` (retained 30 days) listings, manual candidate statuses, and AI summaries (capped at `WATCH_AI_MAX_LISTINGS = 250`). Failed scans retry on the next hourly cron tick.
- **Watch & Web Watch** (`/itemwatch.html`, `/webwatch.html`, `/api/itemwatch`) — `maxgaming` and `webwatch` adapters with 90-day price history (`ITEM_WATCH_HISTORY_MS`) and deal detection (`on_page_discount`, `historic_low`, `near_historic_low`).

## Conventions

- In `public/index.html`, inline `onclick` handlers can only reach **`function` declarations** (global scope), not top-level `const`/`let`. Declare handler-referenced helpers with `function` (newer pages use `addEventListener` in separate `.js` files).
- Keep the Worker modular and dependency-light (avoid unnecessary runtime dependencies).
- Workers KV provides no transactional locking; scheduled and manual watch mutations assume single-user concurrency.
- Never invent or extrapolate listing facts (mileage, year, condition, specs) that are not present in the scraped title or `Product` JSON-LD.
