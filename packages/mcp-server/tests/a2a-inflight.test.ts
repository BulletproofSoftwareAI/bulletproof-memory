// A poll while the delegate of the same task is still at work: the answer is true, and the record ends right whichever
// of the two writes last. The clock is the harness's; no time passes.
import { afterEach, describe, expect, it, vi } from "vitest";
import { A2AProtocolBridge } from "../src/advanced-memory.js";
import type { A2ATaskResult } from "../src/advanced-memory.js";
import { a2aHarness, httpResult, JOB_ID, TARGET_CARD, TASK_ID, taskRecord, transportFailure, type A2AHarness, type HarnessOptions } from "./helpers/a2a-harness.js";

type Json = Record<string, any>;
const MARKER = "MARKER the text of a memory";
const running = httpResult(200, { status: "running" }), done = httpResult(200, { status: "completed", result: "THE RESULT" });
const last = (h: A2AHarness): Json => h.storedPoints.at(-1)!.payload;
const at = (h: A2AHarness, ageMs: number) => new Date(h.clock.ms - ageMs).toISOString();
const bridgeOf = (h: A2AHarness) => new A2AProtocolBridge(h.deps, h.poll, h.gateway);
afterEach(() => { vi.restoreAllMocks(); });

/** A delegate that is interrupted right before the given gateway call (0 is the invoke), while `during` runs. */
async function interrupted(call: number, during: (h: A2AHarness) => Promise<unknown>, options: HarnessOptions = {}): Promise<{ h: A2AHarness; result: A2ATaskResult }> {
  const h = a2aHarness({ uuids: [TASK_ID], ...options });
  const ask = h.deps.gatewayRequest;
  let n = 0;
  const deps = { ...h.deps, gatewayRequest: async (...a: Parameters<typeof ask>) => { if (n++ === call) await during(h); return ask(...a); } };
  const result = await new A2AProtocolBridge(deps, h.poll, h.gateway).delegateTask(TARGET_CARD.id, "code_review", { text: MARKER });
  return { h, result };
}

