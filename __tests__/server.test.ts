import request from "supertest";
import fs from "fs";
import path from "path";
import { createApp } from "../server";
import { execSync } from "child_process";
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import type { Logger, SyncFn } from "../types";

const silentLog: Logger = { info: () => {}, warn: () => {}, error: () => {}, toExternal: () => {} };
const FIXTURE_DIR = path.join(import.meta.dir, "__fixtures__", "snapshots");
const TMP_DIR = path.join(import.meta.dir, "__fixtures__", "zip_tmp");

beforeAll(() => {
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  fs.writeFileSync(path.join(FIXTURE_DIR, "test-page.html"), "<html>hello</html>");
});

afterAll(() => {
  fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
});

describe("Express server", () => {
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    const noopSync = async () => [];
    app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: noopSync, logger: silentLog });
  });

  it("serves static HTML files from snapshot directory", async () => {
    const res = await request(app).get("/test-page.html");
    expect(res.status).toBe(200);
    expect(res.text).toBe("<html>hello</html>");
  });

  it("caches snapshot responses for four hours", async () => {
    const res = await request(app).get("/test-page.html");
    expect(res.headers["cache-control"]).toContain("public");
    expect(res.headers["cache-control"]).toContain("max-age=14400");
  });

  it("reads snapshot cache time from SNAPSHOT_CACHE_SECONDS", async () => {
    // createApp reads the env var, so set it before creating the instance.
    process.env.SNAPSHOT_CACHE_SECONDS = "7200";
    const customApp = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(customApp).get("/test-page.html");
    expect(res.headers["cache-control"]).toContain("max-age=7200");

    delete process.env.SNAPSHOT_CACHE_SECONDS;
  });

  it("falls back to four hours for invalid SNAPSHOT_CACHE_SECONDS", async () => {
    process.env.SNAPSHOT_CACHE_SECONDS = "not-a-number";
    const customApp = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(customApp).get("/test-page.html");
    expect(res.headers["cache-control"]).toContain("max-age=14400");

    delete process.env.SNAPSHOT_CACHE_SECONDS;
  });

  it("includes security headers from helmet", async () => {
    const res = await request(app).get("/");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBeDefined();
  });

  it("renders footer with version and repository link", async () => {
    process.env.APP_VERSION = "1.2.3";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.text).toContain("https://github.com/limxingzhi/linkding-snapshot-helper");
    expect(res.text).toContain("version: 1.2.3");

    delete process.env.APP_VERSION;
  });

  it("returns 404 for missing files", async () => {
    const res = await request(app).get("/nonexistent.html");
    expect(res.status).toBe(404);
  });

  it("does not serve meta.json via static files", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), '{"secret":"data"}');
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/meta.json");
    expect(res.status).toBe(404);

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("GET /sync triggers sync and redirects to /", async () => {
    const res = await request(app).get("/sync");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
  });

  it("GET /sync returns 500 without leaking internal error details", async () => {
    const failSync = async () => { throw new Error("secret-internal-url/api/token=abc"); };
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: failSync, logger: silentLog });

    const res = await request(app).get("/sync");
    expect(res.status).toBe(500);
    expect(res.text).not.toContain("secret-internal-url");
    expect(res.text).not.toContain("token=abc");
  });

  it("GET /sync returns 403 for IP outside ADMIN_SUBNET without syncing", async () => {
    process.env.ADMIN_SUBNET = "100.64.0.0/10";
    let called = false;
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => { called = true; return []; }, logger: silentLog });

    const res = await request(app).get("/sync").set("X-Forwarded-For", "192.168.1.5");
    expect(res.status).toBe(403);
    expect(called).toBe(false);
    delete process.env.ADMIN_SUBNET;
  });

  it("GET /sync succeeds for default admin range (Tailscale) IP", async () => {
    const res = await request(app).get("/sync").set("X-Forwarded-For", "100.100.50.25");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
  });

  it("allows all subnets by default when ADMIN_SUBNET is unset", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/").set("X-Forwarded-For", "192.168.1.5");
    expect(res.text).toContain('action="/delete"');
    expect(res.text).toContain('href="/sync"');

    const resSync = await request(app).get("/sync").set("X-Forwarded-For", "192.168.1.5");
    expect(resSync.status).toBe(302);
  });

  it("honors custom ADMIN_SUBNET for trust", async () => {
    process.env.ADMIN_SUBNET = "10.20.0.0/16";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const resTrusted = await request(app).get("/").set("X-Forwarded-For", "10.20.3.4");
    expect(resTrusted.text).toContain('action="/delete"');
    expect(resTrusted.text).toContain('href="/sync"');

    const resUntrusted = await request(app).get("/").set("X-Forwarded-For", "100.100.50.25");
    expect(resUntrusted.text).not.toContain('action="/delete"');
    expect(resUntrusted.text).not.toContain('href="/sync"');

    const resSync = await request(app).get("/sync").set("X-Forwarded-For", "10.20.3.4");
    expect(resSync.status).toBe(302);

    const resSyncDenied = await request(app).get("/sync").set("X-Forwarded-For", "100.100.50.25");
    expect(resSyncDenied.status).toBe(403);

    delete process.env.ADMIN_SUBNET;
  });

  it("supports comma-separated ADMIN_SUBNET values", async () => {
    process.env.ADMIN_SUBNET = "10.20.0.0/16,192.168.100.0/24";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res1 = await request(app).get("/").set("X-Forwarded-For", "10.20.9.9");
    expect(res1.text).toContain('action="/delete"');

    const res2 = await request(app).get("/").set("X-Forwarded-For", "192.168.100.77");
    expect(res2.text).toContain('action="/delete"');

    const res3 = await request(app).get("/").set("X-Forwarded-For", "192.168.101.77");
    expect(res3.text).not.toContain('action="/delete"');

    delete process.env.ADMIN_SUBNET;
  });

  it("handles uncaught errors with centralized error handler", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "throw.html"), "<html>ok</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });
    const origReaddir = fs.readdirSync;
    fs.readdirSync = () => { throw new Error("disk error"); };

    const res = await request(app).get("/download.zip");
    expect(res.status).toBe(500);
    expect(res.body).toHaveProperty("error");

    fs.readdirSync = origReaddir;
    fs.unlinkSync(path.join(FIXTURE_DIR, "throw.html"));
  });

  it("GET /download.zip returns a zip containing all snapshots", async () => {
    const res = await request(app).get("/download.zip").buffer(true).parse((res, callback) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => callback(null, Buffer.concat(chunks)));
    });
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/zip/);
    expect(res.headers["content-disposition"]).toMatch(/snapshots - \d{4}-\d{2}-\d{2}\.zip/);

    fs.mkdirSync(TMP_DIR, { recursive: true });
    const zipPath = path.join(TMP_DIR, "out.zip");
    fs.writeFileSync(zipPath, res.body);
    execSync(`unzip -o ${zipPath} -d ${TMP_DIR}/out`, { stdio: "pipe" });

    const extracted = fs.readdirSync(path.join(TMP_DIR, "out")).sort();
    expect(extracted).toContain("index.html");
    expect(extracted).toContain("test-page.html");
    expect(fs.readFileSync(path.join(TMP_DIR, "out", "test-page.html"), "utf8")).toBe("<html>hello</html>");
    expect(fs.readFileSync(path.join(TMP_DIR, "out", "index.html"), "utf8")).toContain("test-page");

    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it("escapes bookmark URLs in index to prevent XSS", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: 'https://example.com"><script>alert(1)</script>' } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("https://example.com&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(res.text).not.toMatch(/href="[^"]*<script>/);

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("escapes single quotes in HTML output", async () => {
    const meta = { "test-page.html": { id: 1, tags: ["it's"], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("it&#39;s");

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("shows is-read class for bookmarks with unread=false", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com", unread: false } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("is-read");

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("does not show is-read class for unread bookmarks", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com", unread: true } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('class=""');
    expect(res.text).not.toMatch(/class="[^"]*is-read[^"]*"/);

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("filters the configured tag from displayed tags", async () => {
    const meta = { "test-page.html": { id: 1, tags: ["Offline", "other"], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], tag: "Offline", logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("other");
    expect(res.text).not.toContain("Offline");

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /delete removes a snapshot file and redirects to /", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "delete-me.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/delete").send("file=delete-me.html");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
    expect(fs.existsSync(path.join(FIXTURE_DIR, "delete-me.html"))).toBe(false);
  });

  it("POST /delete removes stale meta.json entry", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "stale.html"), "<html>x</html>");
    const meta = { "keep.html": { id: 1 }, "stale.html": { id: 2 } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    await request(app).post("/delete").send("file=stale.html");

    const updated = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, "meta.json"), "utf8"));
    expect(updated["keep.html"]).toBeDefined();
    expect(updated["stale.html"]).toBeUndefined();
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /delete returns 400 for missing file parameter", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/delete").send("nope=1");
    expect(res.status).toBe(400);
  });

  it("POST /delete returns 400 for path traversal attempts", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/delete").send("file=../etc/passwd");
    expect(res.status).toBe(400);
  });

  it("POST /delete returns 404 for non-existent file", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/delete").send("file=nonexistent.html");
    expect(res.status).toBe(404);
  });

  it("shows archive button for snapshots with meta entry", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/archive"');
    expect(res.text).toContain("archive-dot");

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("archive button opens the linkding bookmark in a new tab", async () => {
    process.env.LINKDING_DISPLAY_URL = "https://ld.example";
    const meta = { "test-page.html": { id: 42, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("window.open('https://ld.example/bookmarks?details=42','_blank')");

    delete process.env.LINKDING_DISPLAY_URL;
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("escapes apostrophes in the archive button JS", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "What's new-1.html"), "<html>x</html>");
    const meta = { "What's new-1.html": { id: 1, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog, archiveBookmark: async () => {} });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    // Raw HTML: &#39; is decoded to ' by the HTML tokenizer, and the
    // backslash keeps it inside the JS string literal.
    expect(res.text).toContain("confirmOrSkip('Archive What\\&#39;s new?', event)");
    expect(res.text).not.toContain("confirmOrSkip('Archive What's new?', event)");

    fs.unlinkSync(path.join(FIXTURE_DIR, "What's new-1.html"));
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("escapes quote payloads so they cannot break out of the archive onclick", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "x');alert(1);('-1.html"), "<html>x</html>");
    const meta = { "x');alert(1);('-1.html": { id: 2, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog, archiveBookmark: async () => {} });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("confirmOrSkip('Archive x\\&#39;);alert(1);(\\&#39;?', event)");
    expect(res.text).not.toContain("confirmOrSkip('Archive x');alert(1);");

    fs.unlinkSync(path.join(FIXTURE_DIR, "x');alert(1);('-1.html"));
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("escapes apostrophes in the delete button JS", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "it's-mine.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("confirmOrSkip('Delete it\\&#39;s-mine.html — it\\&#39;s-mine.html?', event)");

    fs.unlinkSync(path.join(FIXTURE_DIR, "it's-mine.html"));
  });

  it("does not show archive button for untrusted clients", async () => {
    process.env.ADMIN_SUBNET = "10.20.0.0/16";
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/").set("X-Forwarded-For", "100.100.50.25");
    expect(res.text).not.toContain('action="/archive"');
    expect(res.text).toContain("read-dot");

    delete process.env.ADMIN_SUBNET;
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /archive calls archiveBookmark and marks meta unread=false", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "archive-me.html"), "<html>x</html>");
    const meta = { "archive-me.html": { id: 42, tags: [], url: "https://example.com", unread: true } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const archived: number[] = [];
    const app = createApp({
      snapshotDir: FIXTURE_DIR,
      syncFn: async () => [],
      logger: silentLog,
      archiveBookmark: async (id) => { archived.push(id); },
    });

    const res = await request(app).post("/archive").send("file=archive-me.html");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/sync");
    expect(archived).toEqual([42]);
    const updated = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, "meta.json"), "utf8"));
    expect(updated["archive-me.html"].unread).toBe(false);

    fs.unlinkSync(path.join(FIXTURE_DIR, "archive-me.html"));
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /archive redirects to /sync which runs a sync", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "sync-after.html"), "<html>x</html>");
    const meta = { "sync-after.html": { id: 5, tags: [], url: "https://example.com", unread: true } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    let synced = false;
    const app = createApp({
      snapshotDir: FIXTURE_DIR,
      syncFn: async () => { synced = true; return []; },
      logger: silentLog,
      archiveBookmark: async () => {},
    });

    const res = await request(app).post("/archive").send("file=sync-after.html").redirects(1);
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
    expect(synced).toBe(true);

    fs.unlinkSync(path.join(FIXTURE_DIR, "sync-after.html"));
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /archive still redirects when the follow-up sync fails", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "sync-fail.html"), "<html>x</html>");
    const meta = { "sync-fail.html": { id: 6, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({
      snapshotDir: FIXTURE_DIR,
      syncFn: async () => { throw new Error("sync boom"); },
      logger: silentLog,
      archiveBookmark: async () => {},
    });

    const res = await request(app).post("/archive").send("file=sync-fail.html").redirects(1);
    expect(res.status).toBe(500);

    fs.unlinkSync(path.join(FIXTURE_DIR, "sync-fail.html"));
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /archive returns 404 for file without meta entry", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "no-meta.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog, archiveBookmark: async () => {} });

    const res = await request(app).post("/archive").send("file=no-meta.html");
    expect(res.status).toBe(404);

    fs.unlinkSync(path.join(FIXTURE_DIR, "no-meta.html"));
  });

  it("POST /archive returns 400 for missing file parameter", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/archive").send("nope=1");
    expect(res.status).toBe(400);
  });

  it("POST /archive returns 400 for path traversal attempts", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/archive").send("file=../etc/passwd");
    expect(res.status).toBe(400);
  });

  it("POST /archive returns 502 and leaves meta unchanged when linkding call fails", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "fail-archive.html"), "<html>x</html>");
    const meta = { "fail-archive.html": { id: 7, tags: [], url: "https://example.com", unread: true } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog, archiveBookmark: async () => { throw new Error("boom"); } });

    const res = await request(app).post("/archive").send("file=fail-archive.html");
    expect(res.status).toBe(502);
    const metaAfter = JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, "meta.json"), "utf8"));
    expect(metaAfter["fail-archive.html"].unread).toBe(true);

    fs.unlinkSync(path.join(FIXTURE_DIR, "fail-archive.html"));
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /archive returns 403 for untrusted clients", async () => {
    process.env.ADMIN_SUBNET = "10.20.0.0/16";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/archive").set("X-Forwarded-For", "100.100.50.25").send("file=x.html");
    expect(res.status).toBe(403);

    delete process.env.ADMIN_SUBNET;
  });

  it("shows delete button for snapshots without meta entry", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/delete"');
  });

  it("shows out-of-sync removal button when out-of-sync files exist", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/delete-out-of-sync"');
    expect(res.text).toContain("confirmOrSkip('Delete 1 out-of-sync snapshot?', event)");
  });

  it("hides out-of-sync removal button when every file is in sync", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.text).not.toContain('action="/delete-out-of-sync"');

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("GET /delete-out-of-sync removes only files without a meta entry", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "orphan.html"), "<html>x</html>");
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/delete-out-of-sync");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/");
    expect(fs.existsSync(path.join(FIXTURE_DIR, "orphan.html"))).toBe(false);
    expect(fs.existsSync(path.join(FIXTURE_DIR, "test-page.html"))).toBe(true);

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("GET /delete-out-of-sync returns 403 for untrusted clients", async () => {
    process.env.ADMIN_SUBNET = "100.64.0.0/10";
    fs.writeFileSync(path.join(FIXTURE_DIR, "orphan.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/delete-out-of-sync").set("X-Forwarded-For", "192.168.1.5");
    expect(res.status).toBe(403);
    expect(fs.existsSync(path.join(FIXTURE_DIR, "orphan.html"))).toBe(true);

    fs.unlinkSync(path.join(FIXTURE_DIR, "orphan.html"));
    delete process.env.ADMIN_SUBNET;
  });

  it("skips concurrent sync when one is already in progress", async () => {
    let calls = 0;
    const slowSync = () => new Promise<[]>((r) => setTimeout(() => { calls++; r([]); }, 200));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: slowSync as () => Promise<[]>, logger: silentLog });

    const [, res2] = await Promise.all([
      request(app).get("/sync"),
      new Promise<any>((r) => setTimeout(() => r(request(app).get("/sync")), 30)),
    ]);
    expect(res2.status).toBe(302);
    expect(calls).toBe(1);
  });

  it("allows sync after previous sync completes", async () => {
    let calls = 0;
    const countingSync: SyncFn = async () => { calls++; return []; };
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: countingSync, logger: silentLog });

    await request(app).get("/sync");
    expect(calls).toBe(1);
    await request(app).get("/sync");
    expect(calls).toBe(2);
  });

  it("caches zip output and serves identical content on subsequent requests", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res1 = await request(app).get("/download.zip").buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = []; r.on("data", (c) => chunks.push(c)); r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    const res2 = await request(app).get("/download.zip").buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = []; r.on("data", (c) => chunks.push(c)); r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(res1.body.equals(res2.body)).toBe(true);
  });

  it("invalidates zip cache after delete", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "cache-del.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res1 = await request(app).get("/download.zip").buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = []; r.on("data", (c) => chunks.push(c)); r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    await request(app).post("/delete").send("file=cache-del.html");
    const res2 = await request(app).get("/download.zip").buffer(true).parse((r, cb) => {
      const chunks: Buffer[] = []; r.on("data", (c) => chunks.push(c)); r.on("end", () => cb(null, Buffer.concat(chunks)));
    });
    expect(res1.body.equals(res2.body)).toBe(false);
    expect(fs.existsSync(path.join(FIXTURE_DIR, "cache-del.html"))).toBe(false);
  });

  it("invalidates zip cache when overrides.json changes", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com" } };
    const overridesPath = path.join(FIXTURE_DIR, "overrides.json");
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    fs.writeFileSync(overridesPath, JSON.stringify({ "1": "https://first.example/article" }));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const readZip = (res: { on: (event: string, cb: (chunk?: Buffer) => void) => void }, cb: (err: null, body: Buffer) => void) => {
      const chunks: Buffer[] = [];
      res.on("data", (c) => chunks.push(c as Buffer));
      res.on("end", () => cb(null, Buffer.concat(chunks)));
    };

    const res1 = await request(app).get("/download.zip").buffer(true).parse(readZip);
    await new Promise((r) => setTimeout(r, 10));
    fs.writeFileSync(overridesPath, JSON.stringify({ "1": "https://second.example/article" }));
    const res2 = await request(app).get("/download.zip").buffer(true).parse(readZip);

    expect(res1.body.equals(res2.body)).toBe(false);

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
    fs.unlinkSync(overridesPath);
  });

  it("does not show delete button for snapshots with meta entry", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://example.com" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('action="/delete"');

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("shows domain column linking to article URL", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://linkd.example/bookmarks", articleUrl: "https://example.com/article" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="https://example.com/article"');
    expect(res.text).toContain("example.com");

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("strips www. from domain display", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://linkd.example/bookmarks", articleUrl: "https://www.example.com/article" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain(">example.com<");
    expect(res.text).toContain('href="https://www.example.com/article"');

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("uses LINKDING_DISPLAY_URL for bookmark ID links", async () => {
    process.env.LINKDING_DISPLAY_URL = "https://links.example.com";
    const meta = { "test-page.html": { id: 69, tags: [], url: "https://linkd.example/bookmarks?q=%23Offline&details=69" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="https://links.example.com/bookmarks?details=69"');
    expect(res.text).not.toContain("linkd.example");

    delete process.env.LINKDING_DISPLAY_URL;
    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("falls back to meta url when LINKDING_DISPLAY_URL is unset", async () => {
    const meta = { "test-page.html": { id: 7, tags: [], url: "https://linkd.example/bookmarks?details=7" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="https://linkd.example/bookmarks?details=7"');

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("uses display URL override from overrides.json", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://linkd.example/bookmarks", articleUrl: "https://example.com/article" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    fs.writeFileSync(path.join(FIXTURE_DIR, "overrides.json"), JSON.stringify({ "1": "https://real.example.net/read" }));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('href="https://real.example.net/read"');
    expect(res.text).toContain("real.example.net");
    expect(res.text).not.toContain('href="https://example.com/article"');

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
    fs.unlinkSync(path.join(FIXTURE_DIR, "overrides.json"));
  });

  it("shows empty domain cell when articleUrl is missing", async () => {
    const meta = { "test-page.html": { id: 1, tags: [], url: "https://linkd.example/bookmarks" } };
    fs.writeFileSync(path.join(FIXTURE_DIR, "meta.json"), JSON.stringify(meta));
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(200);
    expect(res.text).toContain("<th>Domain</th>");

    fs.unlinkSync(path.join(FIXTURE_DIR, "meta.json"));
  });

  it("POST /delete returns 403 for IP outside ADMIN_SUBNET", async () => {
    process.env.ADMIN_SUBNET = "100.64.0.0/10";
    fs.writeFileSync(path.join(FIXTURE_DIR, "nope.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/delete").set("X-Forwarded-For", "192.168.1.5").send("file=nope.html");
    expect(res.status).toBe(403);
    expect(fs.existsSync(path.join(FIXTURE_DIR, "nope.html"))).toBe(true);
    fs.unlinkSync(path.join(FIXTURE_DIR, "nope.html"));
    delete process.env.ADMIN_SUBNET;
  });

  it("POST /delete succeeds for Tailscale IP", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "ts-del.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/delete").set("X-Forwarded-For", "100.100.50.25").send("file=ts-del.html");
    expect(res.status).toBe(302);
    expect(fs.existsSync(path.join(FIXTURE_DIR, "ts-del.html"))).toBe(false);
  });

  it("POST /delete succeeds for localhost", async () => {
    fs.writeFileSync(path.join(FIXTURE_DIR, "local-del.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/delete").send("file=local-del.html");
    expect(res.status).toBe(302);
    expect(fs.existsSync(path.join(FIXTURE_DIR, "local-del.html"))).toBe(false);
  });

  it("shows delete button for Tailscale IP", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/").set("X-Forwarded-For", "100.100.50.25");
    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/delete"');
  });

  it("hides delete button for IP outside ADMIN_SUBNET", async () => {
    process.env.ADMIN_SUBNET = "100.64.0.0/10";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/").set("X-Forwarded-For", "192.168.1.5");
    expect(res.status).toBe(200);
    expect(res.text).not.toContain('action="/delete"');
    delete process.env.ADMIN_SUBNET;
  });

  it("shows Sync button for admin IP", async () => {
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/").set("X-Forwarded-For", "100.100.50.25");
    expect(res.text).toContain('href="/sync"');
  });

  it("hides Sync button for IP outside ADMIN_SUBNET", async () => {
    process.env.ADMIN_SUBNET = "100.64.0.0/10";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/").set("X-Forwarded-For", "192.168.1.5");
    expect(res.text).not.toContain('href="/sync"');
    delete process.env.ADMIN_SUBNET;
  });

  describe("external access logging", () => {
    it("calls toExternal for IP outside ADMIN_SUBNET", async () => {
      process.env.ADMIN_SUBNET = "100.64.0.0/10";
      const calls: string[] = [];
      const testLog: Logger = { ...silentLog, toExternal: (m) => calls.push(m) };
      const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: testLog });

      await request(app).get("/test-page.html").set("X-Forwarded-For", "192.168.1.5");
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls[0]).toMatch(/^192\.168\.1\.5 - GET \/test-page\.html$/);
      delete process.env.ADMIN_SUBNET;
    });

    it("calls toExternal for public IP when ADMIN_SUBNET is set", async () => {
      process.env.ADMIN_SUBNET = "100.64.0.0/10";
      const calls: string[] = [];
      const testLog: Logger = { ...silentLog, toExternal: (m) => calls.push(m) };
      const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: testLog });

      await request(app).get("/").set("X-Forwarded-For", "203.0.113.42");
      expect(calls.length).toBeGreaterThanOrEqual(1);
      expect(calls[0]).toMatch(/^203\.0\.113\.42 - GET \/$/);
      delete process.env.ADMIN_SUBNET;
    });

    it("does not call toExternal for trusted admin IP", async () => {
      const calls: string[] = [];
      const testLog: Logger = { ...silentLog, toExternal: (m) => calls.push(m) };
      const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: testLog });

      await request(app).get("/").set("X-Forwarded-For", "100.100.50.25");
      expect(calls).toHaveLength(0);
    });

    it("does not call toExternal for localhost", async () => {
      const calls: string[] = [];
      const testLog: Logger = { ...silentLog, toExternal: (m) => calls.push(m) };
      const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: testLog });

      await request(app).get("/").send();
      expect(calls).toHaveLength(0);
    });
  });
});

