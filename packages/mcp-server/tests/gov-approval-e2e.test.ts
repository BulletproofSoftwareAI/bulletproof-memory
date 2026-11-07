// REQ-POL-018 end to end: plugin hooks/pre_store.py -> memory_store schema -> payload.
// Spec: docs/specs/2026-10-10-memory-polarity-architecture.md 7.1, 9.1 (`gov-approval-e2e`), 11 (T16a).
//
// The plugin's hooks/ and lib/ are copied into tmp/claude-memory-plugin/, with plugin.json pointing
// Qdrant and Ollama at a closed loopback port (the dedup search never reaches a live store). A stub
// governance package at tmp/governance/governance/lib/ returns a confidential allow decision whose
// provenance carries gov_approval_status:"pending_review". HOME=tmp/home, so the real governance
// install under ~/.claude/plugins/local/governance is not found (pre_store.py governance gate
// resolves PLUGIN_ROOT.parent / "governance" instead). `docker` on PATH is a recording shim that
// fails, so the Supabase dual-write cannot write anywhere.
//
// Plugin source (QA-12): POLARITY_PLUGIN_ROOT (no default: unset skips); the test asserts its
// branch is feat/memory-polarity so it
// never runs the old checked-out hook. A missing root or python3 skips; under POLARITY_QA_STRICT=1 it
// fails (tests/helpers/polarity-skip.ts).
//
// Hermetic on the server side: src/index.ts is imported with Qdrant/Ollama on dead loopback ports
// and the Postgres env cleared; only the pure StoreMemorySchema and buildStorePayload are exercised.

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { skipUnless } from "./helpers/polarity-skip.js";

const PLUGIN_ROOT = process.env.POLARITY_PLUGIN_ROOT || "";
const EXPECTED_BRANCH = "feat/memory-polarity";
const DEAD_URL = "http://127.0.0.1:9";

const ENV_KEYS = [
  "QDRANT_URL", "OLLAMA_URL",
  "CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD",
  "CLAUDE_MEMORY_PG_HOST", "CLAUDE_MEMORY_PG_PORT", "STAGE_8_DUAL_WRITE",
] as const;

const CONFIDENTIAL = {
  action: "allow",
  classification: "confidential",
  provenance: { gov_approval_status: "pending_review", gov_gate_reason: "x" },
};
const INTERNAL = { action: "allow", classification: "internal", provenance: {} };

const STUB_FILES: Record<string, string> = {
  "__init__.py": "",
  "lib/__init__.py": "",
  "lib/manifest.py": "def resolve_manifest(agent_id):\n    return {'agent_id': agent_id}\n",
  "lib/memory_governor.py": [
    "import json",
    "import os",
    "from types import SimpleNamespace",
    "",
    "",
    "class MemoryGovernor:",
    "    def classify_and_gate(self, manifest, content, tool_input):",
    "        spec = json.loads(os.environ.get('STUB_GOV_DECISION') or '{}')",
    "        return SimpleNamespace(",
    "            action=spec.get('action', 'allow'),",
    "            gate_type=spec.get('gate_type', ''),",
    "            reason=spec.get('reason', ''),",
    "            classification=spec.get('classification', 'internal'),",
    "            provenance=spec.get('provenance', {}),",
    "        )",
    "",
  ].join("\n"),
  "lib/singletons.py": [
    "from governance.lib.memory_governor import MemoryGovernor",
    "",
    "",
    "def get_governor():",
    "    return MemoryGovernor()",
    "",
  ].join("\n"),
};

function hasPython(): boolean {
  return spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
}

