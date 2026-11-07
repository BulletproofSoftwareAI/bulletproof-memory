// T14 — self-test O3/O4/O5 (spec 2026-10-10-memory-polarity §10.6, rev 3.5/3.6 bullets;
// §2.2 chain C-POL-28b). Hermetic: Ollama /api/tags, /api/ps and the manifest files are
// stubs; the PG query is an injected function; the wiring cases use regex mode and off
// mode (OD-34, the replicas' setting), neither of which makes a model call.

import { describe, it, expect, afterEach, vi } from "vitest";
import { join } from "node:path";
import {
  POLARITY_MODEL,
  POLARITY_MODEL_MANIFEST_DIGEST,
  POLARITY_MODEL_LAYER_DIGEST,
  POLARITY_MODEL_PROJECTOR_DIGEST,
} from "../src/polarity.js";
import {
  checkPolarityO3,
  checkPolarityO4,
  checkPolarityO5,
  O4_FALLBACK_SQL,
} from "../scripts/self-test.js";

const MODELS_DIR = "/stub/models";
const hex = (d: string) => d.replace(/^sha256[:-]/, "");
const blob = (d: string) => join(MODELS_DIR, "blobs", `sha256-${hex(d)}`);
const TAG_FILE = join(MODELS_DIR, "manifests", "registry.ollama.ai", "library", "gemma4", "26b-32k");
const LIST_DIGEST = "sha256:" + "a".repeat(64);
const OTHER = "sha256-" + "b".repeat(64);

function tagsFetch(digest: string | null): typeof fetch {
  return (async (url: string | URL) => {
    if (!String(url).endsWith("/api/tags")) throw new Error(`unexpected ${String(url)}`);
    const models = digest === null ? [{ name: "nomic-embed-text:latest", digest: "sha256:" + "c".repeat(64) }]
      : [{ name: POLARITY_MODEL, model: POLARITY_MODEL, digest: hex(digest) }];
    return new Response(JSON.stringify({ models }), { status: 200 });
  }) as typeof fetch;
}

/** A manifest-list tag file whose selected variant (the pinned digest) has `layer` / `projector`. */
function files(layer: string, projector: string): (p: string) => Promise<string> {
  const map = new Map<string, string>([
    [TAG_FILE, JSON.stringify({ layers: [
      { mediaType: "application/vnd.ollama.image.model", digest: OTHER },   // layers[0]: another variant's blob
      { mediaType: "application/vnd.ollama.manifest.list.v2+json", digest: LIST_DIGEST },
    ] })],
    [blob(LIST_DIGEST), JSON.stringify({ manifests: [{ digest: POLARITY_MODEL_MANIFEST_DIGEST }] })],
    [blob(POLARITY_MODEL_MANIFEST_DIGEST), JSON.stringify({
      mediaType: "application/vnd.docker.distribution.manifest.v2+json",
      layers: [
        { mediaType: "application/vnd.ollama.image.model", digest: layer },
        { mediaType: "application/vnd.ollama.image.projector", digest: projector },
      ],
    })],
  ]);
  return async (p: string) => {
    const v = map.get(p);
    if (v === undefined) throw new Error("ENOENT");
    return v;
  };
}

const chain = (digest: string | null, layer = POLARITY_MODEL_LAYER_DIGEST, projector = POLARITY_MODEL_PROJECTOR_DIGEST) => ({
  ollamaUrl: "http://127.0.0.1:11434", fetchImpl: tagsFetch(digest), readFile: files(layer, projector), modelsDir: MODELS_DIR,
});

