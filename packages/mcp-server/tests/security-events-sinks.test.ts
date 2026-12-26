// AMG P2 item 12: the Postgres sinks and the alert webhook (spec
// docs/specs/2026-12-20-amg-policy-events-pinning-spec.md, checks S1-S4).
//
// S1 the audit log is mirrored to Postgres whenever Postgres is configured, always
//    content-free (free text as sha256), STAGE_8_DUAL_WRITE included: the table is append-only.
// S2 a security event is inserted into audit.security_events; a failing sink is counted.
// S3 the alert webhook is POSTed once per kind per minute, never with a credential in the URL.
// S4 db/init/010 makes both audit tables append-only; pg-roles grants the app SELECT/INSERT only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const PG_KEYS = ["CLAUDE_MEMORY_PG_USER", "CLAUDE_MEMORY_PG_DB", "CLAUDE_MEMORY_PG_PASSWORD", "STAGE_8_DUAL_WRITE",
  "BPM_AUDIT_MIRROR", "BPM_SECURITY_EVENTS_PG", "BPM_SECURITY_EVENTS_STDERR", "BPM_SECURITY_ALERT_URL", "BPM_SECURITY_ALERT_API_KEY"] as const;
const saved: Record<string, string | undefined> = {};
// Fixture values only: the pool is a stub and no request leaves the process.
const PLACEHOLDER = "changeme-EXAMPLE";

interface Q { sql: string; params: unknown[] }
let queries: Q[] = [];
let failInsert = false;
const pool = {
  connect: async () => ({
    query: async (sql: string, params: unknown[] = []) => {
      if (failInsert && /^INSERT/.test(sql)) throw Object.assign(new Error("relation does not exist"), { code: "42P01" });
      queries.push({ sql, params }); return { rows: [] };
    },
    release() {},
  }),
  on() { return this; },
  end: async () => {},
};

