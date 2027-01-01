// npm run build && node test/offline.mjs — no browser or station required.
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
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

test("OAuth fragment credentials are masked without rewriting unrelated fields", () => {
  assert.equal(
    redactUrl("https://example.test/cb?ok=1#access_token=one&state=a%20b&id%5Ftoken=two&access_token=three"),
    "https://example.test/cb?ok=1#access_token=[redacted]&state=a%20b&id%5Ftoken=[redacted]&access_token=[redacted]",
  );
});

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
test("a late body cannot replace a newer response in network limit=1", async () => {
  const network = new NetworkLog();
  const page = {};
  const request = (path, body) => ({
    method: () => "GET", url: () => "https://example.test/" + path,
    response: async () => ({ headerValue: async () => "application/json", status: () => 200, body }),
  });
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const first = network.add(page, request("first", () => pending));
  await network.add(page, request("second", async () => Buffer.from("2")));
  release(Buffer.from("1"));
  await first;
  const list = tool(registerDataTools, "network", { getPod: async () => ({ network, pages: [page] }) });
  assert.match((await list({ limit: 1 })).content[0].text, /second/);
  assert.deepEqual(network.entries.map(c => c.json), [1, 2]);
});
test("a delayed oldest response cannot evict a newer one from a full log", async () => {
  const log = new NetworkLog();
  const res = { headerValue: async () => "text/plain", status: () => 200 };
  const req = { response: async () => res, method: () => "GET", url: () => "https://example.test/" };
  let release;
  const first = log.add({}, { ...req, response: () => new Promise(resolve => { release = resolve; }) });
  for (let i = 0; i < 150; i++) await log.add({}, req);
  const retained = [...log.entries];
  release(res);
  await first;
  assert.equal(log.entries.length, 150);
  assert.deepEqual(log.entries, retained);
});
test("network JSON accepts UTF-8 BOM and CRLF", async () => {
  assert.deepEqual((await capture(Buffer.from('\uFEFF{\r\n"x":1}'))).json, { x: 1 });
});
test("invalid UTF-8 is not silently changed into valid JSON", async () => {
  assert.equal((await capture(Buffer.from([34,255,34]))).skipped, "invalid JSON");
  assert.equal((await capture(Buffer.from("{"))).skipped, "invalid JSON");
  assert.equal((await capture(Buffer.from('"�"'))).json, "�");
});
test("a throwing framework getter does not hide later embedded data", () => {
  const blocks = runInNewContext("(" + embeddedDataInPage + ")()", {
    document: { querySelectorAll: () => [] },
    window: { get __NUXT__() { throw Error("not ready"); }, __INITIAL_STATE__: 42 },
  });
  assert.equal(blocks[0].text, "42");
});
test("embedded script media types accept case and parameters but exclude JSONP", () => {
  const scripts = ["Application/LD+JSON", "application/json; charset=utf-8", "application/jsonp"]
    .map(type => ({ type, textContent: "42", getAttribute: () => null }));
  const blocks = runInNewContext("(" + embeddedDataInPage + ")()", {
    document: { querySelectorAll: () => scripts },
    window: {},
  });
  assert.deepEqual(Array.from(blocks, b => b.kind), ["json-ld", "script(application/json)"]);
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

test("navigation trims pasted URLs before inferring a scheme", async () => {
  const { toUrl } = await import("../dist/tools/navigation.js");
  assert.equal(toUrl(" \thttps://example.test/a b\n"), "https://example.test/a b");
  assert.equal(toUrl(" localhost:3000 "), "http://localhost:3000");
  assert.throws(() => toUrl("  "), /url/i);
});
test("evaluate accepts an expression ending in a line comment", async () => {
  const { registerDebugTools } = await import("../dist/tools/debug.js");
  const evaluate = tool(registerDebugTools, "evaluate", { page: async () => ({ evaluate: code => runInNewContext(code) }) });
  assert.equal((await evaluate({ expression: "6 * 7 // answer" })).content[0].text, "42");
});
test("append moves past the final line of a multiline editor", async () => {
  const { registerInteractTools } = await import("../dist/tools/interact.js");
  let value = "first\nlast", cursor = 1;
  const keyboard = {
    press(key) { cursor = key === "Control+End" || key === "Meta+ArrowDown" ? value.length : value.indexOf("\n"); },
    insertText(text) { value = value.slice(0, cursor) + text + value.slice(cursor); },
  };
  const type = tool(registerInteractTools, "type", {
    locate: async () => ({ p: { keyboard }, loc: { click() {} } }), after() {},
  });
  await type({ ref: "e1", text: "!", append: true });
  assert.equal(value, "first\nlast!");
});
test("click blocker lookup has a timeout if the target disappeared", async () => {
  const { clickOn } = await import("../dist/actions.js");
  let timeout;
  await clickOn({
    async click({ trial }) { if (trial) throw Error("gone"); },
    async scrollIntoViewIfNeeded() {},
    async evaluate(_, arg, options) { timeout = options?.timeout; throw Error("gone"); },
  }, "e1");
  assert.ok(timeout > 0 && timeout <= 4000);
});
test("recipe run validates steps from disk before accessing a pod", async t => {
  writeFileSync(recipes(t), JSON.stringify({ ...demo, steps: [{ do: "click_at", x: 1, y: 2 }] }));
  const run = tool(registerRecipeTools, "recipe", { getPod() { assert.fail("opened a pod"); } });
  await assert.rejects(run({ action: "run", name: "demo" }), /must be followed by expect/);
});
test("failed recipe replacement leaves no temporary file", async t => {
  const { mkdirSync, readdirSync } = await import("node:fs");
  mkdirSync(recipes(t));
  assert.throws(() => saveRecipe(demo));
  assert.deepEqual(readdirSync(process.env.SPECILLUM_RECIPES), ["demo.json"]);
});
test("concurrent page calls share one window and retry after failure", async () => {
  const pod = await Pod.launch({ contexts: () => [{}], newBrowserCDPSession: async () => ({}) }, "test", "visible");
  let calls = 0;
  pod.openWindow = async () => { if (++calls === 1) throw Error("failed"); return {}; };
  await assert.rejects(pod.page(), /failed/);
  const [a, b] = await Promise.all([pod.page(), pod.page()]);
  assert.equal(calls, 2);
  assert.equal(a, b);
});
test("context close rejects a pending window and removes listeners", async () => {
  const context = Object.assign(new EventEmitter(), { pages: () => [] });
  const cdp = { send: async () => ({ targetId: "gone" }) };
  const pod = await Pod.launch({ contexts: () => [context], newBrowserCDPSession: async () => cdp }, "test", "visible");
  const pending = pod.page();
  context.emit("close");
  await assert.rejects(Promise.race([pending, new Promise(resolve => setImmediate(resolve))]), /closed/);
  assert.equal(context.listenerCount("page"), 0);
  assert.equal(context.listenerCount("close"), 0);
});

test("closing a background tab preserves the active tab", async () => {
  const { registerPodTools } = await import("../dist/tools/pod.js");
  const pod = await Pod.launch({ contexts: () => [{}], newBrowserCDPSession: async () => ({}) }, "test", "visible");
  for (let i = 0; i < 3; i++) {
    const page = Object.assign(new EventEmitter(), { title: async () => String(i), url: () => "about:blank",
      close: async () => page.emit("close") });
    pod.context.newCDPSession = async () => { throw Error("unavailable"); };
    pod.adopt(page);
  }
  const active = pod.select(0);
  const tabs = tool(registerPodTools, "tabs", { getPod: async () => pod });
  await tabs({ action: "close", index: 1 });
  assert.equal(pod.pages[pod.activeIndex()], active);
  await assert.rejects(tabs({ action: "close", index: 5 }), /No tab 5/);
});
test("page switches during initialization wait for the new tab's session", async () => {
  const pod = await Pod.launch({ contexts: () => [{}], newBrowserCDPSession: async () => ({}) }, "test", "visible");
  const first = { isClosed: () => false }, next = { isClosed: () => false };
  pod.pages.push(first, next);
  pod.select(0);
  let ready = false;
  pod.sessions.set(next, new Promise(resolve => setImmediate(() => { ready = true; resolve(); })));
  const pending = pod.page();
  pod.select(1);
  assert.equal(await pending, next);
  assert.ok(ready);
});
test("popup wait rejection is handled even if window.open fails", async () => {
  const pod = await Pod.launch({ contexts: () => [{}], newBrowserCDPSession: async () => ({}) }, "test", "visible");
  const opener = { isClosed: () => false, waitForEvent: () => Promise.reject(Error("popup canceled")) };
  pod.pages.push(opener);
  pod.select(0);
  pod.sessions.set(opener, Promise.resolve({ send: async () => { throw Error("trigger failed"); } }));
  await assert.rejects(pod.newTab(), /popup canceled|trigger failed/);
  await new Promise(resolve => setImmediate(resolve));
});
test("failed upload click still handles the pending file chooser rejection", async () => {
  const { registerFileTools } = await import("../dist/tools/files.js");
  const loc = { evaluate: async () => false, click: async ({ trial }) => { if (!trial) throw Error("click failed"); } };
  const p = { waitForEvent: async () => { throw Error("chooser canceled"); } };
  const upload = tool(registerFileTools, "upload", { locate: async () => ({ p, loc }) });
  await assert.rejects(upload({ ref: "e1", paths: ["package.json"] }), /click failed/);
  await new Promise(resolve => setImmediate(resolve));
});
test("zero-second recipe expect checks once without sleeping", async t => {
  recipes(t);
  saveRecipe({ ...demo, steps: [{ do: "expect", text: "missing", seconds: 0 }] });
  t.mock.method(Date, "now", () => 100);
  const page = { url: () => "https://example.test/", frames: () => [], waitForTimeout() { throw Error("unexpected sleep"); } };
  const run = tool(registerRecipeTools, "recipe", { getPod: async () => ({ page: async () => page }), pages: { snapshot: async () => "" } });
  await assert.rejects(run({ action: "run", name: "demo" }), /within 0s/);
});

test("station rechecks readiness when a competing launch releases its lock before stat", async t => {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { ensureStation } = await import("../dist/station.js");
  const dir = recipes(t);
  env(t, "SPECILLUM_PROFILE", dir);
  let probes = 0;
  t.mock.method(globalThis, "fetch", async () => ({ ok: ++probes > 1 }));
  const open = t.mock.method(fs, "openSync", path => {
    assert.equal(path, dir + ".lock");
    throw Object.assign(Error("lock exists"), { code: "EEXIST" });
  });
  syncBuiltinESMExports();
  try {
    await ensureStation();
    assert.equal(probes, 2);
  } finally {
    open.mock.restore();
    syncBuiltinESMExports();
  }
});
test("overlapping shutdown signals wait for a single session close", async t => {
  const { runServer } = await import("../dist/server.js");
  const { Session } = await import("../dist/session.js");
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  env(t, "SPECILLUM_KEEP_POD", "0");
  t.mock.method(McpServer.prototype, "connect", async () => {});
  const close = t.mock.method(Session.prototype, "close", async () => {});
  const exit = t.mock.method(process, "exit", () => {});
  const events = [[process.stdin, "close"], [process, "SIGINT"], [process, "SIGTERM"]];
  const before = events.map(([target, key]) => target.listeners(key));
  await runServer();
  const added = events.map(([target, key], i) => target.listeners(key).filter(fn => !before[i].includes(fn)));
  events.forEach(([target, key], i) => added[i].forEach(fn => target.off(key, fn)));
  await Promise.all([added[0][0](), added[2][0]()]);
  assert.equal(close.mock.callCount(), 1);
  assert.equal(exit.mock.callCount(), 1);
});

test("pod shutdown closes a first window that is still opening", async () => {
  const cdp = { detach: async () => {} };
  const pod = await Pod.launch({ contexts: () => [{}], newBrowserCDPSession: async () => cdp }, "test", "visible");
  let closed = false;
  pod.openWindow = async () => {
    await new Promise(resolve => setImmediate(resolve));
    const page = { close: async () => { closed = true; } };
    pod.pages.push(page);
    return page;
  };
  await Promise.all([pod.newTab(), pod.close()]);
  assert.ok(closed);
});
test("window target that never appears times out and releases listeners", async t => {
  const context = Object.assign(new EventEmitter(), { pages: () => [] });
  const cdp = { send: async () => ({ targetId: "missing" }) };
  const pod = await Pod.launch({ contexts: () => [context], newBrowserCDPSession: async () => cdp }, "test", "visible");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = pod.page();
  t.mock.timers.tick(30_000);
  await assert.rejects(pending, /timed out/i);
  assert.equal(context.listenerCount("page"), 0);
  assert.equal(context.listenerCount("close"), 0);
});
test("HAR masks credentials in network-path redirects", async () => {
  const har = new HarRecorder("unused");
  har.add({
    method: () => "GET", url: () => "https://example.test/",
    timing: () => ({ startTime: 0, responseStart: 0, responseEnd: 1 }),
    allHeaders: async () => ({}), sizes: async () => ({}),
    response: async () => ({
      status: () => 302, statusText: () => "Found", headerValue: async () => null,
      allHeaders: async () => ({ location: "//hidden:hidden@example.test/path?token=hidden" }),
    }),
  });
  const { json, count } = await har.finish();
  assert.equal(count, 1);
  assert.equal(JSON.parse(json).log.entries[0].response.headers[0].value,
    "//[redacted]:[redacted]@example.test/path?token=[redacted]");
});

test("failed popup trigger detaches the temporary CDP session", async () => {
  let detached = 0;
  const context = { newCDPSession: async () => ({
    send: async () => { throw Error("trigger failed"); },
    detach: async () => { detached++; },
  }) };
  const pod = await Pod.launch({ contexts: () => [context], newBrowserCDPSession: async () => ({}) }, "test", "visible");
  pod.pages.push({ isClosed: () => false, waitForEvent: async () => new EventEmitter() });
  pod.select(0);
  await assert.rejects(pod.newTab(), /trigger failed/);
  assert.equal(detached, 1);
});

test("requested tab preserves an earlier unsolicited popup notice", async () => {
  const context = { newCDPSession: async () => { throw Error("unavailable"); } };
  const pod = await Pod.launch({ contexts: () => [context], newBrowserCDPSession: async () => ({}) }, "test", "visible");
  const opener = pod.adopt(Object.assign(new EventEmitter(), { isClosed: () => false }));
  opener.emit("popup", new EventEmitter());
  pod.select(0);
  const popup = new EventEmitter();
  opener.waitForEvent = async () => popup;
  pod.sessions.set(opener, Promise.resolve({ send: async () => opener.emit("popup", popup) }));
  await pod.newTab();
  assert.deepEqual(pod.drainNotes(), ["page opened a new tab [1]; it is now the active tab"]);
});

test("relative HAR redirects mask fragment credentials without a query", async () => {
  const har = new HarRecorder("unused");
  har.add({ method: () => "GET", url: () => "https://example.test/",
    timing: () => ({ startTime: 0, responseStart: 1, responseEnd: 2 }),
    allHeaders: async () => ({}), sizes: async () => ({}),
    response: async () => ({ status: () => 302, statusText: () => "Found", headerValue: async () => null,
      allHeaders: async () => ({ location: "../cb#access_token=hidden&state=ok" }) }),
  });
  const { json } = await har.finish();
  assert.equal(JSON.parse(json).log.entries[0].response.headers[0].value, "../cb#access_token=[redacted]&state=ok");
});

test("fragment form values mask encoded bearer credentials", () => {
  assert.equal(redactUrl("https://example.test/#note=Bearer%20abcdefghijklmnop&state=a%20b"),
    "https://example.test/#note=[redacted]&state=a%20b");
});

test("Windows recipe names reject reserved devices before file access", { skip: process.platform !== "win32" }, async () => {
  const { validateRecipe } = await import("../dist/recipes.js");
  for (const name of ["con", "aux", "prn", "nul", "com1", "lpt9"])
    assert.throws(() => validateRecipe({ ...demo, name }), /reserved/i);
  validateRecipe({ ...demo, name: "console" });
});

function iframePage(box, dispose) {
  const main = { evaluate: async () => ({ lines: [], items: [], hidden: 0 }) };
  const sub = { frameElement: async () => ({ boundingBox: box, dispose }),
    evaluate: async () => ({ lines: [], items: [], hidden: 0 }) };
  return { mainFrame: () => main, frames: () => [main, sub] };
}

test("iframe handles are released even when boundingBox fails", async () => {
  let disposed = 0;
  await new PageView().read(iframePage(async () => { throw Error("detached"); }, async () => { disposed++; }), 5);
  assert.equal(disposed, 1);
});

test("fast iframe reads cancel their timeout", async t => {
  const timers = new Set();
  const original = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (...args) => {
    const timer = original(...args);
    timers.add(timer);
    return timer;
  });
  const clear = globalThis.clearTimeout;
  t.mock.method(globalThis, "clearTimeout", timer => { timers.delete(timer); clear(timer); });
  await new PageView().read(iframePage(async () => ({ width: 20, height: 20 }), async () => {}), 5);
  assert.equal(timers.size, 0);
});

test("changes snapshot reports a changed hidden count", async () => {
  const view = new PageView();
  let hidden = 0;
  const frame = { evaluate: async () => ({ lines: ["[e1] button"], items: [{}], hidden, doc: "same", meta: "title" }) };
  const page = { mainFrame: () => frame };
  await view.view(page, { maxElements: 1 });
  hidden = 2;
  assert.match(await view.view(page, { maxElements: 1, changes: true }), /2 more elements/);
});

test("console masks credentials that straddle the log length limit", async () => {
  const { ConsoleLog } = await import("../dist/records.js");
  const { registerDebugTools } = await import("../dist/tools/debug.js");
  const log = new ConsoleLog();
  const page = {};
  log.add(page, "log", " ".repeat(480) + "Bearer abcdefghijklmnopqrst");
  const read = tool(registerDebugTools, "console", { getPod: async () => ({ console: log, pages: [page] }) });
  const result = await read({});
  assert.match(result.content[0].text, /\[redacted\]/);
  assert.doesNotMatch(result.content[0].text, /abcdef/);
});

test("station probes release unread response bodies", async t => {
  const { ensureStation } = await import("../dist/station.js");
  const response = new Response("synthetic version");
  t.mock.method(globalThis, "fetch", async () => response);
  await ensureStation();
  assert.equal(response.bodyUsed, true);
});

test("PDF outputs reject directory paths before accessing the page", async t => {
  const { registerFileTools } = await import("../dist/tools/files.js");
  const pdf = tool(registerFileTools, "pdf", { page() { assert.fail("accessed page"); } });
  const file = recipes(t) + ".pdf";
  for (const suffix of process.platform === "win32" ? ["/", "\\"] : ["/"])
    await assert.rejects(pdf({ path: file + suffix }), /file name/i);
});

test("screenshot cleanup removes only its own overlay on an ID collision", async () => {
  const { annotateInPage } = await import("../dist/snapshot.js");
  const original = { id: "__specillum-labels", remove() { nodes.delete(this); } };
  const nodes = new Set([original]);
  const document = {
    getElementById: id => [...nodes].find(node => node.id === id) ?? null,
    createElement: () => ({ style: {}, remove() { nodes.delete(this); } }),
    querySelectorAll: () => [],
    documentElement: { append: node => nodes.add(node) },
  };
  const annotate = runInNewContext("(" + annotateInPage.toString() + ")", { document });
  annotate({ refAttr: "data-specillum-ref", on: true });
  assert.equal(nodes.size, 2);
  annotate({ refAttr: "data-specillum-ref", on: false });
  assert.deepEqual([...nodes], [original]);
});

test("a shadow host is not blocked by its own internal control", async () => {
  const { blockerInPage } = await import("../dist/snapshot.js");
  const inner = { tagName: "BUTTON" };
  const host = {
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 10, height: 10 }),
    contains: () => false, shadowRoot: { elementFromPoint: () => inner },
  };
  const blocker = runInNewContext("(" + blockerInPage.toString() + ")", { document: { elementFromPoint: () => host } });
  assert.equal(blocker(host), null);
});

