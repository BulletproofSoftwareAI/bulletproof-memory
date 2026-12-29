// A team server as its own process (the real src/index.ts, every line of its log kept) on one of two
// kinds of store:
//   stubStores()   the fake Qdrant of two-people.ts behind a port. The ordinary suite uses it.
//   dockerStores() Qdrant and Postgres of docker-compose.yml, as a compose project of their own with
//                  made-up keys, empty volumes and random loopback ports, removed at the end.
// Nothing here has a default port: a store that runs on this machine is never reached.
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createServer as createSocket, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PROJECT, createStore } from "./two-people.js";
import { QDRANT_URL } from "./qdrant-erasure-stub.js";

type Json = Record<string, any>;
const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..", ".."), REPO = join(PACKAGE, "..", "..");
const realFetch = globalThis.fetch;
export const secret = (): string => randomBytes(24).toString("hex");
const scratch = (name: string): string => mkdtempSync(join(tmpdir(), `team-${name}-`));

const bodyOf = async (req: IncomingMessage): Promise<string> => { const parts: Buffer[] = []; for await (const p of req) parts.push(p as Buffer); return Buffer.concat(parts).toString("utf8"); };
async function listen(answer: (req: IncomingMessage, raw: string) => Promise<{ status: number; text: string }>): Promise<{ url: string; close: () => Promise<void> }> {
  const http: HttpServer = createServer((req, res) => {
    void bodyOf(req).then((raw) => answer(req, raw)).catch((err: unknown) => ({ status: 599, text: String(err) }))
      .then(({ status, text }) => { res.writeHead(status, { "content-type": "application/json" }); res.end(text); });
  });
  await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, close: () => new Promise((r) => { http.closeAllConnections(); http.close(() => r()); }) };
}

/** Something in front of `target` that keeps every request that passes. */
export async function recorder(target: () => string): Promise<{ url: string; requests: Array<{ path: string; raw: string }>; close: () => Promise<void> }> {
  const requests: Array<{ path: string; raw: string }> = [];
  const front = await listen(async (req, raw) => {
    // The question every team tool asks first; it carries nothing but the key.
    if (!(req.method === "GET" && req.url === "/governance/health" && raw === "")) requests.push({ path: req.url ?? "", raw });
    const r = await realFetch(`${target()}${req.url}`, { method: req.method, headers: { "content-type": "application/json", "x-api-key": String(req.headers["x-api-key"] ?? "") }, ...(raw ? { body: raw } : {}) });
    return { status: r.status, text: await r.text() };
  });
  return { ...front, requests };
}

/** An embedding model for tests: texts with the same words are near each other. */
async function fakeModel(): Promise<{ url: string; asked: string[]; close: () => Promise<void> }> {
  const asked: string[] = [];
  const front = await listen(async (req, raw) => {
    asked.push(raw);
    if (!(req.url ?? "").startsWith("/api/embed")) return { status: 404, text: "{}" };
    const body = JSON.parse(raw) as Json, vector = new Array<number>(768).fill(0.001);
    for (const word of String(body.prompt ?? body.input).toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) vector[createHash("sha256").update(word).digest().readUInt16BE(0) % 768] += 1;
    return { status: 200, text: JSON.stringify({ embedding: vector, embeddings: [vector] }) };
  });
  return { ...front, asked };
}

export interface Stores {
  env: Record<string, string>;
  qdrant: (method: string, path: string, body?: Json) => Promise<Json>;
  /** Every text these stores hold or were given: records, rows, what the model was asked, their logs. */
  holds: () => Promise<Record<string, string>>;
  close: () => Promise<void>;
}
/** Every record of every collection. */
async function records(qdrant: Stores["qdrant"]): Promise<Record<string, Json[]>> {
  const all: Record<string, Json[]> = {};
  for (const { name } of (await qdrant("GET", "/collections")).result.collections as Array<{ name: string }>) {
    all[name] = [];
    for (let offset: unknown = undefined; ;) {
      const { result } = await qdrant("POST", `/collections/${name}/points/scroll`, { limit: 1000, with_payload: true, with_vector: true, ...(offset ? { offset } : {}) });
      all[name].push(...result.points);
      if (!(offset = result.next_page_offset)) break;
    }
  }
  return all;
}

