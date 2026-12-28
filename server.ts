import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { ZipArchive } from "archiver";
import { sync, parseSnapshotFilename } from "./sync";
import { createLogger } from "./logger";
import type { SyncFn, ZipCache, ApiGet, DownloadFile, MetaRecord, ArchiveBookmark, CreateAppOptions } from "./types";
import { z } from "zod";

const REPO_URL = "https://github.com/limxingzhi/linkding-snapshot-helper";

const Colors = {
  bg: "#272822",
  bgLight: "#3e3d32",
  bgLighter: "#49483e",
  fg: "#f8f8f2",
  comment: "#75715e",
  yellow: "#e6db74",
  orange: "#fd971f",
  green: "#a6e22e",
  magenta: "#ae81ff",
  blue: "#66d9ef",
} as const;

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Escape for a JS string literal embedded in an HTML attribute. The HTML
// tokenizer decodes character references (e.g. &#39;) before the JS engine
// runs, so esc() alone cannot protect single-quoted JS strings. Escape
// backslashes, quotes, and line breaks so they survive into the JS source
// intact.
function jsStr(s: string): string {
  return esc(s.replace(/\\/g, "\\\\").replace(/'/g, "\\'").replace(/\r/g, "\\r").replace(/\n/g, "\\n"));
}

function safeIp(ip: string | undefined): string {
  return String(ip ?? "").replace(/[^a-fA-F0-9:.]/g, "");
}

function dateStamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function zipFilename(d: Date = new Date()): string {
  return `snapshots - ${dateStamp(d)}.zip`;
}

function ipToV4Int(ip: string): number | null {
  const match = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  const v4 = match ? match[1] : (ip.includes(":") ? null : ip);
  if (!v4) return null;
  const octets = v4.split(".").map(Number);
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) return null;
  return ((octets[0] << 24) | (octets[1] << 16) | (octets[2] << 8) | octets[3]) >>> 0;
}

function parseCidr(cidr: string): { ip: number; mask: number } | null {
  const [ipPart, prefixPart] = cidr.trim().split("/");
  const prefix = prefixPart === undefined ? 32 : Number(prefixPart);
  if (Number.isNaN(prefix) || prefix < 0 || prefix > 32) return null;
  const ip = ipToV4Int(ipPart);
  if (ip === null) return null;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return { ip: ip & mask, mask };
}

function isLocalhostIp(ip: string | undefined): boolean {
  return ip === "::1" || ip === "::ffff:127.0.0.1" || ip === "127.0.0.1";
}

function makeIsAdminIp(adminSubnet: string): (ip: string | undefined) => boolean {
  const trimmed = adminSubnet.trim();
  if (trimmed === "") return () => true; // default: allow all subnets
  const ranges = trimmed.split(",").map(parseCidr).filter((r): r is { ip: number; mask: number } => r !== null);
  return (ip: string | undefined): boolean => {
    if (!ip) return false;
    if (isLocalhostIp(ip)) return true;
    const int = ipToV4Int(ip);
    if (int === null || ranges.length === 0) return false;
    return ranges.some((r) => (int & r.mask) === r.ip);
  };
}

function extractDomain(url: string): string {
  try {
    const hostname = new URL(url).hostname;
    return hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function normalizeBasePath(raw: string | undefined): string {
  const trimmed = (raw || "").trim().replace(/\/+$/, "");
  return trimmed === "" ? "" : trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

// Snapshot pages change rarely, so cache them client-side for four hours unless
// SNAPSHOT_CACHE_SECONDS (in seconds) overrides the max-age.
const DEFAULT_SNAPSHOT_CACHE_SECONDS = 4 * 60 * 60;

function readSnapshotCacheSeconds(raw: string | undefined): number {
  // Ignore missing, non-numeric, or negative values so a typo cannot produce
  // an invalid Cache-Control header.
  const trimmed = (raw ?? "").trim();
  const value = Number(trimmed);
  return trimmed !== "" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_SNAPSHOT_CACHE_SECONDS;
}

const FileSchema = z.string().min(1).refine((v) => !v.includes("/") && !v.includes(".."), { message: "Invalid filename" });

function renderIndex(snapshotDir: string, filterTag: string, isTrusted: boolean, basePath: string, linkdingDisplayUrl: string, version: string): string {
  const htmlFiles = fs.readdirSync(snapshotDir).filter((f) => f.endsWith(".html")).sort();
  const metaPath = path.join(snapshotDir, "meta.json");
  const meta: MetaRecord = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};
  const overridesPath = path.join(snapshotDir, "overrides.json");
  let overrides: Record<string, string> = {};
  if (fs.existsSync(overridesPath)) {
    try {
      overrides = JSON.parse(fs.readFileSync(overridesPath, "utf8"));
    } catch {
      overrides = {};
    }
  }
  const rows = htmlFiles.map((f) => {
    const name = parseSnapshotFilename(f)?.title ?? f;
    const bm = meta[f];
    const bmLink = bm
      ? `<a href="${esc(linkdingDisplayUrl ? `${linkdingDisplayUrl}/bookmarks?details=${bm.id}` : bm.url)}" target="_blank" style="color:${Colors.green}">#${bm.id}</a>`
      : "";
    const tags = bm && bm.tags && bm.tags.length
      ? bm.tags.filter((t) => t !== filterTag).map((t) => `<span style="display:inline-block;font-family:'Fira Code',monospace;font-size:11px;padding:2px 8px;border-radius:3px;margin-right:4px;background:${Colors.bgLighter};color:${Colors.yellow}">${esc(t)}</span>`).join("")
      : "";
    const isUnread = bm ? bm.unread !== false : true;
    const displayUrl = (bm && overrides[String(bm.id)]) || (bm && bm.articleUrl) || "";
    const bmDetailsUrl = bm ? (linkdingDisplayUrl ? `${linkdingDisplayUrl}/bookmarks?details=${bm.id}` : bm.url || "") : "";
    const domainCell = displayUrl
      ? `<a href="${esc(displayUrl)}" target="_blank" style="color:#8a8a7a;font-size:12px">${esc(extractDomain(displayUrl))}</a>`
      : "";
    const readClass = isUnread ? "" : " is-read";
    const firstCell = bm
      ? isTrusted
        ? `<form method="POST" action="${esc(basePath)}/archive" style="display:inline"><input type="hidden" name="file" value="${esc(f)}"><button type="submit" class="archive-dot" title="Archive snapshot&#10;Hold Alt/Option to skip confirmation" aria-label="Archive ${esc(name)}" onclick="if(!confirmOrSkip('Archive ${jsStr(name)}?', event))return false;window.open('${jsStr(bmDetailsUrl)}','_blank');return true;"></button></form>`
        : `<span class="read-dot" style="display:inline-block;width:8px;height:8px;border-radius:50%;"></span>`
      : isTrusted
        ? `<form method="POST" action="${esc(basePath)}/delete" style="display:inline"><input type="hidden" name="file" value="${esc(f)}"><button type="submit" class="del-btn" title="Delete snapshot&#10;Hold Alt/Option to skip confirmation" onclick="return confirmOrSkip('Delete ${jsStr(name)} — ${jsStr(f)}?', event)" style="background:none;border:none;color:${Colors.comment};cursor:pointer;font-size:14px;padding:2px 4px;line-height:1;">&times;</button></form>`
        : "";
    return `<tr class="${readClass}" style="border-bottom:1px solid ${Colors.bgLight}"><td style="padding:6px 8px;text-align:center;width:32px">${firstCell}</td><td style="padding:6px 12px;font-family:'Fira Code',monospace;font-size:13px">${bmLink}</td><td style="padding:6px 16px 6px 12px"><a href="${esc(f)}" target="_blank" style="color:${Colors.orange}">${esc(name)}</a></td><td style="padding:6px 16px 6px 12px">${domainCell}</td><td style="padding:6px 16px 6px 12px">${tags}</td></tr>`;
  }).join("\n");
  const outOfSync = htmlFiles.filter((f) => !meta[f]);
  const outOfSyncLabel = `${outOfSync.length} out-of-sync snapshot${outOfSync.length === 1 ? "" : "s"}`;
  const outOfSyncDisabled = outOfSync.length === 0;
  const outOfSyncButton = isTrusted
    ? `<form method="GET" action="${esc(basePath)}/delete-out-of-sync" style="display:inline"><button type="submit" class="btn" title="${outOfSyncDisabled ? "No out-of-sync snapshots" : `Delete ${outOfSyncLabel}&#10;Hold Alt/Option to skip confirmation`}" style="background:${outOfSyncDisabled ? Colors.bgLighter : Colors.orange};color:${outOfSyncDisabled ? Colors.comment : Colors.bg}"${outOfSyncDisabled ? " disabled" : ""} onclick="${outOfSyncDisabled ? "return false" : `return confirmOrSkip('Delete ${outOfSyncLabel}?', event)`}">Delete ${outOfSync.length}</button></form>`
    : "";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Snapshots</title>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link href="https://fonts.googleapis.com/css2?family=Fira+Code:wght@400;500;600&family=Inter:wght@400;500;600;700&display=swap" rel="stylesheet">
  <style>
    * { box-sizing:border-box;margin:0;padding:0; }
    body { background:${Colors.bg};color:${Colors.fg};font-family:'Inter',sans-serif;min-height:100vh; }
    a { text-decoration:none; }
    a:hover { text-decoration:underline; }
    .btn { display:inline-block;padding:6px 14px;border-radius:4px;font-size:13px;font-family:'Inter',sans-serif;cursor:pointer;border:none;transition:opacity .15s; }
    .btn:hover { opacity:0.85;text-decoration:none; }
    .btn:disabled { cursor:not-allowed;opacity:1; }
    .btn:disabled:hover { opacity:1; }
    table { width:100%;border-collapse:collapse; }
    thead th { padding:8px 12px;text-align:left;font-size:11px;text-transform:uppercase;letter-spacing:1px;color:${Colors.comment};border-bottom:2px solid ${Colors.comment};font-weight:500; }
    tbody tr:hover { background:${Colors.bgLight}; }
    .read-dot { background:${Colors.bgLighter}; }
    tr.is-read .read-dot { background:${Colors.green}; }
    tr.is-read td:nth-child(2) a { color:${Colors.comment}; }
    .archive-dot { position:relative;display:inline-block;width:18px;height:18px;border:none;padding:0;background:none;border-radius:50%;cursor:pointer;vertical-align:middle; }
    .archive-dot::before { content:"";position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:8px;height:8px;border-radius:50%;background:${Colors.bgLighter}; }
    tr.is-read .archive-dot::before { background:${Colors.green}; }
    .archive-dot::after { content:"A";display:none;position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);font-family:'Fira Code',monospace;font-size:12px;font-weight:600;color:${Colors.orange};line-height:1; }
    .archive-dot:hover::before { display:none; }
    .archive-dot:hover::after { display:block; }
  </style>
</head>
<body>
  <div style="max-width:960px;margin:0 auto;padding:32px 24px">
    <div style="display:flex;align-items:center;gap:12px;margin-bottom:24px;flex-wrap:wrap">
      <h1 style="font-size:22px;font-weight:700;color:${Colors.fg}">Snapshots</h1>
      <span style="color:${Colors.comment};font-size:13px">${htmlFiles.length}</span>
      <div style="flex:1;min-width:8px"></div>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <a href="${esc(basePath)}/download.zip" id="download-zip" class="btn" style="background:${Colors.green};color:${Colors.bg}">Download ZIP</a>
        ${isTrusted ? `<a href="${esc(basePath)}/sync" class="btn" style="background:${Colors.magenta};color:${Colors.bg}">Sync</a>` : ""}
      </div>
    </div>
    <div style="overflow-x:auto">
      <table id="snapshots">
        <thead><tr>
          <th style="width:32px"></th><th class="sort" onclick="sortTable(1)">ID</th><th class="sort" onclick="sortTable(2)" style="min-width:300px;width:40%">Title</th><th>Domain</th><th>Tags</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  </div>
  <footer style="max-width:960px;margin:0 auto;padding:0 24px 32px;font-family:'Fira Code',monospace;font-size:12px;color:${Colors.comment};display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap">
    <div>
      <a href="${REPO_URL}" target="_blank" style="color:${Colors.fg}">GitHub</a>
      <span style="margin:0 8px">|</span>
      <span style="color:${Colors.fg}">version: ${esc(version)}</span>
    </div>
    ${outOfSyncButton}
  </footer>
  <script>
    // Alt/Option skips the confirmation prompt for any destructive action.
    function confirmOrSkip(message, event) {
      return !!(event && event.altKey) || confirm(message);
    }
    let sortedOrderStateIsAsc = true;
    let currentCol = 1;
    function sortTable(col) {
      if (currentCol !== col) { sortedOrderStateIsAsc = false; }
      sortedOrderStateIsAsc = !sortedOrderStateIsAsc;
      currentCol = col;
      const t = document.getElementById("snapshots"),
        rows = Array.from(t.querySelectorAll("tbody tr"));
      rows.sort((a, b) => {
        let x = a.cells[col].textContent.trim(), y = b.cells[col].textContent.trim();
        const sortOrder = isNaN(x - y) ? x.localeCompare(y) : x - y;
        return sortedOrderStateIsAsc ? sortOrder : -1 * sortOrder;
      });
      rows.forEach(r => t.querySelector("tbody").appendChild(r));
    }
    sortTable(1);
    (function () {
      var pad = function (n) { return String(n).padStart(2, "0"); };
      var d = new Date();
      var name = "snapshots - " + d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + ".zip";
      var link = document.getElementById("download-zip");
      if (link) { link.setAttribute("download", name); }
    })();
  </script>
</body>
</html>`;
}

function buildZipToFile(snapshotDir: string, files: string[], indexHtml: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const archive = new ZipArchive({ zlib: { level: 9 } });
    const out = fs.createWriteStream(dest);
    let settled = false;
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    archive.on("error", fail);
    out.on("error", fail);
    out.on("finish", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    archive.pipe(out);
    archive.append(indexHtml, { name: "index.html" });
    for (const f of files) {
      archive.file(path.join(snapshotDir, f), { name: f });
    }
    void archive.finalize().catch(fail);
  });
}

export type { CreateAppOptions } from "./types";

const SECURITY_HEADERS: Record<string, string> = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
  "Strict-Transport-Security": "max-age=15552000; includeSubDomains",
  "Referrer-Policy": "no-referrer",
  "X-DNS-Prefetch-Control": "off",
  "X-Download-Options": "noopen",
  "X-Permitted-Cross-Domain-Policies": "none",
  "Origin-Agent-Cluster": "?1",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function secure(res: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    res.headers.set(name, value);
  }
  return res;
}

function json(status: number, body: unknown): Response {
  return secure(new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  }));
}

function text(status: number, body: string): Response {
  return secure(new Response(body, {
    status,
    headers: { "Content-Type": "text/plain" },
  }));
}

function html(status: number, body: string): Response {
  return secure(new Response(body, {
    status,
    headers: { "Content-Type": "text/html" },
  }));
}

function redirect(location: string): Response {
  return secure(new Response(null, {
    status: 302,
    headers: { Location: location },
  }));
}

function notFound(): Response {
  return secure(new Response("Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain" },
  }));
}

function clientIp(req: Request): string | undefined {
  const xff = req.headers.get("x-forwarded-for");
  if (!xff) return undefined;
  return xff.split(",")[0].trim();
}

export function createApp({ snapshotDir, syncFn, tag = "Offline", logger, archiveBookmark }: CreateAppOptions) {
  const archiveFn: ArchiveBookmark = archiveBookmark || (async () => { throw new Error("Archive not configured"); });
  const basePath = normalizeBasePath(process.env.BASE_PATH);
  const linkdingDisplayUrl = (process.env.LINKDING_DISPLAY_URL || "").trim().replace(/\/+$/, "");
  const version = (process.env.APP_VERSION || "dev").trim() || "dev";
  const snapshotCacheSeconds = readSnapshotCacheSeconds(process.env.SNAPSHOT_CACHE_SECONDS);
  const adminSubnet = (process.env.ADMIN_SUBNET || "").trim();
  const isAdminIp = makeIsAdminIp(adminSubnet);
  let syncing = false;
  let zipCache: ZipCache | null = null;

  // Remove zip cache files left behind by a previous process run.
  try {
    for (const f of fs.readdirSync(snapshotDir)) {
      if (f.startsWith(".zip-cache-") && f.endsWith(".zip")) {
        try { fs.rmSync(path.join(snapshotDir, f), { force: true }); } catch (_) { /* ignore */ }
      }
    }
  } catch (_) { /* ignore */ }

  function listSnapshotFiles(dir: string): string[] {
    const names = fs.readdirSync(dir);
    return names.filter((f) => f.endsWith(".html")).sort();
  }

  function zipFileHash(): string {
    const files = listSnapshotFiles(snapshotDir);
    const parts = files.map((f) => `${f}:${fs.statSync(path.join(snapshotDir, f)).mtimeMs}`);
    for (const extra of ["meta.json", "overrides.json"]) {
      const extraPath = path.join(snapshotDir, extra);
      if (fs.existsSync(extraPath)) {
        parts.push(`${extra}:${fs.statSync(extraPath).mtimeMs}`);
      }
    }
    return parts.join("|");
  }

  function invalidateZipCache(): void {
    if (zipCache) {
      try { fs.rmSync(zipCache.filePath, { force: true }); } catch (_) { /* ignore */ }
      zipCache = null;
    }
  }

  function serveSnapshotFile(filename: string): Response {
    if (filename.includes("/") || filename.includes("..") || filename.includes("\\")) {
      return notFound();
    }
    const filePath = path.join(snapshotDir, filename);
    let stats;
    try {
      stats = fs.statSync(filePath);
    } catch {
      return notFound();
    }
    if (!stats.isFile()) return notFound();
    const body = new Uint8Array(fs.readFileSync(filePath));
    return secure(new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "text/html",
        "Cache-Control": `public, max-age=${snapshotCacheSeconds}`,
      },
    }));
  }

  async function parseFileParam(req: Request): Promise<string | undefined> {
    const params = new URLSearchParams(await req.text());
    return params.get("file") ?? undefined;
  }

  function streamFile(filePath: string): ReadableStream<Uint8Array> {
    // Open the fd eagerly so unlinking the cache file later (on invalidate or
    // rebuild) cannot corrupt an in-flight response: the fd keeps reading the
    // original inode after the path is removed.
    const fd = fs.openSync(filePath, "r");
    const nodeStream = fs.createReadStream(filePath, { fd, autoClose: true });
    return Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>;
  }

  function zipResponse(filePath: string): Response {
    return secure(new Response(streamFile(filePath), {
      status: 200,
      headers: {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${zipFilename()}"`,
      },
    }));
  }

  const handler = async (req: Request): Promise<Response> => {
    try {
      const url = new URL(req.url);
      const method = req.method;
      const pathname = url.pathname;
      const ip = clientIp(req);
      const isTrusted = isAdminIp(ip);
      const loggedIp = safeIp(ip);

      logger.info(`${loggedIp} - ${method} ${pathname}`);
      if (!isAdminIp(ip)) {
        logger.toExternal(`${loggedIp} - ${method} ${pathname}`);
      }

      let routePath: string;
      if (basePath) {
        if (pathname === basePath) return redirect(`${basePath}/`);
        if (!pathname.startsWith(`${basePath}/`)) return notFound();
        routePath = pathname.slice(basePath.length);
      } else {
        routePath = pathname;
      }

      if (routePath.endsWith(".html") && (method === "GET" || method === "HEAD")) {
        let filename: string;
        try {
          filename = decodeURIComponent(routePath.slice(1));
        } catch {
          return notFound();
        }
        return serveSnapshotFile(filename);
      }

      if (method === "GET" && routePath === "/") {
        return html(200, renderIndex(snapshotDir, tag, isTrusted, basePath, linkdingDisplayUrl, version));
      }

      if (method === "GET" && routePath === "/download.zip") {
        const hash = zipFileHash();
        if (zipCache && zipCache.hash === hash && fs.existsSync(zipCache.filePath)) {
          logger.info(`${loggedIp} - ZIP download served from cache (${zipCache.count} files)`);
          return zipResponse(zipCache.filePath);
        }
        const files = listSnapshotFiles(snapshotDir);
        logger.info(`${loggedIp} - ZIP download requested (${files.length} files)`);
        const cachePath = path.join(snapshotDir, `.zip-cache-${Date.now()}-${process.pid}.zip`);
        try {
          await buildZipToFile(snapshotDir, files, renderIndex(snapshotDir, tag, false, basePath, linkdingDisplayUrl, version), cachePath);
        } catch (err) {
          try { fs.rmSync(cachePath, { force: true }); } catch (_) { /* ignore */ }
          logger.error(`ZIP archive error: ${err instanceof Error ? err.message : String(err)}`);
          return json(500, { error: { message: "ZIP creation failed" } });
        }
        const prev = zipCache;
        zipCache = { filePath: cachePath, hash, count: files.length };
        if (prev) {
          try { fs.rmSync(prev.filePath, { force: true }); } catch (_) { /* ignore */ }
        }
        return zipResponse(cachePath);
      }

      if (method === "GET" && routePath === "/sync") {
        if (!isTrusted) {
          logger.info(`${loggedIp} - Sync denied (untrusted IP)`);
          return text(403, "Forbidden\n");
        }
        if (syncing) {
          logger.info(`${loggedIp} - Sync skipped (already in progress)`);
          return redirect(`${basePath}/`);
        }
        syncing = true;
        logger.info(`${loggedIp} - Sync triggered via HTTP`);
        try {
          await syncFn();
          invalidateZipCache();
          return redirect(`${basePath}/`);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logger.error(`Sync failed: ${msg}`);
          return text(500, "Sync failed. Check server logs for details.\n");
        } finally {
          syncing = false;
        }
      }

      if (method === "POST" && routePath === "/delete") {
        if (!isTrusted) return text(403, "Forbidden\n");
        const parsed = FileSchema.safeParse(await parseFileParam(req));
        if (!parsed.success) return text(400, "Invalid filename\n");
        const file = parsed.data;
        const filePath = path.join(snapshotDir, file);
        if (!fs.existsSync(filePath)) return text(404, "File not found\n");
        fs.unlinkSync(filePath);
        const metaPath = path.join(snapshotDir, "meta.json");
        if (fs.existsSync(metaPath)) {
          const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
          delete meta[file];
          fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        }
        logger.info(`Deleted: ${file}`);
        invalidateZipCache();
        return redirect(`${basePath}/`);
      }

      if (method === "GET" && routePath === "/delete-out-of-sync") {
        if (!isTrusted) return text(403, "Forbidden\n");
        const metaPath = path.join(snapshotDir, "meta.json");
        const meta: MetaRecord = fs.existsSync(metaPath) ? JSON.parse(fs.readFileSync(metaPath, "utf8")) : {};
        let removed = 0;
        for (const file of listSnapshotFiles(snapshotDir)) {
          if (meta[file]) continue;
          fs.unlinkSync(path.join(snapshotDir, file));
          removed++;
          logger.info(`Deleted out-of-sync snapshot: ${file}`);
        }
        logger.info(`Removed ${removed} out-of-sync snapshot(s)`);
        invalidateZipCache();
        return redirect(`${basePath}/`);
      }

      if (method === "POST" && routePath === "/archive") {
        if (!isTrusted) return text(403, "Forbidden\n");
        const parsed = FileSchema.safeParse(await parseFileParam(req));
        if (!parsed.success) return text(400, "Invalid filename\n");
        const file = parsed.data;
        const filePath = path.join(snapshotDir, file);
        if (!fs.existsSync(filePath)) return text(404, "File not found\n");
        const metaPath = path.join(snapshotDir, "meta.json");
        let meta: MetaRecord = {};
        if (fs.existsSync(metaPath)) {
          try { meta = JSON.parse(fs.readFileSync(metaPath, "utf8")); } catch { meta = {}; }
        }
        const entry = meta[file];
        if (!entry || typeof entry.id !== "number") {
          return text(404, "No bookmark metadata for file\n");
        }
        try {
          await archiveFn(entry.id);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          logger.error(`Archive failed for ${file}: ${msg}`);
          return text(502, "Archive failed. Check server logs for details.\n");
        }
        entry.unread = false;
        fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2));
        logger.info(`Archived: ${file} (bookmark ${entry.id})`);
        invalidateZipCache();
        return redirect(`${basePath}/sync`);
      }

      return notFound();
    } catch (err) {
      logger.error(`Unhandled error: ${err instanceof Error ? err.message : String(err)}`);
      return json(500, { error: { message: "Internal server error" } });
    }
  };

  return handler;
}

