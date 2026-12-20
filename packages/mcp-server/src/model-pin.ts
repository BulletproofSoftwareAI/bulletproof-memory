// src/model-pin.ts — pin the models the server runs memory text through by digest
// (OWASP Agent Memory Guard P2 item 14; spec docs/specs/2026-12-20-amg-policy-events-pinning-spec.md).
//
//   EMBED_MODEL_DIGEST       the embedding model (EMBED_MODEL), from Ollama /api/tags
//   CLASSIFIER_MODEL_DIGEST  the generation model every background prompt uses
//                            (CLAUDE_MEMORY_CLASSIFIER_MODEL), from Ollama /api/tags
//   RERANK_MODEL_DIGEST      the cross-encoder, from the reranker's GET /health
//                            `model_digest` field
//
// Each takes `sha256:<64 hex>` (or the 64 hex digits alone). Unset: the model is
// unpinned and used as before; the startup check logs the digest it sees so an
// operator can pin it. Set: the model is used only while the digest it reports
// matches. A mismatch, a missing model, an unreadable answer or a malformed pin
// fails closed:
//   embedding   no embedding is made, so nothing is stored or recalled with a
//               vector from another model (memory_store answers an error);
//   classifier  no prompt is sent; sensitivity degrades to `internal` with
//               needs_classification_review, and background jobs get no answer;
//   reranker    recall is not reranked and says so (reason model_pin_mismatch).
//
// What a pin proves: the server Ollama (or the reranker) reports the model is
// the one pinned. It guards against a re-pull, a tag moved to another build and
// a model swapped under the same name; it does not defend against a compromised
// Ollama that lies about its digests.

import { emitModelPin } from "./security-events.js";

export type PinState = "unpinned" | "verified" | "mismatch" | "absent" | "unavailable" | "invalid_pin";

export interface PinResult {
  ok: boolean;
  state: PinState;
  /** The digest the backend reported, `sha256:<hex>`, when it reported one. */
  observed: string | null;
}

const HEX64 = /^[0-9a-f]{64}$/;

/** `sha256:<hex>` for a digest in any of the spellings backends use; null when it is not one. */
export function normalizeDigest(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const v = raw.trim().toLowerCase().replace(/^sha256[:-]/, "");
  return HEX64.test(v) ? `sha256:${v}` : null;
}

/** An Ollama model name with its tag: a bare name means `:latest`. */
export function withTag(model: string): string {
  const last = model.split("/").pop() ?? model;
  return last.includes(":") ? model : `${model}:latest`;
}

export interface PinDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** How long a verdict is reused before the backend is asked again (BPM_MODEL_PIN_RECHECK_MS, default 60000). */
  recheckMs?: number;
  timeoutMs?: number;
}

/**
 * One pinned model. `check()` answers from a cached verdict while it is fresh
 * and otherwise asks the backend once (concurrent callers share the request).
 */
export class ModelPin {
  private verdict: { at: number; result: PinResult } | null = null;
  private inFlight: Promise<PinResult> | null = null;
  private lastState: PinState | null = null;
  readonly expected: string | null;
  readonly pinned: boolean;

  constructor(
    readonly role: "embedding" | "classifier" | "reranker",
    readonly model: string,
    pin: string | undefined,
    private readonly lookup: (deps: Required<Pick<PinDeps, "fetchImpl" | "timeoutMs">>) => Promise<{ found: boolean; digest: unknown }>,
    private readonly deps: PinDeps = {},
  ) {
    const raw = (pin ?? "").trim();
    this.pinned = raw !== "";
    this.expected = this.pinned ? normalizeDigest(raw) : null;
  }

  private get recheckMs(): number {
    if (this.deps.recheckMs !== undefined) return this.deps.recheckMs;
    const n = Number.parseInt(process.env.BPM_MODEL_PIN_RECHECK_MS ?? "", 10);
    return Number.isFinite(n) && n >= 0 ? n : 60_000;
  }

