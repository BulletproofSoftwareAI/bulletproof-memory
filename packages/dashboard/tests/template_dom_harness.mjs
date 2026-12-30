// Run one dashboard template's <script> against a fake DOM and report what it did.
//
//   node template_dom_harness.mjs <template.html> <responses.json>
//
// responses.json maps a URL prefix to the JSON body fetch() returns for it.
// Any write to innerHTML/outerHTML or call to insertAdjacentHTML/document.write is
// recorded in `html_sinks` (with the value written) instead of being parsed; every
// textContent/title set on an element is collected in `texts`. Prints one JSON object.
// With "__click": true in responses.json, every click listener the page registered is
// then called once, so what a row renders when it is opened (a modal) is covered too.
// "__press": [labels] then presses the newest button with each label, in order (confirm()
// answers yes); every alert() is collected in `alerts`.
import { readFileSync } from "node:fs";
import vm from "node:vm";

// A <script> element as a browser reads one: any case, with attributes, and closed by any
// end tag a browser accepts ("</script >", "</SCRIPT foo>"). Every "<script" in the text
// must open one of the elements read, so a block written another way fails the run
// instead of going unexecuted (and its HTML sinks unrecorded).
function inlineScripts(text, where) {
  const found = [...text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\b[^>]*>/gi)];
  const opened = (text.match(/<script\b/gi) ?? []).length;
  if (found.length !== opened) throw new Error(`${where}: ${opened} <script> tags, ${found.length} read`);
  return found.filter((s) => !/\bsrc\s*=/i.test(s[1])).map((s) => s[2]);
}

const [templatePath, responsesPath] = process.argv.slice(2);
const html = readFileSync(templatePath, "utf8");
// summary.html's script carries one Jinja expression; it is filled from responses.json.
const pageScripts = inlineScripts(html.replace(/\{\{\s*api_endpoint\s*\|\s*tojson\s*\}\}/g, () => JSON.stringify(JSON.parse(readFileSync(process.argv[3], "utf8")).__endpoint ?? "/api/tiers")),
  templatePath);
if (pageScripts.length === 0) throw new Error("no inline <script> in " + templatePath);
const responses = JSON.parse(readFileSync(responsesPath, "utf8"));

const htmlSinks = [];
const all = [];
const clickListeners = [];

function el(tag) {
  const node = {
    tagName: tag, children: [], style: {}, className: "", value: "", _text: "", _title: undefined,
    appendChild(c) { this.children.push(c); return c; },
    replaceChildren(...cs) { this.children = cs; },
    removeChild(c) { this.children = this.children.filter((x) => x !== c); return c; },
    get firstChild() { return this.children[0] ?? null; },
    insertAdjacentHTML(_pos, v) { htmlSinks.push(String(v)); },
    setAttribute(k, v) { this["attr_" + k] = String(v); },
    addEventListener(type, fn) { if (type === "click") clickListeners.push([this, fn]); },
    get options() { return this.children; },
    focus() {},
  };
  Object.defineProperty(node, "textContent", { get() { return this._text; }, set(v) { this._text = String(v); } });
  Object.defineProperty(node, "title", { get() { return this._title; }, set(v) { this._title = String(v); } });
  for (const sink of ["innerHTML", "outerHTML"]) {
    Object.defineProperty(node, sink, { get() { return ""; }, set(v) { htmlSinks.push(String(v)); } });
  }
  all.push(node);
  return node;
}

const byKey = new Map();
const lookup = (key) => { if (!byKey.has(key)) byKey.set(key, el("stub:" + key)); return byKey.get(key); };
// Explorer reads these two <select> values before it fetches rows.
lookup("kind").value = responses.__kind ?? "qdrant";
lookup("target").value = responses.__target ?? "claude_memories";
// Search reads this field when its button is pressed.
lookup("search-query").value = responses.__query ?? "";

const document = {
  createElement: (t) => el(t),
  createTextNode: (s) => { const n = el("#text"); n.textContent = s; return n; },
  getElementById: (id) => lookup(id),
  querySelector: (sel) => lookup(sel),
  write: (v) => htmlSinks.push(String(v)),
};

const fetched = [];
const sent = [];
const alerts = [];
const confirms = []; // "__yes": n answers only the first n with yes
async function fetch(url, init) {
  fetched.push(String(url));
  if (init?.body) sent.push({ url: String(url), body: String(init.body) });
  const key = Object.keys(responses).filter((k) => !k.startsWith("__") && String(url).startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  if (key === undefined) throw new Error("unexpected fetch " + url);
  // A body with "__http_status" is answered with that status (ok false unless 2xx).
  const body = structuredClone(responses[key]);
  const status = body && typeof body === "object" && "__http_status" in body ? body.__http_status : 200;
  if (body && typeof body === "object") delete body.__http_status;
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

// The page runs inside layout.html, which defines BASE and READ_ONLY (rendered by Jinja;
// here with no prefix, and read-only only with "__read_only": true in responses.json) and the shared helpers in its last inline
// <script> (storesLine), so the helpers' own DOM writes are covered too.
const layoutPath = new URL("../app/templates/layout.html", import.meta.url);
const layoutScripts = inlineScripts(readFileSync(layoutPath, "utf8"), "layout.html");
const helpers = layoutScripts.find((s) => s.includes("function storesLine"));
if (!helpers) throw new Error("layout.html has no helper <script> with storesLine");
const ctx = vm.createContext({ document, fetch, console, encodeURIComponent, URLSearchParams, JSON, Object, String, Array, setTimeout, setInterval: () => 0, BASE: responses.__base ?? "", alert: (t) => alerts.push(String(t)), confirm: (t) => { confirms.push(String(t)); return confirms.length <= (responses.__yes ?? Infinity); }, READ_ONLY: responses.__read_only === true,
  // Chart.js is a vendored script, not run here: a stub that draws nothing.
  Chart: Object.assign(function Chart() {}, { defaults: {} }) });
vm.runInContext(helpers, ctx, { filename: "layout.html" });
// Every inline script of the page, in page order, as a browser runs them.
for (const script of pageScripts) vm.runInContext(script, ctx, { filename: templatePath });
// Let the async loaders (and the loaders they chain to) settle.
for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
if (typeof ctx.render === "function") { await ctx.render(); }
for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
if (responses.__click) {
  for (const [node, fn] of clickListeners.slice()) fn.call(node, { target: null });
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}
if (responses.__press_id) {
  for (const [node, fn] of clickListeners.slice()) if (node === lookup(responses.__press_id)) fn.call(node, { target: null });
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}
for (const label of responses.__press ?? []) {
  const hit = clickListeners.filter(([node]) => node._text === label).at(-1);
  if (!hit) throw new Error("no button " + label);
  hit[1].call(hit[0], { target: null, stopPropagation() {} });
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

const texts = [];
for (const n of all) {
  if (n._text) texts.push(n._text);
  if (n._title) texts.push(n._title);
}
console.log(JSON.stringify({ html_sinks: htmlSinks, texts, fetched, sent, alerts, confirms, elements: all.length }));
