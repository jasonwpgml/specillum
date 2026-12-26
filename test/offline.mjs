// npm run build && node test/offline.mjs — no browser or station required.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { isJsonType, pick, redactUrl, redactValue, embeddedDataInPage } from "../dist/data.js";
import { NetworkLog } from "../dist/records.js";
import { HarRecorder } from "../dist/har.js";
import { MockList } from "../dist/mocks.js";
import { PageView } from "../dist/pageview.js";
import { Pod } from "../dist/pod.js";
import { snapshotInPage } from "../dist/snapshot.js";
import { listRecipes, loadRecipe, saveRecipe } from "../dist/recipes.js";
import { registerRecipeTools } from "../dist/tools/recipes.js";
import { registerTools } from "../dist/tools/index.js";
import { registerPageTools } from "../dist/tools/page.js";
import { registerDataTools } from "../dist/tools/data.js";
import { registerStorageTools } from "../dist/tools/storage.js";
import { onSite } from "../dist/allowlist.js";

function tool(register, name, session) {
  const handlers = {};
  register({ registerTool(key, _, fn) { handlers[key] = fn; } }, session);
  return handlers[name];
}
function env(t, key, value) {
  const old = process.env[key];
  process.env[key] = value;
  t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
}

test("JSON media type uses the whole subtype and ignores parameters", () => {
  assert.ok(isJsonType("Application/problem+JSON; charset=UTF-8"));
  for (const type of ["text/jsonp", "application/json-seq", "text/plain; note=application/json"])
    assert.equal(isJsonType(type), false, type);
});
test("paths cannot select inherited properties", () => {
  assert.equal(pick({ constructor: 3 }, "constructor"), 3);
  assert.throws(() => pick({}, "constructor"), /not found/);
});
test("redaction preserves literal __proto__ JSON fields", () => {
  const obj = redactValue(JSON.parse('{"__proto__":{"token":"hidden"}}'));
  assert.equal(JSON.stringify(obj), '{"__proto__":{"token":"[redacted]"}}');
});
test("deep objects never bypass masking", () => {
  let obj = { password: "hidden" };
  for (let i = 0; i < 65; i++) obj = [obj];
  assert.doesNotMatch(JSON.stringify(redactValue(obj)), /hidden/);
});
test("URL credentials and encoded bearer values are masked", () => {
  assert.doesNotMatch(redactUrl("https://u:hidden@example.test/?q=Bearer%20abcdefghijklmnop"), /hidden|abcdefghijklmnop/);
});
test("HAR masks URL-bearing headers and proxy credentials, preserves UTC milliseconds", async () => {
  const har = new HarRecorder("unused");
  har.add({
    response: async () => null, method: () => "GET", url: () => "https://example.test/",
    timing: () => ({ startTime: 1704067200123, responseStart: -1, responseEnd: -1 }),
    allHeaders: async () => ({ referer: "https://example.test/?token=hidden", "proxy-authorization": "Basic hidden" }),
  });
  const { json, count } = await har.finish();
  assert.equal(count, 1);
  assert.match(json, /2024-01-01T00:00:00.123Z/);
  assert.doesNotMatch(json, /hidden/);
});
async function capture(bytes) {
  const log = new NetworkLog();
  const res = { headerValue: async () => "application/json", status: () => 200,
    body: async () => bytes, text: async () => bytes.toString() };
  await log.add({}, { response: async () => res, method: () => "GET", url: () => "https://example.test" });
  return log.entries[0];
}
test("network JSON accepts UTF-8 BOM and CRLF", async () => {
  assert.deepEqual((await capture(Buffer.from('\uFEFF{\r\n"x":1}'))).json, { x: 1 });
});
test("invalid UTF-8 is not silently changed into valid JSON", async () => {
  assert.equal((await capture(Buffer.from([34,255,34]))).skipped, "invalid JSON");
  assert.equal((await capture(Buffer.from("{"))).skipped, "invalid JSON");
  assert.equal((await capture(Buffer.from('"�"'))).json, "�");
});
test("nonserializable window state is skipped", () => {
  const blocks = runInNewContext("(" + embeddedDataInPage + ")()", {
    document: { querySelectorAll: () => [] }, window: { __NUXT__: () => {} },
  });
  assert.equal(blocks.length, 0);
});
test("embedded JSON accepts a BOM", async () => {
  const read = tool(registerDataTools, "page_data", { page: async () => ({
    evaluate: async () => [{ kind: "json-ld", text: "\uFEFF42" }],
  }) });
  assert.match((await read({ index: 0 })).content[0].text, /42$/);
});
test("BOM-prefixed storage JSON still masks secrets", async () => {
  const storage = tool(registerStorageTools, "storage", { page: async () => ({
    url: () => "https://example.test", context: () => ({}), evaluate: async () => ({ data: '\uFEFF{"token":"hidden"}' }),
  }) });
  assert.doesNotMatch((await storage({ action: "list", kind: "local" })).content[0].text, /hidden/);
});
function recipes(t) {
  const dir = mkdtempSync(join(process.cwd(), ".offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  env(t, "SPECILLUM_RECIPES", dir);
  return join(dir, "demo.json");
}
const demo = { name: "demo", site: "example.test", params: [], steps: [{ do: "press", key: "End" }] };
test("recipe files accept BOM and CRLF", t => {
  writeFileSync(recipes(t), "\uFEFF" + JSON.stringify(demo, null, 2).replaceAll("\n", "\r\n"));
  assert.deepEqual(loadRecipe("demo"), demo);
});
test("recipe files reject corrupt UTF-8 inside strings", t => {
  const bytes = Buffer.from(JSON.stringify(demo));
  bytes[bytes.indexOf("End")] = 255;
  writeFileSync(recipes(t), bytes);
  assert.throws(() => loadRecipe("demo"), /utf-8/i);
});
test("recipe parameters require own values", async t => {
  recipes(t);
  saveRecipe({ ...demo, params: ["constructor"], steps: [{ do: "press", key: "{constructor}" }] });
  await assert.rejects(tool(registerRecipeTools, "recipe", {})({ action: "run", name: "demo", values: {} }), /needs values for: constructor/);
});
test("recipe stops on final off-site redirect", async t => {
  recipes(t);
  saveRecipe({ ...demo, steps: [{ do: "goto", url: "https://example.test" }] });
  const page = { goto: async () => {}, url: () => "https://elsewhere.test" };
  const run = tool(registerRecipeTools, "recipe", { getPod: async () => ({ page: async () => page, settle: async () => {} }),
    pages: { snapshot: async () => "" }, after: async () => {} });
  await assert.rejects(run({ action: "run", name: "demo" }), /recipe's site/);
});
test("recipe password check ignores HTML attribute casing", async t => {
  recipes(t);
  saveRecipe({ ...demo, steps: [{ do: "type", role: "textbox", name: "", text: "value" }] });
  const page = { url: () => "https://example.test" };
  const run = tool(registerRecipeTools, "recipe", { getPod: async () => ({ page: async () => page }),
    pages: { snapshot: async () => "", read: async () => ({ items: [{ role: "textbox", name: "" }] }),
      locate: async () => ({ getAttribute: async () => "PASSWORD" }) } });
  await assert.rejects(run({ action: "run", name: "demo" }), /password fields/);
});
test("host comparison is case insensitive and requires a domain boundary", () => {
  assert.ok(onSite("https://a.example.test", "Example.Test"));
  assert.ok(!onSite("https://badexample.test", "example.test"));
});
test("unknown inherited tool group is diagnosed", t => {
  env(t, "SPECILLUM_TOOLS", "constructor");
  assert.throws(() => registerTools({ registerTool() {} }, {}), /unknown groups/);
});
test("zero-second condition does not disable the Playwright timeout", async () => {
  const wait = tool(registerPageTools, "wait", { page: async () => ({
    waitForURL: async (_, options) => assert.ok(options.timeout > 0 && options.timeout <= 1),
  }), after: async () => {} });
  await wait({ url: "done", seconds: 0 });
});
test("failed mock attachment can be retried and leaves no phantom rule", async () => {
  const mocks = new MockList();
  let attempts = 0;
  const page = { route: async () => { if (++attempts === 1) throw Error("failed"); } };
  await assert.rejects(mocks.add({ match: "a" }, [page]), /failed/);
  await mocks.add({ match: "b" }, [page]);
  assert.equal(attempts, 2);
  assert.deepEqual(mocks.entries.map(m => m.match), ["b"]);
});
test("failed target creation releases its page listener", async () => {
  const context = new EventEmitter();
  const pod = await Pod.launch({ contexts: () => [context], newBrowserCDPSession: async () => ({
    send: async () => { throw Error("failed"); },
  }) }, "test", "visible");
  await assert.rejects(pod.page(), /failed/);
  assert.equal(context.listenerCount("page"), 0);
});
test("invalid refs never reach the locator", async () => {
  await assert.rejects(new PageView().locate({ mainFrame: () => assert.fail("unexpected locator") }, "e1-invalid"), /invalid ref/i);
});
test("iframe headings do not consume the element budget", async () => {
  const frame = n => ({ frameElement: async () => ({ boundingBox: async () => ({ width: 10, height: 10 }) }),
    url: () => "about:blank", evaluate: async () => ({ lines: n ? ["item"] : [], items: n ? [{}] : [], hidden: 0 }) });
  const frames = [frame(0), frame(1), frame(2)];
  const read = await new PageView().read({ mainFrame: () => frames[0], frames: () => frames }, 2);
  assert.equal(read.items.length, 2);
  assert.equal(read.hidden, 0);
});
test("pre-existing page attributes cannot collide with generated refs", () => {
  class Element {}
  const elements = ["e1", null].map(ref => ({ getAttribute: k => k === "ref" ? ref : null, setAttribute() {},
    hasAttribute: () => false, tagName: "BUTTON", innerText: "ok",
    getBoundingClientRect: () => ({ width: 5, height: 5, top: 1, left: 1, bottom: 6, right: 6 }) }));
  const result = runInNewContext("(" + snapshotInPage + ")(args)", {
    args: { maxElements: 2, refAttr: "ref", prefix: "e", firstRef: 0, meta: false },
    window: {}, document: { querySelectorAll: () => elements }, getComputedStyle: () => ({ opacity: 1 }),
    innerWidth: 100, innerHeight: 100, HTMLInputElement: Element, HTMLTextAreaElement: Element,
    HTMLSelectElement: Element, HTMLAnchorElement: Element,
  });
  assert.equal(new Set(result.items.map(i => i.ref)).size, 2);
  assert.equal(result.lastRef, 2);
});

test("invalid station ports fail before startup", async t => {
  for (const port of ["0", "-1", "65536", "1.5", "abc"]) {
    env(t, "SPECILLUM_PORT", port);
    await assert.rejects(import("../dist/station.js?port=" + port), /SPECILLUM_PORT/);
  }
});
test("concurrent first calls share a single pod", async t => {
  const { Session } = await import("../dist/session.js");
  const { chromium } = await import("playwright-core");
  t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  const connect = t.mock.method(chromium, "connectOverCDP", async () => ({
    on() {}, contexts: () => [new EventEmitter()], newBrowserCDPSession: async () => ({}), isConnected: () => true,
  }));
  const session = new Session({ server: { getClientVersion() {} } });
  const [a,b] = await Promise.all([session.getPod(), session.getPod()]);
  assert.equal(connect.mock.callCount(), 1);
  assert.equal(a, b);
});
test("failed screencast start releases its frame listener", async () => {
  const pod = await Pod.launch({ contexts: () => [{}], newBrowserCDPSession: async () => ({}) }, "test", "visible");
  const session = Object.assign(new EventEmitter(), { send: async () => { throw Error("failed"); } });
  const page = {};
  pod.sessions.set(page, Promise.resolve(session));
  await assert.rejects(pod.screenshot(page), /failed/);
  assert.equal(session.listenerCount("Page.screencastFrame"), 0);
});
test("recipe list matches case-insensitive site filters", async t => {
  recipes(t);
  saveRecipe(demo);
  const list = tool(registerRecipeTools, "recipe", {});
  assert.match((await list({ action: "list", site: "A.Example.Test" })).content[0].text, /demo/);
});
test("recipe directory errors remain distinguishable from missing files", t => {
  const file = recipes(t);
  saveRecipe(demo);
  process.env.SPECILLUM_RECIPES = file;
  assert.throws(() => listRecipes(), err => err.code === "ENOTDIR" || err.code === "EINVAL");
});
test("Windows device basenames are refused before file I/O", { skip: process.platform !== "win32" }, async () => {
  const { registerFileTools } = await import("../dist/tools/files.js");
  const pdf = tool(registerFileTools, "pdf", {});
  await assert.rejects(pdf({ path: "COM1.report.pdf" }), /reserved/i);
});
test("relative redirect headers mask secret query values", async () => {
  const har = new HarRecorder("unused");
  har.add({ method: () => "GET", url: () => "https://example.test/",
    timing: () => ({ startTime: 0, responseStart: 5, responseEnd: 10 }),
    allHeaders: async () => ({}), sizes: async () => ({}),
    response: async () => ({ status: () => 302, statusText: () => "Found", headerValue: async () => null,
      allHeaders: async () => ({ location: "/home?token=hidden" }) }),
  });
  const { json, count } = await har.finish();
  assert.equal(count, 1);
  assert.doesNotMatch(json, /hidden/);
});

test("station reports spawn errors immediately and releases the lock", async t => {
  const { default: cp } = await import("node:child_process");
  const { syncBuiltinESMExports } = await import("node:module");
  const { existsSync } = await import("node:fs");
  const { ensureStation } = await import("../dist/station.js");
  const dir = recipes(t);
  env(t, "SPECILLUM_PROFILE", dir);
  env(t, "SPECILLUM_CHROME", join(dir, "missing.exe"));
  let calls = 0;
  t.mock.method(globalThis, "fetch", async () => ({ ok: ++calls > 1 }));
  const spawn = t.mock.method(cp, "spawn", () => {
    const child = Object.assign(new EventEmitter(), { unref() {} });
    child.on("error", () => {});
    queueMicrotask(() => child.emit("error", Error("synthetic launch failure")));
    return child;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(ensureStation(), /synthetic launch failure/);
    assert.ok(!existsSync(dir + ".lock"));
  } finally {
    spawn.mock.restore();
    syncBuiltinESMExports();
  }
});
