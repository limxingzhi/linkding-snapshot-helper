# Migrate Express server to Bun.serve

Written 2026-12-22 01:20 +08.

**Completed 2026-12-22.** Merged on branch `dev` as commit `21a5977` ("replace express with bun native server"). `bun test` (115 pass) and `bun run typecheck` are green. See "Decision" below for the one open point that was resolved.

Everything below was true when written but may have moved on. Re-check branch, tests, and file state before acting.

## Goal

Replace Express in `server.ts` with Bun's native `Bun.serve`/fetch handler, remove the Express/Helmet/Supertest dependencies, and rewrite the HTTP tests to call the handler directly. Keep every existing behavior and test assertion intact — this is a drop-in transport swap, not a feature change.

## Current state

- Branch `main`, working tree clean.
- `server.ts` is the only Express user. `sync.ts`, `sanitize.ts`, `logger.ts`, `types.ts` are framework-free and stay as-is.
- `bun test` currently green; `createApp` is exported from `server.ts` and tested via Supertest in `__tests__/server.test.ts` (~930 lines).

## What must change

### `server.ts`

- `createApp({ snapshotDir, syncFn, tag, logger, archiveBookmark })` currently returns an Express app (`server.ts:270`). New signature should return a Bun fetch handler `(req: Request) => Promise<Response>` (or an object with `.fetch`), so `main()` can wrap it in `Bun.serve({ fetch, port, hostname: "0.0.0.0" })` and tests can call `await handler(new Request(...))`.
- `main()` (`server.ts:522`): swap `app.listen(port, "0.0.0.0", cb)` for `Bun.serve(...)`, and `server.close(cb)` for `server.stop()`. Keep SIGTERM/SIGINT handlers.
- Express constructs to reimplement by hand:
  - `helmet({ contentSecurityPolicy: false })` (`server.ts:304`): set the standard Helmet security headers manually on every response (X-Content-Type-Options, X-Frame-Options, Strict-Transport-Security, Referrer-Policy, X-DNS-Prefetch-Control, X-Download-Options, X-Permitted-Cross-Domain-Policies, Origin-Agent-Cluster, Cross-Origin-*). **Keep CSP disabled** — snapshots load external resources.
  - `express.urlencoded({ extended: false })` (`server.ts:305`): parse `application/x-www-form-urlencoded` POST bodies (`file=...`) via `new URLSearchParams(await req.text())`. `extended: false` means simple `key=value` pairs only.
  - `express.static` + extension gate (`server.ts:326-333`): serve only `*.html` from `snapshotDir`, never `meta.json`; add `Cache-Control: public, max-age=<snapshotCacheSeconds>`. Return 404 for missing files.
  - `trust proxy: true` + `req.ip` (`server.ts:303`, used in `trustCheck` and the logging middleware): derive the client IP from the `X-Forwarded-For` header (the app is always behind a proxy). See "Open question" below.
  - `req.isTrusted` augmentation (`server.ts:310-313`, declared in `types.ts:153-159`): compute `isTrusted = isAdminIp(ip)` once per request and thread it into route handlers instead of mutating the request.
  - Logging middleware (`server.ts:315-322`): log `${ip} - ${method} ${url}` via `logger.info`, and `logger.toExternal(...)` only when `!isAdminIp(ip)`.
  - Redirects: Express `res.redirect(x)` is a 302 with `Location`. In Bun return `new Response(null, { status: 302, headers: { Location: x } })`.
  - `res.type("html")`, `res.type("application/zip")`, `res.attachment(name)`: set `Content-Type` and `Content-Disposition: attachment; filename="..."` headers manually.
  - `res.status(n).json(obj)` / `.type("text/plain").send(s)`: build `Response` with the right status, `Content-Type`, and body.
  - Central error handler (`server.ts:466-469`): wrap the handler body in try/catch and return `500 { error: { message: "Internal server error" } }`.

Routes to preserve exactly (`server.ts:335-462`):

| Method/Path | Behavior |
|---|---|
| `GET /` | renderIndex (trust-aware) |
| `GET /*.html` | static snapshot, gated + cached |
| `GET /download.zip` | buildZip, in-memory zipCache keyed by mtime hash, invalidated on sync/delete |
| `GET /sync` | trust-gated, `syncing` mutex (concurrent → redirect), redirect on success/failure |
| `POST /delete` | trust-gated, zod `FileSchema`, unlink + meta.json cleanup |
| `GET /delete-out-of-sync` | trust-gated, remove files with no meta entry |
| `POST /archive` | trust-gated, call `archiveBookmark`, flip `unread:false`, redirect to `/sync` |
| `BASE_PATH` prefix | all routes under `basePath`; bare `basePath` redirects to `basePath/`; unprefixed → 404 |

Everything above `createApp` in `server.ts` (helpers like `esc`, `jsStr`, `renderIndex`, `buildZip`, `makeIsAdminIp`, `makeApiGet`, etc.) is framework-free and stays.

### `types.ts`

- Remove the Express augmentation block (`types.ts:151-159`). `isTrusted` is no longer a request field.

### `package.json`

Remove deps: `express`, `helmet`. Remove devDeps: `@types/express`, `@types/supertest`, `supertest`. Keep `archiver` (buildZip), `zod`, `dotenv`, `types`.

### `__tests__/server.test.ts`

Full rewrite from Supertest to direct handler calls. The test intent is already fully specified by the existing assertions — port them 1:1:

- `request(app).get(path).set(h, v)` → `await handler(new Request("http://localhost" + path, { headers: { [h]: v } }))`
- `.post(path).send("file=...")` → `new Request(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "file=..." })`
- Status/headers/text assertions map directly to `res.status`, `res.headers.get(...)`, `await res.text()`.
- The `.buffer(true).parse(...)` ZIP tests should read `await res.arrayBuffer()` / `Buffer.from(await res.arrayBuffer())`.
- "concurrent sync" test (`server.test.ts:573`) must still pass — keep the `syncing` flag in the handler closure.

## Decision (resolved)

**Client IP source.** The handler reads `x-forwarded-for` and takes the leftmost value (like Express with `trust proxy`). No `server.requestIP` fallback was added: the app is always behind a proxy, so `X-Forwarded-For` is always present, and the existing tests only exercise the header. `makeIsAdminIp` was left untouched; only the extraction point changed (new `clientIp()` helper in `server.ts`).

## Suggested skills

- `expressjs-development` (`.agents/skills/expressjs-development/SKILL.md`) — the migration maps from these patterns; load it if you need the exact semantics of `helmet`, `urlencoded`, `static`, `res.redirect`, `req.ip`/`trust proxy` being replaced.
- No Bun-specific skill ships here; use Bun docs for `Bun.serve`, `server.fetch`, `server.requestIP`, `server.stop`.

## Verification

`bun test` then `bun run typecheck`. All existing assertions (including security headers, cache-control, BASE_PATH routing, XSS escaping, zip cache invalidation) must stay green.

## Notes

- Keep `renderIndex`'s inline HTML/CSS/JS byte-identical; tests assert on escaped substrings like `confirmOrSkip('Archive What\&#39;s new?', event)`.
- The ZIP is built in-memory with `archiver` and a `PassThrough` — no Express dependency there; leave it.
- `parseSnapshotFilename`, `sync`, `clean` are imported from `./sync`; don't touch that module.