function makeApiGet(base: string, token: string): ApiGet {
  const headers: Record<string, string> = token ? { Authorization: `Token ${token}` } : {};
  return async function apiGet(url: string): Promise<unknown> {
    const fullUrl = url.startsWith("http") ? url : `${base}${url}`;
    const res = await fetch(fullUrl, { headers, signal: AbortSignal.timeout(30000) });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`Invalid JSON from ${url}: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
}

function makeApiPost(base: string, token: string): (url: string) => Promise<void> {
  const headers: Record<string, string> = token ? { Authorization: `Token ${token}` } : {};
  return async function apiPost(url: string): Promise<void> {
    const fullUrl = url.startsWith("http") ? url : `${base}${url}`;
    const res = await fetch(fullUrl, { method: "POST", headers, signal: AbortSignal.timeout(30000) });
    await res.body?.cancel();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
  };
}

function makeDownloadFile(base: string, token: string): DownloadFile {
  const headers: Record<string, string> = token ? { Authorization: `Token ${token}` } : {};
  return async function downloadFile(url: string, dest: string): Promise<void> {
    const fullUrl = url.startsWith("http") ? url : `${base}${url}`;
    const res = await fetch(fullUrl, { headers, signal: AbortSignal.timeout(120000) });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    try {
      await Bun.write(dest, res);
    } catch (e) {
      try { fs.unlinkSync(dest); } catch (_) { /* ignore */ }
      throw e;
    }
  };
}

function main(): void {
  const base = (process.env.LINKDING_URL || "").replace(/\/+$/, "");
  const token = process.env.LINKDING_TOKEN || "";
  const tag = process.env.LINKDING_TAG || "Offline";
  const port = parseInt(process.env.PORT || "8080", 10);
  const snapshotDir = process.env.SNAPSHOT_DIR || "/snapshots";
  const syncOnStart = (process.env.SYNC_ON_START || "true").toLowerCase() === "true";
  const delay = parseInt(process.env.SYNC_DELAY || "200", 10);

  const logDir = process.env.LOG_DIR || path.join(snapshotDir, "..", "logs");
  const logger = createLogger(logDir);

  if (!base) {
    logger.error("LINKDING_URL must be set");
    process.exit(1);
  }

  fs.mkdirSync(snapshotDir, { recursive: true });

  const apiGet = makeApiGet(base, token);
  const downloadFile = makeDownloadFile(base, token);
  const apiPost = makeApiPost(base, token);
  const archiveBookmark: ArchiveBookmark = (bookmarkId) => apiPost(`${base}/api/bookmarks/${bookmarkId}/archive/`);

  const syncFn: SyncFn = () => sync({ base, snapshotDir, apiGet, downloadFile, tag, log: logger, delay });

  if (syncOnStart) {
    logger.info("Sync triggered on startup");
    syncFn().catch((e: Error) => logger.error(`Startup sync failed: ${e.message}`));
  }

  const handler = createApp({ snapshotDir, syncFn, tag, logger, archiveBookmark });
  const server = Bun.serve({
    port,
    hostname: "0.0.0.0",
    idleTimeout: 0,
    fetch: handler,
  });
  logger.info(`Serving snapshots on http://0.0.0.0:${port}${normalizeBasePath(process.env.BASE_PATH)}/`);
  const shutdown = (signal: string): void => {
    logger.info(`Received ${signal}, shutting down`);
    server.stop();
    logger.info("Server closed");
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (import.meta.main) {
  main();
}