describe("O3 polarity model pinned", () => {
  it("regex mode: PASS 'regex mode by configuration' with zero fetches", async () => {
    const spy = vi.fn();
    const o = await checkPolarityO3({ mode: "regex", chainDeps: { fetchImpl: spy as unknown as typeof fetch } });
    expect(o).toEqual({ status: "PASS", detail: "regex mode by configuration" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("off mode (OD-34): PASS 'polarity off by configuration (OD-34)' with zero fetches", async () => {
    const spy = vi.fn();
    const o = await checkPolarityO3({ mode: "off", chainDeps: { fetchImpl: spy as unknown as typeof fetch } });
    expect(o).toEqual({ status: "PASS", detail: "polarity off by configuration (OD-34)" });
    expect(spy).not.toHaveBeenCalled();
  });

  it("ollama mode, full chain matches: PASS naming the manifest prefix", async () => {
    const o = await checkPolarityO3({ mode: "ollama", chainDeps: chain(POLARITY_MODEL_MANIFEST_DIGEST) });
    expect(o.status).toBe("PASS");
    expect(o.detail).toContain("15a360f7ed5c");
    expect(o.detail).toContain("d3e5119bb584");
  });

  it.each([
    ["model absent", chain(null), "model_absent"],
    ["manifest digest mismatch (prefix only is not enough)", chain("sha256:15a360f7ed5c" + "0".repeat(52)), "manifest_digest_mismatch"],
    ["model layer mismatch", chain(POLARITY_MODEL_MANIFEST_DIGEST, OTHER), "model_layer_mismatch"],
    ["projector mismatch", chain(POLARITY_MODEL_MANIFEST_DIGEST, POLARITY_MODEL_LAYER_DIGEST, OTHER), "projector_mismatch"],
    ["non-loopback Ollama", { ...chain(POLARITY_MODEL_MANIFEST_DIGEST), ollamaUrl: "http://192.0.2.10:11434" }, "non_loopback"],
    ["Ollama unreachable", { ...chain(POLARITY_MODEL_MANIFEST_DIGEST), fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch }, "tags_unreachable"],
  ])("ollama mode, %s: FAIL", async (_n, deps, failure) => {
    const o = await checkPolarityO3({ mode: "ollama", chainDeps: deps });
    expect(o.status).toBe("FAIL");
    expect(o.detail).toContain(failure);
  });

  it("a layers[0]-only match on the tag file is not a PASS (C-POL-28b)", async () => {
    // The tag file's layers[0] is the pinned layer, but the selected variant serves another blob.
    const read = files(OTHER, POLARITY_MODEL_PROJECTOR_DIGEST);
    const readFile = async (p: string) => p === TAG_FILE
      ? JSON.stringify({ layers: [
          { mediaType: "application/vnd.ollama.image.model", digest: POLARITY_MODEL_LAYER_DIGEST },
          { mediaType: "application/vnd.ollama.manifest.list.v2+json", digest: LIST_DIGEST },
        ] })
      : read(p);
    const o = await checkPolarityO3({ mode: "ollama", chainDeps: { ...chain(POLARITY_MODEL_MANIFEST_DIGEST), readFile } });
    expect(o.status).toBe("FAIL");
    expect(o.detail).toContain("model_layer_mismatch");
  });
});

describe("O4 polarity fallback share (24 h)", () => {
  const NOW = new Date("2026-10-10T12:00:00.000Z");
  const q = (events: number | string, fallbacks: number | string) => {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const fn = async (sql: string, params: unknown[]) => { calls.push({ sql, params }); return { rows: [{ events, fallbacks }] }; };
    return { fn, calls };
  };

  it("regex mode: SKIP 'regex mode by configuration' with no query", async () => {
    const { fn, calls } = q(100, 100);
    expect(await checkPolarityO4({ mode: "regex", dualWrite: true, query: fn })).toEqual({ status: "SKIP", detail: "regex mode by configuration" });
    expect(calls).toHaveLength(0);
  });

  it("off mode (OD-34): SKIP 'polarity off by configuration (OD-34)' with no query", async () => {
    const { fn, calls } = q(100, 100);
    expect(await checkPolarityO4({ mode: "off", dualWrite: true, query: fn }))
      .toEqual({ status: "SKIP", detail: "polarity off by configuration (OD-34)" });
    expect(calls).toHaveLength(0);
  });

  it("SKIP with no source: dual-write off, or no PG credentials", async () => {
    const { fn, calls } = q(100, 100);
    expect((await checkPolarityO4({ mode: "ollama", dualWrite: false, query: fn })).status).toBe("SKIP");
    expect((await checkPolarityO4({ mode: "ollama", dualWrite: true, query: null })).detail).toMatch(/^no source/);
    expect(calls).toHaveLength(0);
  });

  it("the query is static and fully $N-parameterized over action/details/timestamp", async () => {
    const { fn, calls } = q("20", "1");
    await checkPolarityO4({ mode: "ollama", dualWrite: true, query: fn, now: () => NOW });
    expect(calls).toHaveLength(1);
    expect(calls[0].sql).toBe(O4_FALLBACK_SQL);
    expect(O4_FALLBACK_SQL).not.toContain("${");
    expect(O4_FALLBACK_SQL).toContain("FROM operational.audit_log");
    expect(O4_FALLBACK_SQL).toContain("action = $1");
    expect(O4_FALLBACK_SQL).not.toMatch(/'classify'|'regex'|'mode_regex'|'empty_content'/);
    expect(calls[0].params).toEqual(["classify", "2026-10-09T12:00:00.000Z", "regex", ["ollama", "regex"], ["mode_regex", "empty_content"]]);
  });

  it.each([
    [20, 9, "PASS"],     // 45%
    [20, 10, "FAIL"],    // exactly 50% fails
    [10, 9, "FAIL"],     // >= 10 events
    [9, 9, "SKIP"],      // under 10 events: not evaluated
    [0, 0, "SKIP"],
  ])("%s events, %s fallbacks -> %s", async (events, fallbacks, status) => {
    const { fn } = q(String(events), String(fallbacks));
    const o = await checkPolarityO4({ mode: "ollama", dualWrite: true, query: fn, now: () => NOW });
    expect(o.status).toBe(status);
    expect(o.detail).toContain(`${fallbacks}/${events}`);
  });

  it("a query error propagates (guarded() turns it into FAIL, not a silent PASS)", async () => {
    await expect(checkPolarityO4({ mode: "ollama", dualWrite: true, query: async () => { throw new Error("relation does not exist"); } }))
      .rejects.toThrow("relation does not exist");
  });
});

describe("O5 polarity model keep-alive", () => {
  const psFetch = (names: string[], status = 200) => {
    const calls: string[] = [];
    const f = (async (url: string | URL) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ models: names.map((n) => ({ name: n, model: n })) }), { status });
    }) as typeof fetch;
    return { f, calls };
  };

  it("unset (or empty): PASS 'unpinned by configuration' with no fetch", async () => {
    for (const raw of [undefined, ""]) {
      const { f, calls } = psFetch([]);
      expect(await checkPolarityO5({ keepAliveRaw: raw, fetchImpl: f })).toEqual({ status: "PASS", detail: "unpinned by configuration" });
      expect(calls).toHaveLength(0);
    }
  });

  it("set and listed in /api/ps: PASS", async () => {
    const { f, calls } = psFetch(["nomic-embed-text:latest", POLARITY_MODEL]);
    const o = await checkPolarityO5({ keepAliveRaw: "24h", ollamaUrl: "http://127.0.0.1:11434", fetchImpl: f });
    expect(o.status).toBe("PASS");
    expect(calls).toEqual(["http://127.0.0.1:11434/api/ps"]);
  });

  it("set but not listed: FAIL", async () => {
    const { f } = psFetch(["nomic-embed-text:latest"]);
    expect((await checkPolarityO5({ keepAliveRaw: "-1", fetchImpl: f })).status).toBe("FAIL");
  });

  it("/api/ps HTTP error: FAIL", async () => {
    const { f } = psFetch([], 500);
    expect((await checkPolarityO5({ keepAliveRaw: "24h", fetchImpl: f })).detail).toBe("/api/ps HTTP 500");
  });

  it("set to a value the server ignores: FAIL without printing the value", async () => {
    const { f, calls } = psFetch([POLARITY_MODEL]);
    const o = await checkPolarityO5({ keepAliveRaw: "5x", fetchImpl: f });
    expect(o.status).toBe("FAIL");
    expect(o.detail).not.toContain("5x");
    expect(calls).toHaveLength(0);
  });
});

