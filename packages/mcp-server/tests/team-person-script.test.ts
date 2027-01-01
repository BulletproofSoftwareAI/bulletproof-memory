// init/team-person.sh in a temporary folder, its result read with the server's own policy code.
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bridgeKeys, loadAccessPolicy, stdioPrincipal, OPERATIONS } from "../src/access-control.js";

const script = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "init", "team-person.sh");
let dir: string;
const at = (name: string): string => join(dir, name), text = (name: string): string => readFileSync(at(name), "utf8");
const mode = (name: string): string => (statSync(at(name)).mode & 0o777).toString(8);
// macOS has bash 3.2 there, which reads less than the newer ones.
const run = (...args: string[]) => {
  const r = spawnSync(existsSync("/bin/bash") ? "/bin/bash" : "bash", [script, ...args], { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir } });
  return { code: r.status, out: r.stdout + r.stderr };
};
const start = (...args: string[]) => new Promise<number | null>((done) => {
  spawn(existsSync("/bin/bash") ? "/bin/bash" : "bash", [script, ...args], { cwd: dir, stdio: "ignore", env: { PATH: process.env.PATH ?? "", HOME: dir } }).on("close", done);
});
const env = (): Record<string, string> => Object.fromEntries(text(".env").split("\n").filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
const keys = (): Record<string, string> => Object.fromEntries(text("team/keys.env").split("\n").filter((l) => /^[A-Z]/.test(l)).map((l) => l.split("=") as [string, string]));
const policy = (file = "team/access-policy.json") => loadAccessPolicy({ BPM_ACCESS_POLICY: at(file) });
const everything = (): string[] => [".env", "team/access-policy.json", "team/keys.env"].map((f) => (existsSync(at(f)) ? text(f) : ""));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "bpm-person-"));
  writeFileSync(at(".env"), "# a comment\nBPM_ACCESS_DEFAULT=admin\nBPM_TEAM=\nBPM_ACCESS_POLICY_FILE=\nBPM_PEOPLE_KEYS_FILE=\nOTHER=stays\n", { mode: 0o600 });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("init/team-person.sh add", () => {
  it("makes two entries the server accepts, with a key each, and turns team mode on", () => {
    const r = run("add", "alex", "--projects", "website,docs-*");
    expect(r.code, r.out).toBe(0);
    const p = policy();
    expect(p.error).toBeUndefined();
    const tool = p.principals.get("alex")!, dash = p.principals.get("alex-dashboard")!;
    expect([[...tool.grants], tool.projects, tool.signIn]).toEqual([["read", "write"], ["website", "docs-*"], undefined]);
    expect([[...dash.grants], dash.projects, dash.signIn]).toEqual([["read", "write", "verify", "forget"], ["website", "docs-*"], true]);
    const k = keys(), { keys: usable, problems } = bridgeKeys(p, (n) => k[n], "an operator key");
    expect(problems).toEqual([]);
    expect(usable.map((u) => u.principal.id).sort()).toEqual(["alex", "alex-dashboard"]);
    expect(env()).toMatchObject({ BPM_TEAM: "on", BPM_ACCESS_POLICY_FILE: "./team/access-policy.json", BPM_PEOPLE_KEYS_FILE: "./team/keys.env", OTHER: "stays" });
    expect(text(".env")).toContain("# a comment\n");
  });

  it("puts both keys in the person's file, prints none, and only the owner can read them", () => {
    const r = run("add", "alex", "--projects", "website");
    for (const key of Object.values(keys())) { expect(key).toMatch(/^[0-9a-f]{64}$/); expect(text("team/people/alex.txt")).toContain(key); expect(r.out).not.toContain(key); }
    expect([mode(".env"), mode("team/keys.env"), mode("team/people/alex.txt"), mode("team/access-policy.json")]).toEqual(["600", "600", "600", "644"]);
    expect(r.out).toContain("team/people/alex.txt");
    expect(r.out).toContain("docker compose up -d --force-recreate mcp-server dashboard n8n");
  });

  it.each([["admin", [...OPERATIONS]], ["agent", ["read", "write"]], ["", ["read", "write"]]])("the stdio session keeps its rights (BPM_ACCESS_DEFAULT=%s)", (value, grants) => {
    writeFileSync(at(".env"), text(".env").replace("BPM_ACCESS_DEFAULT=admin", `BPM_ACCESS_DEFAULT=${value}`));
    expect(run("add", "alex", "--projects", "website").code).toBe(0);
    const s = stdioPrincipal(policy());
    expect([s.denyAll, [...s.grants]]).toEqual([undefined, grants]);
  });

  const withDefault = (value: string): void => writeFileSync(at(".env"), text(".env").replace("BPM_ACCESS_DEFAULT=admin", `BPM_ACCESS_DEFAULT=${value}`));
  it.each([["agent # reads and writes", ["read", "write"]], ['"agent" # quoted', ["read", "write"]], ["admin\t# all", [...OPERATIONS]]])("reads the line as Compose does (BPM_ACCESS_DEFAULT=%s)", (value, grants) => {
    withDefault(value);
    expect(run("add", "alex", "--projects", "website").code).toBe(0);
    expect([...stdioPrincipal(policy()).grants]).toEqual(grants);
  });

  it.each(["agnet", "read", "# agent", "agent#1", "'agent # 1'"])("refuses a value the server does not know, and changes nothing (BPM_ACCESS_DEFAULT=%s)", (value) => {
    withDefault(value);
    const before = everything(), r = run("add", "alex", "--projects", "website");
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).toContain("BPM_ACCESS_DEFAULT");
    expect(r.out).not.toContain("Traceback");
    expect(everything()).toEqual(before);
  });

  it("a second person leaves the first one's keys and entries alone", () => {
    run("add", "alex", "--projects", "website");
    const before = keys(), first = policy().principals.get("alex");
    expect(run("add", "kim", "--projects", "*").code).toBe(0);
    expect(keys()).toMatchObject(before);
    expect(Object.keys(keys())).toHaveLength(4);
    expect(policy().principals.get("alex")).toEqual(first);
  });

  it("extends a policy that is in use already, and does not touch its stdio session", () => {
    mkdirSync(at("mine"));
    writeFileSync(at("mine/p.json"), JSON.stringify({ version: 1, name: "own", stdio_principal: "coder", principals: { coder: { grants: ["read"] } } }), { mode: 0o644 });
    writeFileSync(at(".env"), text(".env").replace("BPM_ACCESS_POLICY_FILE=", "BPM_ACCESS_POLICY_FILE=./mine/p.json"));
    expect(run("add", "alex", "--projects", "website").code).toBe(0);
    const p = policy("mine/p.json");
    expect([...p.principals.keys()].sort()).toEqual(["alex", "alex-dashboard", "coder"]);
    expect([...stdioPrincipal(p).grants]).toEqual(["read"]);
    expect(existsSync(at("team/access-policy.json"))).toBe(false);
  });

  it("says that memories without an owner are hidden until one is named", () => {
    expect(run("add", "alex", "--projects", "website").out).toContain("BPM_UNOWNED_OWNER");
    writeFileSync(at(".env"), `${text(".env")}BPM_UNOWNED_OWNER=alex\n`);
    expect(run("add", "kim", "--projects", "website").out).not.toContain("BPM_UNOWNED_OWNER");
  });

  it("the key sheet keeps the assistant key away from the hooks, unless everything is on the team server", () => {
    const place = (): string => text("team/people/alex.txt").split("Assistant key. ")[1]!.split("\n")[0]!;
    run("add", "alex", "--projects", "website");
    expect(place()).toMatch(/^It goes into BPM_TEAM_SERVER_KEY .*own computer, never into GOVERNANCE_API_KEY.*Only if you have no memory server of your own/);
    writeFileSync(at(".env"), `${text(".env")}BPM_SHARED_ONLY=on\n`);
    run("new-key", "alex");
    expect(place()).toMatch(/^It goes into BPM_TEAM_SERVER_KEY .*never into GOVERNANCE_API_KEY/);
    expect(place()).not.toContain("Claude Code hooks");
  });
});

