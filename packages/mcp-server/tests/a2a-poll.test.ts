/**
 * Ruling MF1 — `pollTask`: redeem a delegation that returned "accepted".
 *
 * The delegate-side ceiling is not a failure, so the record it leaves behind is
 * deliberately non-terminal. Poll is what turns that record into an outcome —
 * and it inherits every truthfulness rule the delegate poll loop has, because
 * it runs the SAME loop. The rules that matter here:
 *
 *   - a store that cannot be READ is not a missing task;
 *   - a terminal record is returned verbatim, with no gateway call at all;
 *   - a transport-level failure must never terminate a redeemable record.
 */

import { describe, it, expect } from "vitest";

import { A2AProtocolBridge, ADVANCED_COLLECTIONS } from "../src/advanced-memory.js";
import {
  a2aHarness,
  httpResult,
  taskRecord,
  transportFailure,
  JOB_ID,
  TARGET_CARD,
  TASK_ID,
} from "./helpers/a2a-harness.js";

const POLL_PATH = `/api/v1/jobs/${JOB_ID}`;

/** The stored point shape the harness hands back from `a2a_tasks`. */
const stored = (record: ReturnType<typeof taskRecord>) => [
  { id: record.record_id, payload: record as unknown as Record<string, unknown> },
];

describe("pollTask — reading the record", () => {
  it("reports A2A_TASK_NOT_FOUND for a task id that is not in a2a_tasks", async () => {
    // LIVE-VERIFIED SHAPE: Qdrant answers GET /collections/{c}/points/{id} with
    // 404 for a missing point, which the real client turns into a throw. Read
    // that way, "absent" is indistinguishable from "the store is down", and an
    // unknown task id was misreported as A2A_REGISTRY_UNAVAILABLE. The by-id
    // has_id scroll answers cleanly with an empty list instead.
    const h = a2aHarness({ tasks: [] });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_TASK_NOT_FOUND");
    expect(result.error).not.toContain("A2A_REGISTRY_UNAVAILABLE");
    expect(result.task_id).toBe(TASK_ID);
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints.length).toBe(0);

    // Exactly one Qdrant read, done as a has_id scroll, and NOT via getPoint.
    expect(h.pointReads).toEqual([{ collection: ADVANCED_COLLECTIONS.A2A_TASKS, id: TASK_ID }]);
    expect(h.scrollFilters).toEqual([{ must: [{ has_id: [TASK_ID] }] }]);
    expect(h.getPointCalls).toEqual([]);
  });

  it("reports A2A_TASK_NOT_FOUND for a non-uuid task id, with ZERO Qdrant calls", async () => {
    // Qdrant answers 400 for a malformed point id, which would arrive as a
    // throw and be misread as an outage. The shape is checked before dialing,
    // so the refusal costs nothing and cannot be mistaken for one.
    const h = a2aHarness({ tasks: [] });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask("../../admin");

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_TASK_NOT_FOUND");
    expect(result.error).not.toContain("A2A_REGISTRY_UNAVAILABLE");
    expect(h.pointReads).toEqual([]);
    expect(h.scrollFilters).toEqual([]);
    expect(h.getPointCalls).toEqual([]);
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints.length).toBe(0);
  });

  it("reports A2A_TASK_NOT_FOUND when the point exists but is not an a2a_task", async () => {
    const h = a2aHarness({ tasks: [{ id: TASK_ID, payload: { type: "memory", text: "not a task" } }] });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_TASK_NOT_FOUND");
    expect(h.gatewayCalls.length).toBe(0);
  });

  it("reports A2A_REGISTRY_UNAVAILABLE — and writes nothing — when the store cannot be read", async () => {
    // A store that cannot be READ is a different fact from a task that is not
    // THERE. And there is nothing to write a record to, so nothing is written.
    const h = a2aHarness({ pointReadError: "qdrant refused the connection" });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_REGISTRY_UNAVAILABLE");
    expect(result.error).toContain("qdrant refused the connection");
    expect(result.error).not.toContain("A2A_TASK_NOT_FOUND");
    expect(h.storedPoints.length).toBe(0);
    expect(h.gatewayCalls.length).toBe(0);
  });

  it("reads the record from a2a_tasks by a has_id scroll, never by getPoint", async () => {
    const h = a2aHarness({ tasks: stored(taskRecord()) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.pollTask(TASK_ID);

    expect(h.pointReads).toContainEqual({ collection: ADVANCED_COLLECTIONS.A2A_TASKS, id: TASK_ID });
    expect(h.getPointCalls).toEqual([]);
  });
});

