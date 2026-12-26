/**
 * Hand-rolled DI harness for A2AProtocolBridge (REQ-A2AJ-013..019).
 *
 * Same convention as tests/round2-security.test.ts: plain object literals typed
 * against the real deps interface. No mocking library, no live network, no real
 * time. The clock is a mutable counter that `sleep()` advances, which is what
 * makes the 360-second poll ceiling testable in milliseconds.
 */

import {
  ADVANCED_COLLECTIONS,
  DEFAULT_A2A_POLL_POLICY,
} from "../../src/advanced-memory.js";
import type {
  A2AAgentCard,
  A2AGatewayContext,
  A2APollPolicy,
  A2ATaskRecord,
  AdvancedMemoryDeps,
  GatewayHttpResult,
} from "../../src/advanced-memory.js";

export interface GatewayCall {
  method: "GET" | "POST";
  path: string;
  body?: unknown;
  timeoutMs?: number;
}

export interface StoredPoint {
  collection: string;
  id: string;
  vector: number[];
  payload: Record<string, unknown>;
}

export interface AuditCall {
  action: string;
  details: Record<string, unknown>;
}

/** A gateway reply, chosen from the call itself and its 0-based index. */
export type GatewayResponder = (call: GatewayCall, index: number) => GatewayHttpResult;

export function httpResult(status: number, body: unknown): GatewayHttpResult {
  return {
    status,
    ok: status >= 200 && status <= 299,
    body,
    bodyText: null,
    transportError: null,
  };
}

/**
 * The gateway issues job ids with `uuid4()` and the client refuses any other
 * shape before it reaches a poll path (A2A_JOB_ID_PATTERN), so every fixture
 * job id must be a real uuid. One shared value is enough: the tests that assert
 * on it assert against this constant.
 */
export const JOB_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

/** status 0 — no HTTP response was obtained at all. */
export function transportFailure(message: string): GatewayHttpResult {
  return { status: 0, ok: false, body: null, bodyText: null, transportError: message };
}

export const LOCAL_CARD: A2AAgentCard = {
  "@context": "https://schema.org/",
  "@type": "SoftwareAgent",
  id: "11111111-1111-4111-8111-111111111111",
  name: "claude-memory-mcp",
  description: "local test card",
  capabilities: ["memory_store", "memory_recall"],
  authentication: { type: "ed25519", public_key: "PUBLIC" },
  trust_level: "trusted",
  endpoint: "stdio://claude-memory-mcp",
  protocols: ["mcp", "a2a"],
  registered_at: "2026-09-01T00:00:00.000Z",
  last_seen: "2026-09-01T00:00:00.000Z",
};

export const TARGET_CARD: A2AAgentCard = {
  "@context": "https://schema.org/",
  "@type": "SoftwareAgent",
  id: "22222222-2222-4222-8222-222222222222",
  name: "conductor-architect",
  description: "architecture specialist",
  capabilities: ["code_review", "architecture"],
  authentication: { type: "ed25519", public_key: "PUBLIC" },
  trust_level: "verified",
  endpoint: "a2a://gateway",
  protocols: ["a2a"],
  registered_at: "2026-09-01T00:00:00.000Z",
  last_seen: "2026-09-01T00:00:00.000Z",
  gateway_agent_id: "conductor-dev:conductor-architect",
};

export function cardWith(overrides: Partial<A2AAgentCard>): A2AAgentCard {
  return { ...TARGET_CARD, ...overrides };
}

/** The task id every poll fixture uses unless it says otherwise. */
export const TASK_ID = "33333333-3333-4333-8333-333333333333";

/**
 * A stored `a2a_tasks` record, as `pollTask` will read it back out of Qdrant.
 *
 * Defaults to the dispatch-side shape delegateTask writes at row 8 and then
 * updates at the ceiling: pending, non-terminal, with a job id the gateway
 * really issued. Overrides move it to whichever row a test needs.
 */
