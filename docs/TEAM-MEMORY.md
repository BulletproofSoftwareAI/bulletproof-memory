# Team memory: shared per project, hidden from teammates by default

Several people can use one memory store. A memory is then private to the person who stored it,
unless it was stored for the project. **Private means hidden from teammates, not encrypted: whoever
runs the memory server, and anyone with the store's keys or a backup, can read it.** With no person
configured, a server works as before.

If that is not enough, each person can keep their private memories on their own computer, with a team server that takes
shared ones only: [Private memory](PRIVATE-MEMORY.md).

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
write in the memory's own project, whatever project the server was started in.
A share that did not finish can be repeated. If a teammate deleted the memory in between, what is left of it stays
private to the owner, and the answer says so.

**Taking back** needs no grant: the owner can always do it. It makes private what the server made of the memory
for its owner, also a summary that is being stored at that moment:

| What | After `visibility: "private"` |
|---|---|
| Copies in other tiers, under other ids, in Postgres, or with an earlier text | private |
| The owner's summaries and other texts made from it | private as a whole, also what they took from other memories |
| What the n8n workflows made from it (trails, session recordings, patterns, proposed skills) | deleted, also when they had other sources. A later run makes one again only from records it still looks at (see "The workflows' key") |
| A preview in the owner's shared memory that replaced it | removed |
| Teammates' own copies and texts made from it | stay. The answer names those the owner sees; that there may be others it says only in general, without a number |
| What teammates read, or wrote down in their own words | stays, and is not found |
| A shared memory that it had replaced | stays retired, until `memory_supersede` with `undo` |

The workflows' statistics from the audit log (error patterns, activity per project, found agent names) stay: they hold names of actions
and callers and the start of error messages, not the memory. A full delete removes the workflows' results in the same way.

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

With the shipped `docker-compose.yml`, on the server, in the folder of bulletproof-memory:

1. For each person, with the projects they work on (`"*"` for all):

   ```bash
   bash init/team-person.sh add alex --projects website,docs
   ```

   You see `Added alex. The keys are in team/people/alex.txt`. The file holds two keys: one to sign in to the
   dashboard, one for the assistant. It says where each belongs. Hand it over on a safe channel, then delete it.
2. Name who the memories without an owner belong to, for example those from before team mode:
   `BPM_UNOWNED_OWNER=alex` in `.env`. Until then nobody sees them.
3. Apply it:

   ```bash
   docker compose up -d --force-recreate mcp-server dashboard n8n
   ```

Alex opens the dashboard, pastes the dashboard key and is signed in as `alex`. For new keys run
`bash init/team-person.sh new-key alex`, to take the access away `bash init/team-person.sh remove alex`,
each followed by step 3. **Until step 3 has run, nothing changes:** somebody who was removed can still sign in, a
replaced key still works, and a new key does not work yet. Do it at once when a key was lost. The script can run
twice at the same time: the second run waits for the first.

After `remove`, shared memories stay; private ones stay in the store, and no teammate sees them. Do not give
somebody else the name of a person who left: the memories belong to the name, so the new person would get them.

The operator can hand the memories of somebody who left to a teammate, on the server:

```bash
docker compose exec mcp-server node dist/memory-handover-cli.js --from alex --to sam
```

This counts and changes nothing. **A hand-over cannot be undone:** afterwards nothing tells which of sam's
memories were alex's. So make a [backup](ADMINISTRATOR.md#backups) of Qdrant and Postgres before the next step.

To hand over the shared memories, repeat the command with `--confirm` and the number it names. It is refused if
the number has changed, or if the receiver is not a `person` in the access policy. With `--include-private` it also
hands over the private memories and the past sessions, and sam can then read them. At the end it says how many
records it really handed over: that can be another number when memories were added or taken back meanwhile.

The command works with the store's own keys: no tool, route or page leads to it. It writes who handed over
how many records to the audit log, before the first change and at the end. The names are readable in the
audit log in Qdrant; the copy in Postgres holds only a digest of them. Older audit entries keep the old name,
and so does what a memory said before an edit; a delete by the new owner still finds and removes that.

The script writes `team/access-policy.json` and `team/keys.env` and names them in `.env`, with `BPM_TEAM=on`.
It gives the assistant's stdio session on the server the rights it had, because a policy file replaces
`BPM_ACCESS_DEFAULT`. That session is nobody in particular: it reads shared memories and writes none,
unless `BPM_PERSON` names its person. The rest of this section is for a set-up by hand.