test("page_data lists JSON null distinctly from an object", async () => {
  const page = { evaluate: async () => [{ kind: "script", text: "null" }] };
  const list = tool(registerDataTools, "page_data", { page: async () => page });
  assert.match((await list({})).content[0].text, /4 chars null$/);
});

// The first copy is hidden, the second is visible.
function duplicateText() {
  const matches = visible => ({
    filter: opts => matches(opts.visible),
    first: () => ({
      isVisible: async () => visible,
      waitFor: async ({ state = "visible" }) => {
        if (visible !== (state === "visible")) throw Error("timeout");
      },
    }),
  });
  return matches(false);
}

test("wait considers visible duplicates for both text and gone", async () => {
  const wait = tool(registerPageTools, "wait", { page: async () => ({ getByText: duplicateText }), after() {} });
  await assert.rejects(wait({ gone: "Loading" }), /timeout/);
  await wait({ text: "Loading" });
});

test("recipe expect finds visible text after a hidden copy in a frame", async t => {
  recipes(t);
  saveRecipe({ ...demo, steps: [{ do: "expect", text: "Ready", seconds: 0 }] });
  const page = { url: () => "https://example.test/", frames: () => [{ getByText: duplicateText }] };
  const run = tool(registerRecipeTools, "recipe", { getPod: async () => ({ page: async () => page }), pages: { snapshot: async () => "" }, after() {} });
  await run({ action: "run", name: "demo" });
});