function pluginBranch(): string {
  const r = spawnSync("git", ["-C", PLUGIN_ROOT, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : "";
}

const PREREQS_OK =
  PLUGIN_ROOT !== "" && hasPython() && existsSync(join(PLUGIN_ROOT, "hooks", "pre_store.py")) && existsSync(join(PLUGIN_ROOT, "lib"));

type IndexModule = typeof import("../src/index.js");

describe("gov-approval-e2e: pre_store.py -> StoreMemorySchema -> buildStorePayload (REQ-POL-018)", () => {
  let tmp = "";
  let idx: IndexModule;
  const savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    for (const k of ENV_KEYS) { savedEnv[k] = process.env[k]; delete process.env[k]; }
    process.env.QDRANT_URL = "http://127.0.0.1:59999";
    process.env.OLLAMA_URL = "http://127.0.0.1:59997";
    vi.resetModules();
    idx = await import("../src/index.js");

    if (!PREREQS_OK) return;
    tmp = mkdtempSync(join(tmpdir(), "gov-approval-e2e-"));
    const root = join(tmp, "claude-memory-plugin");
    cpSync(join(PLUGIN_ROOT, "hooks"), join(root, "hooks"), {
      recursive: true,
      filter: (src) => !src.includes("__pycache__") && !src.endsWith(join("hooks", "archive")),
    });
    cpSync(join(PLUGIN_ROOT, "lib"), join(root, "lib"), {
      recursive: true,
      filter: (src) => !src.includes("__pycache__"),
    });
    const manifest = JSON.parse(readFileSync(join(PLUGIN_ROOT, "plugin.json"), "utf8"));
    manifest.configuration.qdrant_url = DEAD_URL;
    manifest.configuration.ollama_url = DEAD_URL;
    writeFileSync(join(root, "plugin.json"), JSON.stringify(manifest));

    for (const [rel, text] of Object.entries(STUB_FILES)) {
      const p = join(tmp, "governance", "governance", rel);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, text);
    }
    for (const d of ["home", "bin", "polarity-test"]) mkdirSync(join(tmp, d), { recursive: true });
    const shim = join(tmp, "bin", "docker");
    writeFileSync(shim, `#!/bin/sh\necho "$@" >> "${join(tmp, "docker-calls.log")}"\nexit 1\n`);
    chmodSync(shim, 0o755);
  });

  afterAll(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
    }
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  function runHook(toolInput: Record<string, unknown>, decision: Record<string, unknown>) {
    const r = spawnSync("python3", [join(tmp, "claude-memory-plugin", "hooks", "pre_store.py")], {
      input: JSON.stringify({ tool_name: "mcp__claude-memory__memory_store", tool_input: toolInput }),
      encoding: "utf8",
      cwd: join(tmp, "polarity-test"),
      env: {
        PATH: `${join(tmp, "bin")}:${process.env.PATH ?? ""}`,
        HOME: join(tmp, "home"),
        CWD: join(tmp, "polarity-test"),
        PYTHONDONTWRITEBYTECODE: "1",
        STUB_GOV_DECISION: JSON.stringify(decision),
      },
      timeout: 60_000,
    });
    expect(existsSync(join(tmp, "docker-calls.log")), "the hook tried a Supabase dual-write").toBe(false);
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    const out = JSON.parse(r.stdout) as {
      systemMessage?: string;
      hookSpecificOutput?: { hookEventName: string; permissionDecision: string; updatedInput: Record<string, unknown> };
    };
    expect(out.hookSpecificOutput?.hookEventName).toBe("PreToolUse");
    expect(out.hookSpecificOutput?.permissionDecision).toBe("allow");
    return { updatedInput: out.hookSpecificOutput!.updatedInput, systemMessage: out.systemMessage ?? "" };
  }

  function assertStrictSchemaKeys(updatedInput: Record<string, unknown>): void {
    const shape = Object.keys(idx.StoreMemorySchema.shape);
    for (const k of Object.keys(updatedInput)) expect(shape, `updatedInput key '${k}'`).toContain(k);
  }

  const resolved = (args: ReturnType<IndexModule["StoreMemorySchema"]["parse"]>) => ({
    now: "2026-10-10T12:00:00.000Z", sector: "semantic" as const, halflifeDays: 180,
    sensitivity: "sensitive" as const, expires_at: null, classifier: "ollama",
    project: args.project ?? "polarity-test", source: null, provenance_status: "observed" as const,
    can_use_as_instruction: false, can_use_as_evidence: true, requires_user_confirmation: false,
    polarity: (args.polarity ?? "preference") as "constraint" | "directive" | "preference",
    polarity_source: (args.polarity ? "explicit" : "ollama") as "explicit" | "ollama",
  });

  it("runs the T16a worktree hook, on branch feat/memory-polarity", (ctx) => {
    skipUnless(ctx, PREREQS_OK, `python3 or the plugin at ${PLUGIN_ROOT} is absent`);
    expect(pluginBranch()).toBe(EXPECTED_BRANCH);
  });

  it("a confidential decision reaches the stored payload as gov_approval_status:pending_review", (ctx) => {
    skipUnless(ctx, PREREQS_OK, `python3 or the plugin at ${PLUGIN_ROOT} is absent`);
    expect(pluginBranch()).toBe(EXPECTED_BRANCH);
    const { updatedInput } = runHook(
      { content: "Quarterly board notes for the client engagement.", type: "fact", tags: ["e2e"], project: "polarity-test" },
      CONFIDENTIAL,
    );
    expect(updatedInput.gov_approval_status).toBe("pending_review");
    expect("metadata" in updatedInput).toBe(false);
    expect("polarity" in updatedInput).toBe(false);
    assertStrictSchemaKeys(updatedInput);

    const args = idx.StoreMemorySchema.parse(updatedInput);
    expect(args.gov_approval_status).toBe("pending_review");
    const payload = idx.buildStorePayload(args, resolved(args));
    expect(payload.gov_approval_status).toBe("pending_review");
  });

  it("an internal decision with a caller 'approved' stores no gov key; an explicit polarity passes through", (ctx) => {
    skipUnless(ctx, PREREQS_OK, `python3 or the plugin at ${PLUGIN_ROOT} is absent`);
    expect(pluginBranch()).toBe(EXPECTED_BRANCH);
    const { updatedInput, systemMessage } = runHook(
      { content: "Release notes go out on Fridays.", type: "fact", tags: ["e2e"], project: "polarity-test",
        polarity: "directive", gov_approval_status: "approved" },
      INTERNAL,
    );
    expect("gov_approval_status" in updatedInput).toBe(false);
    expect(systemMessage).toContain("gov_approval_status: dropped invalid value");
    expect(updatedInput.polarity).toBe("directive");
    assertStrictSchemaKeys(updatedInput);

    const args = idx.StoreMemorySchema.parse(updatedInput);
    const payload = idx.buildStorePayload(args, resolved(args));
    expect("gov_approval_status" in payload).toBe(false);
    expect(payload.polarity).toBe("directive");
    expect(payload.polarity_source).toBe("explicit");
  });
});