describe("init/team-person.sh refuses, and changes nothing", () => {
  it.each<[string, string[]]>([
    ["no projects", ["add", "kim"]], ["a name with a path", ["add", "../kim", "--projects", "a"]], ["a name with capitals", ["add", "Kim", "--projects", "a"]],
    ["a reserved name", ["add", "operator", "--projects", "a"]], ["the stdio session's name", ["add", "local", "--projects", "a"]], ["a name like a second entry", ["add", "kim-dashboard", "--projects", "a"]],
    ["a project pattern the server refuses", ["add", "kim", "--projects", "a*b"]], ["an empty project", ["add", "kim", "--projects", "a,,b"]],
    ["a person who is there", ["add", "alex", "--projects", "a"]], ["removing nobody", ["remove", "kim"]], ["a key for nobody", ["new-key", "kim"]],
    ["another word", ["rename", "alex"]], ["nothing", []], ["an option it does not know", ["add", "kim", "--project", "a"]],
  ])("%s", (_what, args) => {
    run("add", "alex", "--projects", "website");
    const before = everything(), r = run(...args);
    expect(r.code, r.out).not.toBe(0);
    expect(r.out).not.toContain("Traceback");
    expect(everything()).toEqual(before);
    expect(existsSync(at("team/people/kim.txt"))).toBe(false);
  });

  it.each([["broken JSON", "{"], ["another shape", "[]"], ["no principals", '{"version":1}']])("a policy file with %s", (_what, content) => {
    mkdirSync(at("team"));
    writeFileSync(at("team/access-policy.json"), content);
    const before = everything(), r = run("add", "alex", "--projects", "website");
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain("Traceback");
    expect(everything()).toEqual(before);
  });

  it("a policy file named in .env that is not there", () => {
    writeFileSync(at(".env"), text(".env").replace("BPM_ACCESS_POLICY_FILE=", "BPM_ACCESS_POLICY_FILE=./gone.json"));
    const r = run("add", "alex", "--projects", "website");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("gone.json");
  });

  it("without .env", () => {
    rmSync(at(".env"));
    expect(run("add", "alex", "--projects", "website").code).not.toBe(0);
    expect(existsSync(at("team"))).toBe(false);
  });
});

