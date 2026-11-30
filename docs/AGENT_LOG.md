# Agent Log

## 2026-11-30 — Consolidate Agent Documentation

- **Agent:** Gemini 4 Hydrogen (High) (`chore/unify-agent-docs`)
- **Summary of changes:**
  - Created `AGENTS.md` as the single source of truth for DBA Gold architecture, commands, bindings, routes, and conventions, fact-checked against `package.json`, `wrangler.jsonc`, `.github/workflows/checks.yml`, `src/`, `public/`, and `tests/`.
  - Replaced `CLAUDE.md` with an `@AGENTS.md` pointer.
  - Created `docs/AGENT_LOG.md` with this initial project state entry.
- **Current project state & gotchas:**
  - Worker entrypoint is `src/index.ts` (modular `src/` layout: `smart.ts`, `retail.ts`, `websearch.ts`, `analyze.ts`, `extract.ts`, `dba.ts`, `watch.ts`, `itemwatch.ts`, `shared.ts`, `adapters/`).
  - Bindings in `wrangler.jsonc`: `ASSETS` (`./public`, `run_worker_first: true`), `DBA_GOLD_DATA` (KV), `BROWSER` (Browser Rendering), and hourly cron `0 * * * *`.
  - Known pre-existing test drift: `tests/extract.test.mjs` line 37 (`selection rejects invented IDs and malformed output`) fails on `validateSelection('```json\n[]\n```', ['12'])` because `src/extract.ts` was updated in `245ace6` to extract `[...]` out of fenced responses. Also `npm run type-check` requires `npm ci` / `node_modules` installed, and CI targets Node 24.
- **Next steps:**
  - Review and merge `chore/unify-agent-docs` into `main` when ready.
  - Consider updating `tests/extract.test.mjs:37` in a separate fix so CI passes.