describe("a poll while the delegate waits", () => {
  it("follows the running job: its id is stored as soon as the gateway has accepted", async () => {
    let polled: A2ATaskResult | undefined, before: Json = {};
    const { h, result } = await interrupted(1, async (x) => { before = last(x); polled = await bridgeOf(x).pollTask(TASK_ID); });
    expect(polled).toMatchObject({ status: "completed", result: { output: "REAL AGENT OUTPUT", job_id: JOB_ID } });
    expect(before).toMatchObject({ job_id: JOB_ID, status: "pending", terminal: false, invoke_http_status: 202 });
    expect(result).toMatchObject({ status: "completed", result: { output: "REAL AGENT OUTPUT" } });
    expect(last(h)).toMatchObject({ status: "completed", terminal: true });
  });

  it("before the gateway has answered it says that the task is being sent, and changes nothing", async () => {
    let polled: A2ATaskResult | undefined, before = 0, after = 0;
    const { h, result } = await interrupted(0, async (x) => {
      before = x.storedPoints.length; polled = await bridgeOf(x).pollTask(TASK_ID); after = x.storedPoints.length;
    });
    expect(polled!.error).toContain("A2A_TASK_BEING_SENT");
    expect(polled!.result).toMatchObject({ record_status: "pending", job_id: null });
    expect(after).toBe(before);
    expect(result.status).toBe("completed");
    expect(last(h)).toMatchObject({ status: "completed", job_id: JOB_ID });
  });

  it("when the job id cannot be stored the delegate goes on, one line of the log says so, and a poll does not call the task dead", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    let polled: A2ATaskResult | undefined, writes = 0;
    const { h, result } = await interrupted(1, async (x) => { polled = await bridgeOf(x).pollTask(TASK_ID); },
      { onChange: () => { if (writes++ === 0) throw new Error(`refused: ${MARKER}`); } });
    expect(polled!.error).toContain("A2A_TASK_BEING_SENT");
    expect(result).toMatchObject({ status: "completed", result: { output: "REAL AGENT OUTPUT" } });
    expect(result.result!.persistence_error).toBeUndefined();
    expect(last(h)).toMatchObject({ status: "completed", job_id: JOB_ID });
    const lines = log.mock.calls.map((c) => c.map(String).join(" "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(TASK_ID);
    expect(lines[0]).not.toContain("MARKER");
  });
});

describe("a stored record without a job id, also after a restart", () => {
  const noJob = (h: A2AHarness, ageMs: number) => taskRecord({ job_id: null, failure_code: null, result: null, updated_at: at(h, ageMs), write_count: 1 }) as unknown as Json;
  const MINUTE = 60_000;
  const withRecord = (ageMs: number, onChange?: (tasks: Json[], fields: Json) => void) => {
    const tasks: Json[] = [];
    const h = a2aHarness({ tasks: tasks as any, onChange: (f) => onChange?.(tasks, f) });
    tasks.push({ id: TASK_ID, payload: noJob(h, ageMs) });
    return { h, tasks };
  };

  it.each([[0], [6 * MINUTE], [25 * MINUTE]])("%i ms old: may still be on its way, and stays open", async (age) => {
    const { h } = withRecord(age);
    const r = await bridgeOf(h).pollTask(TASK_ID);
    expect(r.error).toContain("A2A_TASK_BEING_SENT");
    expect(h.storedPoints).toEqual([]);
    expect(h.gatewayCalls).toEqual([]);
  });

  it.each([["27 minutes old", 27 * MINUTE], ["dated far ahead", -24 * 60 * MINUTE]])("%s: closed, and the text says only what is known", async (_name, age) => {
    const { h } = withRecord(age);
    const r = await bridgeOf(h).pollTask(TASK_ID);
    expect(r.error).toContain("A2A_TASK_NOT_DISPATCHED");
    expect(r.error).toContain("no job id was recorded");
    expect(r.error).not.toContain("never dispatched");
    expect(last(h)).toMatchObject({ status: "failed", terminal: true, failure_code: "A2A_TASK_NOT_DISPATCHED" });
  });

  it("is not closed when the job id arrives between the poll's read and its write", async () => {
    const { h, tasks } = withRecord(27 * MINUTE, (stored, f) => { if (f.terminal === true) stored[0].payload.job_id = JOB_ID; });
    await bridgeOf(h).pollTask(TASK_ID);
    expect(h.storedPoints).toEqual([]);
    expect(tasks[0].payload).toMatchObject({ status: "pending", terminal: false, job_id: JOB_ID });
  });

  it("a delegate that was held up for long corrects a record that a poll has closed", async () => {
    let polled: A2ATaskResult | undefined;
    const { h, result } = await interrupted(0, async (x) => { x.clock.ms += 27 * MINUTE; polled = await bridgeOf(x).pollTask(TASK_ID); });
    expect(polled!.error).toContain("A2A_TASK_NOT_DISPATCHED"); // control
    expect(result.status).toBe("completed");
    const jobStored = h.storedPoints.find((p) => p.payload.job_id === JOB_ID)!.payload;
    expect(jobStored).toMatchObject({ status: "pending", terminal: false });
    expect(jobStored.failure_code ?? null).toBeNull();
    expect(last(h)).toMatchObject({ status: "completed", terminal: true });
  });
});

describe("a poll and the delegate finish the same record", () => {
  /** What one of them has stored in the moment before the other one writes its own outcome. */
  const other = {
    completed: { status: "completed", terminal: true, failure_code: null, error: null, result: { output: "THE RESULT" } },
    agentFailed: { status: "failed", terminal: true, failure_code: "A2A_AGENT_FAILED", error: "A2A_AGENT_FAILED: x", result: null },
    unreachable: { status: "failed", terminal: true, failure_code: "A2A_POLL_UNREACHABLE", error: "A2A_POLL_UNREACHABLE: x", result: null },
  };
  /** Runs a poll or a delegate whose outcome is `answer`, with `stored` written by the other one right before its last write. */
  async function race(who: "poll" | "delegate", answer: ReturnType<typeof httpResult>, stored: Json) {
    let late = false;
    const write = (fields: Json) => {
      if (late || (fields.status === "pending" && !fields.result)) return; // the dispatch record and the write of the job id
      late = true;
      h.storedPoints.push({ collection: "a2a_tasks", id: TASK_ID, vector: [], payload: { ...(taskRecord() as unknown as Json), ...stored } });
    };
    const h: A2AHarness = a2aHarness({
      uuids: [TASK_ID], onChange: write,
      respond: (call) => (call.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : answer),
      ...(who === "poll" ? { tasks: [{ id: TASK_ID, payload: taskRecord() as unknown as Json }] } : {}),
    });
    const store = h.deps.storePoint;
    h.deps.storePoint = async (c, id, v, p) => { write(p); return store(c, id, v, p); }; // whichever way the last write goes
    const result = who === "poll" ? await bridgeOf(h).pollTask(TASK_ID) : await bridgeOf(h).delegateTask(TARGET_CARD.id, "code_review", {});
    return { record: last(h), result, late };
  }

  for (const who of ["poll", "delegate"] as const) {
    it.each([["the job is lost", httpResult(404, {})], ["the job failed", httpResult(200, { status: "failed", error: "x" })],
      ["an unusable answer", httpResult(200, {})], ["the job still runs", running]])(
      `a stored result stays when the ${who} ends with: %s`, async (_name, answer) => {
        const { record, result, late } = await race(who, answer, other.completed);
        expect(late).toBe(true);
        expect(record).toMatchObject({ status: "completed", terminal: true, result: { output: "THE RESULT" } });
        expect(JSON.stringify(result)).toContain("already recorded as completed");
      });

    it(`a result of the ${who} replaces a failure that the other one stored`, async () => {
      for (const stored of [other.agentFailed, other.unreachable]) {
        const { record, late } = await race(who, done, stored);
        expect(late).toBe(true);
        expect(record).toMatchObject({ status: "completed", terminal: true, result: { output: "THE RESULT" } });
        expect(record.failure_code ?? null).toBeNull();
        expect(record.error ?? null).toBeNull();
      }
    });

    it(`the ${who} does not reopen a job that is known to have failed, but does reopen one that was only out of reach`, async () => {
      expect((await race(who, running, other.unreachable)).record).toMatchObject({ status: "pending", terminal: false });
      expect((await race(who, httpResult(404, {}), other.agentFailed)).record).toMatchObject({ failure_code: "A2A_AGENT_FAILED" });
      expect((await race(who, running, other.agentFailed)).record).toMatchObject({ status: "failed", failure_code: "A2A_AGENT_FAILED" });
    });
  }

  it("the poll does not replace a stored result when the gateway cannot be reached", async () => {
    const { record, late } = await race("poll", transportFailure("ECONNREFUSED"), other.completed);
    expect(late).toBe(true);
    expect(record).toMatchObject({ status: "completed", result: { output: "THE RESULT" } });
  });
});

describe("a completed record has no failure text", () => {
  const STALE = "A2A_POLL_UNREACHABLE: an earlier text";
  /** The answer of the poll that completes the record, what is stored then, and the answer of the next poll. */
  const expectClean = async (h: A2AHarness, first: A2ATaskResult) => {
    expect(first).toMatchObject({ status: "completed", error: null, result: { output: "THE RESULT" } });
    expect(first.result!.persistence_error).toBeUndefined();
    expect(last(h)).toMatchObject({ status: "completed", terminal: true });
    expect(last(h).error ?? null).toBeNull();
    expect(last(h).failure_code ?? null).toBeNull();
    expect(await bridgeOf(h).pollTask(TASK_ID)).toMatchObject({ status: "completed", error: null, result: { output: "THE RESULT", already_terminal: true } });
  };

  it("when a poll completes a task whose delegate stopped waiting", async () => {
    let finished = false;
    const h = a2aHarness({ uuids: [TASK_ID], respond: (c) => (c.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : finished ? done : running) });
    expect((await bridgeOf(h).delegateTask(TARGET_CARD.id, "code_review", {})).status).toBe("accepted");
    expect(last(h).error).toContain("A2A_POLL_CEILING_EXCEEDED"); // control
    finished = true;
    await expectClean(h, await bridgeOf(h).pollTask(TASK_ID));
  });

  it("when the delegate stores its failure between the poll's read and its write", async () => {
    // As the store has it after the write of the job id: a field that was null is not there.
    const { error: _e, failure_code: _f, result: _r, ...open } = taskRecord() as unknown as Json;
    let late = false;
    const h: A2AHarness = a2aHarness({
      tasks: [{ id: TASK_ID, payload: open }], respond: () => done,
      onChange: () => {
        if (late) return;
        late = true;
        h.storedPoints.push({ collection: "a2a_tasks", id: TASK_ID, vector: [], payload: { ...open, status: "failed", terminal: true, failure_code: "A2A_POLL_UNREACHABLE", error: STALE } });
      },
    });
    const first = await bridgeOf(h).pollTask(TASK_ID);
    expect(late).toBe(true);
    await expectClean(h, first);
  });

  it("when it was stored with one by an earlier version; a failed record keeps its text", async () => {
    const poll = (fields: Json) => bridgeOf(a2aHarness({ tasks: [{ id: TASK_ID, payload: { ...(taskRecord() as unknown as Json), terminal: true, error: STALE, ...fields } }] })).pollTask(TASK_ID);
    expect(await poll({ status: "completed", failure_code: null, result: { output: "THE RESULT" } })).toMatchObject({ status: "completed", error: null, result: { output: "THE RESULT" } });
    expect(await poll({ status: "failed", failure_code: "A2A_POLL_UNREACHABLE", result: null })).toMatchObject({ status: "failed", error: STALE });
  });
});

describe("a record that is deleted before the last write", () => {
  it.each(["poll", "delegate"] as const)("the %s says that its result is not stored, and does not make the record again", async (who) => {
    const tasks: Array<{ id: string; payload: Json }> = who === "poll" ? [{ id: TASK_ID, payload: taskRecord() as unknown as Json }] : [];
    const h: A2AHarness = a2aHarness({
      uuids: [TASK_ID], tasks, respond: (c) => (c.method === "POST" ? httpResult(202, { job_id: JOB_ID }) : done),
      onChange: (f) => { if (f.status === "completed") { tasks.length = 0; h.storedPoints.length = 0; } },
    });
    const r = who === "poll" ? await bridgeOf(h).pollTask(TASK_ID) : await bridgeOf(h).delegateTask(TARGET_CARD.id, "code_review", {});
    expect(r).toMatchObject({ status: "completed", result: { output: "THE RESULT" } });
    expect(r.result!.persistence_error).toContain("no longer in the store");
    expect(h.storedPoints).toEqual([]);
  });
});