export function taskRecord(overrides: Partial<A2ATaskRecord> = {}): A2ATaskRecord {
  const createdAt = "2026-09-10T00:00:00.000Z";
  return {
    record_id: TASK_ID,
    keyed_by: "task_id",
    type: "a2a_task",
    task_id: TASK_ID,
    job_id: JOB_ID,
    source_agent: LOCAL_CARD.id,
    source_agent_name: LOCAL_CARD.name,
    target_agent: TARGET_CARD.id,
    target_agent_name: TARGET_CARD.name,
    target_gateway_agent_id: TARGET_CARD.gateway_agent_id ?? null,
    caller_id: `claude-memory-mcp:${LOCAL_CARD.id}`,
    task_type: "code_review",
    payload: { file: "a.ts" },
    payload_ignored_egress_keys: [],
    priority: "medium",
    deadline: null,
    marshalled_prompt: "Task type: code_review",
    marshalled_context: "",
    gateway_trust_required: "unknown",
    gateway_credential_class: "standard",
    card_trust_level: TARGET_CARD.trust_level,
    governance_check: {
      passed: true,
      checks_performed: ["source_agent_verification", "target_verification"],
      violations: [],
      advisories: [],
    },
    gateway_endpoint: `/api/v1/agents/${TARGET_CARD.gateway_agent_id}/invoke`,
    gateway_base_url: "http://127.0.0.1:8100",
    invoke_http_status: 202,
    poll_attempts: 5,
    polled_for_ms: 360_000,
    poll_ceiling_ms: 360_000,
    status: "pending",
    terminal: false,
    result: {
      dispatch_state: "running",
      job_id: JOB_ID,
      poll_endpoint: `/api/v1/jobs/${JOB_ID}`,
      poll_attempts: 5,
      polled_for_ms: 360_000,
      last_observed_job_status: "running",
    },
    error: null,
    failure_code: "A2A_POLL_CEILING_EXCEEDED",
    created_at: createdAt,
    completed_at: null,
    updated_at: createdAt,
    write_count: 2,
    schema_version: 1,
    embedding_text: "A2A delegation pending",
    ...overrides,
  };
}

export interface HarnessOptions {
  /** Target cards addressable by card id. Defaults to TARGET_CARD. */
  cards?: A2AAgentCard[];
  localCard?: A2AAgentCard;
  /** Gateway replies. Default: 202 + job_id, then a completed job. */
  respond?: GatewayResponder;
  /** null models Ollama being down, which blocks every record write. */
  embedding?: number[] | null;
  /** Throw from storePoint to exercise the record-write failure rows. */
  storePointError?: string | null;
  /** Makes the LOCAL agent card unresolvable, so there is no source identity. */
  localCardError?: string;
  /**
   * Throw from the by-id point READ: the store could not be READ, which is a
   * different fact from the point being absent. Applies to whichever mechanism
   * the bridge uses to read one point by id.
   */
  pointReadError?: string;
  /**
   * Points returned by the gateway-binding dedupe scroll of a2a_agents
   * (discovery). Deliberately separate from the search fixture: the point of
   * the scroll is that it is NOT scoped to the query.
   */
  agentScrollResult?: unknown[];
  /** Points returned by a scroll of a2a_tasks (loop guard). */
  taskScrollResult?: unknown[];
  /** Points returned by a search of a2a_agents (discovery). */
  agentSearchResult?: unknown[];
  /**
   * `a2a_tasks` records addressable by point id, for pollTask. A record that is
   * not listed here is still readable if a previous storePoint wrote it, which
   * is what makes delegate-then-poll exercisable end to end.
   */
  tasks?: Array<{ id: string; payload: Record<string, unknown> }>;
  searchThrows?: boolean;
  poll?: Partial<A2APollPolicy>;
  gateway?: Partial<A2AGatewayContext>;
  uuids?: string[];
  /** Called as a conditional payload write arrives, before its condition is evaluated. Throw to model a failed write. */
  onChange?: (fields: Record<string, unknown>) => void;
}

export interface A2AHarness {
  deps: AdvancedMemoryDeps;
  poll: A2APollPolicy;
  gateway: A2AGatewayContext;
  gatewayCalls: GatewayCall[];
  storedPoints: StoredPoint[];
  audits: AuditCall[];
  scrollFilters: Array<Record<string, unknown> | undefined>;
  /** Every deps.getPoint call. A2A lookups must no longer produce any. */
  getPointCalls: Array<{ collection: string; id: string }>;
  /** Every by-id read done as a `has_id` scroll, in call order. */
  pointReads: Array<{ collection: string; id: string }>;
  clock: { ms: number };
}

const DEFAULT_RESPONDER: GatewayResponder = (call) => {
  if (call.method === "POST") return httpResult(202, { job_id: JOB_ID, status: "pending" });
  return httpResult(200, { job_id: JOB_ID, status: "completed", result: "REAL AGENT OUTPUT" });
};

