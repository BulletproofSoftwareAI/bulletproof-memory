/**
 * REQ-A2AJ-018 — the failure table, one test per row.
 *
 * Every failure row must produce status "failed", a null result, an error of
 * the form "<CODE>: <prose>", and a terminal record carrying the same code.
 * Rows 1-8 (plus the loop guard) must make ZERO gateway calls: REQ-A2AJ-016's
 * literal acceptance is that a refused delegation never touched the network.
 */

import { describe, it, expect } from "vitest";

import { A2AProtocolBridge } from "../src/advanced-memory.js";
import type { A2ATaskResult } from "../src/advanced-memory.js";
import {
  a2aHarness,
  cardWith,
  httpResult,
  transportFailure,
  JOB_ID,
  TARGET_CARD,
} from "./helpers/a2a-harness.js";
import type { A2AHarness, HarnessOptions } from "./helpers/a2a-harness.js";

async function run(
  options: HarnessOptions = {},
  args: { targetId?: string; taskType?: string; deadline?: string | null } = {}
): Promise<{ result: A2ATaskResult; h: A2AHarness }> {
  const h = a2aHarness(options);
  const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);
  const result = await bridge.delegateTask(
    args.targetId ?? TARGET_CARD.id,
    args.taskType ?? "code_review",
    {},
    "medium",
    args.deadline ?? null
  );
  return { result, h };
}

function expectFailure(result: A2ATaskResult, code: string) {
  expect(result.status).toBe("failed");
  expect(result.result).toBeNull();
  expect(result.error).toContain(`${code}: `);
}

function terminalRecord(h: A2AHarness): Record<string, unknown> {
  const last = h.storedPoints[h.storedPoints.length - 1];
  expect(last).toBeDefined();
  return last.payload;
}

