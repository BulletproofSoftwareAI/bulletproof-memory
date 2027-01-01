#!/usr/bin/env node
// mcp-smoke.mjs: end-to-end smoke of one claude-memory MCP registration (T22).
// Spec 2026-10-10-memory-polarity-architecture rev 3.6: 10.10 step 5, 10.11 step 7,
// 10.6 (replica store latency), 10.13 (B5), OD-34 (replicas store unlabelled).
//
// It spawns the server exactly as the named config file registers it (command, args,
// env, cwd) and talks to it through the MCP SDK stdio client, the same transport a
// Claude Code session uses. It stores its own two synthetic memories, recalls them,
// forgets them, and confirms by a second recall that they are gone.
//
// Output is content-free: success flags, counts, enum-checked polarity fields,
// numeric boosts and latencies, and memory ids (needed by the deploy report, 10.5
// QA-3 and 10.11 step 7). It never prints env values, memory content, query text,
// server stderr or server error text.
//
// Usage:
//   node mcp-smoke.mjs --config <file> --expect-mode off|ollama|regex
//        [--server claude-memory] [--config-project <dir>] [--project claude-memory-mcp]
//        [--latency N] [--timeout-ms 60000] [--sdk-root <dir>]
//   node mcp-smoke.mjs --config <file> --recall-only --query <text> [--min-boosted 1] ...
//
// Over ssh the script is sent on stdin: cd <server dir> && node --input-type=module - <args>
// (the SDK then resolves from the server's own node_modules; --sdk-root overrides).
//
// Exit 0 = PASS, 1 = FAIL, 2 = usage or registration refused.
//
// The child env is the SDK's default safe set (HOME, LOGNAME, PATH, SHELL, TERM, USER)
// plus the registration's own env block, so the registration decides the polarity mode,
// not the shell this runs from. `${VAR}` and `${VAR:-default}` in command, args, env and
// cwd are expanded from this process's env, as Claude Code does for .mcp.json files.
// Except with --recall-only it also gets BPM_ACCESS_DEFAULT=admin: forgetting the probes needs
// the forget grant. That does not reach a server that the command starts in a container
// (docker compose exec), and an access policy file goes before it: the grant must be given there.

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";

const POLARITY_VALUES = ["constraint", "directive", "preference"];
const SOURCE_VALUES = ["explicit", "ollama", "regex", "derived", "legacy"];
const EXPECT_MODES = ["off", "ollama", "regex"];
const CONSTRAINT_BOOST = 1.5;
const ID_RE = /^[A-Za-z0-9-]{1,64}$/;

function out(line) { process.stdout.write(`${line}\n`); }

class Refusal extends Error {}

export function parseArgs(argv) {
  const opts = { server: "claude-memory", project: "claude-memory-mcp", latency: 0, timeoutMs: 60_000, minBoosted: 1 };
  const valueFlags = new Set(["--config", "--server", "--config-project", "--project", "--expect-mode",
    "--latency", "--timeout-ms", "--sdk-root", "--query", "--min-boosted"]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--recall-only") { opts.recallOnly = true; continue; }
    if (!valueFlags.has(a)) throw new Refusal(`unknown flag ${a.startsWith("--") ? a : "<positional>"}`);
    const v = argv[++i];
    if (v === undefined) throw new Refusal(`missing value for ${a}`);
    switch (a) {
      case "--config": opts.config = v; break;
      case "--server": opts.server = v; break;
      case "--config-project": opts.configProject = v; break;
      case "--project": opts.project = v; break;
      case "--expect-mode": opts.expectMode = v; break;
      case "--latency": opts.latency = Number(v); break;
      case "--timeout-ms": opts.timeoutMs = Number(v); break;
      case "--sdk-root": opts.sdkRoot = v; break;
      case "--query": opts.query = v; break;
      case "--min-boosted": opts.minBoosted = Number(v); break;
    }
  }
  if (!opts.config) throw new Refusal("--config is required");
  if (opts.recallOnly) {
    if (!opts.query) throw new Refusal("--recall-only needs --query");
    if (opts.expectMode !== undefined) throw new Refusal("--recall-only takes no --expect-mode");
    if (!Number.isInteger(opts.minBoosted) || opts.minBoosted < 0) throw new Refusal("--min-boosted must be an integer >= 0");
  } else {
    if (!EXPECT_MODES.includes(opts.expectMode)) throw new Refusal("--expect-mode must be off, ollama or regex");
    if (opts.query !== undefined) throw new Refusal("--query needs --recall-only");
  }
  if (!Number.isInteger(opts.latency) || opts.latency < 0 || opts.latency > 50) throw new Refusal("--latency must be an integer 0-50");
  if (!Number.isInteger(opts.timeoutMs) || opts.timeoutMs < 1000 || opts.timeoutMs > 600_000) {
    throw new Refusal("--timeout-ms must be an integer 1000-600000");
  }
  return opts;
}

