# OWASP Agent Memory Guard P2 items 11, 12 and 14: guard policy, security events, model pins

Status: implemented (D6.5). Builds on the P0/P1 write guard (`2026-12-10-owasp-amg-p0-spec.md`,
`2026-12-10-owasp-amg-p1-spec.md`) and the quarantine collection (`2026-12-19-amg-quarantine-collection-spec.md`).

Done check: a policy preset changes outcomes in tests; one security event per guard decision;
a model digest mismatch fails closed.

## 1. Declarative guard policy (item 11)

`src/guard-policy.ts`. A policy maps each finding the write guard can make to one action.

| Action | Effect |
|--------|--------|
| `allow` | nothing; the finding is still in the trace |
| `redact` | mask the matched value (credential findings only) |
| `restrict` | store, never instruction-grade without operator Confirm |
| `quarantine` | divert to `memory_quarantine`; no read path returns it |
| `block` | refuse the write; nothing is stored |

The strongest action over all findings wins (`allow < redact < restrict < quarantine < block`).

Findings: rule families (`injection`, `persistence`, `forgery`, `privilege`, `autonomy`, `tool`)
or a single rule id (`injection.override`); `secret` (the credential categories APIKEY, SECRET,
JWT, PEMKEY, CONNSTR, BEARER, CARD, SSN) or `secret.<CATEGORY>`; `secret.EMAIL` and
`secret.PHONE` (named one by one only, never set by `secret`); `size` (stored `content` longer
than `size_max_chars`, any writer); `provenance` (a `memory_store` caller asking for
`user_confirmed`/`imported`: `allow`, `restrict` or `block`).

Presets:

| Finding | `default` (the behaviour before policies) | `strict` |
|---------|------|------|
| injection, persistence, forgery | quarantine | block |
| privilege, autonomy, tool | restrict | quarantine |
| credentials (`secret`) | redact | block |
| EMAIL, PHONE | allow | redact |
| size | off (`size_max_chars: null`) | quarantine over 20000 |
| provenance | restrict | restrict |

`BPM_GUARD_POLICY` = `default` (unset) | `strict` | path to a JSON file:

```json
{ "version": 1, "name": "team", "extends": "default",
  "actions": { "secret": "block", "injection": "block" }, "size_max_chars": 12000 }
```

Validation is strict (unknown keys, unknown rule ids, an action a finding does not accept, a file
over 64 KiB are errors). The file is read through one descriptor on each screen and parsed again when its content
changes (keyed on its sha256). Preset names are case-insensitive. A file that cannot
be read or does not validate **fails closed**: every screened write is blocked and the trace
records `policy_error`; the startup log and `bpm_guard_policy_valid` gauge say so.

What `block` does depends on the writer: `memory_store` refuses the write (`GuardBlocked`
error, nothing stored); a server-internal writer (consolidation, extraction, workflows through
`storePoint`) has it held in quarantine instead, so nothing is lost silently; the governance
bridge `POST /guard/screen` answers 422 `{error, guard}` with no payload (the dashboard edit and
the n8n workflows treat any non-200 as a refusal); `BPM_MEMORY_GUARD=monitor` never blocks.

The guard record is now version 2: it adds `action`, `trace` (`[{finding, action}]`) and
`policy: {name, sha256}` (sha256 of the canonical actions and size cap).

## 2. Security events (item 12)

`src/security-events.ts`, schema `bpm.security_event.v1`, kinds `guard_decision`, `model_pin`,
`audit_write_failure`. Events carry ids, digests, rule ids and actions, never memory text.

- **One event per guard decision**: `storePointLanded` (every server write), the `memory_store`
  prescreen refusal and rate-limit refusal, and `/guard/screen` each emit exactly one event with
  writer, collection, point id, landed-in collection, action, outcome, applied
  (`stored`/`restricted`/`quarantined`/`rejected`/`monitored`/`answered`), mode, policy, trace
  and content sha256.
- **Sinks**: counters rendered as Prometheus text at `GET /metrics` on the governance bridge
  (`x-api-key` or `Authorization: Bearer` with `GOVERNANCE_API_KEY`); one JSON line on stderr
  (`BPM_SECURITY_EVENTS_STDERR` = `flagged` default, `all`, `off`); a row in
  `audit.security_events` when Postgres is configured (`BPM_SECURITY_EVENTS_PG=off` disables);
  an alert webhook (`BPM_SECURITY_ALERT_URL`, `BPM_SECURITY_ALERT_API_KEY` as `x-api-key`) for
  model-pin failures and audit-write failures, at most one per kind per 60 s, no redirects, no
  credentials in the URL. A failing sink is counted (`bpm_security_event_sink_failures_total`),
  never thrown into the write path.
- **Audit failures are counted** instead of swallowed: `qdrant_write`, `postgres_mirror`
  (`bpm_audit_write_failures_total{reason}`). An entry without an embedding is written with a
  neutral vector.
- **Audit mirror on by default, always content-free**: with Postgres configured every audit row
  is mirrored to `operational.audit_log` with free text replaced by `sha256:<hex>`. Ids, times,
  digests and vocabulary values are kept only when they look like a label (no spaces, at most
  128 characters), so prose under a metadata-shaped key is hashed too. This holds under
  `STAGE_8_DUAL_WRITE=true` as well, which used to mirror the full record: the table is now
  append-only for every role, so it must never hold memory text an erasure would have to
  remove. The full record stays in the Qdrant `audit_log` collection, which erasure strips.
  `BPM_AUDIT_MIRROR=off` disables the mirror.