export async function stubStores(): Promise<Stores> {
  const store = createStore();
  store.install();
  const inner = globalThis.fetch;
  store.restore();
  const model = await fakeModel();
  const front = await listen(async (req, raw) => {
    const path = req.url ?? "", c = Object.keys(store.store).find((n) => path.startsWith(`/collections/${n}/points/search`));
    if (c) store.searchHits[c] = [...store.col(c).keys()];
    const r = await inner(`${QDRANT_URL}${path}`, { method: req.method, ...(raw ? { body: raw } : {}) });
    return { status: r.status, text: await r.text() };
  });
  return {
    env: { QDRANT_URL: front.url, OLLAMA_URL: model.url },
    qdrant: async (method, path, body) => (await realFetch(`${front.url}${path}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) })).json() as Promise<Json>,
    holds: async () => ({ store: JSON.stringify(store.dump()), model: model.asked.join("\n") }),
    close: async () => { await front.close(); await model.close(); },
  };
}

// ── Docker ──────────────────────────────────────────────────────────────────

interface Run { code: number; out: string; err: string }
const run = (cmd: string, args: string[], env: Record<string, string>, stdin?: Buffer): Promise<Run> => new Promise((resolve) => {
  const child = execFile(cmd, args, { cwd: REPO, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...dockerContext(), ...env }, encoding: "utf8", maxBuffer: 1 << 28 },
    (err, out, stderr) => resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, out, err: stderr }));
  child.stdin?.end(stdin);
});
const must = async (what: Promise<Run>): Promise<Run> => { const r = await what; if (r.code !== 0) throw new Error(`exit ${r.code}: ${r.err}${r.out}`.slice(0, 2000)); return r; };

export interface DockerStores extends Stores {
  /** init/backup.sh for this project: the folder it made. */
  backup: () => Promise<{ folder: string; out: string }>;
  runBackup: (env: Record<string, string>, folder: string) => Promise<Run>;
  /** From now on the memory server of this project says that it runs without BPM_SHARED_ONLY. */
  normal: () => void;
  /** The documented restore of such a folder into this project. */
  restore: (folder: string) => Promise<string>;
  records: () => Promise<Record<string, Json[]>>;
  sql: (statement: string) => Promise<string>;
}

export async function dockerStores(): Promise<DockerStores> {
  const project = `${process.env.BPM_STACK_PREFIX ?? "bpm-test-"}${randomBytes(3).toString("hex")}`, key = secret(), password = secret(), dir = scratch("compose");
  const image = process.env.BPM_STACK_QDRANT_IMAGE;
  // The default bridge: a network of its own would need a free address range.
  writeFileSync(join(dir, "override.yml"), `services:\n  qdrant:\n    network_mode: bridge\n${image ? `    image: ${image}\n` : ""}  postgres:\n    network_mode: bridge\n    environment:\n      BPM_SHARED_ONLY: "on"\n      CLAUDE_MEMORY_PG_DB: memory\n`);
  const env: Record<string, string> = {
    COMPOSE_PROJECT_NAME: project, COMPOSE_DISABLE_ENV_FILE: "1", DOCKER_CLI_HINTS: "false", BIND_ADDR: "127.0.0.1", QDRANT_PORT: "0", MEMPG_PORT: "0",
    QDRANT_API_KEY: key, MEMPG_PASSWORD: password, GOVERNANCE_API_KEY: secret(), N8N_ENCRYPTION_KEY: secret(), SESSION_SECRET: secret(), WEBHOOK_API_KEY: secret(),
  };
  const compose = (args: string[], stdin?: Buffer): Promise<Run> => run("docker", ["compose", "-f", "docker-compose.yml", "-f", join(dir, "override.yml"), ...args], env, stdin);
  const down = async (): Promise<void> => { await must(compose(["down", "--volumes", "--timeout", "1"])); };
  try {
    await must(compose(["up", "--detach", "--wait", "--pull", "never", "qdrant", "postgres"]));
    // Healthy can still be the server that only fills the new volume, and then stops. That one does not listen on TCP.
    await must(compose(["exec", "-T", "postgres", "sh", "-c", "for i in $(seq 120); do pg_isready -q -h 127.0.0.1 && exit 0; sleep 1; done; exit 1"]));
    const port = async (service: string, inside: string): Promise<string> => (await must(compose(["port", service, inside]))).out.trim();
    const url = `http://${await port("qdrant", "6333")}`, [pgHost, pgPort] = (await port("postgres", "5432")).split(":");
    const model = await fakeModel();
    writeFileSync(join(dir, "settings"), "MEMPG_USER=memory\nMEMPG_DB=memory\n", { mode: 0o600 });
    await must(run("bash", ["init/init-pg-roles.sh", "--compose", join(dir, "settings")], env));
    for (const script of ["init-qdrant.sh", "init-collections-v3.sh"]) await must(run("bash", [join("init", script)], { ...env, QDRANT_URL: url }));
    const qdrant: Stores["qdrant"] = async (method, path, body) => {
      const r = await realFetch(`${url}${path}`, { method, headers: { "api-key": key, "content-type": "application/json" }, ...(body ? { body: JSON.stringify(body) } : {}) });
      if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${await r.text()}`);
      return r.json() as Promise<Json>;
    };
    // The team server is not in a container here: what the script runs in its container runs on this checkout instead, and
    // the settings of its container are read from the Postgres container, which has them too, or from Qdrant's, which has none.
    const server: Record<string, string> = { QDRANT_URL: url, QDRANT_API_KEY: key, CLAUDE_MEMORY_PG_HOST: pgHost!, CLAUDE_MEMORY_PG_PORT: pgPort!, CLAUDE_MEMORY_PG_USER: "memory", CLAUDE_MEMORY_PG_DB: "memory", CLAUDE_MEMORY_PG_PASSWORD: password, BPM_TEAM: "on", BPM_SHARED_ONLY: "on" };
    const docker = join(dir, "docker");
    writeFileSync(join(dir, "stands-in"), "postgres");
    writeFileSync(docker, `#!/bin/sh\ncase "$*" in\n  *"exec -T mcp-server node dist/"*) cd "${PACKAGE}" && ${Object.entries(server).map(([k, v]) => `${k}='${v}'`).join(" ")} exec "${process.execPath}" --import tsx src/shared-only-check.ts ;;\n  *" ps --all --quiet mcp-server") exec docker compose -f "${join(REPO, "docker-compose.yml")}" ps --all --quiet "$(cat "${join(dir, "stands-in")}")" ;;\n  *) exec docker "$@" ;;\nesac\n`, { mode: 0o700 });
    const runBackup = (more: Record<string, string>, folder: string): Promise<Run> => run("bash", ["init/backup.sh", folder], { ...env, HOME: dir, DOCKER: docker, ...more });
    return {
      env: { QDRANT_URL: url, QDRANT_API_KEY: key, OLLAMA_URL: model.url, CLAUDE_MEMORY_PG_HOST: pgHost, CLAUDE_MEMORY_PG_PORT: pgPort, CLAUDE_MEMORY_PG_USER: "memory", CLAUDE_MEMORY_PG_DB: "memory", CLAUDE_MEMORY_PG_PASSWORD: password, STAGE_8_DUAL_WRITE: "true" },
      qdrant, runBackup, normal: () => writeFileSync(join(dir, "stands-in"), "qdrant"),
      records: () => records(qdrant),
      sql: async (statement) => (await must(compose(["exec", "-T", "postgres", "psql", "-v", "ON_ERROR_STOP=1", "-At", "-U", "memory", "memory"], Buffer.from(statement)))).out.trim(),
      holds: async () => ({
        store: JSON.stringify(await records(qdrant)),
        postgres: (await must(compose(["exec", "-T", "postgres", "pg_dump", "-U", "memory", "memory"]))).out,
        model: model.asked.join("\n"), "logs of the stores": (await must(compose(["logs", "--no-color"]))).out,
      }),
      backup: async () => {
        const to = scratch("backup"), { out } = await must(runBackup({}, to)), [folder] = readdirSync(to);
        return { folder: join(to, folder!), out };
      },
      restore: async (folder) => (await must(run("bash", ["init/restore.sh", folder], { ...env, HOME: dir, DOCKER: docker }))).out,
      close: async () => { await model.close(); await down(); },
    };
  } catch (err) {
    await down().catch(() => {});
    throw err;
  }
}
/** HOME is an empty folder for the backup script; docker still needs to know which engine is used. */
function dockerContext(): Record<string, string> {
  return { DOCKER_CONFIG: process.env.DOCKER_CONFIG ?? join(process.env.HOME ?? "", ".docker"), ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}) };
}

// ── The server ──────────────────────────────────────────────────────────────

export interface TeamProcess {
  url: string;
  /** Everything it wrote to its log so far, over all starts. */
  log: () => string;
  /** Start it (again) and wait until it answers, or until it has ended. */
  start: (more?: Record<string, string>) => Promise<{ running: boolean; code: number | null; log: string }>;
  stop: () => Promise<void>;
}

/** The team server on these stores, with a key per principal; `people` as in an access policy, with `key`. */
export async function teamProcess(stores: Stores, people: Record<string, Json & { key: string }>, settings: Record<string, string>): Promise<TeamProcess> {
  const port = await new Promise<number>((r) => { const s = createSocket().listen(0, "127.0.0.1", () => { const { port: p } = s.address() as AddressInfo; s.close(() => r(p)); }); });
  const home = scratch("home"), policy = join(home, "policy.json"), url = `http://127.0.0.1:${port}`;
  const envOf = (id: string): string => `TEAM_KEY_${id.replaceAll("-", "_").toUpperCase()}`;
  writeFileSync(policy, JSON.stringify({ version: 1, name: "team", principals: Object.fromEntries(Object.entries(people).map(([id, { key: _key, ...p }]) => [id, { ...p, key_env: envOf(id) }])) }), { mode: 0o600 });
  mkdirSync(join(home, "proof"), { mode: 0o700 });
  let child: ChildProcess | undefined, log = "", code: number | null = null;
  const operator = secret();
  const stop = async (): Promise<void> => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const ended = new Promise((r) => child!.once("exit", r));
    child.kill("SIGTERM");
    await ended;
  };
  return {
    url, log: () => log, stop,
    async start(more = {}) {
      await stop();
      const from = log.length;
      code = null;
      child = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
        cwd: PACKAGE, stdio: ["ignore", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH, HOME: home, CLAUDE_PROJECT: PROJECT, OLLAMA_HOST: stores.env.OLLAMA_URL, REKOR_ENABLED: "off", RERANK_ENABLED: "false", PROOF_STATE_DIR: join(home, "proof"),
          GOVERNANCE_API_KEY: operator, GOVERNANCE_HTTP_PORT: String(port), BPM_ACCESS_POLICY: policy, ...stores.env, ...Object.fromEntries(Object.entries(people).map(([id, p]) => [envOf(id), p.key])), ...settings, ...more,
        },
      });
      const mine = child;
      for (const out of [mine.stdout!, mine.stderr!]) out.on("data", (d) => { log += String(d); });
      const ended = new Promise<void>((r) => mine.once("close", (c) => { code = c; r(); }));
      for (const until = Date.now() + 60_000; Date.now() < until;) {
        if (await Promise.race([ended.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 200))])) return { running: false, code, log: log.slice(from) };
        const health = await realFetch(`${url}/governance/health`, { headers: { "x-api-key": operator } }).catch(() => null);
        if (health?.ok) return { running: true, code, log: log.slice(from) };
      }
      throw new Error(`the team server did not start:\n${log.slice(from)}`);
    },
  };
}
