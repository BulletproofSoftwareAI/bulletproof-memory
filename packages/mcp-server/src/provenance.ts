// Provenance enum and server-side derivation (Feature 1).
// Moved verbatim from src/index.ts by memory-polarity T1 (spec 2.1) so that
// src/polarity.ts can use it without importing ./index.js. resolveUsePolicy
// stays in src/index.ts. Only the `export` keywords, PROVENANCE_VALUES and the
// mirror note below are new.

import { z } from "zod";

// ── Feature 1: Provenance & use-policy ──────────────────────────────────────
// Provenance = the trust origin of a stored memory. Computed SERVER-SIDE and
// treated as authoritative (never client-trusted for the *derivation defaults*).
//
// CISO Condition A — Trust boundary & residual risk:
//   "Server-side, never client-trusted" describes the DERIVATION DEFAULTS, not the
//   EXPLICIT override. If a caller supplies provenance_status:"user_confirmed"
//   explicitly, the gate honors it verbatim (explicit always wins over derivation).
//   There is NO cryptographic proof of actual human confirmation — only a
//   self-asserted string on the payload. This is a DELIBERATE, accepted design.
//   The trust boundary this gate defends is the CLASS OF WRITER (a low-trust
//   automated extractor like "session-analyzer-auto", identified by `source`,
//   can never mint an instruction-grade memory FOR ITSELF), NOT authentication of
//   a human's intent. Threat model = memory-mediated privilege escalation by an
//   automated/compromised writer — NOT a guarantee that every user_confirmed
//   memory was actually reviewed by the operator. Do NOT describe
//   can_use_as_instruction as "proven" or "verified" trust in user-facing docs.
export const ProvenanceStatus = z.enum([
  "observed",       // directly witnessed by the agent in-session (tool output, file read, command result)
  "inferred",       // deduced/synthesized by a model from other data — NOT directly witnessed
  "user_confirmed", // the human operator explicitly confirmed this exact statement
  "imported",       // brought in from a trusted external corpus the operator authorized
  "generated",      // produced by an automated extraction/summarization pass, no human in the loop
]);
export type ProvenanceStatusT = z.infer<typeof ProvenanceStatus>;

// Server-side provenance derivation, used ONLY when provenance_status is omitted.
// Automated-extraction sources (session-analyzer-auto and friends) can NEVER
// default to a trust-implying value. The regex catches known auto-writers.
// NOTE: this regex + enum is intentionally MIRRORED. Every bound copy (memory-
// polarity spec 13.1, A-5), each pinned to a fixture so a drift fails a test:
//   1. here (canonical TS): tests/feature-provenance.test.ts over
//      tests/fixtures/provenance-derivation.json, and tests/polarity.test.ts over
//      tests/fixtures/polarity-boost.json (polarityBoost/leastTrusted reuse it);
//   2. governance-plugin PreToolUse hook hooks/memory_integrity_hook.py::_derive_prov:
//      the plugin's pytest over its byte-identical provenance-derivation.json
//      (CISO Cond B);
//   3. scripts/lifecycle/polarity_rules.py::derive_provenance:
//      tests/lifecycle/test_polarity_rules.py over both fixtures;
//   4. workflows/memory-compaction-workflow.json "Create Summary" (two node
//      copies): tests/polarity-n8n.test.ts over both fixtures;
//   5. the session-start rank script's derive_prov (not shipped in this repo).
// Copies 3-5 are added by the memory-polarity build (T8, T7, T16b).
// tests/lifecycle/test_big_thinker_publish.py::test_MEM3_2 also pins the
// "generated" regex literal by reading this file.
// If you change this regex, change every copy or the build fails (CISO Cond B).
export function deriveProvenance(src: string | null | undefined): ProvenanceStatusT {
  if (!src) return "observed";
  const s = src.toLowerCase();
  if (/auto|analyz|extract|summari|generat|digest|consolidat/.test(s)) return "generated";
  if (s === "user") return "user_confirmed";
  if (s === "import" || s === "imported") return "imported";
  return "observed";
}

export const PROVENANCE_VALUES = ProvenanceStatus.options;
