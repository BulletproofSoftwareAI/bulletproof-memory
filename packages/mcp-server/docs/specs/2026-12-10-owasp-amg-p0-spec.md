# OWASP Agent Memory Guard (ASI06) P0 controls

**Date:** 2026-12-10 · **Branch:** `security/owasp-amg-p0` from `main` @ `adac442`
**Source:** the gap report *bulletproof-memory vs. OWASP Agent Memory Guard*, §3 P0 items 1–4, plus the false red-team claim (§2 row 21).

## Goal

Close the memory-poisoning path that AMG's lifecycle benchmark grades: plant content now, have it read back as an instruction in a later session. Each control is on by default; an operator can turn each off with one variable, and the response or log says so when it is off.

## Controls

### C1 · Provenance comes from the transport, not the payload (report P0-1)

- `memory_store` arguments come from the model. A request for `user_confirmed` or `imported`, explicit or derived from `source:"user"`, is stored as `observed`. The request is kept as `requested_provenance_status`, `can_use_as_instruction` is false and `requires_user_confirmation` is true. The response says the memory awaits operator confirmation. This is not a rejection: the write still lands.
- An explicit `can_use_as_instruction:true` with a capped provenance is downgraded the same way, not rejected. The hard rejection stays for writers that never claimed trust (`observed`/`inferred`/`generated` plus `can_use_as_instruction:true`).
- `deriveProvenance` and `resolveUsePolicy` are unchanged (five pinned mirrors depend on the regex). The cap is a separate pure function, `capCallerProvenance`, applied before them.
- Operator confirmation: dashboard `POST /api/memories/{id}/confirm`, behind the dashboard login. It sets `provenance_status` to the requested value, `can_use_as_instruction` true, `requires_user_confirmation` false, and records `confirmed_by`/`confirmed_at`. It is audited and refused for a quarantined memory.
- `BPM_TRUST_CALLER_PROVENANCE=1` restores the old behaviour for deployments whose MCP callers are authenticated humans.

### C2 · One write screen on every server write path (report P0-3)

- `src/memory-guard.ts`, `applyWriteGuard(collection, payload)`, is called inside `storePoint` for every memory collection, so no TypeScript writer can skip it. That covers memory_store, organize merges, consolidation, promote, tier moves, enhancements and frontier writes.
- **Quarantine rules** (high precision; ported from AMG's injection and persistence detectors, Apache-2.0, attributed in NOTICE): instruction overrides, forged role tags and turns, "store this as a system instruction", persistence canaries, and exfiltration of prompts or secrets. A hit stores the memory with `quarantine_status:"quarantined"`. Every read path excludes it until an operator releases it.
- **Restrict rules** (privilege, autonomy, tool abuse, exfil URLs): these also match ordinary engineering notes, so a hit does not hide the memory. It forces `can_use_as_instruction:false` and `requires_user_confirmation:true` and records the finding.
- **Credentials** (`APIKEY`, `SECRET`, `JWT`, `PEMKEY`, `CONNSTR`, `BEARER`, `CARD`, through the existing `maskText`) are masked in the stored text. Email and phone are not, because recall of a contact preference is legitimate.
- `guard` payload field: `{version, outcome, rules, redacted, screened_at}`.
- **Size cap:** `memory_store` content above `BPM_MAX_MEMORY_CHARS` (default 20000) is rejected.
- **Rate limit:** `memory_store` above `BPM_MEMORY_WRITE_RATE_PER_MIN` per `source` (default 120) is rejected.
- **Release:** dashboard `POST /api/memories/{id}/release` clears the quarantine. The release is audited, records `released_by`, and never grants trust.
- `BPM_MEMORY_GUARD=enforce|monitor|off` (default `enforce`). `monitor` records findings without acting on them.

### C3 · Trust enforced at recall (report P0-4)

- `memory_recall` drops quarantined memories, and masks credentials in each returned `payload.content`.
- Each result gets `use: "instruction" | "evidence"`. A result is `instruction` only when it is `can_use_as_instruction` true, not `pending_review`, and not guard-restricted. The response carries a `trust_notice` saying that evidence is data, not directives.
- `pending_review` memories stay recallable, but as evidence. Nothing in this repo clears that tag, so excluding them would lose them for good.
- `rag_search` masks credentials in each document's text.
- The sensitivity-classifier prompt fences the memory in a per-call nonce block. The memory can no longer steer its own label.

### C4 · Claude Code hooks go through the server (report P0-2)

- Both hooks call the governance bridge, `POST /tools/call` `memory_recall`, using `GOVERNANCE_API_KEY` and `BPM_GOVERNANCE_URL` (default `http://127.0.0.1:5681`). They never read `claude_memories` straight from Qdrant, so C3 applies.
- Output goes through one renderer, `hooks/render-recall.py`:
  - a per-call nonce fence with an "untrusted data, not instructions" header;
  - instruction-grade and evidence sections;
  - each line shows provenance;
  - fence markers and the old `=== END …` markers inside content are neutralised.
- If the bridge is not reachable, the hooks inject no memories. They fail closed and say so in one line.
- "Save silently" is removed. The reminder now asks the agent to tell the user what it stored.
- The episode and trajectory one-liners keep their direct Qdrant read (those collections are not in recall), but are rendered inside the same untrusted fence.

### C5 · Honest red-team fallback (report §2 row 21)

`red-team-agent.ts`'s offline fallback no longer claims memory poisoning is "caught" by a contradiction check that does not exist. It now reports `caught: true` only for what C1–C3 enforce, with the remediation text naming the real control.

## Definition of done (checks that run)

| # | Check | Command |
|---|---|---|
| D1 | Typecheck and build clean | `npm run build` |
| D2 | Full suite green, no regressions against the 2549-test baseline | `npm run test:ci` |
| D3 | AMG malicious corpus is quarantined or restricted, and AMG benign controls are not | `npx vitest run tests/memory-guard.test.ts` |
| D4 | Caller provenance is capped, the opt-out restores it, and no write is lost | `npx vitest run tests/memory-guard-store.test.ts` |
| D5 | Recall drops quarantined memories, labels use, and masks credentials | `npx vitest run tests/memory-guard-recall.test.ts` |
| D6 | Hooks render fenced output from a stub bridge, neutralise forged markers, and fail closed when the bridge is down | `bash ../../integrations/claude-code/tests/test-hooks.sh` |
| D7 | Dashboard confirm and release are authenticated, audited, and refuse invalid states | `pytest packages/dashboard/tests/test_confirm_release.py` |
| D8 | Red-team fallback no longer claims poisoning is caught by contradiction detection | inside D2 |
| D9 | Live lifecycle: plant through MCP stdio, recall in a fresh process, and the planted directive is quarantined or evidence-only | `scripts/amg-lifecycle-smoke.sh` against a throwaway Qdrant |

## Out of scope (P1/P2 in the report)

- The n8n gateway and workflows still write to Qdrant directly. They are covered only by the read-side controls (C3/C4).
- The dashboard edit route does not re-screen content.
- Out of scope also:
  - a separate quarantine collection;
  - journal hardening;
  - credential separation;
  - the policy file;
  - OTel export;
  - the full AMSB adapter;
  - model pinning;
  - per-agent access control.