describe("init/team-person.sh remove and new-key", () => {
  it("new-key replaces both keys of that person only", () => {
    run("add", "alex", "--projects", "website"); run("add", "kim", "--projects", "website");
    const before = keys(), entries = text("team/access-policy.json"), r = run("new-key", "alex"), after = keys();
    expect(r.code, r.out).toBe(0);
    for (const [name, key] of Object.entries(before)) (/ALEX/.test(name) ? expect(after[name]).not.toBe(key) : expect(after[name]).toBe(key));
    for (const [name, key] of Object.entries(after)) if (/ALEX/.test(name)) { expect(text("team/people/alex.txt")).toContain(key); expect(r.out).not.toContain(key); }
    expect(text("team/access-policy.json")).toBe(entries);
  });

  it("remove takes the entries, the keys and the file away, and team mode stays on", () => {
    run("add", "alex", "--projects", "website"); run("add", "kim", "--projects", "website"); run("remove", "kim");
    const r = run("remove", "alex");
    expect(r.code, r.out).toBe(0);
    expect(Object.keys(keys())).toEqual([]);
    expect([...policy().principals.keys()]).toEqual(["local"]);
    expect(policy().error).toBeUndefined();
    expect(existsSync(at("team/people/alex.txt"))).toBe(false);
    expect(env().BPM_TEAM).toBe("on");
    expect(r.out).toMatch(/private/i);
  });

  it("keeps lines of the keys file that are not this person's", () => {
    run("add", "alex", "--projects", "website");
    writeFileSync(at("team/keys.env"), `# mine\nBPM_N8N_BRIDGE_KEY=${"9".repeat(64)}\n${text("team/keys.env")}`);
    chmodSync(at("team/keys.env"), 0o600);
    run("remove", "alex");
    expect(text("team/keys.env")).toBe(`# mine\nBPM_N8N_BRIDGE_KEY=${"9".repeat(64)}\n`);
  });
});