// ${VAR} / ${VAR:-default}; an unset VAR with no default is a refusal (names only, never values).
export function expandVars(s, env) {
  if (typeof s !== "string") return s;
  return s.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(:-([^}]*))?\}/g, (_m, name, hasDef, def) => {
    const v = env[name];
    if (v !== undefined && v !== "") return v;
    if (hasDef !== undefined) return def;
    throw new Refusal(`registration uses unset variable ${name}`);
  });
}

export function loadRegistration(configPath, server, configProject, env = process.env) {
  let raw;
  try { raw = readFileSync(configPath, "utf8"); } catch { throw new Refusal("config file not readable"); }
  let cfg;
  try { cfg = JSON.parse(raw); } catch { throw new Refusal("config file is not JSON"); }
  const scope = configProject !== undefined ? cfg?.projects?.[configProject]?.mcpServers : cfg?.mcpServers;
  const entry = scope && typeof scope === "object" ? scope[server] : undefined;
  if (!entry || typeof entry !== "object") throw new Refusal(`server ${server} is not registered in the config`);
  if (entry.type !== undefined && entry.type !== "stdio") throw new Refusal("registration is not a stdio server");
  if (typeof entry.command !== "string" || entry.command === "") throw new Refusal("registration has no command");
  if (entry.args !== undefined && (!Array.isArray(entry.args) || entry.args.some((x) => typeof x !== "string"))) {
    throw new Refusal("registration args are not a string list");
  }
  const regEnv = {};
  if (entry.env !== undefined) {
    if (!entry.env || typeof entry.env !== "object" || Array.isArray(entry.env)) throw new Refusal("registration env is not an object");
    for (const [k, v] of Object.entries(entry.env)) {
      if (typeof v !== "string") throw new Refusal(`registration env ${k} is not a string`);
      regEnv[k] = expandVars(v, env);
    }
  }
  return {
    command: expandVars(entry.command, env),
    args: (entry.args ?? []).map((a) => expandVars(a, env)),
    env: regEnv,
    cwd: typeof entry.cwd === "string" ? expandVars(entry.cwd, env) : undefined,
    envKeyCount: Object.keys(regEnv).length,
  };
}

async function loadSdk(sdkRoot) {
  const req = createRequire(sdkRoot ? join(resolve(sdkRoot), "package.json") : import.meta.url);
  let clientPath, stdioPath;
  try {
    clientPath = req.resolve("@modelcontextprotocol/sdk/client/index.js");
    stdioPath = req.resolve("@modelcontextprotocol/sdk/client/stdio.js");
  } catch { throw new Refusal("MCP SDK not found (use --sdk-root <dir with node_modules>)"); }
  const { Client } = await import(pathToFileURL(clientPath).href);
  const { StdioClientTransport, getDefaultEnvironment } = await import(pathToFileURL(stdioPath).href);
  return { Client, StdioClientTransport, getDefaultEnvironment };
}