beforeEach(() => {
  for (const k of PG_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.BPM_SECURITY_EVENTS_STDERR = "off";
  queries = []; failInsert = false;
  vi.resetModules();
});
afterEach(() => {
  for (const k of PG_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

const withPg = (): void => {
  process.env.CLAUDE_MEMORY_PG_USER = "app";
  process.env.CLAUDE_MEMORY_PG_DB = "memory";
  process.env.CLAUDE_MEMORY_PG_PASSWORD = PLACEHOLDER;
};

const auditRow = {
  action: "store", timestamp: "2026-12-20T00:00:00.000Z", session_id: "session_1", project: "alpha", sensitivity: "internal",
  details: { memory_id: "00000000-0000-4000-8000-000000000001", content_preview: "the deploy notes live in vault path x",
    tags: ["infra", "notes"], guard_rules: ["injection.override"], classifier: "ollama", created_at: "2026-12-20" },
};

describe("S1 the audit mirror", () => {
  it("is off without Postgres, content-free with it (STAGE_8 too), off on request", async () => {
    const m = await import("../src/postgres-mirror.js");
    expect(m.auditMirrorMode()).toBe("off");
    withPg();
    expect(m.auditMirrorMode()).toBe("content_free");
    process.env.STAGE_8_DUAL_WRITE = "true";
    expect(m.auditMirrorMode()).toBe("content_free");
    process.env.BPM_AUDIT_MIRROR = "off";
    expect(m.auditMirrorMode()).toBe("off");
  });

  it("content-free: free text is hashed, ids, times, vocabulary and the project stay", async () => {
    withPg();
    const m = await import("../src/postgres-mirror.js");
    m.setPoolForTests(pool as any);
    expect(await m.mirrorAuditLog("00000000-0000-4000-8000-0000000000aa", auditRow)).toBe(true);
    const ins = queries.find((q) => q.sql.startsWith("INSERT INTO operational.audit_log"))!;
    expect(ins.sql).toMatch(/ON CONFLICT \(qdrant_id\) DO NOTHING$/);
    const stored = JSON.parse(String(ins.params[ins.params.length - 2]));
    expect(stored.action).toBe("store");
    expect(stored.project).toBe("alpha");
    expect(stored.details.memory_id).toBe(auditRow.details.memory_id);
    expect(stored.details.created_at).toBe("2026-12-20");
    expect(stored.details.guard_rules).toEqual(["injection.override"]);
    expect(stored.details.classifier).toBe("ollama");
    expect(stored.details.content_preview).toMatch(/^hmac-sha256:[0-9a-f]{64}$/);
    expect(stored.details.tags.every((t: string) => /^hmac-sha256:/.test(t))).toBe(true);
    expect(JSON.stringify(ins.params)).not.toContain("vault path");
  });

  it("STAGE_8_DUAL_WRITE does not put memory text into the append-only table", async () => {
    withPg();
    process.env.STAGE_8_DUAL_WRITE = "true";
    const m = await import("../src/postgres-mirror.js");
    m.setPoolForTests(pool as any);
    await m.mirrorAuditLog("00000000-0000-4000-8000-0000000000ab", auditRow);
    expect(JSON.stringify(queries.map((q) => q.params))).not.toContain("vault path");
  });

  it("a metadata-shaped key keeps only a label-shaped value; prose under it is hashed", async () => {
    const m = await import("../src/audit-text.js");
    const out = m.contentFree({ details: { note_at: "the deploy notes live in vault path x", via: "memory_store",
      polarity_source: "regex", fallback_reason: "mode_regex", created_at: "2026-12-20T00:00:00.000Z" } }) as any;
    expect(out.details.note_at).toMatch(/^hmac-sha256:/);
    expect(out.details.via).toBe("memory_store");
    expect(out.details.polarity_source).toBe("regex");
    expect(out.details.fallback_reason).toBe("mode_regex");
    expect(out.details.created_at).toBe("2026-12-20T00:00:00.000Z");
  });

  it("a failed mirror insert answers false (logAudit counts it as an audit-write failure)", async () => {
    withPg();
    const m = await import("../src/postgres-mirror.js");
    m.setPoolForTests(pool as any);
    failInsert = true;
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as any);
    try { expect(await m.mirrorAuditLog("00000000-0000-4000-8000-0000000000ac", auditRow)).toBe(false); } finally { spy.mockRestore(); }
  });
});

describe("S2 audit.security_events", () => {
  it("one INSERT per event, payload is the event", async () => {
    withPg();
    const m = await import("../src/postgres-mirror.js");
    m.setPoolForTests(pool as any);
    const ev = await import("../src/security-events.js");
    ev.setPostgresEventSink(m.insertSecurityEvent);
    const e = ev.emitGuardDecision({ writer: "memory_store", collection: "claude_memories", action: "block", outcome: "quarantine",
      applied: "rejected", mode: "enforce", policy: { name: "strict", sha256: "0".repeat(64) }, trace: [{ finding: "injection.override", action: "block" }] });
    await new Promise((r) => setTimeout(r, 20));
    const ins = queries.filter((q) => q.sql.startsWith("INSERT INTO audit.security_events"));
    expect(ins).toHaveLength(1);
    expect(ins[0].params.slice(0, 5)).toEqual([e.id, e.ts, "guard_decision", "block", true]);
    expect(JSON.parse(String(ins[0].params[5]))).toMatchObject({ schema: "bpm.security_event.v1", decision: { trace: [{ finding: "injection.override" }] } });
  });

  it("BPM_SECURITY_EVENTS_PG=off writes nothing; a failing sink is counted, never thrown", async () => {
    withPg();
    const m = await import("../src/postgres-mirror.js");
    m.setPoolForTests(pool as any);
    const ev = await import("../src/security-events.js");
    ev.setPostgresEventSink(m.insertSecurityEvent);
    process.env.BPM_SECURITY_EVENTS_PG = "off";
    ev.recordAuditWriteFailure("store", "qdrant_write");
    await new Promise((r) => setTimeout(r, 20));
    expect(queries.filter((q) => q.sql.includes("security_events"))).toHaveLength(0);
    delete process.env.BPM_SECURITY_EVENTS_PG;
    failInsert = true;
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as any);
    try {
      ev.recordAuditWriteFailure("store", "qdrant_write");
      await new Promise((r) => setTimeout(r, 20));
    } finally { spy.mockRestore(); }
    expect(ev.counterValue("bpm_security_event_sink_failures_total", { sink: "postgres" })).toBe(1);
  });
});

describe("S3 the alert webhook", () => {
  it("POSTs an audit-write failure once per minute per kind, with x-api-key, counting what it suppressed", async () => {
    const ev = await import("../src/security-events.js");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    ev._setAlertFetchForTests((async (u: any, init: any) => { calls.push({ url: String(u), init }); return new Response(null, { status: 204 }); }) as any);
    process.env.BPM_SECURITY_ALERT_URL = "https://alerts.example.test/hook";
    process.env.BPM_SECURITY_ALERT_API_KEY = PLACEHOLDER;
    ev.recordAuditWriteFailure("store", "qdrant_write");
    ev.recordAuditWriteFailure("store", "qdrant_write");
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toHaveLength(1);
    expect((calls[0].init.headers as Record<string, string>)["x-api-key"]).toBe(PLACEHOLDER);
    expect(calls[0].init.redirect).toBe("error");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ event: "bpm_security_alert", kind: "audit_write_failure", reason: "qdrant_write" });
  });

  it("refuses a URL with a user name or password, or a non-http scheme", async () => {
    const ev = await import("../src/security-events.js");
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((() => true) as any);
    try {
      expect(await ev.alert("k1", {}, { BPM_SECURITY_ALERT_URL: "https://user:EXAMPLE@alerts.example.test/" } as any)).toMatch(/user name or password/);
      expect(await ev.alert("k2", {}, { BPM_SECURITY_ALERT_URL: "file:///etc/hosts" } as any)).toMatch(/http/);
      expect(await ev.alert("k3", {}, {} as any)).toBeNull();
    } finally { spy.mockRestore(); }
  });
});

describe("S4 append-only in the schema and the grants", () => {
  const root = join(__dirname, "..");
  it("010 refuses UPDATE, DELETE and TRUNCATE on both tables", () => {
    const sql = readFileSync(join(root, "db/init/010_audit_security_events.sql"), "utf8");
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS audit\.security_events/);
    for (const t of ["audit\\.security_events", "operational\\.audit_log"]) {
      expect(sql).toMatch(new RegExp(`BEFORE UPDATE OR DELETE ON ${t}\\s+FOR EACH ROW EXECUTE FUNCTION audit\\.append_only\\(\\)`));
      expect(sql).toMatch(new RegExp(`BEFORE TRUNCATE ON ${t}\\s+FOR EACH STATEMENT EXECUTE FUNCTION audit\\.append_only\\(\\)`));
    }
  });
  it("pg-roles revokes UPDATE, DELETE and TRUNCATE on both tables from the app role, after the blanket grant", () => {
    const sql = readFileSync(join(root, "../../init/pg-roles.sql"), "utf8");
    expect(sql).toMatch(/REVOKE UPDATE, DELETE, TRUNCATE ON operational\.audit_log FROM %I', :'app_user'\)/);
    expect(sql).toMatch(/REVOKE UPDATE, DELETE, TRUNCATE ON audit\.security_events FROM %I', :'app_user'\)/);
    expect(sql.indexOf("REVOKE UPDATE, DELETE, TRUNCATE ON operational.audit_log"))
      .toBeGreaterThan(sql.indexOf("GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA"));
  });
});
