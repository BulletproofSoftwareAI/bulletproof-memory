/**
 * REQ-A2AJ-015/018 — the happy path, the poll loop, the ceiling and its
 * guardrail. The clock is fake, so the 360-second ceiling runs in milliseconds.
 */

import { describe, it, expect } from "vitest";

import {
  A2AProtocolBridge,
  DEFAULT_A2A_POLL_POLICY,
  GATEWAY_INVOKER_TIMEOUT_MS,
} from "../src/advanced-memory.js";
import { a2aHarness, httpResult, transportFailure, JOB_ID, TARGET_CARD } from "./helpers/a2a-harness.js";

describe("delegateTask happy path", () => {
  it("returns the real agent output, and no delegation_record", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", { file: "a.ts" });

    expect(result.status).toBe("completed");
    expect(result.error).toBeNull();
    expect(result.result?.output).toBe("REAL AGENT OUTPUT");
    expect(result.result?.gateway_job_status).toBe("completed");
    expect(result.result?.job_id).toBe(JOB_ID);
    // `delegation_record` WAS the defect: a fabricated success with no dispatch.
    expect(result.result).not.toHaveProperty("delegation_record");
  });

  it("accepts the gateway's 202 and never tests for 200", async () => {
    const h = a2aHarness({
      respond: (call) =>
        call.method === "POST"
          ? httpResult(202, { job_id: JOB_ID, status: "pending" })
          : httpResult(200, { status: "completed", result: "ok" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});
    expect(result.status).toBe("completed");
    expect(h.storedPoints[1].payload.invoke_http_status).toBe(202);
  });

  it("sends prompt, context and caller_id, and polls the issued job", async () => {
    const h = a2aHarness();
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", { file: "a.ts" });

    const invoke = h.gatewayCalls[0].body as Record<string, unknown>;
    expect(Object.keys(invoke).sort()).toEqual(["caller_id", "context", "prompt"]);
    expect(String(invoke.caller_id)).toBe("claude-memory-mcp:11111111-1111-4111-8111-111111111111");
    expect(String(invoke.caller_id).length).toBeLessThanOrEqual(256);
    expect(h.gatewayCalls[1]).toMatchObject({ method: "GET", path: `/api/v1/jobs/${JOB_ID}` });
  });

  it("treats an empty result as a truthful empty answer, not a failure", async () => {
    const h = a2aHarness({
      respond: (call) =>
        call.method === "POST"
          ? httpResult(202, { job_id: JOB_ID })
          : httpResult(200, { status: "completed", result: "" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("completed");
    expect(result.result).toMatchObject({ output: "", output_len: 0, gateway_job_status: "completed" });
    expect(result.error).toBeNull();
  });

  it("keeps polling through pending and running states", async () => {
    const statuses = ["pending", "running", "running", "completed"];
    let pollIndex = 0;
    const h = a2aHarness({
      respond: (call) => {
        if (call.method === "POST") return httpResult(202, { job_id: JOB_ID });
        const status = statuses[pollIndex++] ?? "completed";
        return httpResult(200, { status, result: status === "completed" ? "done" : null });
      },
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("completed");
    expect(result.result?.poll_attempts).toBe(4);
  });

  it("survives transient transport failures on polls 1-3 (a dropped connection is not a failure)", async () => {
    let pollIndex = 0;
    const h = a2aHarness({
      respond: (call) => {
        if (call.method === "POST") return httpResult(202, { job_id: JOB_ID });
        pollIndex += 1;
        if (pollIndex <= 3) return transportFailure("TypeError: fetch failed");
        return httpResult(200, { status: "completed", result: "recovered" });
      },
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("completed");
    expect(result.result?.output).toBe("recovered");
    expect(result.result?.poll_attempts).toBe(4);
  });

  it("backs off 500, 750, 1125 ... capped at maxIntervalMs", async () => {
    let pollIndex = 0;
    const observed: number[] = [];
    const h = a2aHarness({
      respond: (call) => {
        if (call.method === "POST") return httpResult(202, { job_id: JOB_ID });
        pollIndex += 1;
        observed.push(h.clock.ms);
        if (pollIndex >= 8) return httpResult(200, { status: "completed", result: "x" });
        return httpResult(200, { status: "running" });
      },
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    const gaps = observed.slice(1).map((value, index) => value - observed[index]);
    // 8 polls => 7 gaps; growth is x1.5 and then flat at maxIntervalMs.
    expect(gaps).toEqual([750, 1125, 1687.5, 2531.25, 3796.875, 5000, 5000]);
  });
});

describe("poll ceiling (amendment B-3 / row 24)", () => {
  it("returns a guarded accepted with the real job id when the ceiling is hit", async () => {
    const h = a2aHarness({
      respond: (call) =>
        call.method === "POST"
          ? httpResult(202, { job_id: JOB_ID })
          : httpResult(200, { status: "running" }),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const started = h.clock.ms;
    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("accepted");
    expect(result.error).toContain("A2A_POLL_CEILING_EXCEEDED");
    expect(result.error).toContain("This is NOT a failure");
    expect(result.error).toContain(`/api/v1/jobs/${JOB_ID}`);
    expect(result.result).toMatchObject({
      dispatch_state: "running",
      job_id: JOB_ID,
      poll_endpoint: `/api/v1/jobs/${JOB_ID}`,
      last_observed_job_status: "running",
    });
    expect(Number(result.result?.poll_attempts)).toBeGreaterThanOrEqual(1);
    // 360s of simulated polling, none of it real time.
    expect(h.clock.ms - started).toBeGreaterThanOrEqual(DEFAULT_A2A_POLL_POLICY.ceilingMs);
  });

  it("GUARDRAIL: accepted is unreachable without a successful poll", async () => {
    // Invoke succeeds, then every poll fails at the transport layer. The job
    // may exist, but this client cannot show that it does — so it must not
    // claim "accepted". This is the exact shape of the defect being replaced.
    const h = a2aHarness({
      respond: (call) =>
        call.method === "POST"
          ? httpResult(202, { job_id: JOB_ID })
          : transportFailure("TypeError: fetch failed"),
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).not.toBe("accepted");
    expect(result.status).toBe("failed");
    expect(result.error).toContain("A2A_POLL_UNREACHABLE");
  });

  it("GUARDRAIL: accepted is unreachable from a STALE observation", async () => {
    // Poll 1 sees "running"; every later poll dies at the transport layer. The
    // job was alive once, but the gateway keeps jobs in an in-memory dict, so a
    // restart would have dropped it — its state NOW is unknown. Reporting
    // "accepted" from the poll-1 reading is the same lie as reporting it from
    // no reading at all.
    let polls = 0;
    const h = a2aHarness({
      respond: (call) => {
        if (call.method === "POST") return httpResult(202, { job_id: JOB_ID });
        polls += 1;
        if (polls === 1) return httpResult(200, { status: "running" });
        return transportFailure("TypeError: fetch failed");
      },
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).not.toBe("accepted");
    expect(result.status).toBe("failed");
    expect(result.result).toBeNull();
    expect(result.error).toContain("A2A_GATEWAY_UNREACHABLE");
    // The last state actually observed is reported, not asserted as current.
    expect(result.error).toContain("\"running\"");
    expect(result.error).toContain("stale observation");
    expect(polls).toBeGreaterThan(1);

    const record = h.storedPoints[h.storedPoints.length - 1].payload;
    expect(record.failure_code).toBe("A2A_GATEWAY_UNREACHABLE");
    expect(record.terminal).toBe(true);
  });

  it("B-3 stays intact: a final SUCCESSFUL poll of a running job still returns accepted", async () => {
    // The guardrail must not over-fire. Transport failures in the MIDDLE of the
    // window are survivable; only an unanswered FINAL poll invalidates.
    let polls = 0;
    const h = a2aHarness({
      respond: (call) => {
        if (call.method === "POST") return httpResult(202, { job_id: JOB_ID });
        polls += 1;
        if (polls === 2 || polls === 3) return transportFailure("TypeError: fetch failed");
        return httpResult(200, { status: "running" });
      },
    });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("accepted");
    expect(result.result).toMatchObject({ last_observed_job_status: "running", job_id: JOB_ID });
  });

  it("GUARDRAIL: a zero-HTTP branch can never return accepted", async () => {
    const h = a2aHarness({ gateway: { apiKeyConfigured: false } });
    const bridge = new A2AProtocolBridge(h.deps, h.poll, h.gateway);

    const result = await bridge.delegateTask(TARGET_CARD.id, "code_review", {});

    expect(result.status).toBe("failed");
    expect(result.status).not.toBe("accepted");
    expect(h.gatewayCalls.length).toBe(0);
  });
});

describe("A-4 ceiling invariant", () => {
  it("throws when the poll ceiling does not exceed the gateway invoker timeout", () => {
    const h = a2aHarness();
    expect(
      () => new A2AProtocolBridge(h.deps, { ...h.poll, ceilingMs: GATEWAY_INVOKER_TIMEOUT_MS }, h.gateway)
    ).toThrow(/amendment A-4/);
  });

  it("throws for any ceiling below the invoker timeout", () => {
    const h = a2aHarness();
    expect(() => new A2AProtocolBridge(h.deps, { ...h.poll, ceilingMs: 30_000 }, h.gateway)).toThrow(
      /must EXCEED the gateway invoker timeout/
    );
  });

  it("accepts the default 360s ceiling, and the default itself is above the timeout", () => {
    const h = a2aHarness();
    expect(() => new A2AProtocolBridge(h.deps)).not.toThrow();
    expect(DEFAULT_A2A_POLL_POLICY.ceilingMs).toBeGreaterThan(GATEWAY_INVOKER_TIMEOUT_MS);
  });
});