describe("pollTask — a terminal record is already the answer", () => {
  it("returns a recorded completion verbatim, with zero gateway calls and zero writes", async () => {
    const record = taskRecord({
      status: "completed",
      terminal: true,
      failure_code: null,
      completed_at: "2026-09-10T00:10:00.000Z",
      result: { output: "REAL AGENT OUTPUT", output_len: 16, gateway_job_status: "completed" },
    });
    const h = a2aHarness({ tasks: stored(record) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("completed");
    expect(result.error).toBeNull();
    expect(result.result).toMatchObject({
      output: "REAL AGENT OUTPUT",
      already_terminal: true,
      record_id: TASK_ID,
      job_id: JOB_ID,
    });
    expect(result.governance_check).toEqual(record.governance_check);
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints.length).toBe(0);
  });

  it("returns a recorded failure verbatim, with zero gateway calls and zero writes", async () => {
    const record = taskRecord({
      status: "failed",
      terminal: true,
      failure_code: "A2A_JOB_LOST",
      error: "A2A_JOB_LOST: job is no longer known to the gateway",
      result: null,
      completed_at: "2026-09-10T00:10:00.000Z",
    });
    const h = a2aHarness({ tasks: stored(record) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toBe("A2A_JOB_LOST: job is no longer known to the gateway");
    expect(result.result).toMatchObject({ already_terminal: true });
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints.length).toBe(0);
  });
});

describe("pollTask — a pending record with no job", () => {
  it("reports A2A_TASK_NOT_DISPATCHED and closes the record", async () => {
    // A pending record that never got a job id can never be redeemed: there is
    // nothing on the gateway to poll. Leaving it open would leave a task that
    // is permanently "maybe running".
    const h = a2aHarness({ tasks: stored(taskRecord({ job_id: null, failure_code: null, result: null })) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_TASK_NOT_DISPATCHED");
    expect(h.gatewayCalls.length).toBe(0);

    const written = h.storedPoints[h.storedPoints.length - 1].payload;
    expect(written).toMatchObject({
      status: "failed",
      terminal: true,
      failure_code: "A2A_TASK_NOT_DISPATCHED",
      write_count: 3,
    });
  });

  it("refuses to interpolate a stored job id that is not the uuid4 the gateway issues", async () => {
    const h = a2aHarness({ tasks: stored(taskRecord({ job_id: "../../admin" })) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_MALFORMED_INVOKE_RESPONSE");
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints[h.storedPoints.length - 1].payload.terminal).toBe(true);
  });
});

describe("pollTask — terminal gateway outcomes", () => {
  it("redeems a completed job: terminal record, incremented write_count, real output", async () => {
    const h = a2aHarness({
      tasks: stored(taskRecord()),
      respond: () => httpResult(200, { status: "completed", result: "REDEEMED OUTPUT" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("completed");
    expect(result.error).toBeNull();
    expect(result.result).toMatchObject({
      output: "REDEEMED OUTPUT",
      output_len: "REDEEMED OUTPUT".length,
      gateway_job_status: "completed",
      job_id: JOB_ID,
      poll_endpoint: POLL_PATH,
      record_id: TASK_ID,
      target_agent_name: TARGET_CARD.name,
      gateway_agent_id: TARGET_CARD.gateway_agent_id,
    });
    expect(h.gatewayCalls[0]).toMatchObject({ method: "GET", path: POLL_PATH });

    const written = h.storedPoints[h.storedPoints.length - 1].payload;
    expect(written).toMatchObject({ status: "completed", terminal: true, write_count: 3 });
    expect(written.completed_at).toBeTruthy();
    expect((written.result as Record<string, unknown>).output).toBe("REDEEMED OUTPUT");
    expect(String(written.embedding_text)).toContain("A2A delegation completed");
  });

  it("accumulates poll_attempts and polled_for_ms rather than resetting them", async () => {
    const h = a2aHarness({
      tasks: stored(taskRecord({ poll_attempts: 5, polled_for_ms: 360_000 })),
      respond: () => httpResult(200, { status: "completed", result: "x" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    const written = h.storedPoints[h.storedPoints.length - 1].payload;
    expect(written.poll_attempts).toBe(6);
    expect(Number(written.polled_for_ms)).toBeGreaterThan(360_000);
    expect(result.result?.poll_attempts).toBe(6);
  });

  it("reports A2A_AGENT_FAILED when the gateway says the job failed", async () => {
    const h = a2aHarness({
      tasks: stored(taskRecord()),
      respond: () => httpResult(200, { status: "failed", error: "the agent exploded" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_AGENT_FAILED");
    // The gateway's error text is not relayed (src/backend-error.ts).
    expect(result.error).not.toContain("the agent exploded");
    expect(result.result).toBeNull();
    expect(h.storedPoints[h.storedPoints.length - 1].payload).toMatchObject({
      status: "failed",
      terminal: true,
      failure_code: "A2A_AGENT_FAILED",
    });
  });

  it("reports A2A_JOB_LOST on a 404 and closes the record", async () => {
    const h = a2aHarness({
      tasks: stored(taskRecord()),
      respond: () => httpResult(404, { detail: "job not found" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_JOB_LOST");
    expect(h.storedPoints[h.storedPoints.length - 1].payload).toMatchObject({
      terminal: true,
      failure_code: "A2A_JOB_LOST",
    });
  });

  it("reports A2A_POLL_HTTP_OTHER on any other non-2xx", async () => {
    const h = a2aHarness({ tasks: stored(taskRecord()), respond: () => httpResult(500, { detail: "boom" }) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.error).toContain("A2A_POLL_HTTP_OTHER");
    expect(h.storedPoints[h.storedPoints.length - 1].payload.terminal).toBe(true);
  });

  it("reports A2A_MALFORMED_JOB_RESPONSE when the body carries no string status", async () => {
    const h = a2aHarness({ tasks: stored(taskRecord()), respond: () => httpResult(200, { result: "no status" }) });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.error).toContain("A2A_MALFORMED_JOB_RESPONSE");
    expect(h.storedPoints[h.storedPoints.length - 1].payload.terminal).toBe(true);
  });
});

describe("pollTask — transport outcomes never terminate a redeemable record", () => {
  it("returns accepted again when the job is still running at the ceiling", async () => {
    const h = a2aHarness({
      tasks: stored(taskRecord({ poll_attempts: 5, polled_for_ms: 360_000 })),
      respond: () => httpResult(200, { status: "running" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("accepted");
    expect(result.error).toContain("A2A_POLL_CEILING_EXCEEDED");
    expect(result.result).toMatchObject({
      dispatch_state: "running",
      job_id: JOB_ID,
      poll_endpoint: POLL_PATH,
      last_observed_job_status: "running",
    });

    const written = h.storedPoints[h.storedPoints.length - 1].payload;
    expect(written).toMatchObject({
      status: "pending",
      terminal: false,
      failure_code: "A2A_POLL_CEILING_EXCEEDED",
      write_count: 3,
    });
    // Accumulated across the delegate call AND this poll — not reset.
    expect(Number(written.poll_attempts)).toBeGreaterThan(5);
    expect(Number(written.polled_for_ms)).toBeGreaterThan(360_000);
    expect(Number(result.result?.poll_attempts)).toBe(Number(written.poll_attempts));
  });

  it("reports A2A_POLL_UNREACHABLE but leaves the record pending and redeemable", async () => {
    const h = a2aHarness({
      tasks: stored(taskRecord()),
      respond: () => transportFailure("TypeError: fetch failed"),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_POLL_UNREACHABLE");
    expect(result.error).toContain("remains pending");
    expect(result.result).toMatchObject({ record_status: "pending", job_id: JOB_ID });

    const written = h.storedPoints[h.storedPoints.length - 1].payload;
    expect(written).toMatchObject({ status: "pending", terminal: false });
    expect(written.failure_code).not.toBe("A2A_POLL_UNREACHABLE");
    expect(Number(written.poll_attempts)).toBeGreaterThan(5);
  });

  it("reports A2A_GATEWAY_UNREACHABLE from a stale observation and still leaves the record pending", async () => {
    let polls = 0;
    const h = a2aHarness({
      tasks: stored(taskRecord()),
      respond: () => {
        polls += 1;
        if (polls === 1) return httpResult(200, { status: "running" });
        return transportFailure("TypeError: fetch failed");
      },
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_GATEWAY_UNREACHABLE");
    expect(result.error).toContain("stale observation");
    expect(result.result).toMatchObject({ record_status: "pending" });
    expect(h.storedPoints[h.storedPoints.length - 1].payload).toMatchObject({
      status: "pending",
      terminal: false,
    });
  });

  it("refuses to poll unauthenticated, and does not terminate the record for a local misconfiguration", async () => {
    const h = a2aHarness({ tasks: stored(taskRecord()), gateway: { apiKeyConfigured: false } });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.pollTask(TASK_ID);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_GATEWAY_NOT_CONFIGURED");
    expect(result.result).toMatchObject({ record_status: "pending" });
    expect(h.gatewayCalls.length).toBe(0);
    expect(h.storedPoints.length).toBe(0);
  });
});

describe("pollTask — audit", () => {
  it("logs a2a_task_polled exactly once, with the task id, job id and outcome", async () => {
    const h = a2aHarness({
      tasks: stored(taskRecord()),
      respond: () => httpResult(200, { status: "completed", result: "done" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.pollTask(TASK_ID);

    const polled = h.audits.filter((audit) => audit.action === "a2a_task_polled");
    expect(polled.length).toBe(1);
    expect(polled[0].details).toMatchObject({ task_id: TASK_ID, job_id: JOB_ID, outcome: "completed" });
  });

  it("logs a2a_task_polled even when the record could not be read", async () => {
    const h = a2aHarness({ tasks: [] });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.pollTask(TASK_ID);

    const polled = h.audits.filter((audit) => audit.action === "a2a_task_polled");
    expect(polled.length).toBe(1);
    expect(polled[0].details).toMatchObject({ task_id: TASK_ID, outcome: "A2A_TASK_NOT_FOUND" });
  });
});

describe("delegate then poll — end to end on one record", () => {
  it("redeems an accepted delegation into a completed one, with four writes to one point", async () => {
    // The delegation runs out its ceiling with the job still running; the job
    // finishes afterwards, and the later poll is what redeems it.
    let finished = false;
    const h = a2aHarness({
      uuids: [TASK_ID],
      respond: (call) => {
        if (call.method === "POST") return httpResult(202, { job_id: JOB_ID });
        return finished
          ? httpResult(200, { status: "completed", result: "LATE BUT REAL" })
          : httpResult(200, { status: "running" });
      },
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const delegated = await bridge.delegateTask(TARGET_CARD.id, "code_review", { file: "a.ts" });
    expect(delegated.status).toBe("accepted");
    expect(delegated.task_id).toBe(TASK_ID);

    finished = true;
    const polledResult = await bridge.pollTask(delegated.task_id);

    expect(polledResult.status).toBe("completed");
    expect(polledResult.result?.output).toBe("LATE BUT REAL");

    // One record, four writes: dispatch, job id, ceiling, redemption.
    const ids = new Set(h.storedPoints.map((point) => point.id));
    expect(ids).toEqual(new Set([TASK_ID]));
    expect(h.storedPoints.length).toBe(4);

    const written = h.storedPoints[3].payload;
    expect(written).toMatchObject({
      keyed_by: "task_id",
      record_id: TASK_ID,
      task_id: TASK_ID,
      job_id: JOB_ID,
      status: "completed",
      terminal: true,
      write_count: 4,
    });
  });
});