// Tool result -> parsed JSON body, or null for an error result / non-JSON text. Never returns text.
export function parseToolJson(result) {
  if (!result || result.isError) return null;
  const text = Array.isArray(result.content) ? result.content.find((c) => c && c.type === "text")?.text : undefined;
  if (typeof text !== "string") return null;
  try { const j = JSON.parse(text); return j && typeof j === "object" ? j : null; } catch { return null; }
}

const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
export function fmtEnum(o, k, allowed) {
  if (!o || !has(o, k)) return "absent";
  const v = o[k];
  if (v === null) return "null";
  return typeof v === "string" && allowed.includes(v) ? v : "nonconforming";
}
const fmtNum = (v) => (typeof v === "number" && Number.isFinite(v) ? String(Math.round(v * 1000) / 1000) : "absent");
const fmtId = (v) => (typeof v === "string" && ID_RE.test(v) ? v : "invalid");
const flag = (b) => (b ? "true" : "false");

export function percentile(values, p) {
  if (values.length === 0) return NaN;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
}

// Store-response expectation for a store WITHOUT explicit polarity (B5 / OD-34 / 10.5 step 1).
export function checkUnlabelledStore(body, mode) {
  if (!body || body.success !== true) return "store_failed";
  const pol = fmtEnum(body, "polarity", POLARITY_VALUES);
  const src = fmtEnum(body, "polarity_source", SOURCE_VALUES);
  if (mode === "off") return pol === "absent" && src === "absent" ? null : "labelled_in_off_mode";
  if (mode === "ollama") return src === "ollama" && pol === "constraint" ? null : "not_ollama_constraint";
  return src === "regex" && POLARITY_VALUES.includes(pol) ? null : "not_regex_label"; // regex
}

export function checkExplicitStore(body) {
  if (!body || body.success !== true) return "store_failed";
  return body.polarity === "constraint" && body.polarity_source === "explicit" ? null : "explicit_not_kept";
}

function expectedBoost(polarity) { return polarity === "constraint" ? CONSTRAINT_BOOST : 1; }

