// integrations/claude-code/install-hooks.sh: the recall hooks are on by default.
//
// The installer merges the two hook registrations (UserPromptSubmit ->
// prompt-memory-recall.sh, SessionStart -> load-project-memory.sh) into Claude Code's
// settings.json. Every test runs it against a scratch HOME / CLAUDE_CONFIG_DIR or an
// explicit --settings file, never the real user settings. Covered: a fresh install into a
// missing file, a merge that leaves every other key and hook unchanged, idempotency, the
// backup, refusal of invalid JSON with the file untouched, uninstall, --print, a checkout
// path with a space, and the hooks failing open (exit 0, nothing on stderr) when the
// memory server is unreachable or curl/jq are missing.

import { describe, it, expect, afterEach } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import {
  mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, readdirSync,
  statSync, chmodSync, symlinkSync, lstatSync, cpSync, openSync, fstatSync, closeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INTEGRATION = join(__dirname, "..", "..", "..", "integrations", "claude-code");
const INSTALLER = join(INTEGRATION, "install-hooks.sh");
const HOOKS = join(INTEGRATION, "hooks");
const PROMPT_HOOK = join(HOOKS, "prompt-memory-recall.sh");
const SESSION_HOOK = join(HOOKS, "load-project-memory.sh");

const temps: string[] = [];
afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(prefix = "bpm-install-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

interface Run { code: number; stdout: string; stderr: string }

/** Run a program (no shell). stdin is a real file when given: the hooks read /dev/stdin,
 *  which Linux cannot open when stdin is the socket pair node gives a child. */
function run(cmd: string, args: string[], env: Record<string, string>, stdinFile?: string): Promise<Run> {
  return new Promise((resolve) => {
    const stdin = stdinFile ? openSync(stdinFile, "r") : "ignore";
    const child = spawn(cmd, args, { env, stdio: [stdin, "pipe", "pipe"], timeout: 30_000 });
    if (typeof stdin === "number") closeSync(stdin); // the child holds its own copy
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (c) => { stdout += c; });
    child.stderr!.on("data", (c) => { stderr += c; });
    child.on("error", (e) => resolve({ code: 127, stdout, stderr: stderr + String(e) }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

/** Mode, mtime and content of a file, read through one descriptor. */
function snapshot(file: string) {
  const fd = openSync(file, "r");
  try {
    const st = fstatSync(fd);
    return { mode: st.mode & 0o777, mtimeMs: st.mtimeMs, text: readFileSync(fd, "utf8") };
  } finally {
    closeSync(fd);
  }
}

/** Run the installer with a scratch HOME and CLAUDE_CONFIG_DIR. */
function install(home: string, args: string[] = [], installer = INSTALLER, extra: Record<string, string> = {}) {
  return run("bash", [installer, ...args], {
    PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), ...extra,
  });
}

const commandsFor = (settings: any, event: string): string[] =>
  (settings.hooks?.[event] ?? []).flatMap((g: any) => (g.hooks ?? []).map((h: any) => h.command));

const backups = (dir: string, base: string) => readdirSync(dir).filter((f) => f.startsWith(`${base}.bak-`));

/** A settings file with other keys, other hooks in the same events, and a unicode value. */
const EXISTING = {
  model: "opus",
  permissions: { allow: ["Bash(git status)"], deny: [] },
  hooks: {
    Stop: [{ hooks: [{ type: "command", command: "echo stop" }] }],
    SessionStart: [{ matcher: "startup", hooks: [{ type: "command", command: "bash /opt/other/session.sh", timeout: 5 }] }],
    UserPromptSubmit: [{ hooks: [{ type: "command", command: "/opt/other/prompt.sh" }] }],
  },
  statusLine: { type: "command", command: "echo ✓ status" },
  env: { FOO: "bar" },
};

describe("install-hooks.sh: settings merge", () => {
  it("creates a missing settings file (and its directory) with both hooks", async () => {
    const home = scratch();
    const r = await install(home);
    expect(r.code, r.stderr).toBe(0);
    const file = join(home, ".claude", "settings.json");
    const settings = JSON.parse(readFileSync(file, "utf8"));
    expect(Object.keys(settings)).toEqual(["hooks"]);
    expect(Object.keys(settings.hooks)).toEqual(["UserPromptSubmit", "SessionStart"]);
    expect(commandsFor(settings, "UserPromptSubmit")).toEqual([`bash ${PROMPT_HOOK}`]);
    expect(commandsFor(settings, "SessionStart")).toEqual([`bash ${SESSION_HOOK}`]);
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].type).toBe("command");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(backups(join(home, ".claude"), "settings.json")).toEqual([]);
  });

  it("defaults to ~/.claude/settings.json when CLAUDE_CONFIG_DIR is unset", async () => {
    const home = scratch();
    const r = await run("bash", [INSTALLER], { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home });
    expect(r.code, r.stderr).toBe(0);
    expect(commandsFor(JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")), "SessionStart"))
      .toEqual([`bash ${SESSION_HOOK}`]);
  });

  it("merges into an existing file and leaves every other key and hook unchanged", async () => {
    const home = scratch();
    const file = join(home, "custom", "settings.json");
    mkdirSync(dirname(file));
    writeFileSync(file, JSON.stringify(EXISTING, null, 2) + "\n");
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    const after = JSON.parse(readFileSync(file, "utf8"));
    // Key order: the existing keys, in their order; no new top-level key.
    expect(Object.keys(after)).toEqual(Object.keys(EXISTING));
    expect(Object.keys(after.hooks)).toEqual(Object.keys(EXISTING.hooks));
    // Our group is appended last in each event; everything before it is untouched.
    expect(after.hooks.SessionStart.slice(0, -1)).toEqual(EXISTING.hooks.SessionStart);
    expect(after.hooks.UserPromptSubmit.slice(0, -1)).toEqual(EXISTING.hooks.UserPromptSubmit);
    expect(after.hooks.SessionStart.at(-1)).toEqual({ hooks: [{ type: "command", command: `bash ${SESSION_HOOK}` }] });
    expect(after.hooks.UserPromptSubmit.at(-1)).toEqual({ hooks: [{ type: "command", command: `bash ${PROMPT_HOOK}` }] });
    // With our two groups removed, the file is semantically the original.
    after.hooks.SessionStart.pop();
    after.hooks.UserPromptSubmit.pop();
    expect(after).toEqual(EXISTING);
    // The default settings path was not created.
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("adds the missing event only when the other is already installed", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const partial = { hooks: { SessionStart: [{ hooks: [{ type: "command", command: `bash ${SESSION_HOOK}` }] }] } };
    writeFileSync(file, JSON.stringify(partial));
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    const after = JSON.parse(readFileSync(file, "utf8"));
    expect(commandsFor(after, "SessionStart")).toEqual([`bash ${SESSION_HOOK}`]);
    expect(commandsFor(after, "UserPromptSubmit")).toEqual([`bash ${PROMPT_HOOK}`]);
  });

  it("is idempotent: a second run changes no byte and makes no backup", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, JSON.stringify(EXISTING, null, 2) + "\n");
    expect((await install(home, ["--settings", file])).code).toBe(0);
    const once = readFileSync(file);
    const backupsAfterFirst = backups(home, "settings.json");
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/already installed[\s\S]*already installed/);
    expect(r.stdout).toContain("No change");
    expect(readFileSync(file).equals(once)).toBe(true);
    expect(backups(home, "settings.json")).toEqual(backupsAfterFirst);
    const after = JSON.parse(once.toString("utf8"));
    expect(commandsFor(after, "UserPromptSubmit").filter((c) => c.includes(PROMPT_HOOK))).toHaveLength(1);
    expect(commandsFor(after, "SessionStart").filter((c) => c.includes(SESSION_HOOK))).toHaveLength(1);
  });

  it("backs the existing file up (same bytes, same mode) and keeps the file's mode", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const original = JSON.stringify(EXISTING, null, 4);
    writeFileSync(file, original);
    chmodSync(file, 0o640);
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    const made = backups(home, "settings.json");
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/^settings\.json\.bak-\d{8}-\d{6}$/);
    expect(r.stdout).toContain(made[0]);
    const bak = join(home, made[0]);
    expect(readFileSync(bak, "utf8")).toBe(original);
    expect(statSync(bak).mode & 0o777).toBe(0o640);
    expect(statSync(file).mode & 0o777).toBe(0o640);
    // No temp file left behind by the atomic write.
    expect(readdirSync(home).sort()).toEqual([made[0], "settings.json"].sort());
  });

  for (const [name, body] of [
    ["invalid JSON", '{"model": "opus", "hooks": {'],
    ["a duplicate key", '{"hooks": {}, "hooks": {"Stop": []}}'],
    ["a top level that is not an object", "[1, 2]"],
    ['a "hooks" value that is not an object', '{"hooks": []}'],
    ["an event value that is not an array", '{"hooks": {"SessionStart": {"hooks": []}}}'],
  ] as const) {
    it(`refuses ${name}: non-zero exit, file untouched, no backup`, async () => {
      const home = scratch();
      const file = join(home, "settings.json");
      writeFileSync(file, body, { mode: 0o644 });
      const before = snapshot(file);
      expect(before.text).toBe(body);
      const r = await install(home, ["--settings", file]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("The file was not modified");
      expect(snapshot(file)).toEqual(before);
      expect(readdirSync(home)).toEqual(["settings.json"]);
    });
  }

  it("updates the target of a symlinked settings file and keeps the link", async () => {
    const home = scratch();
    const real = join(home, "dotfiles", "settings.json");
    mkdirSync(dirname(real));
    writeFileSync(real, JSON.stringify({ model: "opus" }));
    mkdirSync(join(home, ".claude"));
    symlinkSync(real, join(home, ".claude", "settings.json"));
    const r = await install(home);
    expect(r.code, r.stderr).toBe(0);
    expect(lstatSync(join(home, ".claude", "settings.json")).isSymbolicLink()).toBe(true);
    const after = JSON.parse(readFileSync(real, "utf8"));
    expect(after.model).toBe("opus");
    expect(commandsFor(after, "UserPromptSubmit")).toEqual([`bash ${PROMPT_HOOK}`]);
  });

  it("--uninstall removes only its own entries", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, JSON.stringify(EXISTING));
    expect((await install(home, ["--settings", file])).code).toBe(0);
    const r = await install(home, ["--settings", file, "--uninstall"]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(EXISTING);
    // Uninstalling a fresh install leaves no empty hooks object behind.
    const fresh = join(home, "fresh.json");
    expect((await install(home, ["--settings", fresh])).code).toBe(0);
    expect((await install(home, ["--settings", fresh, "--uninstall"])).code).toBe(0);
    expect(JSON.parse(readFileSync(fresh, "utf8"))).toEqual({});
  });

  it("--print only prints the snippet and writes nothing", async () => {
    const home = scratch();
    const r = await install(home, ["--print"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`bash ${PROMPT_HOOK}`);
    expect(r.stdout).toContain(`bash ${SESSION_HOOK}`);
    expect(readdirSync(home)).toEqual([]);
  });

  it("registers a command that runs from a checkout whose path has a space", async () => {
    const base = scratch();
    const checkout = join(base, "my checkout");
    cpSync(INTEGRATION, join(checkout, "integrations", "claude-code"), { recursive: true });
    const home = join(base, "home");
    mkdirSync(home);
    const r = await install(home, [], join(checkout, "integrations", "claude-code", "install-hooks.sh"));
    expect(r.code, r.stderr).toBe(0);
    const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8"));
    const [cmd] = commandsFor(settings, "SessionStart");
    expect(cmd).toContain("my checkout");
    // Run the registered command line the way Claude Code does (as shell code), with no
    // memory server: it must find the script and exit 0.
    writeFileSync(join(base, "registered.sh"), cmd + "\n");
    writeFileSync(join(base, "in.json"), JSON.stringify({ cwd: "/srv/work/demo" }));
    writeFileSync(join(base, "env"), "GOVERNANCE_API_KEY=k\n");
    const h = await run("bash", [join(base, "registered.sh")], {
      PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, BPM_ENV_FILE: join(base, "env"),
      BPM_GOVERNANCE_URL: "http://127.0.0.1:9",
    }, join(base, "in.json"));
    expect(h.code, h.stderr).toBe(0);
    expect(h.stdout).toContain("Memory recall unavailable");
  });
});

describe("recall hooks fail open", () => {
  /** A PATH holding only the named tools (absolute paths resolved from the real PATH). */
  function pathWith(tools: string[]) {
    const bin = join(scratch("bpm-bin-"), "bin");
    mkdirSync(bin);
    for (const t of tools) {
      const p = execFileSync("bash", ["-c", 'command -v "$1"', "bash", t], { encoding: "utf8" }).trim();
      symlinkSync(p, join(bin, t));
    }
    return bin;
  }

  const BASE_TOOLS = ["bash", "cat", "dirname", "basename", "grep", "cut", "head"];
  const cases: [string, string[]][] = [
    ["memory server unreachable", [...BASE_TOOLS, "python3", "jq", "curl"]],
    ["curl and jq missing", [...BASE_TOOLS, "python3"]],
    ["curl, jq and python3 missing", BASE_TOOLS],
  ];

  for (const [label, tools] of cases) {
    for (const hook of [PROMPT_HOOK, SESSION_HOOK]) {
      it(`${hook.split("/").pop()}: ${label} -> exit 0, nothing on stderr`, async () => {
        const dir = scratch("bpm-failopen-");
        const bash = execFileSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).trim();
        writeFileSync(join(dir, "env"), "GOVERNANCE_API_KEY=k\n");
        writeFileSync(join(dir, "in.json"), JSON.stringify({ cwd: "/srv/work/demo", message: { content: "deploy?" } }));
        const r = await run(bash, [hook], {
          PATH: pathWith(tools), HOME: dir, BPM_ENV_FILE: join(dir, "env"), BPM_GOVERNANCE_URL: "http://127.0.0.1:9",
        }, join(dir, "in.json"));
        expect(r.code).toBe(0);
        expect(r.stderr).toBe("");
        if (hook === PROMPT_HOOK) {
          // Still a well-formed UserPromptSubmit answer, never a block.
          const out = JSON.parse(r.stdout);
          expect(out.hookSpecificOutput.hookEventName).toBe("UserPromptSubmit");
          expect(out.decision).toBeUndefined();
        }
      });
    }
  }
});