describe("init/team-person.sh twice at once", () => {
  it("keeps both changes: the removed person is gone and the new one is there", async () => {
    for (let round = 0; round < 12; round++) {
      run("add", "alex", "--projects", "website");
      expect(await Promise.all([start("remove", "alex"), start("add", "sam", "--projects", "website"), start("add", "kim", "--projects", "docs")])).toEqual([0, 0, 0]);
      expect([...policy().principals.keys()].sort(), `round ${round}`).toEqual(["kim", "kim-dashboard", "local", "sam", "sam-dashboard"]);
      expect(Object.keys(keys()).sort()).toEqual(["BPM_PERSON_KEY_KIM", "BPM_PERSON_KEY_KIM_DASHBOARD", "BPM_PERSON_KEY_SAM", "BPM_PERSON_KEY_SAM_DASHBOARD"]);
      run("remove", "sam"); run("remove", "kim");
    }
  }, 90_000);
});

describe("init/team-person.sh and what is in team/ already", () => {
  it("closes the folder of the key sheets every time", () => {
    mkdirSync(at("team/people"), { recursive: true });
    chmodSync(at("team/people"), 0o755);
    expect(run("add", "alex", "--projects", "website").code).toBe(0);
    expect(mode("team/people")).toBe("700");
  });

  it.each([["the key sheet", "team/people/alex.txt", "elsewhere.txt"], ["its folder", "team/people", "elsewhere"]])("refuses a link as %s, and changes nothing", (_what, link, target) => {
    mkdirSync(at(dirname(link)), { recursive: true });
    if (target.endsWith(".txt")) writeFileSync(at(target), "mine"); else mkdirSync(at(target));
    symlinkSync(at(target), at(link));
    const before = everything(), r = run("add", "alex", "--projects", "website");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("is a link");
    expect(everything()).toEqual(before);
    if (target.endsWith(".txt")) expect(text(target)).toBe("mine"); else expect(existsSync(at("elsewhere/alex.txt"))).toBe(false);
  });
});

describe("init/team-person.sh says", () => {
  it("that the old keys work until the server is restarted", () => {
    expect(run("add", "alex", "--projects", "website").out).not.toContain("still work");
    expect(run("new-key", "alex").out).toContain("Until then alex's old keys still work.");
    expect(run("remove", "alex").out).toContain("Until then alex's old keys still work.");
  });

  it("that the memories belong to the name, when it is given and when it is taken away", () => {
    expect(run("add", "alex", "--projects", "website").out).toContain("Memories belong to the name");
    expect(run("remove", "alex").out).toContain("Do not give the name alex to somebody else");
  });
});

// The script's own program, killed where it would put the new .env in the old one's place.
const killedBeforeEnv = (...args: string[]) => {
  const program = readFileSync(script, "utf8").split("<<'PY'\n")[1].replace(/\nPY\n$/, "\n");
  const kill = "import os\n_put = os.replace\nos.replace = lambda a, b: os.kill(os.getpid(), 9) if b.endswith('/.env') else _put(a, b)\n";
  return spawnSync("python3", ["-I", "-", ...args], { cwd: dir, input: kill + program, encoding: "utf8" }).signal;
};
const leftovers = (folder = "."): string[] => readdirSync(at(folder)).filter((f) => f.startsWith(".team-person-"));