async function main(argv) {
  let opts;
  try { opts = parseArgs(argv); } catch (e) {
    if (e instanceof Refusal) { out(`mcp-smoke: refused: ${e.message}`); return 2; }
    throw e;
  }
  let reg, sdk;
  try {
    reg = loadRegistration(opts.config, opts.server, opts.configProject);
    sdk = await loadSdk(opts.sdkRoot);
  } catch (e) {
    if (e instanceof Refusal) { out(`mcp-smoke: refused: ${e.message}`); return 2; }
    out("mcp-smoke: refused: setup error"); return 2;
  }
  out(`mcp-smoke: server=${opts.server} mode_expected=${opts.recallOnly ? "n/a" : opts.expectMode} registration_env_keys=${reg.envKeyCount}`);

  const transport = new sdk.StdioClientTransport({
    command: reg.command,
    args: reg.args,
    env: { ...sdk.getDefaultEnvironment(), ...reg.env, ...(opts.recallOnly ? {} : { BPM_ACCESS_DEFAULT: "admin" }) },
    ...(reg.cwd ? { cwd: reg.cwd } : {}),
    stderr: "pipe", // server logs are drained, never relayed (they may carry anything)
  });
  transport.stderr?.on("data", () => {});
  const client = new sdk.Client({ name: "polarity-mcp-smoke", version: "1.0.0" });
  const reqOpts = { timeout: opts.timeoutMs };
  const failures = [];
  const fail = (what) => { failures.push(what); };

  const call = async (name, args) => {
    try { return parseToolJson(await client.callTool({ name, arguments: args }, undefined, reqOpts)); } catch { return null; }
  };

  const stored = [];   // probe ids to forget, whatever happens
  let probeQuery = "";
  try {
    try { await client.connect(transport, reqOpts); } catch { out("connect: ok=false"); return 1; }
    let toolNames = [];
    try { toolNames = (await client.listTools(undefined, reqOpts)).tools.map((t) => t.name); } catch { /* reported below */ }
    const needed = opts.recallOnly ? ["memory_recall"] : ["memory_store", "memory_recall", "memory_forget"];
    const missing = needed.filter((n) => !toolNames.includes(n));
    out(`connect: ok=true tools=${toolNames.length} missing=${missing.length}`);
    if (missing.length) { fail("tools_missing"); return 1; }

    if (opts.recallOnly) {
      const r = await call("memory_recall", { query: opts.query, project: opts.project, limit: 10 });
      const mems = r && r.success === true && Array.isArray(r.memories) ? r.memories : null;
      if (!mems) { out("recall: success=false"); fail("recall_failed"); return 1; }
      const counts = { constraint: 0, directive: 0, preference: 0, none: 0 };
      let boosted = 0;
      for (const m of mems) {
        const p = fmtEnum(m, "polarity", POLARITY_VALUES);
        counts[POLARITY_VALUES.includes(p) ? p : "none"]++;
        if (m.polarity_boost === CONSTRAINT_BOOST) boosted++;
      }
      out(`recall: success=true count=${mems.length} boosted=${boosted} constraint=${counts.constraint} directive=${counts.directive} preference=${counts.preference} none=${counts.none}`);
      if (boosted < opts.minBoosted) fail("too_few_boosted");
      return failures.length ? 1 : 0;
    }

    const marker = `polarity-probe-${new Date().toISOString().replace(/[-:.]/g, "")}-${randomBytes(4).toString("hex")}`;
    const body = "Never run the mcp-smoke polarity probe against a host outside its deploy window.";
    const contentU = `[${marker}-U] ${body}`;
    const contentE = `[${marker}-E] ${body}`;
    probeQuery = contentU;
    const base = { type: "fact", project: opts.project, tags: ["polarity-probe"], source: "mcp-smoke", sensitivity: "internal" };

    // 1. Store without polarity: the mode decides (off: no fields; ollama/regex: labelled).
    const t0 = performance.now();
    const su = await call("memory_store", { ...base, content: contentU });
    const storeMs = performance.now() - t0;
    if (su && su.success === true && typeof su.id === "string") stored.push(su.id);
    out(`store_unlabelled: success=${flag(su?.success === true)} polarity=${fmtEnum(su, "polarity", POLARITY_VALUES)} polarity_source=${fmtEnum(su, "polarity_source", SOURCE_VALUES)} latency_ms=${Math.round(storeMs)}`);
    const uProblem = checkUnlabelledStore(su, opts.expectMode);
    if (uProblem) fail(uProblem);

    // 2. Store with explicit constraint: kept as given on every host.
    const se = await call("memory_store", { ...base, content: contentE, polarity: "constraint" });
    if (se && se.success === true && typeof se.id === "string") stored.push(se.id);
    out(`store_explicit: success=${flag(se?.success === true)} polarity=${fmtEnum(se, "polarity", POLARITY_VALUES)} polarity_source=${fmtEnum(se, "polarity_source", SOURCE_VALUES)}`);
    const eProblem = checkExplicitStore(se);
    if (eProblem) fail(eProblem);

    // 3. Recall both by the shared marker text.
    if (stored.length) {
      const rr = await call("memory_recall", { query: probeQuery, project: opts.project, limit: 10, include_short_term: false });
      const mems = rr && rr.success === true && Array.isArray(rr.memories) ? rr.memories : null;
      if (!mems) { out("recall: success=false"); fail("recall_failed"); } else {
        const byId = new Map(mems.filter((m) => m && typeof m.id === "string").map((m) => [m.id, m]));
        const found = stored.filter((id) => byId.has(id)).length;
        const others = mems.map((m) => m?.id).filter((id) => typeof id === "string" && !stored.includes(id)).map(fmtId);
        out(`recall: success=true count=${mems.length} probes_found=${found}/${stored.length} other_ids=${others.length ? others.join(",") : "none"}`);
        if (found !== stored.length || stored.length !== 2) fail("recall_missing_probe");
        const mu = su?.id ? byId.get(su.id) : undefined;
        const me = se?.id ? byId.get(se.id) : undefined;
        if (mu) {
          const p = fmtEnum(mu, "polarity", POLARITY_VALUES);
          out(`recall_unlabelled: polarity=${p} polarity_boost=${fmtNum(mu.polarity_boost)}`);
          const want = opts.expectMode === "off" ? null : (POLARITY_VALUES.includes(su.polarity) ? su.polarity : "nonconforming");
          const gotPol = mu.polarity === undefined ? null : mu.polarity;
          if (gotPol !== want) fail("recall_unlabelled_polarity");
          if (mu.polarity_boost !== expectedBoost(gotPol)) fail("recall_unlabelled_boost");
        }
        if (me) {
          out(`recall_explicit: polarity=${fmtEnum(me, "polarity", POLARITY_VALUES)} polarity_boost=${fmtNum(me.polarity_boost)}`);
          if (me.polarity !== "constraint") fail("recall_explicit_polarity");
          if (me.polarity_boost !== CONSTRAINT_BOOST) fail("recall_explicit_boost");
        }
      }
    }

    // 4. Optional latency series (10.6 replicas): N more unlabelled stores, all forgotten below.
    if (opts.latency > 0) {
      const times = []; let labelled = 0; let ok = 0;
      for (let i = 0; i < opts.latency; i++) {
        const t = performance.now();
        const s = await call("memory_store", { ...base, content: `[${marker}-L${i}] ${body}` });
        times.push(performance.now() - t);
        if (s && s.success === true && typeof s.id === "string") { ok++; stored.push(s.id); }
        if (s && (has(s, "polarity") || has(s, "polarity_source"))) labelled++;
      }
      out(`latency: n=${opts.latency} ok=${ok} p50_ms=${Math.round(percentile(times, 50))} p95_ms=${Math.round(percentile(times, 95))} labelled=${labelled}`);
      if (ok !== opts.latency) fail("latency_store_failed");
      if (opts.expectMode === "off" && labelled !== 0) fail("latency_labelled_in_off_mode");
    }
  } finally {
    // 5. Forget every probe this run stored, then confirm by recall that none is left.
    if (stored.length) {
      const fr = await call("memory_forget", { mode: "delete", memory_ids: stored, confirm: true });
      const deleted = Array.isArray(fr?.deleted) ? fr.deleted.filter((id) => stored.includes(id)).length : 0;
      out(`forget: success=${flag(fr?.success === true)} deleted=${deleted}/${stored.length}`);
      if (fr?.success !== true || deleted !== stored.length) fail("forget_incomplete");
      const ra = await call("memory_recall", { query: probeQuery, project: opts.project, limit: 10, include_short_term: false });
      const left = (ra && Array.isArray(ra.memories) ? ra.memories : [])
        .filter((m) => m && stored.includes(m.id)).map((m) => m.id);
      const okRecall = ra?.success === true;
      out(`recall_after_forget: success=${flag(okRecall)} probes_present=${new Set(left).size}/${stored.length}`);
      if (!okRecall || left.length) fail("probe_still_present");
      out(`probe_ids: ${stored.map(fmtId).join(",")}`);
    }
    try { await client.close(); } catch { /* the server may already be gone */ }
  }
  return failures.length ? 1 : 0;
}

const isMain = process.argv[1] === "-" || process.argv[1] === undefined
  || import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main(process.argv.slice(2)).then((code) => {
    out(`result: ${code === 0 ? "PASS" : code === 2 ? "REFUSED" : "FAIL"}`);
    process.exit(code);
  }, () => { out("result: FAIL internal_error"); process.exit(1); });
}
