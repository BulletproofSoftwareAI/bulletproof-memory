/**
 * REQ-A2AJ-010/011/012 — the durable a2a_tasks record.
 *
 * Three writes per delegation (dispatch, job id, outcome), same point id, re-embedded at the terminal write
 * because pending / completed / failed must not be semantically identical.
 */

import { describe, it, expect } from "vitest";

import { A2AProtocolBridge, ADVANCED_COLLECTIONS, buildA2ATaskEmbeddingText } from "../src/advanced-memory.js";
import type { A2ATaskRecord } from "../src/advanced-memory.js";
import { a2aHarness, httpResult, JOB_ID, TARGET_CARD } from "./helpers/a2a-harness.js";

describe("a2a_tasks record", () => {
  it("writes exactly three times per successful delegation, to the same point id", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", { file: "a.ts" });

    expect(h.storedPoints.length).toBe(3);
    expect(h.storedPoints[0].collection).toBe(ADVANCED_COLLECTIONS.A2A_TASKS);
    expect(new Set(h.storedPoints.map((p) => p.id)).size).toBe(1);
    // The outcome gets its own vector; the job id does not change the text the first one stands for.
    expect(h.storedPoints.map((p) => p.vector.length > 0)).toEqual([true, false, true]);
  });

  it("re-embeds at the terminal write, so pending and completed differ", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    const pending = h.storedPoints[0].payload;
    const terminal = h.storedPoints[2].payload;

    expect(pending.embedding_text).not.toBe(terminal.embedding_text);
    expect(String(pending.embedding_text)).toContain("A2A delegation pending");
    expect(String(terminal.embedding_text)).toContain("A2A delegation completed");
    expect(String(terminal.embedding_text)).toContain("REAL AGENT OUTPUT");
  });

  it("records the dispatch side as pending, non-terminal, with no job id yet", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", {}, "high", "2030-01-01T00:00:00.000Z");

    const pending = h.storedPoints[0].payload;
    expect(pending).toMatchObject({
      type: "a2a_task",
      status: "pending",
      terminal: false,
      job_id: null,
      write_count: 1,
      schema_version: 1,
      keyed_by: "task_id",
      priority: "high",
      deadline: "2030-01-01T00:00:00.000Z",
      target_gateway_agent_id: "conductor-dev:conductor-architect",
      gateway_endpoint: "/api/v1/agents/conductor-dev:conductor-architect/invoke",
      poll_ceiling_ms: 360_000,
    });
  });

  it("records the terminal side with the outcome, counters and both trust vocabularies", async () => {
    const h = a2aHarness({ gateway: { credentialClass: "elevated", apiKeyConfigured: true, baseUrl: "http://127.0.0.1:8100" } });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    const terminal = h.storedPoints[2].payload;
    expect(terminal).toMatchObject({
      status: "completed",
      terminal: true,
      write_count: 3,
      job_id: JOB_ID,
      invoke_http_status: 202,
      poll_attempts: 1,
      // A-5: the card's 4-value enum is advisory; the gateway credential class
      // is what actually governs. Both are recorded so a 403 stays explicable.
      card_trust_level: "verified",
      gateway_credential_class: "elevated",
      gateway_base_url: "http://127.0.0.1:8100",
    });
    expect(terminal.failure_code ?? null).toBeNull();
    expect(terminal.completed_at).toBeTruthy();
    expect((terminal.result as Record<string, unknown>).output).toBe("REAL AGENT OUTPUT");
  });

  it("stores the marshalled strings verbatim so the delegation is replayable", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", { file: "a.ts" });

    const record = h.storedPoints[0].payload;
    const invokeBody = h.gatewayCalls[0].body as { prompt: string; context: string };
    expect(record.marshalled_prompt).toBe(invokeBody.prompt);
    expect(record.marshalled_context).toBe(invokeBody.context);
    expect(record.payload).toEqual({ file: "a.ts" });
  });

  it("does NOT downgrade a real success when only the terminal write fails", async () => {
    const h = a2aHarness();
    let writes = 0;
    const deps = {
      ...h.deps,
      changePayload: async (...args: Parameters<NonNullable<typeof h.deps.changePayload>>) => {
        writes += 1;
        if (writes === 2) throw new Error("qdrant went away mid-flight"); // the first one stores the job id
        await h.deps.changePayload!(...args);
      },
    };
    const bridge = new A2AProtocolBridge(deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    // The agent really ran. Downgrading that because Qdrant hiccuped would
    // itself be a lie — deliberately asymmetric with row 8.
    expect(result.status).toBe("completed");
    expect(result.result?.output).toBe("REAL AGENT OUTPUT");
    expect(result.result?.persistence_error).toContain("qdrant went away mid-flight");
  });

  it("keeps the ceiling record non-terminal with three writes (row 24)", async () => {
    const h = a2aHarness({
      respond: (call) =>
        call.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : httpResult(200, { status: "running" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    const record = h.storedPoints[h.storedPoints.length - 1].payload;
    expect(record).toMatchObject({
      status: "pending",
      terminal: false,
      write_count: 3,
      failure_code: "A2A_POLL_CEILING_EXCEEDED",
    });
  });

  it("audits both the dispatch and the failure paths", async () => {
    const ok = a2aHarness();
    await new A2AProtocolBridge(ok.deps, ok.poll, ok.gateway).delegateTask(TARGET_CARD.id, "code_review", {});
    expect(ok.audits.map((a) => a.action)).toContain("a2a_task_delegated");

    const bad = a2aHarness({ cards: [] });
    await new A2AProtocolBridge(bad.deps, bad.poll, bad.gateway).delegateTask("nope", "code_review", {});
    expect(bad.audits.map((a) => a.action)).toContain("a2a_task_failed");
  });
});

describe("buildA2ATaskEmbeddingText", () => {
  const base: A2ATaskRecord = {
    record_id: "r1",
    keyed_by: "task_id",
    type: "a2a_task",
    task_id: "r1",
    job_id: null,
    source_agent: "src",
    source_agent_name: "claude-memory-mcp",
    target_agent: "tgt",
    target_agent_name: "conductor-architect",
    target_gateway_agent_id: "conductor-dev:conductor-architect",
    caller_id: "claude-memory-mcp:src",
    task_type: "code_review",
    payload: {},
    payload_ignored_egress_keys: [],
    priority: "high",
    deadline: null,
    marshalled_prompt: "Task type: code_review",
    marshalled_context: "",
    gateway_trust_required: "unknown",
    gateway_credential_class: "standard",
    card_trust_level: "verified",
    governance_check: { passed: true, checks_performed: [], violations: [] },
    gateway_endpoint: null,
    gateway_base_url: "http://127.0.0.1:8100",
    invoke_http_status: null,
    poll_attempts: 0,
    polled_for_ms: 0,
    poll_ceiling_ms: 360_000,
    status: "pending",
    terminal: false,
    result: null,
    error: null,
    failure_code: null,
    created_at: "2026-09-07T00:00:00.000Z",
    completed_at: null,
    updated_at: "2026-09-07T00:00:00.000Z",
    write_count: 1,
    schema_version: 1,
    embedding_text: "",
  };

  it("produces different text for pending, completed and failed", () => {
    const pending = buildA2ATaskEmbeddingText(base);
    const completed = buildA2ATaskEmbeddingText({
      ...base,
      status: "completed",
      result: { output: "the answer" },
    });
    const failed = buildA2ATaskEmbeddingText({
      ...base,
      status: "failed",
      failure_code: "A2A_JOB_LOST",
      error: "A2A_JOB_LOST: gone",
    });

    expect(new Set([pending, completed, failed]).size).toBe(3);
    expect(completed).toContain("the answer");
    expect(failed).toContain("A2A_JOB_LOST");
    expect(pending).toContain("no terminal result observed yet");
  });

  it("carries the searchable facts: agents, gateway slug, priority and deadline", () => {
    const text = buildA2ATaskEmbeddingText(base);
    expect(text).toContain("conductor-architect");
    expect(text).toContain("claude-memory-mcp");
    expect(text).toContain("conductor-dev:conductor-architect");
    expect(text).toContain("priority: high");
    expect(text).toContain("deadline: none");
  });

  it("truncates a very long prompt rather than embedding the whole thing", () => {
    const text = buildA2ATaskEmbeddingText({ ...base, marshalled_prompt: "x".repeat(5_000) });
    expect(text.length).toBeLessThan(3_000);
  });
});