export function a2aHarness(options: HarnessOptions = {}): A2AHarness {
  const gatewayCalls: GatewayCall[] = [];
  const storedPoints: StoredPoint[] = [];
  const audits: AuditCall[] = [];
  const scrollFilters: Array<Record<string, unknown> | undefined> = [];
  const getPointCalls: Array<{ collection: string; id: string }> = [];
  const pointReads: Array<{ collection: string; id: string }> = [];
  const clock = { ms: 1_700_000_000_000 };

  const localCard = options.localCard ?? LOCAL_CARD;
  const cards = options.cards ?? [TARGET_CARD];
  const respond = options.respond ?? DEFAULT_RESPONDER;
  const embedding = options.embedding === undefined ? [0.1, 0.2, 0.3] : options.embedding;

  let uuidIndex = 0;
  const uuids = options.uuids ?? [];

  /**
   * Qdrant accepts a uuid or an unsigned integer as a point id and answers 400
   * for anything else. Deliberately spelled out here rather than imported from
   * the implementation: a fake that borrows the code under test's own pattern
   * cannot catch that pattern being wrong.
   */
  const QDRANT_POINT_ID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  /** The one point stored under `id` in `collection`, or null. */
  const lookupPoint = (
    collection: string,
    id: string
  ): { id: string; payload: Record<string, unknown> } | null => {
    if (collection === ADVANCED_COLLECTIONS.A2A_TASKS) {
      // Fall back to whatever was actually written: the last write wins, so a
      // delegation's ceiling record is what a later poll reads.
      for (let index = storedPoints.length - 1; index >= 0; index -= 1) {
        const point = storedPoints[index];
        if (point.collection === collection && point.id === id) return { id, payload: structuredClone(point.payload) };
      }
      const fixture = (options.tasks ?? []).find((task) => task.id === id);
      return fixture ? { id, payload: structuredClone(fixture.payload) } : null;
    }

    const card = cards.find((candidate) => candidate.id === id);
    return card ? { id, payload: card as unknown as Record<string, unknown> } : null;
  };

  /** Whether a payload meets a filter of must, must_not, match.value and is_empty. */
  const holds = (payload: Record<string, unknown>, cond: any): boolean => {
    if ("must" in cond || "must_not" in cond) {
      return (cond.must ?? []).every((c: any) => holds(payload, c)) && !(cond.must_not ?? []).some((c: any) => holds(payload, c));
    }
    if (cond.is_empty) return payload[cond.is_empty.key] === undefined || payload[cond.is_empty.key] === null;
    if (cond.match) return payload[cond.key] === cond.match.value;
    throw new Error(`unsupported condition ${JSON.stringify(cond)}`);
  };

  /** The id a `{ must: [{ has_id: [...] }] }` filter selects, if that is one. */
  const hasIdOf = (filter?: Record<string, unknown>): string | null => {
    const must = (filter as { must?: unknown } | undefined)?.must;
    if (!Array.isArray(must)) return null;
    for (const clause of must) {
      const ids = (clause as { has_id?: unknown } | null)?.has_id;
      if (Array.isArray(ids) && typeof ids[0] === "string") return ids[0];
    }
    return null;
  };

  const deps: AdvancedMemoryDeps = {
    storeAuditEntry: async () => {},
    guard: { hold: async () => false, report: () => {} },
    generateEmbedding: async () => embedding,
    storePoint: async (collection, id, vector, payload) => {
      if (options.storePointError) throw new Error(options.storePointError);
      // Snapshot, exactly as the real transport does by JSON-serialising the
      // body at call time. Storing the live object would let a later mutation
      // rewrite history and hide the difference between the two writes.
      storedPoints.push({
        collection,
        id,
        vector: [...vector],
        payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
      });
    },
    scrollPoints: async (collection, filter) => {
      scrollFilters.push(filter);

      // A by-id read. Qdrant answers this cleanly with an empty points array
      // for a missing id — which is exactly why the bridge reads points this
      // way instead of GET /points/{id}, which 404s.
      const hasId = hasIdOf(filter);
      if (hasId !== null) {
        pointReads.push({ collection, id: hasId });
        if (options.pointReadError) throw new Error(options.pointReadError);
        if (!QDRANT_POINT_ID.test(hasId)) {
          // Qdrant answers 400 for a malformed point id, and qdrantRequest
          // turns that into a throw. Reaching here with one means the bridge
          // failed to refuse it BEFORE the call, so the fake makes that loud
          // rather than quietly returning "not found".
          throw new Error(
            `Qdrant error: 400 - Bad Request: value ${hasId} is not a valid point ID, ` +
            `valid values are either an unsigned integer or a UUID`
          );
        }
        const found = lookupPoint(collection, hasId);
        return found ? [found] : [];
      }

      if (collection === ADVANCED_COLLECTIONS.A2A_TASKS) return options.taskScrollResult ?? [];
      if (collection === ADVANCED_COLLECTIONS.A2A_AGENTS) {
        // The gateway-binding dedupe scroll (REQ-A2AJ-019) is a different query
        // from the local-card lookup, so it gets its own fixture.
        if (Array.isArray((filter as { must_not?: unknown[] } | undefined)?.must_not)) {
          return options.agentScrollResult ?? [];
        }
        if (options.localCardError) throw new Error(options.localCardError);
        return [{ id: localCard.id, payload: localCard }];
      }
      return [];
    },
    searchPoints: async () => {
      if (options.searchThrows) throw new Error("qdrant search unavailable");
      return options.agentSearchResult ?? [];
    },
    deletePoints: async () => {},
    updatePayload: async () => {},
    // As Qdrant does it: the condition is evaluated as the write is applied, a point that does not match (or is not
    // there) is left alone without an error, and a stored field set to null is removed.
    changePayload: async (collection, id, fields, only) => {
      options.onChange?.(fields);
      if (options.storePointError) throw new Error(options.storePointError);
      const there = lookupPoint(collection, String(id));
      if (!there || !holds(there.payload, only)) return;
      const next = Object.entries({ ...there.payload, ...fields }).filter(([k, v]) => v !== null || !(k in fields));
      storedPoints.push({ collection, id: String(id), vector: [], payload: JSON.parse(JSON.stringify(Object.fromEntries(next))) });
    },
    changeVector: async (collection, id, vector, only) => {
      const last = storedPoints.filter((p) => p.collection === collection && p.id === id).at(-1);
      if (last && holds(last.payload, only)) last.vector = [...vector];
    },
    logAudit: async (action, details) => {
      audits.push({ action, details });
      return null;
    },
    qdrantRequest: async () => ({}),
    generateUUID: () => {
      const next = uuids[uuidIndex] ?? `44444444-4444-4444-8444-${String(uuidIndex).padStart(12, "0")}`;
      uuidIndex += 1;
      return next;
    },
    getPoint: async (collection, id) => {
      getPointCalls.push({ collection, id });
      if (options.pointReadError) throw new Error(options.pointReadError);

      // FAITHFUL TO THE REAL CLIENT (src/index.ts getPoint → qdrantRequest).
      // getPoint rides POST /collections/{c}/points {ids},
      // checks the id shape before dialing, and returns null for a malformed
      // id or a missing point (live-probed: the retrieve endpoint answers a
      // missing id with an empty result). It throws ONLY when the store cannot
      // answer — which is what pointReadError above models.
      //
      // History: the original null-returning fake hid a real bug (the old GET
      // path threw 404/400 for missing/malformed, so 21 tests passed against
      // behaviour the dependency did not have). The fix landed in the client,
      // not the fake, and tests/get-point-absent.test.ts pins the client.
      if (!QDRANT_POINT_ID.test(id)) return null;
      return lookupPoint(collection, id) ?? null;
    },
    ollamaGenerate: async () => null,
    gatewayRequest: async (method, path, body, timeoutMs) => {
      const call: GatewayCall = { method, path, body, timeoutMs };
      const index = gatewayCalls.length;
      gatewayCalls.push(call);
      return respond(call, index);
    },
  };

  const poll: A2APollPolicy = {
    ...DEFAULT_A2A_POLL_POLICY,
    // No real time passes: sleep just advances the counter that now() reads.
    sleep: async (ms: number) => {
      clock.ms += ms;
    },
    now: () => clock.ms,
    ...options.poll,
  };

  const gateway: A2AGatewayContext = {
    baseUrl: "http://127.0.0.1:8100",
    credentialClass: "standard",
    apiKeyConfigured: true,
    ...options.gateway,
  };

  return {
    deps,
    poll,
    gateway,
    gatewayCalls,
    storedPoints,
    audits,
    scrollFilters,
    getPointCalls,
    pointReads,
    clock,
  };
}