describe("failure table — pre-dispatch (rows 1-8): ZERO gateway calls", () => {
  it("row 1 — A2A_TARGET_NOT_FOUND", async () => {
    // "no-such-card" is not a uuid, so Qdrant would answer 400 and the real
    // client would throw. The id shape is checked before dialing, so this
    // makes ZERO Qdrant calls and is still reported as absent, not as an outage.
    const { result, h } = await run({ cards: [] }, { targetId: "no-such-card" });
    expectFailure(result, "A2A_TARGET_NOT_FOUND");
    expect(result.error).not.toContain("A2A_REGISTRY_UNAVAILABLE");
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.pointReads).toEqual([]);
    expect(h.getPointCalls).toEqual([]);
    expect(terminalRecord(h).failure_code).toBe("A2A_TARGET_NOT_FOUND");
    expect(terminalRecord(h).target_agent_name).toBeNull();
  });

  it("row 2 — A2A_CAPABILITY_MISMATCH", async () => {
    const { result, h } = await run({}, { taskType: "launch_missiles" });
    expectFailure(result, "A2A_CAPABILITY_MISMATCH");
    expect(h.gatewayCalls.length).toBe(0);
    expect(terminalRecord(h).failure_code).toBe("A2A_CAPABILITY_MISMATCH");
  });

  it("row 3 — A2A_UNMAPPED_TARGET", async () => {
    const card = cardWith({ gateway_agent_id: null });
    const { result, h } = await run({ cards: [card] }, { targetId: card.id });
    expectFailure(result, "A2A_UNMAPPED_TARGET");
    expect(h.gatewayCalls.length).toBe(0);
    expect(terminalRecord(h).failure_code).toBe("A2A_UNMAPPED_TARGET");
  });

  it("row 4 — A2A_INVALID_AGENT_ID", async () => {
    const card = cardWith({ gateway_agent_id: "../../etc/passwd" });
    const { result, h } = await run({ cards: [card] }, { targetId: card.id });
    expectFailure(result, "A2A_INVALID_AGENT_ID");
    expect(h.gatewayCalls.length).toBe(0);
    expect(terminalRecord(h).failure_code).toBe("A2A_INVALID_AGENT_ID");
  });

  it("row 5 — A2A_DEADLINE_PASSED for a past deadline", async () => {
    const { result, h } = await run({}, { deadline: "2020-01-01T00:00:00.000Z" });
    expectFailure(result, "A2A_DEADLINE_PASSED");
    expect(h.gatewayCalls.length).toBe(0);
    expect(terminalRecord(h).failure_code).toBe("A2A_DEADLINE_PASSED");
  });

  it("row 5 — an unparseable deadline is unverifiable, so it is treated as passed", async () => {
    const { result, h } = await run({}, { deadline: "next tuesday-ish" });
    expectFailure(result, "A2A_DEADLINE_PASSED");
    expect(result.error).toContain("not a parseable ISO-8601 instant");
    expect(h.gatewayCalls.length).toBe(0);
  });

  it("A-5 regression — an 'untrusted' CARD is advisory and must NOT block dispatch", async () => {
    // The card's 4-value trust_level governs only handleIncomingTask's inbound
    // priority gate. Enforcement for outbound dispatch belongs to the gateway,
    // whose credential-derived trust surfaces as row 12 on a 403. Blocking here
    // would be a second, weaker trust authority inventing its own verdict.
    const card = cardWith({ trust_level: "untrusted" });
    const { result, h } = await run({ cards: [card] }, { targetId: card.id });

    expect(result.status).toBe("completed");
    expect(h.gatewayCalls.length).toBeGreaterThanOrEqual(1);
    expect(result.governance_check.passed).toBe(true);
    expect(result.governance_check.violations).toEqual([]);
    expect(result.governance_check.advisories?.join(" ")).toContain("advisory");
    expect(result.governance_check.checks_performed).toContain("trust_level_check");
    // Still recorded, so the distinction stays auditable (A-5).
    expect(terminalRecord(h).card_trust_level).toBe("untrusted");
  });

  it("row 6 — A2A_GOVERNANCE_BLOCKED when no source identity can be established", async () => {
    const { result, h } = await run({ localCardError: "qdrant a2a_agents unavailable" });

    expectFailure(result, "A2A_GOVERNANCE_BLOCKED");
    expect(result.error).toContain("source agent identity could not be established");
    expect(result.governance_check.passed).toBe(false);
    expect(result.governance_check.violations).toContain(
      "Source agent identity could not be established"
    );
    // REQ-A2AJ-016's literal acceptance: not one call was made.
    expect(h.gatewayCalls.length).toBe(0);
    // An unattributable record would assert something not known to be true.
    expect(h.storedPoints.length).toBe(0);
  });

  it("row 6 is checked BEFORE row 1: no source identity writes NO record even when the target is also unknown", async () => {
    // The REQ-A2AJ-016 invariant is that an unattributable delegation leaves no
    // record. When row 6 sat below rows 1-5, this exact combination reached
    // fail(), which persists — writing source_agent "unknown" to a2a_tasks and
    // contradicting the invariant it was written to uphold.
    const { result, h } = await run(
      { localCardError: "qdrant a2a_agents unavailable", cards: [] },
      { targetId: "no-such-card" }
    );

    expectFailure(result, "A2A_GOVERNANCE_BLOCKED");
    expect(result.error).not.toContain("A2A_TARGET_NOT_FOUND");
    expect(h.gatewayCalls.length).toBe(0);
    // Zero upserts into a2a_tasks: nothing was persisted at all.
    expect(h.storedPoints.length).toBe(0);
    expect(h.storedPoints.filter((point) => point.collection === "a2a_tasks").length).toBe(0);
  });

  it("an empty target id is refused, never resolved to this agent's own card", async () => {
    // getAgentCard(agentId?) falls back to the LOCAL card for an empty argument,
    // so an unguarded direct caller could dispatch a task to self. index.ts
    // guards the MCP boundary; the bridge must guard itself.
    const { result, h } = await run({}, { targetId: "" });

    expectFailure(result, "A2A_TARGET_NOT_FOUND");
    expect(result.error).toContain("dispatched to self");
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints.length).toBe(0);
  });

  it("A2A_REGISTRY_UNAVAILABLE when the registry cannot be READ, not 'not found'", async () => {
    // A thrown lookup (Qdrant down, a 5xx) says nothing about whether the card
    // exists, so it must not be reported as a missing agent. This is the ONLY
    // thing that may reach this branch now: an absent point and a malformed id
    // are both established without a throw.
    const { result, h } = await run({ pointReadError: "connect ECONNREFUSED 127.0.0.1:6333" });

    expectFailure(result, "A2A_REGISTRY_UNAVAILABLE");
    expect(result.error).toContain("connect ECONNREFUSED 127.0.0.1:6333");
    expect(result.error).not.toContain("A2A_TARGET_NOT_FOUND");
    expect(h.gatewayCalls.length).toBe(0);
    expect(terminalRecord(h).failure_code).toBe("A2A_REGISTRY_UNAVAILABLE");
  });

  it("an ABSENT card is still A2A_TARGET_NOT_FOUND (the two branches stay distinct)", async () => {
    // LIVE-VERIFIED SHAPE: a well-formed uuid that is not in the collection.
    // Read with GET /points/{id} this 404s and the real client throws, so the
    // card path reported a registry OUTAGE for an agent that is merely absent.
    // The has_id scroll answers with an empty list, which is the truth.
    const { result, h } = await run({ cards: [] }, { targetId: TARGET_CARD.id });

    expectFailure(result, "A2A_TARGET_NOT_FOUND");
    expect(result.error).not.toContain("A2A_REGISTRY_UNAVAILABLE");
    expect(h.pointReads).toEqual([
      { collection: "a2a_agents", id: TARGET_CARD.id },
    ]);
    expect(h.getPointCalls).toEqual([]);
    expect(h.gatewayCalls.length).toBe(0);
  });

  it("row 7 — A2A_GATEWAY_NOT_CONFIGURED", async () => {
    const { result, h } = await run({ gateway: { apiKeyConfigured: false } });
    expectFailure(result, "A2A_GATEWAY_NOT_CONFIGURED");
    expect(h.gatewayCalls.length).toBe(0);
    expect(terminalRecord(h).failure_code).toBe("A2A_GATEWAY_NOT_CONFIGURED");
  });

  it("row 8 — A2A_RECORD_WRITE_FAILED blocks dispatch: an unrecorded dispatch is a defect", async () => {
    const { result, h } = await run({ storePointError: "qdrant unavailable" });
    expectFailure(result, "A2A_RECORD_WRITE_FAILED");
    expect(result.error).toContain("refusing to dispatch work that cannot be accounted for");
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints.length).toBe(0);
  });

  it("row 8 — a null embedding (Ollama down) also blocks dispatch, loudly", async () => {
    const { result, h } = await run({ embedding: null });
    expectFailure(result, "A2A_RECORD_WRITE_FAILED");
    expect(result.error).toContain("embedding unavailable");
    expect(h.gatewayCalls.length).toBe(0);
  });

  it("loop guard — A2A_LOOP_SUSPECTED for an identical in-flight delegation", async () => {
    const h = a2aHarness({
      taskScrollResult: [
        {
          id: "earlier",
          payload: {
            type: "a2a_task",
            terminal: false,
            source_agent: "11111111-1111-4111-8111-111111111111",
            target_gateway_agent_id: "conductor-dev:conductor-architect",
            task_type: "code_review",
            created_at: new Date(1_700_000_000_000 - 5_000).toISOString(),
          },
        },
      ],
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expectFailure(result, "A2A_LOOP_SUSPECTED");
    expect(h.gatewayCalls.length).toBe(0);
    expect(terminalRecord(h).failure_code).toBe("A2A_LOOP_SUSPECTED");
  });

  it("loop guard — an in-flight record older than the window does not block", async () => {
    const h = a2aHarness({
      taskScrollResult: [
        {
          id: "ancient",
          payload: {
            type: "a2a_task",
            terminal: false,
            source_agent: "11111111-1111-4111-8111-111111111111",
            target_gateway_agent_id: "conductor-dev:conductor-architect",
            task_type: "code_review",
            created_at: new Date(1_700_000_000_000 - 120_000).toISOString(),
          },
        },
      ],
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("completed");
    expect(h.gatewayCalls.length).toBeGreaterThan(0);
  });
});

describe("failure table — invoke (rows 9-18)", () => {
  const invokeResponder = (reply: ReturnType<typeof httpResult>) => (call: { method: string }) =>
    call.method === "POST" ? reply : httpResult(200, { status: "completed", result: "x" });

  it("row 9 — A2A_GATEWAY_UNREACHABLE when the gateway is stopped (AC-5)", async () => {
    const { result, h } = await run({
      respond: (call) =>
        call.method === "POST"
          ? transportFailure("TypeError: connect ECONNREFUSED 127.0.0.1:8100")
          : httpResult(200, { status: "completed" }),
    });
    expectFailure(result, "A2A_GATEWAY_UNREACHABLE");
    expect(result.error).toContain("Nothing was dispatched");
    expect(terminalRecord(h).invoke_http_status).toBe(0);
  });

  it("row 10 — A2A_INVOKE_TIMEOUT when our own abort fires", async () => {
    const { result } = await run({
      respond: invokeResponder(transportFailure("AbortError: This operation was aborted")),
    });
    expectFailure(result, "A2A_INVOKE_TIMEOUT");
  });

  it("row 11 — A2A_AUTH_REJECTED on 401", async () => {
    const { result } = await run({
      respond: invokeResponder(httpResult(401, { detail: "Missing X-API-Key header" })),
    });
    expectFailure(result, "A2A_AUTH_REJECTED");
    expect(result.error).toContain("(401)");
    // The gateway's own detail is never relayed (src/backend-error.ts).
    expect(result.error).not.toContain("Missing X-API-Key header");
  });

  it("row 12 — A2A_TRUST_DENIED on 403; the gateway's detail is not relayed", async () => {
    const { result } = await run({
      respond: invokeResponder(
        httpResult(403, { detail: "requires elevated trust; the presented key is not authorised" })
      ),
    });
    expectFailure(result, "A2A_TRUST_DENIED");
    expect(result.error).toContain("(403)");
    expect(result.error).not.toContain("requires elevated trust");
  });

  it("row 13 — A2A_AGENT_NOT_IN_REGISTRY on an invoke-side 404", async () => {
    const { result } = await run({
      respond: invokeResponder(httpResult(404, { detail: "Agent 'x' not found." })),
    });
    expectFailure(result, "A2A_AGENT_NOT_IN_REGISTRY");
  });

  it("row 14 — A2A_INVOKE_REJECTED on 422", async () => {
    const { result } = await run({
      respond: invokeResponder(httpResult(422, { detail: "prompt too long" })),
    });
    expectFailure(result, "A2A_INVOKE_REJECTED");
  });

  it("row 15 — A2A_RATE_LIMITED on 429", async () => {
    const { result } = await run({ respond: invokeResponder(httpResult(429, { detail: "slow down" })) });
    expectFailure(result, "A2A_RATE_LIMITED");
  });

  it("row 16 — A2A_GATEWAY_ERROR for any 5xx, not just 500", async () => {
    for (const status of [500, 502, 503, 599]) {
      const { result } = await run({ respond: invokeResponder(httpResult(status, { detail: "boom" })) });
      expectFailure(result, "A2A_GATEWAY_ERROR");
      expect(result.error).toContain(String(status));
    }
  });

  it("row 17 — A2A_INVOKE_HTTP_OTHER for an unexpected non-2xx", async () => {
    const { result } = await run({ respond: invokeResponder(httpResult(418, { detail: "teapot" })) });
    expectFailure(result, "A2A_INVOKE_HTTP_OTHER");
  });

  it("row 18 — A2A_MALFORMED_INVOKE_RESPONSE when 2xx carries no usable job_id", async () => {
    const { result } = await run({ respond: invokeResponder(httpResult(202, { status: "pending" })) });
    expectFailure(result, "A2A_MALFORMED_INVOKE_RESPONSE");
  });

  it("row 18 — A2A_MALFORMED_INVOKE_RESPONSE for a job_id that is not a uuid, with NO poll", async () => {
    // The job id is interpolated into the poll path, so a gateway answering
    // 202 with "x/../admin" must not be able to redirect the client's next
    // request. Same defence as the row 4 slug check, other direction.
    const { result, h } = await run({
      respond: (call) =>
        call.method === "POST"
          ? httpResult(202, { job_id: "x/../admin" })
          : httpResult(200, { status: "completed", result: "SHOULD NEVER BE POLLED" }),
    });

    expectFailure(result, "A2A_MALFORMED_INVOKE_RESPONSE");
    // The offending value is the gateway's own text: neither quoted nor recorded.
    expect(result.error).not.toContain("x/../admin");
    expect(result.error).toContain("10 characters, not quoted");
    // Exactly one gateway call: the invoke. No poll was ever issued.
    expect(h.gatewayCalls.length).toBe(1);
    expect(h.gatewayCalls.every((call) => call.method === "POST")).toBe(true);
    expect(terminalRecord(h).job_id ?? null).toBeNull();
  });

  it("every invoke failure still leaves exactly one terminal record", async () => {
    const { h } = await run({ respond: invokeResponder(httpResult(401, { detail: "no" })) });
    expect(h.storedPoints.length).toBe(2);
    expect(h.storedPoints[0].id).toBe(h.storedPoints[1].id);
    expect(terminalRecord(h).terminal).toBe(true);
    expect(terminalRecord(h).status).toBe("failed");
  });
});

describe("failure table — poll (rows 19-23)", () => {
  const pollResponder = (reply: ReturnType<typeof httpResult> | ReturnType<typeof transportFailure>) =>
    (call: { method: string }) => (call.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : reply);

  it("row 19 — A2A_POLL_UNREACHABLE when no poll ever answers", async () => {
    const { result } = await run({ respond: pollResponder(transportFailure("TypeError: fetch failed")) });
    expectFailure(result, "A2A_POLL_UNREACHABLE");
    expect(result.error).toContain("cannot tell");
  });

  it("row 20 — A2A_JOB_LOST on a poll-side 404 (the gateway keeps jobs in memory)", async () => {
    const { result } = await run({ respond: pollResponder(httpResult(404, { detail: "Job not found" })) });
    expectFailure(result, "A2A_JOB_LOST");
    expect(result.error).toContain("a restart loses every in-flight job");
  });

  it("rows 13 and 20 are both 404 and must NOT collapse into one code", async () => {
    const invoke404 = await run({
      respond: (call) =>
        call.method === "POST" ? httpResult(404, { detail: "agent" }) : httpResult(200, { status: "completed" }),
    });
    const poll404 = await run({ respond: pollResponder(httpResult(404, { detail: "job" })) });

    expect(invoke404.result.error).toContain("A2A_AGENT_NOT_IN_REGISTRY");
    expect(poll404.result.error).toContain("A2A_JOB_LOST");
    expect(invoke404.result.error).not.toContain("A2A_JOB_LOST");
    expect(poll404.result.error).not.toContain("A2A_AGENT_NOT_IN_REGISTRY");
  });

  it("row 21 — A2A_POLL_HTTP_OTHER for a non-404 poll error", async () => {
    const { result } = await run({ respond: pollResponder(httpResult(503, { detail: "down" })) });
    expectFailure(result, "A2A_POLL_HTTP_OTHER");
  });

  it("row 22 — A2A_MALFORMED_JOB_RESPONSE when the body has no string status", async () => {
    const { result } = await run({ respond: pollResponder(httpResult(200, { job_id: JOB_ID })) });
    expectFailure(result, "A2A_MALFORMED_JOB_RESPONSE");
  });

  it("row 23 — A2A_AGENT_FAILED; the gateway's error text is not relayed", async () => {
    const { result } = await run({
      respond: pollResponder(
        httpResult(200, { status: "failed", error: "exit 1: claude: unknown option '--nope'" })
      ),
    });
    expectFailure(result, "A2A_AGENT_FAILED");
    expect(result.error).not.toContain("unknown option");
    expect(result.error).toContain("its error text (39 characters) is not relayed");
  });
});

describe("failure table — invariants across every row", () => {
  it("no failure row ever returns accepted", async () => {
    const scenarios: HarnessOptions[] = [
      { cards: [] },
      { gateway: { apiKeyConfigured: false } },
      { respond: () => transportFailure("TypeError: connect ECONNREFUSED") },
      { respond: (c) => (c.method === "POST" ? httpResult(401, {}) : httpResult(200, { status: "completed" })) },
      { respond: (c) => (c.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : httpResult(404, {})) },
    ];

    for (const scenario of scenarios) {
      const { result } = await run(scenario);
      expect(result.status).toBe("failed");
    }
  });

  it("every error is formatted as <CODE>: <prose>", async () => {
    const { result } = await run({ cards: [] });
    expect(result.error).toMatch(/^A2A_[A-Z_]+: .+/);
  });
});