- **Append-only**: `db/init/010_audit_security_events.sql` creates `audit.security_events` and
  triggers that refuse UPDATE, DELETE and TRUNCATE on it and on `operational.audit_log` (for any
  role, the superuser included). `init/pg-roles.sql` revokes UPDATE, DELETE and TRUNCATE on both
  from the app role.

Counters: `bpm_security_events_total{kind}`, `bpm_guard_decisions_total{writer,action,applied}`,
`bpm_guard_findings_total{finding,action}`, `bpm_model_pin_checks_total`,
`bpm_audit_write_failures_total{reason}`, `bpm_security_event_sink_failures_total{sink}`; gauges
`bpm_model_pin_ok{role,state}`, `bpm_guard_policy_valid{policy,sha256}`. An OpenTelemetry
collector can scrape `/metrics` with its Prometheus receiver.

## 3. Model pinning by digest (item 14)

`src/model-pin.ts`. Opt-in per model; no default digest is shipped (a digest names a local build).

| Variable | Checked against | On mismatch / absent / unreachable |
|----------|-----------------|------------------------------------|
| `EMBED_MODEL_DIGEST` | Ollama `GET /api/tags` `digest` of `EMBED_MODEL` | no embedding: `memory_store` fails with "does not match EMBED_MODEL_DIGEST", recall degrades |
| `CLASSIFIER_MODEL_DIGEST` | the same for `CLAUDE_MEMORY_CLASSIFIER_MODEL` | no classifier prompt: sensitivity falls back to `internal` with `needs_classification_review` |
| `RERANK_MODEL_DIGEST` | the reranker's `GET /health` field `model_digest` | rerank skipped, reason `model_pin_<state>` |

Every caller that sends memory text to an Ollama model checks the same pin
(`checkOllamaPin(url, model)`; index.ts registers its two pins there so the server shares one
verdict per model): the server's embedding and classifier calls, stigmergy, the Memgraph link
importer, the constitutional monitor and the audio tool. A model whose name is `EMBED_MODEL`
takes `EMBED_MODEL_DIGEST`, one named like the classifier model takes `CLASSIFIER_MODEL_DIGEST`,
and any other model is unpinned. `tests/model-pin-coverage.test.ts` fails when a new
`/api/embeddings` or `/api/generate` call appears without a pin check.

Digests are compared as bare lowercase hex (`sha256:` prefix optional); a model name without a
tag is matched as `:latest`. States: `unpinned`, `verified`, `mismatch`, `absent`, `unavailable`,
`invalid_pin`. A verdict is cached for `BPM_MODEL_PIN_RECHECK_MS` (default 60000), so a model
swapped under a running server is caught within a minute (that is the window a swap can be
used in); an `unavailable` verdict is re-asked after 5 s at most. Each change of state is logged and
emitted as a `model_pin` event. At startup the server logs the policy and each model's observed
digest; an unpinned model's line says which variable to set.

The reranker protocol field `model_digest` is new: a reranker that does not report it is
`absent` when pinned (fail closed) and unaffected when not pinned.

## 4. Background prompt fencing

`src/prompt-fence.ts`: caller- and memory-derived text placed in background LLM prompts
(contradiction detection, abstraction, decision analysis, consolidation, red team, constitutional
monitor and the dx/frontier tools) is wrapped in a per-call nonce fence with a notice that the
fenced text is data, so stored text cannot close the fence or forge the notice.

## 5. Tests

- `tests/guard-policy.test.ts`: presets change outcomes (P1), file overrides (P2), fail-closed
  on a bad or missing file (P3), validation (P4), the shipped example.
- `tests/amg-events-pinning.test.ts`: one event per decision on every write path (E1), the policy
  on the write paths and `/guard/screen` 422 (E2), audit-failure counting and `/metrics` (E3),
  pin fail-closed for embedding, classifier and reranker (M1).
- `tests/security-events-sinks.test.ts`: content-free mirror, `audit.security_events` insert,
  webhook throttle and URL checks, append-only schema and grants (S1-S4).
- `tests/prompt-fence.test.ts`; dashboard `tests/test_edit_rescreen.py` (422 refusal).
- Live: `tests/memory-migration/pg-roles/pg-roles.integration.test.ts` (CI `postgres-schema`)
  checks the app role is refused UPDATE/DELETE/TRUNCATE on both audit tables and the trigger
  refuses the superuser.

Each guard has a negative control: with the fix removed its test fails.

## 6. Not covered

- The `memory_store` zod size cap rejects before the guard runs and emits no event (it is the
  tool's input contract).
- Read-side recall masking keeps the default credential categories; it does not follow the
  policy.
- The polarity model's digest check (`src/polarity.ts`) still only logs.
- A policy `block` refuses the write only at ingress (`memory_store`, `/guard/screen`); other
  tools that take caller text write through `storePoint`, where a block is held in quarantine.
- An invalid policy file blocks writes only in `enforce` mode; `monitor` records and `off` does
  not screen.
- Hashes in the content-free mirror and in events are plain sha256, so short text can be
  confirmed by guessing; a keyed hash is a follow-up.