describe("runSelfTest('ollama') wiring in regex and off (OD-34) mode", () => {
  const saved = { ...process.env };
  afterEach(() => {
    process.env = { ...saved };
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([
    ["regex", "regex mode by configuration"],
    ["off", "polarity off by configuration (OD-34)"],
  ])("mode %s: records O3 PASS, O4 SKIP and O5 PASS, and never asks Ollama for the polarity model", async (mode, detail) => {
    process.env.CLAUDE_MEMORY_POLARITY_MODE = mode;
    delete process.env.CLAUDE_MEMORY_POLARITY_KEEP_ALIVE;
    delete process.env.OLLAMA_DISABLE;
    process.env.OLLAMA_URL = "http://127.0.0.1:11434";
    process.env.OLLAMA_MODEL = "nomic-embed-text";
    const urls: string[] = [];
    vi.stubGlobal("fetch", (async (url: string | URL) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ models: [{ name: "nomic-embed-text:latest" }] }), { status: 200 });
    }) as typeof fetch);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.resetModules();
    const mod = await import("../scripts/self-test.js");
    const out = await mod.runSelfTest("ollama");
    log.mockRestore();
    const by = Object.fromEntries(out.results.map((r) => [r.name, r]));
    expect(by["O1 reachable"].status).toBe("PASS");
    expect(by["O3 polarity model pinned"]).toMatchObject({ status: "PASS", detail });
    expect(by["O4 polarity fallback share (24 h)"]).toMatchObject({ status: "SKIP", detail });
    expect(by["O5 polarity model keep-alive"]).toMatchObject({ status: "PASS", detail: "unpinned by configuration" });
    expect(urls).toEqual(["http://127.0.0.1:11434/api/tags"]);   // O1 only
    expect(out.fail).toBe(0);
  });
});