  /** The last verdict, without asking the backend (null before the first check). */
  get last(): PinResult | null {
    return this.verdict?.result ?? (this.pinned ? null : { ok: true, state: "unpinned", observed: null });
  }

  async check(): Promise<PinResult> {
    if (!this.pinned) return { ok: true, state: "unpinned", observed: null };
    if (this.expected === null) return this.record({ ok: false, state: "invalid_pin", observed: null });
    const now = (this.deps.now ?? Date.now)();
    if (this.verdict && now - this.verdict.at < this.recheckMs) return this.verdict.result;
    if (!this.inFlight) {
      this.inFlight = this.ask().finally(() => { this.inFlight = null; });
    }
    return this.inFlight;
  }

  /** Ask the backend now, ignoring a cached verdict. Unpinned models report what they see. */
  async probe(): Promise<PinResult> {
    const r = await this.lookupDigest();
    if (!this.pinned) return { ok: true, state: "unpinned", observed: r.observed };
    if (this.expected === null) return this.record({ ok: false, state: "invalid_pin", observed: r.observed });
    return this.record(r.result);
  }

  private async ask(): Promise<PinResult> {
    return this.record((await this.lookupDigest()).result);
  }

  private async lookupDigest(): Promise<{ result: PinResult; observed: string | null }> {
    let found: { found: boolean; digest: unknown };
    try {
      found = await this.lookup({ fetchImpl: this.deps.fetchImpl ?? ((...a) => fetch(...a)), timeoutMs: this.deps.timeoutMs ?? 5000 });
    } catch {
      return { result: { ok: false, state: "unavailable", observed: null }, observed: null };
    }
    if (!found.found) return { result: { ok: false, state: "absent", observed: null }, observed: null };
    const observed = normalizeDigest(found.digest);
    if (observed === null) return { result: { ok: false, state: "unavailable", observed: null }, observed: null };
    return { result: { ok: observed === this.expected, state: observed === this.expected ? "verified" : "mismatch", observed }, observed };
  }

  private record(result: PinResult): PinResult {
    this.verdict = { at: (this.deps.now ?? Date.now)(), result };
    // One event per change of state, so a steady mismatch does not repeat on every write.
    if (result.state !== this.lastState) {
      this.lastState = result.state;
      emitModelPin({ role: this.role, model: this.model, state: result.state, ...(this.expected ? { expected: this.expected } : {}), observed: result.observed });
      if (!result.ok) {
        console.error(`[model-pin] ${this.role} model ${this.model}: ${result.state}${result.observed ? ` (reports ${result.observed})` : ""}; pinned ${this.expected ?? "(malformed pin)"}. Failing closed.`);
      }
    }
    return result;
  }
}

/** Look a model up in Ollama's GET /api/tags; its `digest` is the manifest digest. */
export function ollamaTagsLookup(ollamaUrl: string, model: string) {
  return async ({ fetchImpl, timeoutMs }: { fetchImpl: typeof fetch; timeoutMs: number }): Promise<{ found: boolean; digest: unknown }> => {
    const res = await fetchImpl(`${ollamaUrl}/api/tags`, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`tags ${res.status}`); }
    const body = (await res.json()) as { models?: unknown };
    const want = withTag(model);
    const entry = Array.isArray(body?.models)
      ? (body.models as Array<Record<string, unknown>>).find((m) =>
        m && typeof m === "object" && (m.name === want || m.model === want || m.name === model || m.model === model))
      : undefined;
    return entry ? { found: true, digest: entry.digest } : { found: false, digest: null };
  };
}

/** Read the reranker's GET /health `model_digest`. */
export function rerankHealthLookup(rerankUrl: string) {
  return async ({ fetchImpl, timeoutMs }: { fetchImpl: typeof fetch; timeoutMs: number }): Promise<{ found: boolean; digest: unknown }> => {
    const res = await fetchImpl(`${rerankUrl}/health`, { method: "GET", signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`health ${res.status}`); }
    const body = (await res.json()) as Record<string, unknown>;
    return { found: true, digest: body?.model_digest ?? null };
  };
}
