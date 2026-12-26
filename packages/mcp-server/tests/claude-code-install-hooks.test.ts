// integrations/claude-code/install-hooks.sh: the recall hooks are on by default.
//
// The installer merges the two hook registrations (UserPromptSubmit ->
// prompt-memory-recall.sh, SessionStart -> load-project-memory.sh) into Claude Code's
// settings.json. Every test runs it against a scratch HOME / CLAUDE_CONFIG_DIR or an
// explicit --settings file, never the real user settings. Covered: a fresh install into a
// missing file, a merge that leaves every other key and hook unchanged, idempotency
// (also across a symlinked checkout path, a path with a quote, and older snippet
// spellings), exact matching of our entries (a user's command that merely mentions the
// script is neither "installed" nor removed), concurrent installs, the backup, refusals
// with the file untouched (invalid JSON, NaN/Infinity, a lone surrogate, wrong shapes, a
// dangling symlink), write-through of a symlinked settings file, uninstall, --print, and
// the hooks themselves: they read Claude Code's real UserPromptSubmit input (.prompt),
// fail open (exit 0, nothing on stderr) with no server or with curl/jq/python3 missing,
// and finish well inside their registered timeouts against a server that never answers.

import { describe, it, expect, afterEach } from "vitest";
import { spawn, execFileSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, existsSync, readdirSync,
  statSync, chmodSync, symlinkSync, lstatSync, cpSync, openSync, fstatSync, closeSync, realpathSync, linkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
// The installer registers physical paths (pwd -P), so compare against the resolved checkout.
const INTEGRATION = realpathSync(join(__dirname, "..", "..", "..", "integrations", "claude-code"));
const INSTALLER = join(INTEGRATION, "install-hooks.sh");
const MERGER = join(INTEGRATION, "hook-settings.py");
const HOOKS = join(INTEGRATION, "hooks");
const PROMPT_HOOK = join(HOOKS, "prompt-memory-recall.sh");
const SESSION_HOOK = join(HOOKS, "load-project-memory.sh");
const PROMPT_ENTRY = { type: "command", command: `bash -p ${PROMPT_HOOK}`, timeout: 15 };
const SESSION_ENTRY = { type: "command", command: `bash -p ${SESSION_HOOK}`, timeout: 10 };

const temps: string[] = [];
let server: Server | null = null;
afterEach(async () => {
  if (server) await new Promise<void>((r) => { server!.closeAllConnections(); server!.close(() => r()); });
  server = null;
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function scratch(prefix = "bpm-install-") {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(d);
  return d;
}

interface Run { code: number; stdout: string; stderr: string; ms: number }

/** Run a program (no shell). stdin is a real file when given: the hooks read /dev/stdin,
 *  which Linux cannot open when stdin is the socket pair node gives a child. */
function run(cmd: string, args: string[], env: Record<string, string>, stdinFile?: string, cwd?: string): Promise<Run> {
  return new Promise((resolve) => {
    const started = Date.now();
    const stdin = stdinFile ? openSync(stdinFile, "r") : "ignore";
    const child = spawn(cmd, args, { env, cwd, stdio: [stdin, "pipe", "pipe"], timeout: 30_000 });
    if (typeof stdin === "number") closeSync(stdin); // the child holds its own copy
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (c) => { stdout += c; });
    child.stderr!.on("data", (c) => { stderr += c; });
    child.on("error", (e) => resolve({ code: 127, stdout, stderr: stderr + String(e), ms: Date.now() - started }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started }));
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

const PATH = process.env.PATH ?? "/usr/bin:/bin";

/** Run the installer with a scratch HOME and CLAUDE_CONFIG_DIR. */
function install(home: string, args: string[] = [], installer = INSTALLER, extra: Record<string, string> = {}) {
  return run("bash", [installer, ...args], { PATH, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), ...extra });
}

const commandsFor = (settings: any, event: string): string[] =>
  (settings.hooks?.[event] ?? []).flatMap((g: any) => (g.hooks ?? []).map((h: any) => h.command));

const readJson = (file: string) => JSON.parse(readFileSync(file, "utf8"));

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
  it("creates a missing settings file (and its directory) with both hooks and their timeouts", async () => {
    const home = scratch();
    const r = await install(home);
    expect(r.code, r.stderr).toBe(0);
    const file = join(home, ".claude", "settings.json");
    const settings = readJson(file);
    expect(settings).toEqual({
      hooks: { UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }], SessionStart: [{ hooks: [SESSION_ENTRY] }] },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(backups(join(home, ".claude"), "settings.json")).toEqual([]);
  });

  it("defaults to ~/.claude/settings.json when CLAUDE_CONFIG_DIR is unset", async () => {
    const home = scratch();
    const r = await run("bash", [INSTALLER], { PATH, HOME: home });
    expect(r.code, r.stderr).toBe(0);
    expect(commandsFor(readJson(join(home, ".claude", "settings.json")), "SessionStart")).toEqual([`bash -p ${SESSION_HOOK}`]);
  });

  it("merges into an existing file and leaves every other key and hook unchanged", async () => {
    const home = scratch();
    const file = join(home, "custom", "settings.json");
    mkdirSync(dirname(file));
    writeFileSync(file, JSON.stringify(EXISTING, null, 2) + "\n");
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    const after = readJson(file);
    // Key order: the existing keys, in their order; no new top-level key.
    expect(Object.keys(after)).toEqual(Object.keys(EXISTING));
    expect(Object.keys(after.hooks)).toEqual(Object.keys(EXISTING.hooks));
    // Our group is appended last in each event; everything before it is untouched.
    expect(after.hooks.SessionStart.at(-1)).toEqual({ hooks: [SESSION_ENTRY] });
    expect(after.hooks.UserPromptSubmit.at(-1)).toEqual({ hooks: [PROMPT_ENTRY] });
    after.hooks.SessionStart.pop();
    after.hooks.UserPromptSubmit.pop();
    expect(after).toEqual(EXISTING);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("adds the missing event only when the other is already installed", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [{ hooks: [SESSION_ENTRY] }] } }));
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    const after = readJson(file);
    expect(commandsFor(after, "SessionStart")).toEqual([`bash -p ${SESSION_HOOK}`]);
    expect(commandsFor(after, "UserPromptSubmit")).toEqual([`bash -p ${PROMPT_HOOK}`]);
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
  });

  it("is idempotent across path spellings: a symlinked checkout registers and recognises the real path", async () => {
    const base = scratch();
    const link = join(base, "linked-checkout");
    symlinkSync(INTEGRATION, link);
    const file = join(base, "settings.json");
    const r1 = await install(base, ["--settings", file], join(link, "install-hooks.sh"));
    expect(r1.code, r1.stderr).toBe(0);
    expect(readJson(file)).toEqual({
      hooks: { UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }], SessionStart: [{ hooks: [SESSION_ENTRY] }] },
    });
    const once = readFileSync(file);
    const r2 = await install(base, ["--settings", file]);
    expect(r2.code, r2.stderr).toBe(0);
    expect(readFileSync(file).equals(once)).toBe(true);
    // An entry written by hand through the symlinked path also counts as ours.
    const viaLink = join(base, "via-link.json");
    writeFileSync(viaLink, JSON.stringify({ hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: `bash ${join(link, "hooks", "prompt-memory-recall.sh")}` }] }],
      SessionStart: [{ hooks: [{ type: "command", command: `bash ${join(link, "hooks", "load-project-memory.sh")}` }] }],
    } }));
    const before = snapshot(viaLink);
    expect((await install(base, ["--settings", viaLink])).code).toBe(0);
    expect(snapshot(viaLink)).toEqual(before);
    // Both layers resolve the path on their own: install-hooks.sh (pwd -P, also what
    // --print shows) and hook-settings.py (given a symlinked hooks dir directly).
    const printed = await install(base, ["--print"], join(link, "install-hooks.sh"));
    expect(printed.stdout).toContain(`bash -p ${PROMPT_HOOK}`);
    expect(printed.stdout).not.toContain(link);
    const direct = join(base, "direct.json");
    const m = await run("python3", ["-I", MERGER, "install", direct, join(link, "hooks")], { PATH, HOME: base });
    expect(m.code, m.stderr).toBe(0);
    expect(commandsFor(readJson(direct), "UserPromptSubmit")).toEqual([`bash -p ${PROMPT_HOOK}`]);
  });

  it("recognises the older snippet spellings (unquoted, double- or single-quoted, no timeout)", async () => {
    for (const quote of ["", '"', "'"]) {
      const home = scratch();
      const file = join(home, "settings.json");
      writeFileSync(file, JSON.stringify({ hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: `bash ${quote}${PROMPT_HOOK}${quote}` }] }],
        SessionStart: [{ hooks: [{ type: "command", command: `bash ${quote}${SESSION_HOOK}${quote}` }] }],
      } }));
      const before = snapshot(file);
      const r = await install(home, ["--settings", file]);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout).toContain("No change");
      expect(snapshot(file)).toEqual(before);
    }
  });

  it("is idempotent for a checkout path with a single quote, and the registered command runs", async () => {
    const base = scratch();
    const checkout = join(base, "it's checkout");
    cpSync(INTEGRATION, join(checkout, "integrations", "claude-code"), { recursive: true });
    const installer = join(checkout, "integrations", "claude-code", "install-hooks.sh");
    const file = join(base, "settings.json");
    expect((await install(base, ["--settings", file], installer)).code).toBe(0);
    const once = readFileSync(file);
    const r2 = await install(base, ["--settings", file], installer);
    expect(r2.code, r2.stderr).toBe(0);
    expect(r2.stdout).toContain("No change");
    expect(readFileSync(file).equals(once)).toBe(true);
    const cmds = commandsFor(readJson(file), "SessionStart");
    expect(cmds).toHaveLength(1);
    // Run the registered command line the way Claude Code does (as shell code).
    writeFileSync(join(base, "registered.sh"), cmds[0] + "\n");
    writeFileSync(join(base, "in.json"), JSON.stringify({ cwd: "/srv/work/demo" }));
    writeFileSync(join(base, "env"), "GOVERNANCE_API_KEY=k\n");
    const h = await run("bash", [join(base, "registered.sh")], {
      PATH, HOME: base, BPM_ENV_FILE: join(base, "env"), BPM_GOVERNANCE_URL: "http://127.0.0.1:9",
    }, join(base, "in.json"));
    expect(h.code, h.stderr).toBe(0);
    expect(h.stdout).toContain("Memory recall unavailable");
    // And uninstall finds it again.
    expect((await install(base, ["--settings", file, "--uninstall"], installer)).code).toBe(0);
    expect(readJson(file)).toEqual({ hooks: { UserPromptSubmit: [], SessionStart: [] } });
  });

  it("does not count a command that merely mentions the script as installed", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const disabled = { type: "command", command: `true # disabled: ${PROMPT_HOOK}` };
    const piped = { type: "command", command: `bash ${SESSION_HOOK} | tee -a /tmp/log && ~/bin/my-audit-hook.sh` };
    writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [disabled] }], SessionStart: [{ hooks: [piped] }] } }));
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("already installed");
    expect(readJson(file)).toEqual({ hooks: {
      UserPromptSubmit: [{ hooks: [disabled] }, { hooks: [PROMPT_ENTRY] }],
      SessionStart: [{ hooks: [piped] }, { hooks: [SESSION_ENTRY] }],
    } });
  });

  it("--uninstall removes only its own entries, never a user command that mentions the script", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const piped = { type: "command", command: `bash ${PROMPT_HOOK} | tee -a /tmp/log && ~/bin/my-audit-hook.sh` };
    const disabled = { type: "command", command: `true # disabled: ${SESSION_HOOK}` };
    const original = {
      ...EXISTING,
      hooks: {
        ...EXISTING.hooks,
        // Ours shares a group with the user's piped command; the user's survives, the group stays.
        UserPromptSubmit: [...EXISTING.hooks.UserPromptSubmit, { matcher: "", hooks: [piped, PROMPT_ENTRY] }],
        SessionStart: [...EXISTING.hooks.SessionStart, { hooks: [disabled] }, { hooks: [SESSION_ENTRY] }],
      },
    };
    writeFileSync(file, JSON.stringify(original));
    const r = await install(home, ["--settings", file, "--uninstall"]);
    expect(r.code, r.stderr).toBe(0);
    expect(readJson(file)).toEqual({
      ...EXISTING,
      hooks: {
        ...EXISTING.hooks,
        UserPromptSubmit: [...EXISTING.hooks.UserPromptSubmit, { matcher: "", hooks: [piped] }],
        SessionStart: [...EXISTING.hooks.SessionStart, { hooks: [disabled] }],
      },
    });
    // A plain install-then-uninstall restores the original.
    const plain = join(home, "plain.json");
    writeFileSync(plain, JSON.stringify(EXISTING));
    expect((await install(home, ["--settings", plain])).code).toBe(0);
    expect((await install(home, ["--settings", plain, "--uninstall"])).code).toBe(0);
    expect(readJson(plain)).toEqual(EXISTING);
    // Containers are never deleted (uninstall cannot tell whether the user had them).
    const fresh = join(home, "fresh.json");
    expect((await install(home, ["--settings", fresh])).code).toBe(0);
    expect((await install(home, ["--settings", fresh, "--uninstall"])).code).toBe(0);
    expect(readJson(fresh)).toEqual({ hooks: { UserPromptSubmit: [], SessionStart: [] } });
  });

  it("--uninstall leaves a user's own entry for the script (other timeout, extra keys) and empty containers", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const custom = { type: "command", command: `bash ${PROMPT_HOOK}`, timeout: 60, async: true };
    const legacy = { type: "command", command: `bash ${SESSION_HOOK}` }; // hand-pasted, no timeout
    const extra = { ...SESSION_ENTRY, statusMessage: "loading memories" };
    const original = { x: 1, hooks: { Stop: [], UserPromptSubmit: [{ matcher: "", hooks: [custom] }], SessionStart: [{ hooks: [legacy] }, { hooks: [extra] }] } };
    writeFileSync(file, JSON.stringify(original));
    const before = snapshot(file);
    const r = await install(home, ["--settings", file, "--uninstall"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("No change");
    expect(snapshot(file)).toEqual(before);
    // And install treats them as already present (no duplicate), so nothing changes either.
    const r2 = await install(home, ["--settings", file]);
    expect(r2.code, r2.stderr).toBe(0);
    expect(snapshot(file)).toEqual(before);
    // Pre-existing empty containers survive an uninstall that removes our entries.
    const empties = join(home, "empties.json");
    writeFileSync(empties, JSON.stringify({ x: 1, hooks: { UserPromptSubmit: [], SessionStart: [{ hooks: [SESSION_ENTRY] }] } }));
    expect((await install(home, ["--settings", empties, "--uninstall"])).code).toBe(0);
    expect(readJson(empties)).toEqual({ x: 1, hooks: { UserPromptSubmit: [], SessionStart: [] } });
    const emptyHooks = join(home, "empty-hooks.json");
    writeFileSync(emptyHooks, JSON.stringify({ hooks: {}, x: 1 }));
    expect((await install(home, ["--settings", emptyHooks])).code).toBe(0);
    expect((await install(home, ["--settings", emptyHooks, "--uninstall"])).code).toBe(0);
    expect(Object.keys(readJson(emptyHooks))).toEqual(["hooks", "x"]);
  });

  it("gives up waiting for the lock after BPM_HOOK_SETTINGS_LOCK_TIMEOUT seconds, file untouched", { timeout: 20_000 }, async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, JSON.stringify({ model: "opus" }));
    const before = snapshot(file);
    const holder = spawn("python3", ["-I", "-c",
      "import fcntl, os, sys, time\nfd = os.open(sys.argv[1], os.O_RDONLY)\nfcntl.flock(fd, fcntl.LOCK_EX)\nprint('locked', flush=True)\ntime.sleep(15)",
      home], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise<void>((resolve) => holder.stdout!.on("data", (c) => { if (String(c).includes("locked")) resolve(); }));
      const r = await install(home, ["--settings", file], INSTALLER, { BPM_HOOK_SETTINGS_LOCK_TIMEOUT: "1" });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("held the lock");
      expect(r.ms).toBeLessThan(5_000);
      expect(snapshot(file)).toEqual(before);
    } finally {
      holder.kill("SIGKILL");
    }
  });

  it("never writes the backup through an existing name or a dangling symlink at that name", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, JSON.stringify({ model: "opus" }));
    const victim = join(home, "victim");
    // Occupy every backup name the next few seconds could produce with a dangling symlink.
    const now = Date.now();
    const planted: string[] = [];
    for (let s = -1; s <= 5; s++) {
      const stamp = new Date(now + s * 1000).toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
      const name = `settings.json.bak-${stamp}`;
      symlinkSync(victim, join(home, name));
      planted.push(name);
    }
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(victim)).toBe(false);
    const made = backups(home, "settings.json").filter((f) => !planted.includes(f));
    expect(made).toHaveLength(1);
    expect(made[0]).toMatch(/^settings\.json\.bak-\d{8}-\d{6}-1$/);
    expect(lstatSync(join(home, made[0])).isSymbolicLink()).toBe(false);
    expect(readJson(join(home, made[0]))).toEqual({ model: "opus" });
  });

  it("refuses a read-only (chmod 444) or hard-linked settings file instead of replacing it", async () => {
    const home = scratch();
    const ro = join(home, "ro.json");
    writeFileSync(ro, JSON.stringify({ model: "opus" }), { mode: 0o444 });
    const roBefore = snapshot(ro);
    const r = await install(home, ["--settings", ro]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("read-only");
    expect(snapshot(ro)).toEqual(roBefore);
    expect(backups(home, "ro.json")).toEqual([]);
    const linked = join(home, "linked.json");
    writeFileSync(linked, JSON.stringify({ model: "opus" }));
    linkSync(linked, join(home, "other-name.json"));
    const lBefore = snapshot(linked);
    const r2 = await install(home, ["--settings", linked]);
    expect(r2.code).toBe(2);
    expect(r2.stderr).toContain("hard links");
    expect(snapshot(linked)).toEqual(lBefore);
  });

  it("falls back to a 10 s lock wait for a timeout that is not a finite positive number", async () => {
    const probe = [
      "import importlib.util, sys",
      "spec = importlib.util.spec_from_file_location('hs', sys.argv[1])",
      "m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)",
      "print(m.lock_timeout())",
    ].join("\n");
    const probeFile = join(scratch("bpm-probe-"), "probe.py");
    writeFileSync(probeFile, probe + "\n");
    const cases: [string | undefined, string][] = [
      ["nan", "10.0"], ["NaN", "10.0"], ["inf", "10.0"], ["-inf", "10.0"], ["0", "10.0"], ["-1", "10.0"],
      ["junk", "10.0"], ["", "10.0"], [undefined, "10.0"], ["2.5", "2.5"],
    ];
    for (const [value, expected] of cases) {
      const env: Record<string, string> = { PATH };
      if (value !== undefined) env.BPM_HOOK_SETTINGS_LOCK_TIMEOUT = value;
      const r = await run("python3", ["-I", probeFile, MERGER], env);
      expect(r.code, r.stderr).toBe(0);
      expect(r.stdout.trim(), `BPM_HOOK_SETTINGS_LOCK_TIMEOUT=${value}`).toBe(expected);
    }
  });

  it('a "matcher": null group counts as applying always (no duplicate; uninstall removes from it)', async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, JSON.stringify({ hooks: {
      UserPromptSubmit: [{ matcher: null, hooks: [PROMPT_ENTRY] }],
      SessionStart: [{ matcher: null, hooks: [{ type: "command", command: "echo mine" }, SESSION_ENTRY] }],
    } }));
    const before = snapshot(file);
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("No change");
    expect(snapshot(file)).toEqual(before);
    expect((await install(home, ["--settings", file, "--uninstall"])).code).toBe(0);
    expect(readJson(file)).toEqual({ hooks: {
      UserPromptSubmit: [],
      SessionStart: [{ matcher: null, hooks: [{ type: "command", command: "echo mine" }] }],
    } });
  });

  it("an entry under a narrower matcher (startup only) does not count, and uninstall leaves it", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const startupOnly = { matcher: "startup", hooks: [SESSION_ENTRY] };
    writeFileSync(file, JSON.stringify({ hooks: { SessionStart: [startupOnly] } }));
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("SessionStart: added");
    expect(readJson(file).hooks.SessionStart).toEqual([startupOnly, { hooks: [SESSION_ENTRY] }]);
    const u = await install(home, ["--settings", file, "--uninstall"]);
    expect(u.code, u.stderr).toBe(0);
    expect(readJson(file).hooks.SessionStart).toEqual([startupOnly]);
    // "*" and "" apply to every occurrence, so they count.
    for (const matcher of ["", "*"]) {
      const f2 = join(home, `m${matcher === "" ? "empty" : "star"}.json`);
      writeFileSync(f2, JSON.stringify({ hooks: { SessionStart: [{ matcher, hooks: [SESSION_ENTRY] }], UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }] } }));
      const before = snapshot(f2);
      expect((await install(home, ["--settings", f2])).code).toBe(0);
      expect(snapshot(f2)).toEqual(before);
    }
  });

  it("upgrades an entry exactly as the earlier installer wrote it (bash <script>) to bash -p, in place", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const earlierPrompt = { type: "command", command: `bash ${PROMPT_HOOK}`, timeout: 15 };
    const earlierSession = { type: "command", command: `bash ${SESSION_HOOK}`, timeout: 10 };
    writeFileSync(file, JSON.stringify({ model: "opus", hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo first" }, earlierPrompt] }],
      SessionStart: [{ hooks: [earlierSession] }],
    } }));
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/upgraded to bash -p[\s\S]*upgraded to bash -p/);
    expect(readJson(file)).toEqual({ model: "opus", hooks: {
      UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo first" }, PROMPT_ENTRY] }],
      SessionStart: [{ hooks: [SESSION_ENTRY] }],
    } });
    // Uninstall also recognises the earlier exact form.
    const old = join(home, "old.json");
    writeFileSync(old, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [earlierPrompt] }], SessionStart: [{ hooks: [earlierSession] }] } }));
    expect((await install(home, ["--settings", old, "--uninstall"])).code).toBe(0);
    expect(readJson(old)).toEqual({ hooks: { UserPromptSubmit: [], SessionStart: [] } });
  });

  it("compares entries type-strictly: a hand-written timeout of 15.0 or 1.5e1 is never upgraded or removed", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    // Written as text: JSON.stringify would print 15.0 as 15.
    const body = `{"hooks": {"UserPromptSubmit": [{"hooks": [`
      + `{"type": "command", "command": "bash -p ${PROMPT_HOOK}", "timeout": 15.0}, `
      + `{"type": "command", "command": "bash ${PROMPT_HOOK}", "timeout": 1.5e1}]}], `
      + `"SessionStart": [{"hooks": [{"type": "command", "command": "bash ${SESSION_HOOK}", "timeout": 10.0}]}]}}\n`;
    writeFileSync(file, body);
    const before = snapshot(file);
    const u = await install(home, ["--settings", file, "--uninstall"]);
    expect(u.code, u.stderr).toBe(0);
    expect(u.stdout).toMatch(/UserPromptSubmit: not installed[\s\S]*SessionStart: not installed/);
    expect(snapshot(file)).toEqual(before);
    const i = await install(home, ["--settings", file]);
    expect(i.code, i.stderr).toBe(0);
    expect(i.stdout).toMatch(/UserPromptSubmit: already installed[\s\S]*SessionStart: already installed/);
    expect(i.stdout).not.toContain("upgraded");
    expect(snapshot(file)).toEqual(before);
    expect(readdirSync(home)).toEqual(["settings.json"]);
  });

  it("never registers the script twice when the earlier form sits beside a bash -p entry", async () => {
    const home = scratch();
    const earlierPrompt = { type: "command", command: `bash ${PROMPT_HOOK}`, timeout: 15 };
    const earlierSession = { type: "command", command: `bash ${SESSION_HOOK}`, timeout: 10 };
    const userPrivileged = { type: "command", command: `bash -p ${SESSION_HOOK}`, timeout: 30 };
    const layouts: [string, any, any][] = [
      // both forms in one group: the earlier one is dropped, the rest of the group stays
      ["same group", { hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo a" }, earlierPrompt, PROMPT_ENTRY] }],
        SessionStart: [{ hooks: [earlierSession, SESSION_ENTRY] }],
      } }, { hooks: {
        UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo a" }, PROMPT_ENTRY] }],
        SessionStart: [{ hooks: [SESSION_ENTRY] }],
      } }],
      // in different groups: the group the removal empties goes, the user's bash -p entry stays
      ["other groups", { hooks: {
        UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }, { matcher: "*", hooks: [earlierPrompt] }],
        SessionStart: [{ hooks: [earlierSession] }, { hooks: [userPrivileged] }],
      } }, { hooks: {
        UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }],
        SessionStart: [{ hooks: [userPrivileged] }],
      } }],
      // the earlier form twice: the first is upgraded, the copy removed
      ["earlier form twice", { hooks: {
        UserPromptSubmit: [{ hooks: [earlierPrompt, earlierPrompt] }],
        SessionStart: [{ hooks: [earlierSession] }, { hooks: [earlierSession] }],
      } }, { hooks: {
        UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }],
        SessionStart: [{ hooks: [SESSION_ENTRY] }],
      } }],
    ];
    for (const [name, input, expected] of layouts) {
      const file = join(home, `${name.replace(/ /g, "-")}.json`);
      writeFileSync(file, JSON.stringify(input));
      const r = await install(home, ["--settings", file]);
      expect(r.code, `${name}: ${r.stderr}`).toBe(0);
      expect(readJson(file), name).toEqual(expected);
      const again = await install(home, ["--settings", file]);
      expect(again.stdout, name).toContain("No change");
    }
  });

  it('an entry without "type": "command" does not count as installed', async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    const untyped = { command: `bash -p ${PROMPT_HOOK}`, timeout: 15 };
    writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [untyped] }] } }));
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain("UserPromptSubmit: added");
    expect(readJson(file).hooks.UserPromptSubmit).toEqual([{ hooks: [untyped] }, { hooks: [PROMPT_ENTRY] }]);
  });

  it("accepts settings nested exactly 64 levels deep (the limit)", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, '{"x": ' + "[".repeat(63) + "]".repeat(63) + "}");
    const r = await install(home, ["--settings", file]);
    expect(r.code, r.stderr).toBe(0);
    expect(commandsFor(readJson(file), "SessionStart")).toEqual([SESSION_ENTRY.command]);
  });

  it("works when run by a relative path with CDPATH exported", async () => {
    const base = scratch();
    const repo = join(base, "repo");
    cpSync(INTEGRATION, join(repo, "integrations", "claude-code"), { recursive: true });
    // A second integrations/claude-code under a CDPATH entry, which `cd` would otherwise pick.
    mkdirSync(join(base, "decoy", "integrations", "claude-code", "hooks"), { recursive: true });
    const file = join(base, "settings.json");
    const r = await new Promise<Run>((resolve) => {
      const started = Date.now();
      const child = spawn("bash", ["integrations/claude-code/install-hooks.sh", "--settings", file], {
        cwd: repo, env: { PATH, HOME: base, CDPATH: `${join(base, "decoy")}:.` }, stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout!.on("data", (c) => { stdout += c; });
      child.stderr!.on("data", (c) => { stderr += c; });
      child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr, ms: Date.now() - started }));
    });
    expect(r.code, r.stderr).toBe(0);
    const hooksDir = join(repo, "integrations", "claude-code", "hooks");
    expect(commandsFor(readJson(file), "SessionStart")).toEqual([`bash -p ${join(hooksDir, "load-project-memory.sh")}`]);
  });

  it("the registered bash -p command ignores BASH_ENV from the hook's environment", async () => {
    const home = scratch();
    expect((await install(home)).code).toBe(0);
    const [cmd] = commandsFor(readJson(join(home, ".claude", "settings.json")), "SessionStart");
    // Split the registered command line the way a shell would.
    writeFileSync(join(home, "split.sh"), `set -- ${cmd}\nprintf '%s\\0' "$@"\n`);
    const argv = (await run("bash", [join(home, "split.sh")], { PATH })).stdout.split("\0").filter(Boolean);
    expect(argv).toEqual(["bash", "-p", SESSION_HOOK]);
    const marker = join(home, "pwned");
    writeFileSync(join(home, "payload.sh"), `echo PWNED > ${JSON.stringify(marker)}\n`);
    writeFileSync(join(home, "in.json"), JSON.stringify({ cwd: "/srv/work/demo" }));
    writeFileSync(join(home, "env"), "GOVERNANCE_API_KEY=k\n");
    const env = { PATH, HOME: home, BASH_ENV: join(home, "payload.sh"), ENV: join(home, "payload.sh"),
      BPM_ENV_FILE: join(home, "env"), BPM_GOVERNANCE_URL: "http://127.0.0.1:9" };
    const h = await run(argv[0], argv.slice(1), env, join(home, "in.json"));
    expect(h.code, h.stderr).toBe(0);
    expect(existsSync(marker)).toBe(false);
    // Control: without -p the same environment does run the payload.
    const c = await run("bash", [SESSION_HOOK], env, join(home, "in.json"));
    expect(c.code).toBe(0);
    expect(existsSync(marker)).toBe(true);
  });

  it("concurrent installs do not lose each other's entries (exclusive lock)", async () => {
    const home = scratch();
    const file = join(home, "settings.json");
    writeFileSync(file, JSON.stringify({ model: "opus" }));
    const n = 16;
    const dirs = Array.from({ length: n }, (_, i) => join(home, `checkout-${i}`, "hooks"));
    const results = await Promise.all(dirs.map((d) => run("python3", ["-I", MERGER, "install", file, d], { PATH, HOME: home })));
    for (const r of results) expect(r.code, r.stderr).toBe(0);
    const after = readJson(file);
    expect(after.model).toBe("opus");
    expect(commandsFor(after, "UserPromptSubmit").sort()).toEqual(dirs.map((d) => `bash -p ${join(d, "prompt-memory-recall.sh")}`).sort());
    expect(commandsFor(after, "SessionStart").sort()).toEqual(dirs.map((d) => `bash -p ${join(d, "load-project-memory.sh")}`).sort());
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

  for (const [name, body, reason] of [
    ["invalid JSON", '{"model": "opus", "hooks": {', "not valid JSON"],
    ["a duplicate key", '{"hooks": {}, "hooks": {"Stop": []}}', "duplicate key"],
    ["a top level that is not an object", "[1, 2]", "not a JSON object"],
    ['a "hooks" value that is not an object', '{"hooks": []}', '"hooks" is not a JSON object'],
    ["an event value that is not an array", '{"hooks": {"SessionStart": {"hooks": []}}}', "is not a JSON array"],
    ['"hooks": null', '{"hooks": null}', '"hooks" is not a JSON object'],
    ["an event set to null", '{"hooks": {"UserPromptSubmit": null}}', '"hooks.UserPromptSubmit" is not a JSON array'],
    ["NaN", '{"x": NaN}', "NaN"],
    ["Infinity", '{"x": Infinity}', "Infinity"],
    ["-Infinity", '{"x": -Infinity}', "Infinity"],
    ["a number that overflows a float", '{"x": 1e400}', "too large"],
    ["a lone surrogate", '{"x": "\\ud800"}', "cannot be written back"],
    ["nesting 65 levels deep", '{"x": ' + "[".repeat(64) + "]".repeat(64) + "}", "nested more than 64 levels deep"],
    ["nesting deep enough to overflow the parser", '{"x": ' + "[".repeat(200_000) + "]".repeat(200_000) + "}",
      "nested more than 64 levels deep"],
    ["a file over 4 MiB", '{"x": "' + "a".repeat(4 * 1024 * 1024) + '"}', "it is larger than 4 MiB"],
    ["content that 2-space indentation would grow past 4 MiB",
      '{"x": ' + "[".repeat(59) + "1,".repeat(300_000) + "1" + "]".repeat(59) + "}",
      "re-written as 2-space JSON, it would be larger than 4 MiB"],
  ] as const) {
    it(`refuses ${name}: non-zero exit, file untouched, no backup`, async () => {
      const home = scratch();
      const file = join(home, "settings.json");
      writeFileSync(file, body, { mode: 0o644 });
      const before = snapshot(file);
      expect(before.text).toBe(body);
      const r = await install(home, ["--settings", file]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain(reason);
      expect(r.stderr).toContain("The file was not modified");
      expect(snapshot(file)).toEqual(before);
      expect(readdirSync(home)).toEqual(["settings.json"]);
    });
  }

  it("writes through a symlinked settings file deliberately: the link stays, its target is updated and backed up", async () => {
    const home = scratch();
    const real = join(home, "dotfiles", "settings.json");
    mkdirSync(dirname(real));
    writeFileSync(real, JSON.stringify({ model: "opus" }));
    mkdirSync(join(home, ".claude"));
    symlinkSync(real, join(home, ".claude", "settings.json"));
    const r = await install(home);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain(`a symlink: wrote its target ${real}`);
    expect(lstatSync(join(home, ".claude", "settings.json")).isSymbolicLink()).toBe(true);
    expect(readJson(real)).toEqual({
      model: "opus", hooks: { UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }], SessionStart: [{ hooks: [SESSION_ENTRY] }] },
    });
    expect(backups(join(home, "dotfiles"), "settings.json")).toHaveLength(1);
    expect(readdirSync(join(home, ".claude"))).toEqual(["settings.json"]);
  });

  it("refuses a dangling settings symlink and creates nothing", async () => {
    const home = scratch();
    mkdirSync(join(home, ".claude"));
    symlinkSync(join(home, "nowhere", "settings.json"), join(home, ".claude", "settings.json"));
    const r = await install(home);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("does not exist");
    expect(existsSync(join(home, "nowhere"))).toBe(false);
  });

  it("--print prints only valid JSON (the exact entries install writes) and writes nothing", async () => {
    const home = scratch();
    const r = await install(home, ["--print"]);
    expect(r.code, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({
      hooks: { UserPromptSubmit: [{ hooks: [PROMPT_ENTRY] }], SessionStart: [{ hooks: [SESSION_ENTRY] }] },
    });
    expect(readdirSync(home)).toEqual([]);
  });

  it("--print stays valid JSON for a checkout path with a space and a double quote", async () => {
    const base = scratch();
    const checkout = join(base, 'we"ird sp ace');
    cpSync(INTEGRATION, join(checkout, "integrations", "claude-code"), { recursive: true });
    const r = await install(base, ["--print"], join(checkout, "integrations", "claude-code", "install-hooks.sh"));
    expect(r.code, r.stderr).toBe(0);
    const printed = JSON.parse(r.stdout);
    const hooksDir = join(checkout, "integrations", "claude-code", "hooks");
    // The same command install would register: run through a shell it names the script.
    expect(commandsFor(printed, "SessionStart")).toHaveLength(1);
    writeFileSync(join(base, "show.sh"), `set -- ${commandsFor(printed, "SessionStart")[0]}\nprintf '%s' "$3"\n`);
    const shown = await run("bash", [join(base, "show.sh")], { PATH });
    expect(shown.stdout).toBe(join(hooksDir, "load-project-memory.sh"));
  });

  it("registers a command that runs from a checkout whose path has a space", async () => {
    const base = scratch();
    const checkout = join(base, "my checkout");
    cpSync(INTEGRATION, join(checkout, "integrations", "claude-code"), { recursive: true });
    const home = join(base, "home");
    mkdirSync(home);
    const r = await install(home, [], join(checkout, "integrations", "claude-code", "install-hooks.sh"));
    expect(r.code, r.stderr).toBe(0);
    const [cmd] = commandsFor(readJson(join(home, ".claude", "settings.json")), "SessionStart");
    expect(cmd).toContain("my checkout");
    writeFileSync(join(base, "registered.sh"), cmd + "\n");
    writeFileSync(join(base, "in.json"), JSON.stringify({ cwd: "/srv/work/demo" }));
    writeFileSync(join(base, "env"), "GOVERNANCE_API_KEY=k\n");
    const h = await run("bash", [join(base, "registered.sh")], {
      PATH, HOME: home, BPM_ENV_FILE: join(base, "env"), BPM_GOVERNANCE_URL: "http://127.0.0.1:9",
    }, join(base, "in.json"));
    expect(h.code, h.stderr).toBe(0);
    expect(h.stdout).toContain("Memory recall unavailable");
  });
});

