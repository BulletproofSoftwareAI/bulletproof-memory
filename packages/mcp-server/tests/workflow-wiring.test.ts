// Workflow-to-stack wiring lint.
//
// Static checks over every workflows/*.json and docker-compose.yml. No n8n,
// Qdrant or Ollama is started.
//
// Governance bridge: the MCP server's HTTP bridge (mcp-server:5681) compares the
// x-api-key header against GOVERNANCE_API_KEY only (src/index.ts, no QDRANT_API_KEY
// fallback). Workflows that sent $env.QDRANT_API_KEY there got 401 on every run,
// so 8 scheduled workflows silently did nothing.

import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO = join(__dirname, "..", "..", "..");
const WORKFLOWS = join(REPO, "workflows");
const COMPOSE = readFileSync(join(REPO, "docker-compose.yml"), "utf8");

type Json = Record<string, unknown>;
interface Header { name?: string; value?: string }

const files = readdirSync(WORKFLOWS).filter((f) => f.endsWith(".json")).sort();
const workflows = files.map((f) => ({
  file: f,
  json: JSON.parse(readFileSync(join(WORKFLOWS, f), "utf8")) as Json,
}));

/** Every node in both copies n8n keeps (top-level nodes and activeVersion.nodes). */
function allNodes(wf: Json): Json[] {
  const out: Json[] = [];
  const top = wf.nodes as Json[] | undefined;
  if (Array.isArray(top)) out.push(...top);
  const av = wf.activeVersion as Json | undefined;
  if (av && Array.isArray(av.nodes)) out.push(...(av.nodes as Json[]));
  return out;
}

/** The environment block of one compose service, as raw text. */
function serviceEnv(service: string): string {
  const m = COMPOSE.match(new RegExp(`\\n  ${service}:\\n([\\s\\S]*?)(?=\\n  [a-z][a-z0-9-]*:\\n|\\nvolumes:)`));
  if (!m) throw new Error(`service ${service} not found in docker-compose.yml`);
  return m[1];
}

const governanceCalls = workflows.flatMap(({ file, json }) =>
  allNodes(json)
    .filter((n) => {
      const url = (n.parameters as Json | undefined)?.url;
      return typeof url === "string" && url.includes(":5681");
    })
    .map((n) => ({ file, node: n })),
);