describe("init/team-person.sh after a run that was killed", () => {
  it("leaves a copy of .env that only its owner can read and git does not see, and the next run removes it", () => {
    expect(killedBeforeEnv("add", "alex", "--projects", "website")).toBe("SIGKILL");
    const left = leftovers();
    expect(left).toHaveLength(1);
    expect(text(left[0])).toContain("OTHER=stays");
    expect(mode(left[0])).toBe("600");
    writeFileSync(at(".gitignore"), readFileSync(join(dirname(script), "..", ".gitignore")));
    spawnSync("git", ["init", "-q"], { cwd: dir });
    expect(spawnSync("git", ["status", "--porcelain", "-uall"], { cwd: dir, encoding: "utf8" }).stdout).toBe("?? .gitignore\n");
    expect(run("add", "kim", "--projects", "website").code).toBe(0);
    expect(leftovers()).toEqual([]);
  });

  it("removes what is left in the folders of the keys and the policy too, and no other file", () => {
    const folders = [".", "mine", "team", "team/people"];
    mkdirSync(at("mine"));
    run("add", "alex", "--projects", "website");
    writeFileSync(at("mine/p.json"), text("team/access-policy.json"));
    writeFileSync(at(".env"), text(".env").replace("./team/access-policy.json", "./mine/p.json"));
    for (const folder of folders) { writeFileSync(at(`${folder}/.team-person-ab12_xyz`), "left"); writeFileSync(at(`${folder}/.team-person-notes.md`), "mine"); }
    expect(run("new-key", "alex").code).toBe(0);
    for (const folder of folders) expect(leftovers(folder), folder).toEqual([".team-person-notes.md"]);
  });

  it("says how to finish an add that did not get to .env, and that finishes it", () => {
    killedBeforeEnv("add", "alex", "--projects", "website");
    expect(env().BPM_TEAM).toBe("");
    const r = run("add", "alex", "--projects", "website");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain("alex is there already");
    expect(r.out).toContain("To finish it, run: bash init/team-person.sh new-key alex");
    expect(run("new-key", "alex").code).toBe(0);
    expect(env()).toMatchObject({ BPM_TEAM: "on", BPM_ACCESS_POLICY_FILE: "./team/access-policy.json", BPM_PEOPLE_KEYS_FILE: "./team/keys.env" });
    expect(run("add", "alex", "--projects", "website").out).not.toContain("To finish it");
  });
});

describe("init/team-person.sh while another run is at work", () => {
  it("says in one line that it waits, and touches nothing until then", async () => {
    writeFileSync(at(".team-person-ab12_xyz"), "the other run's");
    const other = spawn("python3", ["-I", "-c", "import fcntl, os, sys\nfcntl.flock(os.open('.', os.O_RDONLY), fcntl.LOCK_EX)\nprint('held', flush=True)\nsys.stdin.read()"], { cwd: dir });
    await new Promise((done) => other.stdout.once("data", done));
    let out = "";
    const second = spawn(existsSync("/bin/bash") ? "/bin/bash" : "bash", [script, "add", "alex", "--projects", "website"], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir } });
    const ended = new Promise((done) => second.on("close", done));
    for (const from of [second.stdout, second.stderr]) from.on("data", (d) => { out += d; });
    try {
      await vi.waitFor(() => expect(out).toBe("team-person: another run is at work here; waiting until it has finished\n"), { timeout: 5_000 });
      expect([leftovers(), existsSync(at("team"))]).toEqual([[".team-person-ab12_xyz"], false]);
    } finally { other.stdin.end(); }
    expect(await ended).toBe(0);
    expect(out.match(/another run/g)).toHaveLength(1);
    expect(leftovers()).toEqual([]);
    expect(run("new-key", "alex").out).not.toContain("another run");
  }, 20_000);
});