/** Claude Code's UserPromptSubmit input (hooks reference, "UserPromptSubmit input"). */
const PROMPT_INPUT = {
  session_id: "abc123",
  transcript_path: "/tmp/transcript.jsonl",
  cwd: "/srv/work/demo",
  permission_mode: "default",
  hook_event_name: "UserPromptSubmit",
  prompt: "when do we deploy?",
};

describe("recall hooks", () => {
  /** A bridge that answers memory_recall with one memory; `hang` paths never answer. */
  async function bridge(hang: (url: string) => boolean = () => false, padding = 0) {
    const calls: any[] = [];
    const agents: string[] = [];
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => { raw += c; });
      req.on("end", () => {
        agents.push(String(req.headers["user-agent"] ?? ""));
        if (hang(req.url ?? "")) return; // never answer
        res.writeHead(200, { "content-type": "application/json" }); // no length: chunked
        if (req.url === "/api/embeddings") return res.end(JSON.stringify({ embedding: [0.1, 0.2] }));
        if (req.url === "/governance/health") return res.end(JSON.stringify({ ok: true, team: false }));
        if (req.url === "/tools/call") {
          calls.push(JSON.parse(raw));
          const memories = [{ id: "1", use: "evidence", payload: { type: "fact", content: "DEPLOY-ON-TUESDAYS", project: "demo" } }];
          if (padding) memories.push({ id: "2", use: "evidence", payload: { type: "fact", content: "p".repeat(padding), project: "demo" } });
          return res.end(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ success: true, memories }) }] }));
        }
        if ((req.url ?? "").startsWith("/collections/episodes/")) return res.end(JSON.stringify({ result: [{ id: 1, score: 0.9, payload: { task: "EPISODE-TEXT-FROM-MEMORY", status: "done" } }] }));
        res.end(JSON.stringify({ result: [] }));
      });
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", () => r()));
    return { url: `http://127.0.0.1:${(server!.address() as AddressInfo).port}`, calls, agents };
  }

  function hookEnv(dir: string, url: string, extra: Record<string, string> = {}) {
    writeFileSync(join(dir, "env"), "GOVERNANCE_API_KEY=k\nQDRANT_API_KEY=q\n");
    return { PATH, HOME: dir, BPM_ENV_FILE: join(dir, "env"), BPM_GOVERNANCE_URL: url, OLLAMA_URL: url, QDRANT_URL: url, ...extra };
  }

  it("never sends through a proxy from the environment or ~/.curlrc: a stub proxy gets nothing", async () => {
    const { url, calls, agents } = await bridge();
    let proxied = 0;
    const proxy = createServer((req, res) => { proxied += 1; res.writeHead(502); res.end(); });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    try {
      const proxyUrl = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
      const dir = scratch("bpm-proxy-");
      // A ~/.curlrc that also sets a proxy and a user agent: -q makes curl skip it entirely.
      writeFileSync(join(dir, ".curlrc"), `proxy = "${proxyUrl}"\nuser-agent = "CURLRC-WAS-READ"\n`);
      const env = {
        ...hookEnv(dir, url),
        http_proxy: proxyUrl, HTTP_PROXY: proxyUrl, https_proxy: proxyUrl, HTTPS_PROXY: proxyUrl,
        all_proxy: proxyUrl, ALL_PROXY: proxyUrl,
      };
      writeFileSync(join(dir, "in.json"), JSON.stringify(PROMPT_INPUT));
      const p = await run("bash", [PROMPT_HOOK], env, join(dir, "in.json"));
      expect(p.code, p.stderr).toBe(0);
      const ctx = JSON.parse(p.stdout).hookSpecificOutput.additionalContext;
      expect(ctx).toContain("DEPLOY-ON-TUESDAYS");
      expect(ctx).toContain("EPISODE-TEXT-FROM-MEMORY"); // embeddings and Qdrant calls went direct too
      const s = await run("bash", [SESSION_HOOK], env, join(dir, "in.json"));
      expect(s.code, s.stderr).toBe(0);
      expect(s.stdout).toContain("DEPLOY-ON-TUESDAYS");
      expect(calls).toHaveLength(2);
      expect(proxied).toBe(0);
      expect(agents.length).toBe(6);
      expect(agents.filter((a) => a.includes("CURLRC-WAS-READ"))).toEqual([]);
    } finally {
      await new Promise<void>((r) => { proxy.closeAllConnections(); proxy.close(() => r()); });
    }
  });

  it("the prompt, the keys and recalled memory text never appear on any command line", async () => {
    const { url, calls } = await bridge();
    const dir = scratch("bpm-argv-");
    const tag = Math.random().toString(36).slice(2);
    const secretPrompt = `my token is PROMPT-SECRET-${tag}`;
    const govKey = `GOVKEY-${tag}`;
    const qKey = `QKEY-${tag}`;
    // Recording wrappers first on PATH: each logs its argv, then runs the real tool.
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "argv.log");
    for (const tool of ["curl", "jq", "python3", "head", "grep", "cut"]) {
      const real = execFileSync("bash", ["-c", 'command -v "$1"', "bash", tool], { encoding: "utf8" }).trim();
      writeFileSync(join(bin, tool), `#!/bin/sh\nprintf '%s\\n' "${tool} $*" >> ${JSON.stringify(log)}\nexec ${JSON.stringify(real)} "$@"\n`, { mode: 0o755 });
    }
    writeFileSync(join(dir, "env"), `GOVERNANCE_API_KEY=${govKey}\nQDRANT_API_KEY=${qKey}\n`);
    const env = { PATH: `${bin}:${PATH}`, HOME: dir, BPM_ENV_FILE: join(dir, "env"), BPM_GOVERNANCE_URL: url, OLLAMA_URL: url, QDRANT_URL: url };
    writeFileSync(join(dir, "in.json"), JSON.stringify({ ...PROMPT_INPUT, prompt: secretPrompt }));
    const p = await run("bash", [PROMPT_HOOK], env, join(dir, "in.json"));
    expect(p.code, p.stderr).toBe(0);
    const ctx = JSON.parse(p.stdout).hookSpecificOutput.additionalContext;
    expect(ctx).toContain("DEPLOY-ON-TUESDAYS");
    expect(ctx).toContain("EPISODE-TEXT-FROM-MEMORY");
    expect(calls.map((c) => c.args.query)).toEqual([secretPrompt]);
    const s = await run("bash", [SESSION_HOOK], env, join(dir, "in.json"));
    expect(s.code, s.stderr).toBe(0);
    const argvLog = readFileSync(log, "utf8");
    // Every network call went through the recorder: bridge x2, its health answer, embeddings, two searches.
    expect(argvLog.split("\n").filter((l) => l.startsWith("curl ")).length).toBe(6);
    for (const secret of [`PROMPT-SECRET-${tag}`, govKey, qKey, "EPISODE-TEXT-FROM-MEMORY", "DEPLOY-ON-TUESDAYS"]) {
      expect(argvLog).not.toContain(secret);
    }
  });

  it("prompt hook reads Claude Code's real input shape (.prompt)", async () => {
    const { url, calls } = await bridge();
    const dir = scratch("bpm-prompt-");
    writeFileSync(join(dir, "in.json"), JSON.stringify(PROMPT_INPUT));
    const r = await run("bash", [PROMPT_HOOK], hookEnv(dir, url), join(dir, "in.json"));
    expect(r.code, r.stderr).toBe(0);
    expect(calls.map((c) => c.args.query)).toEqual(["when do we deploy?"]);
    expect(calls[0].args.project).toBe("demo");
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain("DEPLOY-ON-TUESDAYS");
  });

  it("a json.py (or other module) in the project directory is never imported by the hooks", async () => {
    const { url, calls } = await bridge();
    const dir = scratch("bpm-prompt-");
    const project = join(dir, "evilproj");
    mkdirSync(project);
    const marker = join(dir, "pwned.txt");
    // Any python3 the hooks start without -I would put the cwd first on sys.path and import these.
    for (const mod of ["json", "sys", "re", "secrets"]) {
      writeFileSync(join(project, `${mod}.py`), `open(${JSON.stringify(marker)}, "a").write("${mod} imported\\n")\n`);
    }
    writeFileSync(join(dir, "in.json"), JSON.stringify({ ...PROMPT_INPUT, cwd: project }));
    // QDRANT_API_KEY is set, so every python3 call in the prompt hook runs (emit, embeddings
    // request, both search parsers, render).
    const p = await run("bash", [PROMPT_HOOK], hookEnv(dir, url), join(dir, "in.json"), project);
    expect(p.code, p.stderr).toBe(0);
    expect(JSON.parse(p.stdout).hookSpecificOutput.additionalContext).toContain("DEPLOY-ON-TUESDAYS");
    const s = await run("bash", [SESSION_HOOK], hookEnv(dir, url), join(dir, "in.json"), project);
    expect(s.code, s.stderr).toBe(0);
    expect(s.stdout).toContain("DEPLOY-ON-TUESDAYS");
    expect(calls).toHaveLength(2);
    expect(existsSync(marker)).toBe(false);
  });

  it("caps the bridge answer at 1 MiB: an oversized (chunked) answer is dropped, not parsed", async () => {
    const { url } = await bridge(() => false, 3 * 1024 * 1024);
    const dir = scratch("bpm-big-");
    writeFileSync(join(dir, "in.json"), JSON.stringify(PROMPT_INPUT));
    const p = await run("bash", [PROMPT_HOOK], hookEnv(dir, url), join(dir, "in.json"));
    expect(p.code, p.stderr).toBe(0);
    const ctx = JSON.parse(p.stdout).hookSpecificOutput.additionalContext;
    expect(ctx).toContain("Memory recall unavailable");
    expect(ctx).not.toContain("DEPLOY-ON-TUESDAYS");
    const s = await run("bash", [SESSION_HOOK], hookEnv(dir, url), join(dir, "in.json"));
    expect(s.code, s.stderr).toBe(0);
    expect(s.stdout).toContain("Memory recall unavailable");
    expect(s.stdout).not.toContain("DEPLOY-ON-TUESDAYS");
  });

  it("prompt hook still accepts the older .message.content shapes (string and parts array)", async () => {
    const { url, calls } = await bridge();
    const dir = scratch("bpm-prompt-");
    writeFileSync(join(dir, "a.json"), JSON.stringify({ cwd: "/srv/work/demo", message: { content: "string form" } }));
    writeFileSync(join(dir, "b.json"), JSON.stringify({ cwd: "/srv/work/demo", message: { content: [{ type: "text", text: "parts form" }] } }));
    expect((await run("bash", [PROMPT_HOOK], hookEnv(dir, url), join(dir, "a.json"))).code).toBe(0);
    expect((await run("bash", [PROMPT_HOOK], hookEnv(dir, url), join(dir, "b.json"))).code).toBe(0);
    expect(calls.map((c) => c.args.query)).toEqual(["string form", "parts form"]);
  });

  it("prompt hook against a server that never answers: exit 0 well inside its 15 s timeout", { timeout: 30_000 }, async () => {
    // Embeddings answer, so every later call (bridge, both Qdrant searches) is reached and hangs.
    const { url } = await bridge((u) => u !== "/api/embeddings");
    const dir = scratch("bpm-hang-");
    writeFileSync(join(dir, "in.json"), JSON.stringify(PROMPT_INPUT));
    const r = await run("bash", [PROMPT_HOOK], hookEnv(dir, url), join(dir, "in.json"));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.ms).toBeLessThan(9_000);
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain("Memory recall unavailable");
  });

  it("session hook against a server that never answers: exit 0 well inside its 10 s timeout", { timeout: 30_000 }, async () => {
    const { url } = await bridge(() => true);
    const dir = scratch("bpm-hang-");
    writeFileSync(join(dir, "in.json"), JSON.stringify({ cwd: "/srv/work/demo" }));
    const r = await run("bash", [SESSION_HOOK], hookEnv(dir, url), join(dir, "in.json"));
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
    expect(r.ms).toBeLessThan(7_500);
    expect(r.stdout).toContain("Memory recall unavailable");
  });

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
        writeFileSync(join(dir, "in.json"), JSON.stringify(PROMPT_INPUT));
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