test("click_at never repeats a click after navigation replaces the document", async t => {
  recipes(t);
  const viewport = { width: 800, height: 600 };
  saveRecipe({ ...demo, viewport, steps: [{ do: "click_at", x: 1, y: 2 }, { do: "expect", text: "Done" }] });
  let clicks = 0;
  let context = { window: {}, innerWidth: 800, innerHeight: 600, document: { elementFromPoint: () => null }, addEventListener() {} };
  const page = {
    url: () => "https://example.test/",
    evaluate: async (fn, arg) => runInNewContext("(" + fn.toString() + ")", context)(arg),
    mouse: { click: async () => { clicks++; context = { ...context, window: {} }; } },
    waitForTimeout: async () => {},
    frames: () => [{ getByText: () => ({ filter() { return this; }, first() { return this; }, isVisible: async () => true }) }],
  };
  const run = tool(registerRecipeTools, "recipe", { getPod: async () => ({ page: async () => page, settle() {} }), pages: { snapshot: async () => "" }, after() {} });
  await run({ action: "run", name: "demo" });
  assert.equal(clicks, 1);
});

test("failed mock add rolls back a slower successful route registration", async () => {
  const mocks = new MockList();
  let attached = false;
  const slow = {
    route: async () => { await new Promise(resolve => setImmediate(resolve)); attached = true; },
    unroute: async () => { attached = false; },
  };
  await assert.rejects(mocks.add({ match: "demo" }, [slow, { route: async () => { throw Error("closed"); } }]), /closed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(attached, false);
});

test("changes snapshot notices an iframe URL change with identical controls", async () => {
  const view = new PageView();
  const page = iframePage(async () => ({ width: 20, height: 20 }), async () => {});
  const sub = page.frames()[1];
  let url = "https://example.test/first";
  sub.url = () => url;
  sub.evaluate = async () => ({ lines: ["[f1e1] button"], items: [{}], hidden: 0 });
  await view.view(page);
  url = "https://example.test/second";
  assert.match(await view.view(page, { changes: true }), /iframe f1: https:\/\/example\.test\/second/);
  assert.match(await view.view(page, { changes: true }), /unchanged/);
});

test("invalid window dimensions fail before allocating a CDP session", async t => {
  const browser = { contexts: () => [{}], newBrowserCDPSession: async () => { throw Error("unexpected CDP"); } };
  env(t, "SPECILLUM_WINDOW", "1280x900");
  for (const size of ["800", "800x", "800x600x1", "0x600", "-1x600", "800x1.5", "NaNx600"]) {
    process.env.SPECILLUM_WINDOW = size;
    const { Pod } = await import("../dist/pod.js?size=" + size);
    await assert.rejects(Pod.launch(browser, "demo", "visible"), /SPECILLUM_WINDOW/);
  }
});

test("an empty SPECILLUM_RECIPES means the default directory, not the working directory", t => {
  const dir = mkdtempSync(join(process.cwd(), ".offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  env(t, "SPECILLUM_PROFILE", join(dir, "profile"));
  env(t, "SPECILLUM_RECIPES", "");
  saveRecipe(demo);
  assert.ok(existsSync(join(dir, "recipes", "demo.json")));
  assert.deepEqual(listRecipes().map(r => r.name), ["demo"]);
});
test("recipe list survives a damaged or stray file and names it", async t => {
  const dir = join(recipes(t), "..");
  saveRecipe(demo);
  writeFileSync(join(dir, "broken.json"), "{not json");
  writeFileSync(join(dir, "shape.json"), JSON.stringify({ name: "shape" }));
  writeFileSync(join(dir, "Notes Copy.json"), "{}");
  mkdirSync(join(dir, "folder.json"));
  assert.deepEqual(listRecipes().map(r => r.name), ["demo"]);
  const out = (await tool(registerRecipeTools, "recipe", {})({ action: "list" })).content[0].text;
  assert.match(out, /^demo on example\.test, 1 steps$/m);
  for (const name of ["broken.json", "shape.json", "folder.json"]) assert.ok(out.includes(name), name);
  assert.match(out, /Notes Copy\.json \(not a recipe name\)/);
  const none = (await tool(registerRecipeTools, "recipe", {})({ action: "list", site: "other.test" })).content[0].text;
  assert.match(none, /^No recipes saved yet\./);
});
test("a copied recipe file is listed under the name that runs it", t => {
  writeFileSync(join(recipes(t), "..", "copy.json"), JSON.stringify(demo));
  assert.deepEqual(listRecipes().map(r => r.name), ["copy"]);
  assert.deepEqual(loadRecipe("copy"), { ...demo, name: "copy" });
});
test("a damaged recipe can still be deleted, and a missing one is named", async t => {
  const file = recipes(t);
  writeFileSync(file, "{not json");
  const recipe = tool(registerRecipeTools, "recipe", {});
  assert.match((await recipe({ action: "delete", name: "demo" })).content[0].text, /deleted recipe demo/);
  assert.ok(!existsSync(file));
  await assert.rejects(recipe({ action: "delete", name: "demo" }), /No recipe named demo/);
});
test("a missing SPECILLUM_UPLOAD_DIRS entry does not block the other directories", async t => {
  const { registerFileTools } = await import("../dist/tools/files.js");
  // Outside the working directory, so only the listed directories can allow it.
  const dir = mkdtempSync(join(tmpdir(), "specillum-offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "a.txt");
  writeFileSync(file, "x");
  env(t, "SPECILLUM_UPLOAD_DIRS", [join(dir, "gone"), dir].join(delimiter));
  let sent;
  const input = { setInputFiles: async files => { sent = files; } };
  const frame = { locator: () => ({ count: async () => 1, nth: () => input }) };
  const upload = tool(registerFileTools, "upload", { page: async () => ({ frames: () => [frame] }), after: async note => note });
  assert.equal(await upload({ paths: [file] }), "uploaded a.txt");
  assert.deepEqual(sent, [realpathSync(file)]);
  process.env.SPECILLUM_UPLOAD_DIRS = join(dir, "gone");
  await assert.rejects(upload({ paths: [file] }), /outside the directories uploads may come from/);
});
test("an empty SPECILLUM_POD still labels the pod after its client", async t => {
  env(t, "SPECILLUM_POD", "");
  const { Session } = await import("../dist/session.js");
  const { chromium } = await import("playwright-core");
  t.mock.method(globalThis, "fetch", async () => ({ ok: true }));
  t.mock.method(chromium, "connectOverCDP", async () => ({
    on() {}, contexts: () => [new EventEmitter()], newBrowserCDPSession: async () => ({}), isConnected: () => true,
  }));
  const session = new Session({ server: { getClientVersion: () => ({ name: "claude" }) } });
  assert.match((await session.getPod()).label, /^claude-/);
});
test("network JSON in a declared legacy charset is read, and UTF-8 still comes first", async () => {
  const as = async (bytes, contentType) => {
    const log = new NetworkLog();
    const res = { headerValue: async () => contentType, status: () => 200, body: async () => bytes };
    await log.add({}, { response: async () => res, method: () => "GET", url: () => "https://example.test" });
    return log.entries[0];
  };
  // {"k":"한글"} in EUC-KR.
  const eucKr = Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x22, 0xc7, 0xd1, 0xb1, 0xdb, 0x22, 0x7d]);
  assert.deepEqual((await as(eucKr, 'application/json; Charset="EUC-KR"')).json, { k: "한글" });
  assert.deepEqual((await as(eucKr, "application/json;charset=euc-kr; x=1")).json, { k: "한글" });
  for (const type of ["application/json", "application/json; charset=utf-8", "application/json; charset=no-such-charset"])
    assert.equal((await as(eucKr, type)).skipped, "invalid JSON", type);
  // A UTF-8 body with a wrong label is what fetch would still read correctly.
  assert.deepEqual((await as(Buffer.from('{"k":"한글"}'), "application/json; charset=iso-8859-1")).json, { k: "한글" });
});
test("a redirect URL carried in a parameter has its own credentials masked", () => {
  assert.equal(
    redactUrl("https://a.test/login?next=https%3A%2F%2Fb.test%2Fcb%3Faccess_token%3Dabc123%26x%3D1&y=2"),
    "https://a.test/login?next=https%3A%2F%2Fb.test%2Fcb%3Faccess_token%3D[redacted]%26x%3D1&y=2",
  );
  const fragment = redactUrl("https://a.test/#next=https%3A%2F%2Fb.test%2Fcb%3Ftoken%3Dabc123&state=a%20b");
  assert.doesNotMatch(fragment, /abc123/);
  assert.match(fragment, /^https:\/\/a\.test\/#next=https.*token%3D\[redacted\]&state=a%20b$/);
  // A target with nothing to mask is left exactly as it was sent.
  const plain = "https://a.test/login?next=https%3A%2F%2Fb.test&y=a%20b#next=https%3A%2F%2Fb.test";
  assert.equal(redactUrl(plain), plain);
  // Nesting is followed only so far, and never loops.
  let deep = "https://z.test/?token=abc123";
  for (let i = 0; i < 6; i++) deep = "https://a.test/?next=" + encodeURIComponent(deep);
  assert.equal(typeof redactUrl(deep), "string");
});
test("a ref is accepted in the bracketed form the snapshot prints", async () => {
  const selectors = [];
  const frame = {
    isDetached: () => false, page: () => page,
    locator: selector => { selectors.push(selector); return { count: async () => 1, first: () => "found" }; },
  };
  const page = { mainFrame: () => frame };
  const view = new PageView();
  for (const ref of ["[e12]", " e12\n", "[ e12 ]"]) assert.equal(await view.locate(page, ref), "found", ref);
  assert.deepEqual(selectors, Array(3).fill('[data-specillum-ref="e12"]'));
  for (const ref of ["[e12", "[]", "[[e12]]", "e12]", ""]) await assert.rejects(view.locate(page, ref), /invalid ref/i, ref);
  assert.equal(selectors.length, 3);
});
test("an international site name matches its punycode hostname", () => {
  assert.ok(onSite("https://한국.kr/path", "한국.kr"));
  assert.ok(onSite("https://www.xn--3e0b707e.kr/", "한국.KR"));
  assert.ok(!onSite("https://example.test/", "한국.kr"));
  assert.ok(!onSite("https://xn--3e0b707e.kr.example.test/", "한국.kr"));
  assert.ok(onSite("https://a.example.test", "Example.Test"));
});
test("append uses the end-of-text shortcut of the platform", async () => {
  const { endOfTextKey } = await import("../dist/tools/interact.js");
  assert.equal(endOfTextKey("darwin"), "Meta+ArrowDown");
  assert.equal(endOfTextKey("win32"), "Control+End");
  assert.equal(endOfTextKey("linux"), "Control+End");
  const pressed = [];
  const type = tool((await import("../dist/tools/interact.js")).registerInteractTools, "type", {
    locate: async () => ({ p: { keyboard: { press: key => pressed.push(key), insertText() {} } }, loc: { click() {} } }), after() {},
  });
  await type({ ref: "e1", text: "!", append: true });
  assert.deepEqual(pressed, [endOfTextKey()]);
});