describe("BASE_PATH routing", () => {
  afterEach(() => {
    delete process.env.BASE_PATH;
  });

  it("serves index at /snapd/ with prefixed action links", async () => {
    process.env.BASE_PATH = "/snapd";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/snapd/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/snapd/delete"');
    expect(res.text).toContain('href="/snapd/download.zip"');
    expect(res.text).toContain('href="/snapd/sync"');
  });

  it("serves static HTML files under the base path", async () => {
    process.env.BASE_PATH = "/snapd";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const htmlRes = await request(app).get("/snapd/test-page.html");
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.text).toBe("<html>hello</html>");
  });

  it("GET /snapd/sync redirects to /snapd/ after syncing", async () => {
    process.env.BASE_PATH = "/snapd";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/snapd/sync");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/snapd/");
  });

  it("POST /snapd/delete removes a file and redirects to /snapd/", async () => {
    process.env.BASE_PATH = "/snapd";
    fs.writeFileSync(path.join(FIXTURE_DIR, "prefix-del.html"), "<html>x</html>");
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).post("/snapd/delete").send("file=prefix-del.html");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/snapd/");
    expect(fs.existsSync(path.join(FIXTURE_DIR, "prefix-del.html"))).toBe(false);
  });

  it("GET /snapd/download.zip returns a zip", async () => {
    process.env.BASE_PATH = "/snapd";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/snapd/download.zip");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/application\/zip/);
  });

  it("returns 404 for unprefixed routes when BASE_PATH is set", async () => {
    process.env.BASE_PATH = "/snapd";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/");
    expect(res.status).toBe(404);
  });

  it("normalizes BASE_PATH with trailing slash", async () => {
    process.env.BASE_PATH = "/snapd/";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/snapd/");
    expect(res.status).toBe(200);
    expect(res.text).toContain('action="/snapd/delete"');
  });

  it("redirects bare BASE_PATH to BASE_PATH/ so relative links resolve", async () => {
    process.env.BASE_PATH = "/snapd";
    const app = createApp({ snapshotDir: FIXTURE_DIR, syncFn: async () => [], logger: silentLog });

    const res = await request(app).get("/snapd");
    expect(res.status).toBe(302);
    expect(res.headers["location"]).toBe("/snapd/");
  });
});
