# AGENTS.md

Express 5 server that syncs SingleFile snapshots from Linkding bookmarks and serves them as static HTML.

## Commands

- `bun start` — runs `server.ts` directly (Bun executes TypeScript, no build step)
- `bun test` — Bun's test runner
- `bun run typecheck` — `tsc --noEmit`
- ESM (`"type": "module"`). No compiled output; Bun runs the sources.

## Architecture

```
server.ts    → Express app + CLI entry point. Exports `createApp` for testing.
sync.ts      → `sync()` and `clean()` — exports both for testing.
sanitize.ts  → `sanitize(title)` → safe filename
logger.ts    → `createLogger(logDir)` → rotating file logger
types.ts     → Shared TypeScript types (Logger, ApiGet, LinkdingBookmark, etc.)
```

**Control flow**: `main()` reads env, creates logger + `apiGet`/`downloadFile` via `fetch` (writes downloads with `Bun.write`), runs `sync()` then `clean()` on start, then `createApp()` starts Express.

**DI for testing**: `createApp({ snapshotDir, syncFn, tag, logger })` and `sync({ base, snapshotDir, apiGet, downloadFile, tag, log })` — inject mocks instead of mocking network modules.

## Key patterns

- **Static files gated by extension**: middleware only serves `.html`; `meta.json` lives in the same dir but is never exposed. Snapshot responses send `Cache-Control: public, max-age=...`, configured by `SNAPSHOT_CACHE_SECONDS` (default 4 hours).
- **Sync skips first**: bookmarks whose `{title}-{id}.html` already exists are skipped before any asset API call, unless meta.json tracks the bookmark under a different filename (a rename leftover). Politeness `delay` throttles real downloads only, not skips.
- **Filename convention**: `{sanitizedTitle}-{bookmarkId}.html`. `clean()` regexes out the ID to detect orphans.
- **meta.json**: written on every sync — full overwrite from current sync log, no incremental merge. Git-ignored. Fields: `id`, `tags`, `url`, `articleUrl`, `unread`, `assetId` (asset id of the downloaded snapshot, carried forward on skip).
- **Renames**: a bookmark whose title changed is downloaded under the new filename; the file under the old title stays on disk but drops out of meta.json, so it stops updating like an archived snapshot and `clean()` keeps it while the bookmark id is active.
- **Linkding API**: `Authorization: Token {token}`. Paginated via `next` links (`?q=%23{tag}&limit=100`).
- **Helmet** with CSP disabled (snapshots load external resources).
- **ZIP cache**: in-memory, keyed on filename+mtime hash. Invalidated after sync or delete.
- **30s timeout** on API requests; **120s timeout** on snapshot downloads (`AbortSignal.timeout`).
- **Transient error retry**: `sync()` retries apiGet/download calls on `ECONNRESET`/`ETIMEDOUT`/`EPIPE`/`ECONNREFUSED`/`ECONNABORTED`/timeouts/abort errors/`socket hang up` with exponential backoff (`retries`=2, `retryDelay`=1000ms base, both injectable via `SyncOptions`).

## Testing

- **Bun test** with `bun:test`. Supertest for HTTP.
- Inject fake `apiGet`/`downloadFile`/`syncFn`. Use `{ info:()=>{}, warn:()=>{}, error:()=>{}, toExternal:()=>{} }` for silent logging.
- Per-test temp dirs under `__tests__/__fixtures__/` (e.g. `sync_tmp`, `snapshots`, `zip_tmp`), cleaned up in `afterEach`/`afterAll`.

## Gotchas

- **Express 5** handles async rejections automatically — error middleware gets `(err, req, res, next)` but doesn't need `next(err)`.
- **Sync mutex**: boolean `syncing` flag; concurrent `/sync` redirects to `/`.
- **`unread` defaults to `true`** when absent from the API response.
- **`clean()` also updates `unread`** on surviving entries by re-fetching bookmark data.
- **Delete** only works for files **without** a meta entry (unlinked snapshots). Blocks `/` and `..`.
- **Archive**: for trusted clients the read-dot renders as an archive button (hover shows "A"); `POST /archive` calls linkding's `POST /api/bookmarks/{id}/archive/` via injected `archiveBookmark`, flips `unread` to `false` in meta.json, and redirects to `/sync` so the page refreshes with post-archive state. Archived bookmarks leave the sync query, so their snapshot stops updating, but `clean()` also reads `/api/bookmarks/archived/` and keeps the file on disk.
- **`sanitize()`** strips `<>:"/\|?*`, collapses whitespace, trims dots/spaces, truncates to 200, defaults to `"untitled"`.
- CSP is **intentionally disabled** — don't re-enable it.
