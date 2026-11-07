// The replica table is operator config (6.11.1, C-POL-13a): the JSON file named by
// BULLETPROOF_MEMORY_REPLICAS. Unset means no replicas. Anything malformed or unsafe is
// rejected as a whole, never loaded in part, and the CLI then refuses the replica modes.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPLICAS_ENV, isTargetName, loadTargetTable, parseTargetTable, targetUrl, type TargetTable } from "../src/polarity-targets.js";

const SPEC = { sshAlias: "replica1", localPort: 16334, remoteHost: "127.0.0.1", remotePort: 6334,
  keyFile: ".config/bulletproof-memory/replica1-qdrant.key", keyVar: "REPLICA1_QDRANT_API_KEY" };

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "bpm-replicas-test-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function configFile(doc: unknown, mode = 0o600, name = "replicas.json"): string {
  const p = join(dir, name);
  writeFileSync(p, typeof doc === "string" ? doc : JSON.stringify(doc));
  chmodSync(p, mode);
  return p;
}

describe("loadTargetTable: where the table comes from", () => {
  it("unset or empty means an empty table (no replication)", () => {
    for (const env of [{}, { [REPLICAS_ENV]: "" }]) {
      const r = loadTargetTable(env);
      expect(r).toEqual({ ok: true, table: {} });
    }
  });

  it("a valid 0600 file loads in key order", () => {
    const p = configFile({ replica2: { ...SPEC, sshAlias: "replica2", localPort: 16335 }, replica1: SPEC });
    const r = loadTargetTable({ [REPLICAS_ENV]: p });
    expect(r.ok).toBe(true);
    const table = (r as { ok: true; table: TargetTable }).table;
    expect(Object.keys(table)).toEqual(["replica2", "replica1"]);
    expect(table.replica1).toEqual(SPEC);
    expect(Object.isFrozen(table) && Object.isFrozen(table.replica1)).toBe(true);
    expect(targetUrl("replica2", table)).toBe("http://127.0.0.1:16335");
  });

  it.each([
    ["a relative path", () => "replicas.json", /absolute path/],
    ["a missing file", () => join(dir, "absent.json"), /file not found/],
    ["a group-writable file", () => configFile({ replica1: SPEC }, 0o620), /group- or other-writable/],
    ["an other-writable file", () => configFile({ replica1: SPEC }, 0o602), /group- or other-writable/],
    ["a symlink", () => { const real = configFile({ replica1: SPEC }); const l = join(dir, "link.json"); symlinkSync(real, l); return l; }, /not a regular file/],
    ["a directory", () => dir, /not a regular file/],
    ["invalid JSON", () => configFile("{ not json"), /does not parse/],
    ["an oversized file", () => configFile(" ".repeat(17 * 1024) + "{}"), /too large/],
  ])("refuses %s", (_n, path, why) => {
    const r = loadTargetTable({ [REPLICAS_ENV]: path() });
    expect(r.ok).toBe(false);
    expect((r as { ok: false; error: string }).error).toMatch(why);
    expect((r as { ok: false; error: string }).error.startsWith(`${REPLICAS_ENV}: `)).toBe(true);
  });

  it("refuses a file owned by another uid", () => {
    const p = configFile({ replica1: SPEC });
    const r = loadTargetTable({ [REPLICAS_ENV]: p }, undefined, (process.getuid?.() ?? 0) + 1);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/not owned by the invoking uid/) });
  });
});