describe("governance bridge calls from n8n", () => {
  it("finds the governance-calling nodes (guards against a vacuous pass)", () => {
    // 10 nodes in 8 workflows, each held twice (nodes + activeVersion.nodes).
    expect(new Set(governanceCalls.map((c) => c.file)).size).toBeGreaterThanOrEqual(8);
    expect(governanceCalls.length).toBeGreaterThanOrEqual(20);
  });

  it("every call to mcp-server:5681 sends x-api-key = $env.GOVERNANCE_API_KEY", () => {
    const wrong: string[] = [];
    for (const { file, node } of governanceCalls) {
      const params = node.parameters as Json;
      const headers = ((params.headerParameters as Json | undefined)?.parameters ?? []) as Header[];
      const key = headers.find((h) => (h.name ?? "").toLowerCase() === "x-api-key");
      const value = key?.value ?? "";
      if (!/\$env\.GOVERNANCE_API_KEY\b/.test(value) || /QDRANT_API_KEY/.test(value)) {
        wrong.push(`${file} :: ${String(node.name)} -> ${value || "<no x-api-key header>"}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it("compose hands n8n the same GOVERNANCE_API_KEY default the mcp-server uses", () => {
    const n8n = serviceEnv("n8n");
    const mcp = serviceEnv("mcp-server");
    const n8nLine = n8n.match(/^\s+GOVERNANCE_API_KEY:\s*(.+)$/m);
    const mcpLine = mcp.match(/^\s+GOVERNANCE_API_KEY:\s*(.+)$/m);
    expect(n8nLine, "n8n has no GOVERNANCE_API_KEY").not.toBeNull();
    expect(mcpLine).not.toBeNull();
    expect(n8nLine![1].trim()).toBe(mcpLine![1].trim());
  });
});

/** Every string parameter of every node, with where it came from. */
function allStrings(): { where: string; text: string }[] {
  const out: { where: string; text: string }[] = [];
  for (const { file, json } of workflows) {
    for (const n of allNodes(json)) {
      for (const [k, v] of Object.entries((n.parameters ?? {}) as Json)) {
        const text = typeof v === "string" ? v : JSON.stringify(v);
        out.push({ where: `${file} :: ${String(n.name)} :: ${k}`, text });
      }
    }
  }
  return out;
}

describe("Ollama endpoint and embedding model follow the stack settings", () => {
  // "Bring your own Ollama" (README, INSTALL) means setting OLLAMA_URL; the
  // workflows must read it, and must embed with the same EMBED_MODEL the MCP
  // server uses, or recall compares vectors from two different models.
  const strings = allStrings();

  it("no workflow hardcodes http://ollama:11434 except as the $env.OLLAMA_URL fallback", () => {
    const bad = strings.flatMap(({ where, text }) =>
      text
        .split("\n")
        .filter((ln) => ln.includes("ollama:11434") && !/\$env\.OLLAMA_URL \|\| 'http:\/\/ollama:11434'/.test(ln))
        .map((ln) => `${where} -> ${ln.trim().slice(0, 100)}`),
    );
    expect(bad).toEqual([]);
  });

  it("no workflow hardcodes the embedding model except as the $env.EMBED_MODEL fallback", () => {
    const bad = strings.flatMap(({ where, text }) =>
      (text.match(/model:\s*(?:\$env\.EMBED_MODEL \|\| )?'nomic-embed-text'/g) ?? [])
        .filter((m) => !m.includes("$env.EMBED_MODEL"))
        .map((m) => `${where} -> ${m}`),
    );
    expect(bad).toEqual([]);
    // Non-vacuous: the embedding calls are still there.
    const embeds = strings.filter(({ text }) => text.includes("$env.EMBED_MODEL || 'nomic-embed-text'"));
    expect(embeds.length).toBeGreaterThanOrEqual(40);
  });

  it("compose passes OLLAMA_URL to n8n, mcp-server and dashboard, and EMBED_MODEL to n8n", () => {
    for (const svc of ["n8n", "mcp-server", "dashboard"]) {
      expect(serviceEnv(svc), svc).toMatch(/^\s+OLLAMA_URL: \$\{OLLAMA_URL:-http:\/\/ollama:11434\}$/m);
    }
    expect(serviceEnv("n8n")).toMatch(/^\s+EMBED_MODEL: \$\{EMBED_MODEL:-nomic-embed-text\}$/m);
  });
});

describe("dashboard Postgres credentials match the postgres service", () => {
  it("MEMPG_* and DECISIONS_PG_* use the app role, falling back to the stack user/password, and the stack db", () => {
    const pg = serviceEnv("postgres");
    const dash = serviceEnv("dashboard");
    const val = (block: string, key: string) => block.match(new RegExp(`^\\s+${key}:\\s*(.+)$`, "m"))?.[1].trim();
    for (const prefix of ["MEMPG", "DECISIONS_PG"]) {
      expect(val(dash, `${prefix}_HOST`), prefix).toBe("postgres");
      expect(val(dash, `${prefix}_PORT`), prefix).toBe('"5432"');
      expect(val(dash, `${prefix}_USER`), prefix).toBe(`\${MEMPG_APP_USER:-${val(pg, "POSTGRES_USER")}}`);
      expect(val(dash, `${prefix}_PASSWORD`), prefix).toBe(`\${MEMPG_APP_PASSWORD:-${val(pg, "POSTGRES_PASSWORD")}}`);
      expect(val(dash, `${prefix}_DB`), prefix).toBe(val(pg, "POSTGRES_DB"));
    }
  });
});

describe("DRM canary and schedules use the stack, not one operator's host", () => {
  const canary = workflows.find((w) => w.file === "memory-drm-canary-weekly-mon-3am.json")!.json;
  const node = (name: string) => allNodes(canary).find((n) => n.name === name)!;

  it("no workflow points at host.docker.internal, :5680 or :5438", () => {
    const bad = allStrings().filter(({ text }) => /host\.docker\.internal|:5680\b|:5438\b/.test(text)).map((s) => s.where);
    expect(bad).toEqual([]);
    const notes = workflows.flatMap(({ file, json }) =>
      allNodes(json).filter((n) => /5438|5680|host\.docker\.internal/.test(String(n.notes ?? ""))).map((n) => `${file} :: ${String(n.name)}`));
    expect(notes).toEqual([]);
  });

  it("the canary recalls through the governance bridge with the governance key", () => {
    const p = node("Run Canary Cases").parameters as Json;
    expect(p.url).toBe("={{ $env.MEMORY_SERVER_URL || 'http://mcp-server:5681' }}/tools/call");
    expect(JSON.stringify(p.headerParameters)).toContain("$env.GOVERNANCE_API_KEY");
  });

  it("the canary scores the MCP tool result the bridge returns", async () => {
    const vm = await import("node:vm");
    const code = (node("Compute Rates").parameters as Json).jsCode as string;
    const cases = [{ canary_run_id: "r1", query: "q", expected_top_substr: "nomic-embed-text" }];
    const recall = { content: [{ type: "text", text: JSON.stringify({ success: true, memories: [{ id: "m1", content: "Embeds with nomic-embed-text" }] }) }] };
    const ctx = vm.createContext({
      $: () => ({ all: () => cases.map((json) => ({ json })) }),
      $input: { all: () => [{ json: recall }] },
      JSON, String,
    });
    const out = await vm.runInContext(`(async () => {\n${code}\n})()`, ctx);
    expect(out[0].json.hit_rate).toBe(1);
    expect(out[0].json.actual_top_id).toBe("m1");
  });

  it("the canary writes to the stack database", () => {
    const p = node("Insert memory_health Row").parameters as Json;
    expect(p.database).toBe(serviceEnv("postgres").match(/POSTGRES_DB: \$\{MEMPG_DB:-([a-z_]+)\}/)![1]);
  });

  it("no workflow pins a timezone (schedules follow GENERIC_TIMEZONE = TZ)", () => {
    const pinned = workflows.filter(({ json }) =>
      [json.settings, (json.activeVersion as Json | undefined)?.settings].some((s) => s && (s as Json).timezone));
    expect(pinned.map((w) => w.file)).toEqual([]);
    expect(allStrings().filter(({ text }) => text.includes("America/New_York")).map((s) => s.where)).toEqual([]);
  });
});

describe("workflow Code nodes still parse after the rewrite", () => {
  it("every jsCode compiles as an async function body", async () => {
    const vm = await import("node:vm");
    const bad: string[] = [];
    let count = 0;
    for (const { file, json } of workflows) {
      for (const n of allNodes(json)) {
        const code = (n.parameters as Json | undefined)?.jsCode;
        if (typeof code !== "string") continue;
        count++;
        try {
          new vm.Script(`(async () => {\n${code}\n})`);
        } catch (e) {
          bad.push(`${file} :: ${String(n.name)}: ${(e as Error).message}`);
        }
      }
    }
    expect(count).toBeGreaterThan(20);
    expect(bad).toEqual([]);
  });
});
