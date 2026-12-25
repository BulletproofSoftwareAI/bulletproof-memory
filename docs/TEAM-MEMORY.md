# Team memory: shared per project, hidden from teammates by default

Several people can use one memory store. A memory is then private to the person who stored it,
unless it was stored for the project. **Private means hidden from teammates, not encrypted: whoever
runs the memory server, and anyone with the store's keys or a backup, can read it.** With no person
configured, a server works as before.

## The rule

A memory has two fields that decide who sees it, next to the `project` it already had:

| Field | Values |
|---|---|
| `owner`, `owner_assurance` | The person who stored it, and how the server knows: `verified` or `self-declared`. |
| `visibility` | `private` (the default): the server shows it to its owner and hides it from teammates. `project`: everyone who may read that project sees it. |

- A missing or unknown `visibility` counts as `private`.
- `memory_store` takes `visibility: "project"` to share a memory. Only its owner can
  switch it later with `memory_share` ([below](#sharing-later-and-taking-back)).
- `global` is the shared project, as before: a project memory in `global` is seen by everyone who
  may read any project.
- A person whose projects are not limited in the access policy sees the project memories of every project.
- A private memory of a `verified` person is not shown to someone who only declares that name.
- A project memory can be edited, retired and deleted by every person of the project whose grants
  allow it. Its owner stays the same.
- What the server writes along the way (audit entries, links, lessons, trails, scratch notes)
  is private to the person whose call wrote it.

## Sharing later, and taking back

`memory_share` takes a `memory_id` and `visibility`: `project` or `private`. For anybody but the owner the
answer is that there is no such memory. Every switch is recorded in the audit log, without the text.

**Sharing** covers the owner's copies that have the same text. A summary or another text made from the memory
stays as it is, because it may hold other private memories. The answer names the notes on the memory
(why it was retired or released, its verifications) that teammates now see too. The owner needs the right to
write in the memory's project.

**Taking back** makes private what the server made of the memory for its owner:

| What | After `visibility: "private"` |
|---|---|
| Copies in other tiers, under other ids, in Postgres, or with an earlier text | private |
| The owner's summaries and other texts made from it | private as a whole, also what they took from other memories |
| A preview in the owner's shared memory that replaced it | removed |
| Teammates' own copies and texts made from it | stay. The answer names those the owner sees and counts the others |
| What teammates read, or wrote down in their own words | stays, and is not found |
| A shared memory that it had replaced | stays retired, until `memory_supersede` with `undo` |

If a tier does not answer, the call reports it in `incomplete` and is no success; repeat it.

## Who the person is

| Caller | Person |
|---|---|
| Governance bridge, a principal's own key | `person` in its access-policy entry. `verified`: the request carried that key. |
| Governance bridge, `GOVERNANCE_API_KEY` | `BPM_PERSON`, `self-declared`. |
| stdio | `BPM_PERSON`, or `person` of the policy entry it runs as. `self-declared`: the launch configuration says so, nobody signed in. |

Team mode is on when `BPM_TEAM=on`, `BPM_PERSON` is set, or the access policy names a `person`.
A caller without a valid person sees project memories only and cannot write. A setting that
cannot be used, or two settings that name different people, count as no person; they never turn
team mode off. A misspelt setting name does leave it off: `memory_store` then refuses a call with
`visibility` and stores nothing, instead of storing it without one.

## What a one-person install sees

Nothing changes, and no memory is migrated: without these settings the server stores no owner,
and requests reach the store as they did. The one addition: a private memory that has an owner is left
out of the answers, because the server does not know who is asking.

**This also holds for a record that an outside tool wrote with an `owner` field of its own**, whatever
it meant by it: it no longer comes back in recall, search and lists. It is still in the store. To see it
again, give that field another name there. Records without an `owner` are not affected.

**Memories without an owner** (all from before team mode) are shown to nobody in team mode until
`BPM_UNOWNED_OWNER` names the person they belong to. That person then sees and manages them. They
do not become project memories by themselves: they were written when only one person could read them.

## Setting it up

One server that all use, each person with their own bridge key (`verified`): give every principal
in the [access policy](ADMINISTRATOR.md#per-principal-access) a `person`, a `key_env` and its
`projects`, and set `BPM_TEAM=on` as well, so that an unreadable policy file cannot turn team
mode off. In the env file of the Claude Code hooks, `GOVERNANCE_API_KEY` is then that person's own key.

`"sign_in": true` in an entry says that its key is for a person signing in to a program such as the
dashboard. It needs `person` and `key_env`. Only such a key may confirm a memory as guidance or release
one from quarantine, so an assistant cannot approve what it wrote: give it an entry of its own.

Or one stdio server per person on a shared store (`self-declared`): set `BPM_PERSON` in each
launch configuration; `integrations/claude-code/mcp-stdio.sh` passes it on. **Set every server and hook on a shared store to team mode.** One that is not
does not show private memories, but its counts include them and its deletes by filter reach them.

## The n8n workflows in a team

32 of the 33 workflows also work for a team. The memory server puts the records into groups and gives a
workflow one group at a time, so no summary, prompt or report mixes what different people may see:

- **What writes, moves or replaces** works on the memories of one owner, one project and one visibility.
  The result belongs to the same owner and is as private as its sources.
- **The search for conflicts** (`memory-daily-conflict-resolver`, `memory-contradiction-check`) compares what the
  same people can see: one person's private memories, or everything shared with one project. It only tags.
- **Five workflows only count** (compliance report and dashboard, formal verify, red-team scan, weekly benchmark).
  Their records hold numbers of the whole installation, no name of a person and no text, and belong to nobody.
- **Expiry, exact dedup and trail decay** go by date, use, or an identical text of the same owner and visibility.
- **The memory gateway** answers with the rights of the caller, who sends their own bridge key in `x-api-key`
  instead of `WEBHOOK_API_KEY`. Someone limited to certain projects cannot use its document search
  (`rag_search`, 403). The formatter needs the caller's own key too.
- **`memory-semantic-diff` stays off.** It would compare the texts of several people.

Where the access policy names the people, someone who is no longer in it gets no summaries, reports or moves; only expiry, exact dedup and trail
decay go on. The same holds for memories without an owner until `BPM_UNOWNED_OWNER` names one.
A group that fails does not stop the others: the run ends as failed, with a count, and the next run tries again.

### The workflows' key

The workflows need `BPM_WORKFLOW_KEY`, the same value for the memory server and n8n and for nothing else. It
opens a fixed list of calls: list the groups, read the records of one group, and store, move or report for that group.
The server stamps the owner itself and notes what was read and changed in that person's audit entries.

**An administrator of n8n can misuse this key to act in a person's name**: read what every person in the policy stored
in private, group by group, and write, move or retire memories for them. n8n also has a key to the store itself. Give n8n
access only to people you would let run the memory server.

### No run history

n8n normally keeps the data of every run, and here that would be memory text. In team mode
nothing is kept, also of failed runs: the import writes this into every shipped workflow, and the settings
`EXECUTIONS_DATA_SAVE_…` say the same for workflows you add. So a failed run cannot be opened in n8n afterwards.
The workflows that work group by group leave an audit entry `run_failed` without text; for the
others look at n8n's log. A workflow of your own that has its own setting to save runs still saves them.

**"Not kept" is not "never written".** n8n writes each call to a web address into its database when it starts: for the
gateway and the formatter that is the text sent and **the caller's own key**, readable. n8n hides the run when it ends,
and removes it at its next clean-up. The setting `EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL` makes that every minute instead of
every 15. Until then, and in a database backup made in that time, an administrator of n8n or of the database can read both.
For a run started by hand in the editor an empty entry without text stays for about an hour.

### Setting it up, or changing to a team later

Set `BPM_TEAM=on` in `.env`. Then run, in this order:

```bash
bash init/ensure-secrets.sh            # writes BPM_WORKFLOW_KEY and the four history settings where they are empty
docker compose up -d                   # a restart alone does not give a container new settings
bash workflows/import-workflows.sh
docker compose restart n8n
MEMORY_PERSON_KEY=<a person's key> bash init/seed-canary-fixtures.sh
```

The import stops, and changes nothing, when n8n lacks one of these settings. It also switches on workflows that you had
turned off by hand. The last command is for the recall canary: it shares the test memories
in that person's name and then switches the canary on. The key needs the rights `write` and `global_write`. Repeat it
after each import.

- **Runs from before are still in n8n** and can hold memory text. Delete them once, in n8n under "Executions".
- **On a large store** a run can end with `The time ran out`. Raise `N8N_RUNNERS_TASK_TIMEOUT` in `.env` (for example 3600
  seconds) and run `docker compose up -d`.
- Seven workflows can also be started by a web address. In team mode that needs `WEBHOOK_API_KEY` in `x-api-key`.
  n8n answers `Workflow was started` in any case; with a wrong key the run then stops before it reads anything.

## Where the rule is applied

`canSee` in `packages/mcp-server/src/visibility.ts` is the rule, and `guardedQdrant` in the same
file applies it. All Qdrant requests of the server pass through it (`src/index.ts` `qdrantRequest`,
`src/stigmergy-tools.ts` `qdrantFetch`):

- a search, scroll, count or read by id returns only what the caller sees. The rule is sent as a
  filter, and checked again on the answer;
- a write or delete reaches only that, and a new record gets the caller as its owner;
- a hidden id is answered like one that does not exist;
- a request that the guard does not know is refused in team mode, so a new way to read is
  closed until somebody adds it.

Every tool also needs an entry in `TEAM_RULES` (`src/access-control.ts`); one without is refused.

| Path that returns or uses memory text | Where | How it is covered |
|---|---|---|
| `memory_recall`, `rag_search`, `pin_memory`, `memory_boost`, `memory_verify`, `memory_promote`, `memory_scratch` | `src/index.ts:5295`, `5453`, `5348`, `5523`, `7766`, `5861`, `5615` | guard; scratch keys are per person |
| `episode`, `learning`, `procedure`, `trajectory`, process tools | `src/index.ts:6049`, `6232`, `6488`, `6728`, `13496`, `13554` | guard |
| Provenance, impact, trace, contradiction check | `src/index.ts:9751`, `7702`, `7616`, `9657` | guard |
| Graph neighbours, traversal and paths | `src/index.ts:13216`, `13197`, `13234` | guard, for the links and for the memories at both ends |
| Trails (`stigmergy_*`) | `src/stigmergy-tools.ts:17` | guard |
| Merge, summary, consolidation, pruning | `src/index.ts:6925`, `5940`, `9857`, `9981`; `src/stored-text.ts:265` | guard; originals are only replaced when the same people see them all; a text made from private and shared memories is private to the caller |
| Counts of a collection | `src/visibility.ts` | what the person sees; with project prefixes in the policy (`alp*`) the records are read to count them |
| Supersede | `src/index.ts:9531`, `src/supersession.ts`, `src/memory-enhancements.ts:392` | guard; private and project memories cannot replace each other |
| Share and take back (`memory_share`) | `src/memory-share.ts` | reads as the system, changes only the owner's records; a teammate's record leaves it as a number, unless the caller sees it |
| Forget, cascading delete | `src/index.ts:7347`, `12151`; `src/erasure.ts` | guard; a hidden id is reported as not found, and no delete note is written about it |
| Cold tier in Postgres | `src/postgres-cold.ts:200`, `272`, `298`, `324`; `src/index.ts:1821`, `1842` | the same rule as SQL, and checked again on every row that is returned |
| Past sessions (`sessions_*`, `session_recalled`) | `src/index.ts:5313`–`5328`, `5499` | only over stdio. `sessions_*` read the session files on that server's disk; the summaries and transcripts in Postgres are refused, because the rows do not say whose they are. `session_recalled` answers from the server's own process |
| Tools with state in the server's process (identity, planning, simulation, diffs) | `TEAM_RULES`, `stdio` | only over stdio, with a person |
| Journal and rollback | `src/index.ts:9627`, `13005` | refused: they cover everybody's changes |
| Bridge: `/tools/call`, `/memory/move`, `/memory/derive`, `/memory/quarantine` | `src/index.ts:13069`, `12955`, `13039` | the person of the key; guard |
| Bridge: `/person`, `/person/read`, `/person/rights` | `src/person-routes.ts` | only for a key that belongs to a person; a closed list of reads, each through the guard; the quarantine and the notes of unfinished deletes are answered as missing |
| Bridge: `/governance/report`, collection counts | `src/index.ts:13084`, `413` | guard: only what the caller sees is counted |
| Bridge: `/workflow/groups`, `/workflow/read`, `/workflow/write`, `/workflow/system` | `src/workflow-routes.ts`, `src/workflow-groups.ts` | only with `BPM_WORKFLOW_KEY`; the guard shows one group at a time and stamps its owner. Moves, summaries and a short list of tools take the same key together with a group |
| Hook at every prompt | `integrations/claude-code/hooks/prompt-memory-recall.sh` | recall goes over the bridge; it reads Qdrant itself only when the server answers that team mode is off |
| Background work | `src/index.ts:14206` | the daily consolidation does not run in team mode. Upkeep that must see all records (`asSystem`) returns none; the places are pinned by a test |

`tests/visibility-coverage.test.ts` calls every registered tool and operation as a teammate, with and without
the private records in the store, and fails when an answer holds their text or differs.

## What it does not guarantee

- **`self-declared` is not proof.** Whoever can change the launch configuration can name another
  person. Use a key per person where people must not read each other's memories.
- **Whoever holds the store's own credentials reads everything**: the Qdrant key, Postgres, a
  backup, the maintenance commands. Memories are not encrypted per person.
- **The dashboard has one sign-in** and does not know who is looking. In team mode it shows and
  counts project memories only, and changes nothing. Nobody sees their own private memories
  there. It does the same when no setting reaches it but a record in the store has an owner; it
  asks the store at every request, and changes nothing when it cannot read it.
- **Whoever runs n8n can read private memories and act for a person**, with the key the workflows use
  ([above](#the-workflows-key)). This holds for the workflows as shipped here: import them again if n8n has an older
  version. A workflow of your own that reads the store directly does not know the rule.
- **Set `BPM_TEAM=on` even when the access policy names the people.** The dashboard and n8n do not
  read the policy. Without the setting they notice team mode only once a record has an owner,
  and the gateway takes no person's own key.
  The shipped `docker-compose.yml` passes `BPM_TEAM` and `BPM_PERSON` from `.env` to the server,
  the dashboard and n8n alike.
- **Metrics and logs are the server's.** `/metrics` and the security log count all calls.
- **Copies.** A delete does not reach what a teammate quoted in a private memory of their own.
  If a delete could not finish, the person who started it has to repeat it.
- **Hashes of a deleted text stay.** The journal and the audit entries in Postgres keep SHA-256
  hashes of memory texts, without a salt, also after a full delete. The text cannot be read from
  them, but whoever can read these tables can check whether a guessed text was the deleted one.
- **The session-end hook sends text to the model provider.** If you install it, it sends a digest
  of the session (your messages and the assistant's text) through `claude -p` when a session ends.
  Keys, tokens, passwords, e-mail addresses and similar patterns are masked first; everything else
  is sent as it is, also what private memories said if the session quotes them.
- **Reports and self-assessments** cover what the caller sees, not the whole store.
- With projects given as a prefix (`team-*`), a write by filter is refused; one that names ids works.