describe("parseTargetTable: every field is validated, the table is all or nothing", () => {
  const with1 = (over: Record<string, unknown>) => ({ replica1: { ...SPEC, ...over } });
  it.each([
    ["a top-level array", [SPEC], /not a JSON object/],
    ["null", null, /not a JSON object/],
    ["a name with '-' (run ids split on it)", { "replica-a": SPEC }, /replica name/],
    ["a name that is not lower-case", { Replica1: SPEC }, /replica name/],
    ["__proto__ as a name", JSON.parse('{"__proto__": {}}'), /replica name|not a JSON object/],
    ["an alias starting with '-' (ssh option injection)", with1({ sshAlias: "-oProxyCommand=x" }), /sshAlias/],
    ["an alias with a space", with1({ sshAlias: "a b" }), /sshAlias/],
    ["a privileged local port", with1({ localPort: 80 }), /localPort/],
    ["a non-integer port", with1({ localPort: 16334.5 }), /localPort/],
    ["a port given as a string", with1({ remotePort: "6334" }), /remotePort/],
    ["a remote host with ':'", with1({ remoteHost: "a:6334" }), /remoteHost/],
    ["an absolute key file", with1({ keyFile: "/etc/qdrant.key" }), /keyFile/],
    ["a key file with '..'", with1({ keyFile: ".config/../../x.key" }), /keyFile/],
    ["a lower-case key var", with1({ keyVar: "replica1_key" }), /keyVar/],
    ["an extra field", with1({ url: "http://example.com" }), /exactly the fields/],
    ["a missing field", { replica1: { sshAlias: "replica1", localPort: 16334 } }, /exactly the fields/],
    ["a shared local port", { replica1: SPEC, replica2: { ...SPEC, sshAlias: "replica2" } }, /used by another replica/],
    ["more than 8 replicas", Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`r${i}`, { ...SPEC, localPort: 20000 + i }])), /more than 8/],
  ])("refuses %s", (_n, doc, why) => {
    const r = parseTargetTable(doc);
    expect(r.ok).toBe(false);
    expect((r as { ok: false; error: string }).error).toMatch(why);
  });

  it("isTargetName only accepts names the given table has", () => {
    const r = parseTargetTable({ replica1: SPEC });
    const table = (r as { ok: true; table: TargetTable }).table;
    expect(isTargetName("replica1", table)).toBe(true);
    for (const v of ["replica2", "__proto__", "toString", "constructor", "", 1, null, undefined]) expect(isTargetName(v, table)).toBe(false);
    expect(() => targetUrl("replica2", table)).toThrow(/unknown target/);
  });
});

describe("the CLI with no replicas, and with a rejected replica config", () => {
  const saved = process.env[REPLICAS_ENV];
  afterEach(() => {
    if (saved === undefined) delete process.env[REPLICAS_ENV]; else process.env[REPLICAS_ENV] = saved;
    vi.resetModules();
  });

  async function freshCli(value: string | undefined) {
    if (value === undefined) delete process.env[REPLICAS_ENV]; else process.env[REPLICAS_ENV] = value;
    vi.resetModules();
    const targets = await import("../src/polarity-targets.js");
    const cli = await import("../src/polarity-backfill-cli.js");
    return { targets, cli };
  }

  it("unset: the table is empty, --propagate names the variable, and the sweep and backfill modes still parse", async () => {
    const { targets, cli } = await freshCli(undefined);
    expect(targets.PROPAGATE_TARGETS).toEqual({});
    expect(targets.TARGET_NAMES).toEqual([]);
    expect(targets.PROPAGATE_TARGETS_ERROR).toBeNull();
    const r = cli.parseArgs(["--propagate", "--target", "replica1"]);
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/none is configured \(BULLETPROOF_MEMORY_REPLICAS\)/) });
    expect(cli.parseArgs(["--sweep"]).ok).toBe(true);
    expect(cli.parseArgs(["--dry-run"]).ok).toBe(true);
  });

  it("invalid: the table is empty and --propagate, --sweep, --approve-sweep and --verify are refused with the reason", async () => {
    const { targets, cli } = await freshCli(configFile({ "replica-a": SPEC }));
    expect(targets.PROPAGATE_TARGETS).toEqual({});
    expect(targets.PROPAGATE_TARGETS_ERROR).toMatch(/replica name/);
    const hex = "a".repeat(64);
    for (const argv of [
      ["--propagate", "--target", "replica1"], ["--sweep"], ["--sweep", "--dry-run"],
      ["--approve-sweep", hex, "--approver-words", "yes", "--decision-id", "OD-1"], ["--verify", "bf-20261011T120000Z"],
    ]) {
      expect(cli.parseArgs(argv), argv.join(" ")).toMatchObject({ ok: false, error: expect.stringMatching(/BULLETPROOF_MEMORY_REPLICAS: replica config: replica name/) });
    }
    expect(cli.parseArgs(["--dry-run"]).ok).toBe(true);           // the local backfill does not need replicas
  });
});