One server that all use, each person with their own bridge key (`verified`): give every principal
in the [access policy](ADMINISTRATOR.md#per-principal-access) a `person`, a `key_env` and its
`projects`, and set `BPM_TEAM=on` as well, so that an unreadable policy file cannot turn team
mode off. In the env file of the Claude Code hooks, `GOVERNANCE_API_KEY` is then that person's own key: the hooks store and
search on this server. **Not so when the person's private memories are on their own computer:** there the key belongs in
`BPM_TEAM_SERVER_KEY`, and never where the hooks read theirs ([Private memory](PRIVATE-MEMORY.md)).
What a person stored with their own key is switched with that key: `memory_share` is one of the tools of `POST /tools/call`.

`"sign_in": true` in an entry says that its key is for a person signing in to a program such as the
dashboard. It needs `person` and `key_env`. Only such a key may confirm a memory as guidance, or release
or reject one in quarantine (the operator may decide there too), so an assistant cannot approve what it wrote: give it an
entry of its own.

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
- **Expiry, exact dedup and trail decay** go by date, use, or an identical text of the same owner and visibility. Exact dedup leaves memories with an expiry date alone.
- **The memory gateway** answers with the rights of the caller, who sends their own bridge key in `x-api-key`
  instead of `WEBHOOK_API_KEY`. Someone limited to certain projects cannot use its document search
  (`rag_search`, 403). The formatter needs the caller's own key too. With `BPM_SHARED_ONLY=on` every shipped workflow is switched off.
- **`memory-semantic-diff` stays off.** It would compare the texts of several people.

Where the access policy names the people, someone who is no longer in it gets no summaries, reports or moves; only expiry, exact dedup and trail
decay go on. The same holds for memories without an owner until `BPM_UNOWNED_OWNER` names one.
A group that fails does not stop the others: the run ends as failed, with a count, and the next run tries again.

### The workflows' key

The workflows need `BPM_WORKFLOW_KEY`, the same value for the memory server and n8n and for nothing else. It
opens a fixed list of calls: list the groups, read the records of one group, and store, move or report for that group.
While the server cannot use the access policy, the key opens nothing (403): the policy says who is in the team.
The server stamps the owner itself. What the audit log gets, always without a text:

| Call | Entry | Without the entry |
|---|---|---|
| List the groups | `workflow_groups`, before anything is read, without an owner | no list is given |
| Read a page of a group | `workflow_read`, before anything is read | nothing is shown |
| Call a tool | `workflow_tool`, **after the tool ran** | the answer is withheld; what the tool did stands |
| Numbers about the whole store | the report itself, without an owner | the call fails |
| Store, mark, move or derive | `workflow_write`, `workflow_move`, `workflow_derive`, after it was done | the change stands, and the answer says `audit_entry_missing` |

Entries about a person's group belong to that person; those about what a project shares name `_workflows` as the owner. A write that finds its result there already (`unchanged`) changes nothing and has no entry.

**A summary replaces its originals only while it is still the text of that request.** When a run stopped between storing the
summary and removing the originals, a repeat removes them only if it brings the same text. If the model words it
differently, or the owner has edited the summary, the call is refused and the summary and the originals both stay
until one of the originals changes or somebody deletes what is not needed.

**Results of a memory that is deleted or taken back go with it**, what was made last first. If a collection cannot be read, no result is
removed and the answer names the collection; repeat the call. A workflow that notices during its own write that a source went removes its record again, and
tries three times. If that fails, the call answers 502 with `left` (collection and id), and the entry `workflow_write` has the
result `left_behind` with the same ids: remove that record by hand. Results are made again only from records that a workflow still looks at:
the trail workflow, for example, takes the last two days and at most 100 records of a group in a run.

Without team mode the workflows' results are not looked for when a memory is deleted, so a one-person delete asks the same collections as
before. That also holds for results that were stored while team mode was on.

**Anyone who can edit an n8n workflow can use this key**, also without being an administrator there, and act in a person's name: read what every person in the policy stored
in private, group by group, and write, move or retire memories for them. n8n also has a key to the store itself. Give n8n
access only to people you would let run the memory server.

### No run history

n8n normally keeps the data of every run, and here that would be memory text. In team mode
nothing is kept, also of failed runs: the import writes this into every shipped workflow, and the settings
`EXECUTIONS_DATA_SAVE_…` say the same for workflows you add. So a failed run cannot be opened in n8n afterwards.
The workflows that work group by group leave an audit entry `WORKFLOW_RUN_FAILED` without text; for the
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
| `memory_recall`, `rag_search`, `pin_memory`, `memory_boost`, `memory_verify`, `memory_promote`, `memory_scratch` | `src/index.ts`, the tools of these names | guard; scratch keys are per person |
| `episode`, `learning`, `procedure`, `trajectory`, process tools | `src/index.ts`, the tools of these names (`process_query`, `process_lookup`) | guard |
| Provenance, impact, trace, contradiction check | `src/index.ts`: `memory_provenance`, `memory_impact`, `memory_trace`, `contradiction_check` | guard |
| Graph neighbours, traversal and paths | `src/index.ts`: `graph_neighbors`, `graph_traverse`, `graph_path` | guard, for the links and for the memories at both ends |
| Trails (`stigmergy_*`) | `src/stigmergy-tools.ts`: `qdrantFetch` | guard |
| Merge, summary, consolidation, pruning | `src/index.ts`: `memory_organize`, `memory_summarize`, `memory_consolidate`, `memory_prune`; `src/stored-text.ts`: `storeDerived` | guard; originals are only replaced when the same people see them all; a text made from private and shared memories is private to the caller |
| Counts of a collection | `src/visibility.ts` | what the person sees; with project prefixes in the policy (`alp*`) the records are read to count them |
| Supersede | `src/index.ts`: `memory_supersede`; `src/supersession.ts`; `src/memory-enhancements.ts`: `resolve` | guard; private and project memories cannot replace each other |
| Share and take back (`memory_share`) | `src/memory-share.ts` | over stdio and on the bridge. Reads as the system, changes only the owner's records; a teammate's record leaves it as a number, unless the caller sees it. Sharing needs the right to write in the memory's own project; taking back needs no such right |
| Forget, cascading delete | `src/index.ts`: `memory_forget`, `data_sovereignty`; `src/erasure.ts` | guard; a hidden id is reported as not found, and no delete note is written about it |
| Cold tier in Postgres | `src/postgres-cold.ts`: `searchColdPostgresOutcome`, `touchColdAccess`, `deleteColdRow`, `getColdRow`; `src/index.ts`: `updateEverywhere`, `deleteKeysEverywhere` | the same rule as SQL, and checked again on every row that is returned |
| Past sessions (`sessions_*`, `session_recalled`) | `src/index.ts`, the tools of these names | only over stdio. `sessions_*` read the session files on that server's disk, and in Postgres the rows whose owner is the person (`ownRowsSql`, checked again on every row); see "Past sessions" below. `session_recalled` answers from the server's own process |
| Tools with state in the server's process (identity, planning, simulation, diffs) | `TEAM_RULES`, `stdio` | only over stdio, with a person |
| Journal and rollback | `src/index.ts`: `memory_journal`, `/memory/rollback` in `governanceRequestHandler` | refused: they cover everybody's changes |
| Bridge: `/tools/call`, `/memory/move`, `/memory/derive`, `/memory/quarantine` | `src/index.ts`: `governanceRequestHandler`, `callBridgeTool`, `moveOrDerive` | the person of the key; guard |
| Bridge: `/person`, `/person/read`, `/person/rights` | `src/person-routes.ts` | only for a key that belongs to a person; a closed list of reads, each through the guard, and the person's own past sessions from Postgres; the quarantine, the notes of unfinished deletes and the wordings from before an edit are answered as missing |
| Bridge: `/memory/change` (edit, confirm, release, share, take back, forget) | `src/person-change.ts` | only for a key that belongs to a person; the memory is read through the guard first, and a hidden one is answered as missing. Then the rights in the memory's own project count, and the text must be the one the person had on screen. The audit entry of an edit has only fingerprints. The earlier wording is kept beside the log in `earlier_wordings`; both belong to the memory's owner and are private to them, also when a teammate made the edit. No route shows the wording, and whoever may delete the memory deletes it too |
| Bridge: `/governance/report`, collection counts | `src/index.ts`: `governanceRequestHandler`, `getCachedCollectionCount` | guard: only what the caller sees is counted |
| Bridge: `/workflow/groups`, `/workflow/read`, `/workflow/write`, `/workflow/system` | `src/workflow-routes.ts`, `src/workflow-groups.ts` | only with `BPM_WORKFLOW_KEY`; the guard shows one group at a time and stamps its owner. Moves, summaries and a short list of tools take the same key together with a group |
| Hook at every prompt | `integrations/claude-code/hooks/prompt-memory-recall.sh` | recall goes over the bridge; it reads Qdrant itself only when the server answers that team mode is off |
| Background work | `src/index.ts`, the jobs started with the server | the daily consolidation does not run in team mode. Upkeep that must see all records (`asSystem`) returns none; the places are pinned by a test |

`tests/visibility-coverage.test.ts` calls every registered tool and operation as a teammate, with and without
the private records in the store, and fails when an answer holds their text or differs.

## Past sessions

A past session belongs to one person and is never shared. In team mode a person finds their own
transcripts and summaries, and a row that names no owner is hidden until `BPM_UNOWNED_OWNER`
names somebody. That person then sees every row without an owner. The server never guesses one.

| Row | Written by | Where its owner stands |
|---|---|---|
| `memory.episodes` | the server, when `STAGE_13_DUAL_WRITE` is on | `owner` and `owner_assurance` in `payload`: those of the stored episode, or of the caller for a new one |
| `memory.session_transcripts` | your own capture program, through `mirrorSessionTranscript` or directly; the stage-13 migration, which copies the payload as it is | the same two fields in `payload` |
| `memory.session_concepts` (summaries) | your own summary program; bulletproof-memory ships none | the columns `owner` and `owner_assurance`, which `bulletproof-memory-init` adds |
| The summary that the session-end hook stores | `memory_store`, with the key in the hook's settings | it is a memory, not a row here: private to the person of that key. A server with `BPM_SHARED_ONLY=on` does not take it. A key without a person cannot store it: the hook's log then has `summary=bridge-failed`, and the server's audit log the reason |

A program that writes transcripts or summaries itself must fill in both fields: `owner` is the
person's id in the access policy, and `owner_assurance` is `verified` only if the program knows
the person by their own key, otherwise `self-declared`. A summary takes both from its transcript.
When the server writes a row without knowing a person, it says so in its log.

## The dashboard

A person signs in with the key whose entry in the access policy has `"sign_in": true` and `person`.
They see their own memories and the shared ones they may read, each with a label that says who sees
it, and their own past sessions. They can edit, confirm, delete, share and take back what their
grants and the rule above allow. The memory server decides that at every request.

**A move to another tier** follows the same rule. A copy that is there already and that more can see than the memory keeps
its text, and the memory stays where it is: the workflow's answer says `target_differs`, and the record of a consolidation
counts it in `not_moved`.

**An edit** of the text also changes the owner's copies in other tiers and in Postgres that had the same text and that the
person who edits sees. The answer lists them in `copies_changed`. These copies keep their text, and `copies_unchanged` and
the note name them:

- one with another text, one that belongs to somebody else, or one that did not answer;
- one that more can see than the memory: still shared after a take-back that did not finish, or shared with another project.
  `memory_share` with `visibility: "private"` makes them private, also when the memory itself is private already. A memory
  that is shared becomes private with them; share it again afterwards if teammates should see it;
- one stored without the owner's key while the memory was stored with it: sessions that only state the owner's name can
  read it too. `memory_share` does not change that; a delete of the memory removes the copy with it;
- one that a rollback retired: an undo brings back the text it had.

A pinned copy is changed and stays pinned: a pin keeps a memory from expiring, not from an edit. A private copy of the owner
that the person who edits does not see keeps its text too, and the answer does not mention it. Summaries and other
texts made from the memory stay as they are. In one-person use an edit changes the long-term memory only.

After every change the dashboard drops all answers it kept, for everybody. Changes by tools and workflows do not pass
through it: it keeps counts for up to a minute (names of projects for five), and reads memory texts at every request.

- Give the sign-in key to the person only, not to their assistant: whoever has it can confirm a
  memory as guidance in that person's name.
- **From another computer** a person needs an encrypted connection to sign in. Either put
  an HTTPS proxy in front and set `DASHBOARD_PUBLIC_URL=https://memory.example.org` in `.env`, or
  each person opens an SSH tunnel, `ssh -L 8092:127.0.0.1:8092 server`, and then
  `http://localhost:8092`. The field for the key stays off until the browser says that the page came over https
  or from `localhost`. That prevents a mistake, not an attack: somebody in the network can change a page that is not
  encrypted. So give people only the https address, and leave `BIND_ADDR` at `127.0.0.1`.
- Give the dashboard a host name of its own. A browser sends its cookies to every port of a host.
- A sign-in ends after 12 hours without use, after 7 days in any case, when the dashboard restarts,
  and when the key is removed from the policy and the server restarted. "Sign out everywhere" ends
  all sign-ins of that person.
- Signing out empties the other tabs of that browser. In other browsers, and when a sign-in ends by itself, an
  open page keeps showing what it showed until it is reloaded or closed; it gets nothing new. The same holds for the
  other tabs when somebody signs out by opening the address `/logout` instead of using the button.
- A wrong key is answered after a second, and locks nobody out for good. While a flood of sign-ins lasts, and for
  a short time after it, an honest one can be answered "Too many sign-ins at the moment": with a key when 1000 wait
  already, with the operator password when 20 wait. Who is signed in already is not affected.
- A proxy that speaks plain HTTP to the browser must pass on the Host header unchanged, otherwise the operator's
  password form is refused with 403 in team mode.
- The raw database tables are shown to nobody in team mode, because their rows do not say whose
  they are.
- With the trusted header on (docs/ADMINISTRATOR.md), the header in team mode only opens the sign-in
  page: each person still needs their own key.

## What it does not guarantee

- **`self-declared` is not proof.** Whoever can change the launch configuration can name another
  person. Use a key per person where people must not read each other's memories.
- **Whoever holds the store's own credentials reads everything**: the Qdrant key, Postgres, a
  backup, the maintenance commands. Memories are not encrypted per person. Private memories that the operator must not
  have belong on the person's own computer ([Private memory](PRIVATE-MEMORY.md)).
- **The dashboard password is the operator's and names nobody.** In team mode it shows and
  counts project memories only, and changes nothing. A person signs in with a key of their own
  instead ("The dashboard" above). While people are signed in, the dashboard holds their keys in
  its memory: whoever takes over that process can act as them.
- **Team mode without the setting.** The dashboard also applies the rule when no setting reaches it but a record in the store has an owner; it
  asks the store at every request, and changes nothing when it cannot read it. It asks every
  collection. One that is missing holds nothing. One that fails is asked a second time; if it
  fails again, edits and deletes are refused with 503 until it answers, also when one person uses
  the store, and the message names the collection. It asks Postgres too: at every request that shows or
  counts rows from there (past sessions, statistics, the table browser), and otherwise at most once a
  minute until it has seen an owner. Without an answer from Postgres no rows are shown. If the very first record with
  an owner is stored while a page is being answered, that one answer may still count it; its text
  is left out.
- **Whoever runs n8n can read private memories and act for a person**, with the key the workflows use
  ([above](#the-workflows-key)). This holds for the workflows as shipped here: import them again if n8n has an older
  version. A workflow of your own that reads the store directly does not know the rule.
- **Set `BPM_TEAM=on` even when the access policy names the people.** The dashboard and n8n do not
  read the policy. Without the setting they notice team mode only once a record has an owner,
  and the gateway takes no person's own key.
  The shipped `docker-compose.yml` passes `BPM_TEAM` and `BPM_PERSON` from `.env` to the server,
  the dashboard and n8n alike.
- **A promotion can tell that its source is retired or superseded.** Whoever promotes a shared text made from a private
  memory of a teammate can learn from the answer that this memory was retired or superseded, but not what it says.
- **Metrics and logs are the server's.** `/metrics` and the security log count all calls.
- **Copies.** A delete does not reach what a teammate quoted in a private memory of their own.
  Nor does it reach a quote in the wording that a memory of another person had before an edit: that wording is private to its
  owner, and stays in `earlier_wordings` until that memory is deleted.
  If a delete could not finish, the person who started it has to repeat it.
- **Hashes of a deleted text stay.** The journal, and the audit entries in Postgres from before 3.3.0, keep SHA-256
  hashes of memory texts, without a key, also after a full delete. The text cannot be read from
  them, but whoever can read these tables can check whether a guessed text was the deleted one.
- **Set `BPM_AUDIT_KEY`, and keep it.** `memory_share` compares the fingerprint in the entry of a delete, so that a private copy
  the delete did not reach is not shared again. Without the key it cannot, and refuses to share a memory whose id has such an
  entry. The answer says so: set the key and restart the server, or store the text as a new memory. After a change of the key it can miss one.
- **The session-end hook sends text to the model provider.** If you install it, it sends a digest
  of the session (your messages and the assistant's text) through `claude -p` when a session ends.
  Keys, tokens, passwords, e-mail addresses and similar patterns are masked first; everything else
  is sent as it is, also what private memories said if the session quotes them.
- **Reports and self-assessments** cover what the caller sees, not the whole store.
- With projects given as a prefix (`team-*`), a write by filter is refused; one that names ids works.
