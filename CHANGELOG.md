# Changelog

All notable changes to bulletproof-memory are documented here. The version source is
`packages/mcp-server/package.json`; the compose stack, workflows and dashboard are
released together under that version.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the
project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Upgrading

- **Sessions without the `all_projects` grant find less.** That is every session with `BPM_ACCESS_DEFAULT=agent`, the default, and every
  principal of a policy file without that grant. `sessions_search` and `sessions_list` refuse the `project` `/`, and any other `project`
  is exactly one working directory: folders below it have to be named themselves. The search of `memory_forget` finds only memories of the session's project
  and `global`. To keep the wider search for a session, give it the grant in a policy file, or use a session with
  `BPM_ACCESS_DEFAULT=admin`. Nothing stored is changed.
- **The trusted-header sign-in works as before** until you set the new `DASHBOARD_TRUSTED_HEADER_SECRET_FILE`. Let the front door send the
  secret first: once the dashboard asks for it, a front door that does not send it signs nobody in.

### Added

- **A command that deletes a memory by its id without showing it,** for a memory that contains one of the server's own
  credentials: every answer with such a credential is refused, so no tool and no page could delete it. `node dist/forget-by-id-cli.js --find` lists
  the ids, `<id>` shows where the memory is stored, `<id> --confirm` deletes it in every memory collection, the cold tier and the
  mirrored episodes. It exits with 0 only when nothing is left to do or to check. What it does not reach is in `docs/ADMINISTRATOR.md`, "Removing a memory that contains a credential".
- **An optional secret for the trusted-header sign-in.** `DASHBOARD_TRUSTED_HEADER_SECRET_FILE` names a file with a secret that the front
  door must send as `X-Dashboard-Proxy-Secret` beside the user header. Without it every process that reaches the dashboard from
  loopback is still trusted.

### Changed

- **A refusal for a missing grant names the setting that decides:** `BPM_ACCESS_DEFAULT`, also when it is set to `agent`, or the
  policy file in `BPM_ACCESS_POLICY`.
- **The repository's `docker-compose.yml` starts the 4.1.0 images** of the MCP server and the dashboard; in the 4.1.0 tag it
  starts the 4.0.0 ones. Coming from 4.0.0, read "Upgrading" of 4.1.0 first. To go back, put back the two image lines that `docker-compose.yml` has in the 4.1.0 tag: between the two versions
  the code of the MCP server, the database schema and the init scripts are the same, and the dashboard changed only its start, its user name and its
  headers, so 4.0.0 finds the stores in the form it knows. That comes from comparing the two versions; the way back was not tried.
  The other changes to the server and the dashboard need the images of the next release. The 4.1.0 dashboard ignores
  `DASHBOARD_TRUSTED_HEADER_SECRET_FILE` and logs nothing about it: it asks for no secret, also when one is set.
- `tests/feature-self-test.test.ts` writes into a real Qdrant. It now runs only with `SELF_TEST_LIVE=1`, and sends nothing without it.

### Fixed

- **`/` as `project` no longer stands in for all projects.** Without the `all_projects` grant, `sessions_search` and `sessions_list`
  could still read every project that way, and the search of `memory_forget` covered every project.
- `dist/audit-clean-cli.js` did nothing, with exit code 0, when it was started through a symbolic link.
- The texts of the past-session tools no longer say that most lookups need `include_all_projects: true`. A session is refused that by default.
  The tool contract is 1.6.0 (texts only, old calls are still accepted).

## 4.1.0 — 2027-01-01 The dashboard runs only its own scripts, and asks for a user name

### Upgrading

- **Breaking for a rare setup: the trusted-header sign-in together with uvicorn's proxy variables.** You are affected only if
  `DASHBOARD_TRUSTED_HEADER_FILE` is set and the dashboard's environment also has `UVICORN_FORWARDED_ALLOW_IPS`, or
  `UVICORN_PROXY_HEADERS` with a value that does not switch it off. The dashboard then does not start, and the message names the
  variable. Remove the variable before you update (`UVICORN_PROXY_HEADERS=false` may stay). The shipped compose files set neither.
- **The strict `Content-Security-Policy` now applies in every mode, not only in team mode.** Scripts that a proxy adds to the
  dashboard's pages, inline or from another address, stop running. Styles, images and fonts that it adds from another address, and
  requests from the pages to one, are blocked too. Turn that off in the proxy.
- **The `docker-compose.yml` in the repository still starts the 4.0.0 images** of the MCP server and the dashboard, also in the 4.1.0
  tag, until its digests move after the release. The changes to the dashboard come with the 4.1.0 image. The compose file
  attached to the release starts the 4.1.0 images ("Upgrades" in `docs/ADMINISTRATOR.md`).
- **Import the workflow files again after the update.** They changed only in the version they name. From a version before 4.0.0,
  "Upgrading" of 4.0.0 below holds too.
- The stores are not changed by the update.

### Deprecated

- **A dashboard without `DASHBOARD_USER`.** The user name is still `admin` then, and an install without the setting signs in as before. The
  dashboard logs one warning at the start: a later major version will require the setting. With a compose file from 4.0.0 or older the
  warning does not appear, because that file fills in the name itself. Choose a name and put it in `.env`. The example files no longer
  fill in `admin`, and the install guide asks for a name. An empty `DASHBOARD_USER` now counts as not set;
  without the compose file, nobody could sign in with an empty one before.

### Changed

- **The browser runs only the dashboard's own scripts, in every mode.** The `Content-Security-Policy` that team mode had is now on every
  answer. Scripts that a proxy adds, inline or from another address, no longer run; styles, images and fonts from another address,
  and requests to one, are blocked.
- **Breaking for a rare setup: with the trusted-header sign-in on, the dashboard also refuses to start when
  `UVICORN_FORWARDED_ALLOW_IPS` or `UVICORN_PROXY_HEADERS` is set** (`UVICORN_PROXY_HEADERS=false` is accepted), as it did for
  `FORWARDED_ALLOW_IPS`.
- **The repository's `docker-compose.yml` starts the 4.0.0 images** of the MCP server and the dashboard (#177); in the 4.0.0 tag it
  starts the 3.6.0 ones.

### Documentation

- The administrator guide says that `DASHBOARD_TRUSTED_HEADER` in the environment is refused whether the mode is on or off.
- `SECURITY.md` no longer lists limits that are gone: the trailing-slash redirect, the workflow import that reported success after a
  failure, and the missing test of the file owner. A new test calls every GET route of the dashboard and shows that none changes a store.

## 4.0.0 — 2027-01-01 The assistant's session reads and writes, and no more by default

### Upgrading

- **Decide what the assistant's session may do.** Look for `BPM_ACCESS_DEFAULT` in `.env`. If it is there with a value, the
  session's grants stay as they are. If it is missing or empty, and you have no access policy file, the session now holds `read` and `write` only. To keep every
  grant, put `BPM_ACCESS_DEFAULT=admin` in `.env` before `docker compose up -d`. A server that an MCP client starts itself takes the
  setting from the `env` of that client's configuration.
- **What is refused then.** The answer is `AccessDenied` and names the setting. The governance bridge, the workflows and the dashboard
  are not affected.
  - deleting: `memory_forget` (all but `search`) and `data_sovereignty` `cascading_delete`;
  - bulk edits: `memory_prune` `execute` and `memory_organize` `prune` with `dry_run: false`, `memory_organize` `cluster` with `merge`,
    `memory_consolidate` (all but `weight`), `hippocampal_consolidation` (all but `status`), `memory_scratch` `clear`, `stigmergy` `decay`
    and `stigmergy_decay`;
  - retiring or restoring a memory by its id, also in your own project: `memory_supersede` `link` and `undo`, `contradiction_check`
    `resolve`;
  - decisions on held memories: `memory_quarantine` `release` and `reject`;
  - verification: `memory_verify` and `memory_boost`. `memory_store` with `last_verified_date` and `memory_recall` with `verify_top`
    work, but set no stamp;
  - storing into the project `global`; a `memory_store` that `supersedes` a memory there is refused as if that memory did not exist.
    `pin_memory` and `memory_promote` need only `write`, also for a memory in `global`, as before;
  - all projects at once: `include_all_projects: true`, and `memory_organize` `cluster` without a `project`;
  - identity and other agents: `agent_identity`, `nhi_lifecycle`, `federation`, `agent_dev_env`, `a2a_protocol` `delegate`, and
    `agent_marketplace` (all but `search` and `list_installed`).
- **If you change to `admin` later:** a session started in `/` without `CLAUDE_PROJECT` then works in `global`. What it stored as an
  `agent` stays in the project `no-project`; a recall finds it with `project: "no-project"`.
- **Import the workflow files again after the update.** They changed only in the version they name. From a version before 3.4.2,
  "Before you update" of 3.4.2 below holds too.
- The stores are not changed by the update.

### Changed

- **Breaking: without an access policy file and without `BPM_ACCESS_DEFAULT`, a stdio session is an `agent`** (`read` and `write`), no
  longer an `admin` (#124). `BPM_ACCESS_DEFAULT=admin` is as before. The server logs one line at start when nobody has set it.
- **A session that nobody gave a project can still store.** Started in `/` without `CLAUDE_PROJECT`, a session that may not write into
  `global` stores in the project `no-project` and recalls that and `global`. With `admin` it stores in `global`, as before. The Claude
  Code launcher leaves the choice to the server. The recall hooks and the session pipeline cannot see the grants: in `/` the pipeline
  always files a session's summary in `no-project`, and the hooks search that and `global`. With `admin`, set `CLAUDE_PROJECT=global`
  to keep everything in `global`.
- **New installs say it.** `.env.example` sets `BPM_ACCESS_DEFAULT=agent`, and `install.sh` prints what the session may do. It leaves the
  setting of an existing `.env` alone. `init/team-person.sh` takes an empty setting for `agent`, as the server does.
- **New overview picture, briefing and slide deck.** They describe 3.6.0 (before: 3.1.0, the briefing 3.1.1). The video is still the one for 3.1.0.
- **The dashboard image installs pinned Python packages only.** The packages that its direct dependencies bring along are pinned too;
  before, each build took their newest versions. The build no longer downloads `pip`, `setuptools` and `wheel`, which left an
  unpinned `packaging` in the image.
- **Newer third-party packages.** MCP server: `@modelcontextprotocol/sdk` 1.32.3. Dashboard: `fastapi` 0.168.3 (#174), `uvicorn` 0.58.0, `pyyaml` 6.0.5 and `python-multipart` 0.0.37. Security benchmark (CI only): `pyyaml` 6.0.5. The complete dashboard tests ran in a fresh environment with these versions (#174). All were public for at least 14 days; Dependabot now waits that long again before it proposes a version (security updates are not delayed).

## 3.6.0 — 2026-12-30 A dark theme for the dashboard

### Before you update

- **Import the workflow files again after the update.** Seven of them changed in what they do; the others that name the
  version changed only in that. From a version before 3.4.2, "Before you update" of 3.4.2 below holds too.
- The stores are not changed by the update.

### Added

- **A dark theme for the dashboard.** It follows the system's light or dark setting, and the suite's own switch when the suite shows
  the dashboard. The charts change with it. The light theme looks as before, and print stays light.

### Fixed

- **Small faults in answers, pages and workflows.** `memory_scratch` `clear` leaves entries that `list` does not show. A recall no
  longer names the cold tier as searched when its rows had to be left out. Retired memories take no place in a search by
  jurisdiction, and its `filtered_out` counts only matches of another jurisdiction or of none, no longer those cut by the limit.
  `sessions_read` marks a turn that was cut (`cut`) and says when more turns follow (`more`); the page of past sessions
  offers "Next part" only then. The dashboard says so when only the most accessed memories could not be read, and Search shows who
  sees a result. Half of a character in a memory no longer ends the run of a workflow. The conflict resolver counts an empty answer
  of the model as unreadable, not as "no conflicts". Active pruning takes a confidence of 0 as 0, not as 1; one that is no number
  counts as none. The guides say that `MEMORY_SERVER_URL` has no slash at its end,
  and that taking a memory back gives no number of the teammates' copies that the owner cannot see.

## 3.5.1 — 2026-12-29 Moves, merges and deletes work with the memory as it is now

### Before you update

- **Import the workflow files again after the update**; that is where the changes of the daily dedup and the other workflows are.
  Back up first. From a version before 3.4.2, "Before you update" of 3.4.2 below holds too.
- The stores are not changed by the update.

### Fixed

- **Moves, merges and deletes work with the memory as it is now.** Restoring from the cold tier, handing over, consolidating and
  repeating a delete could use a record that had changed or been retired in the meantime. The daily exact dedup leaves a copy
  that has links, one whose id is also in another memory collection that n8n may read, and both copies when the one that would stay
  has no readable date (counted as `undated`). Two memories whose project, text and owner differ and only read the same when
  joined are no duplicates any more. A report that a copy stayed names both ids, and where it can, the dedup takes that copy off
  the list of those the other one replaced.
- **A delete leaves an id alone that another memory has now**, such as a scratch key that was used again: that memory, and whatever
  names the id. The answer lists these ids in `newer_left`, in the dashboard too. What was made from the old memory under such an id
  is not looked for and may remain. This is decided by the creation date before anything is removed. A delete that is a repeat, or
  that involves earlier ids of the memory or an id that another one has, does not start while a collection cannot be read for that;
  it can be repeated.
- **A delete that could not read a memory collection says so.** It said that the memory was removed. Confirm and Release in the
  dashboard change nothing while a copy cannot be read.
- **Some answers used memories that are held in quarantine, retired or deleted.** They are left out now. A summary, merge or
  extracted fact is not stored when one of its sources is gone or cannot be read again, and the answer says so. Another memory
  that has the id of a source by then is told apart by the creation date, so not when one of the two has none that can be read. When a
  source is found gone only after other facts were stored, `memory_consolidate` names those in `made_from_held_back`, and what was
  stored before the store stopped answering in `stored_with_errors`. A stored `causal_debug` analysis from before this version no
  longer shows memory texts, nor what the model wrote from them: it does not say which copy was read. `edges_created` counts the
  links written.
- **A hand-over to a teammate includes the records of the other tools**, such as self-assessments and causal analyses, and what
  a memory said before an edit, so its count can be higher. Delegation tokens are not handed over.
- **Workflows:** the verify sweep checks what has the id in the warm tier when its call arrives, the weekly benchmark reads the whole
  audit log, and the visual formatter escapes the text it is given and links only to http, https and mailto addresses.
- The dashboard says when a person's past sessions could not be read, and `init/seed-canary-fixtures.sh` takes the team settings from
  `.env`. It stops with a message when one of them holds a `$` or an escaped quote there, and a `#` between quotes begins no comment.

## 3.5.0 — 2026-12-29 Private memories on your own computer, one backup command

### Before you update

- **From 3.4.2, no workflow has to be imported again:** in the workflow files only the version number is new. From an older version,
  "Before you update" of 3.4.2 below holds too: back up, pin what is to stay, and import the workflows after the update.
- The stores are not changed by the update, and the new settings are off until you set them.
- `init/restore.sh` takes only backups made with `init/backup.sh`. An older backup has no `manifest`, and the script refuses it.

### Fixed

- **A federation sync no longer writes over another memory.** When a memory was deleted while a sync was running, an older, very similar
  memory could get its text and then be deleted with it, also when it was pinned. Similar memories now stay as they are, and
  `conflicts_resolved` in the answer is always 0. The update does not bring back what was lost; a backup from before may still have it.

- **The recall hooks of Claude Code read their input on Linux also when it comes through a socket.** Before, they found no
  memories there and did not say so. macOS was not affected.

### Private memories on your own computer

- **New set-up: private memories stay on each person's computer, and a team server keeps the shared ones only.** Everything is off
  until you set it; without the new settings nothing changes. [Private memory](docs/PRIVATE-MEMORY.md) says how to set it up, what
  the team server sees, and what this does not protect against.
- **Team server: `BPM_SHARED_ONLY=on`.** It takes a memory only when it is stored for a named project, and refuses anything else
  before the text goes to a model, a log or the store. That holds for every key and every caller. A shared memory cannot be made
  private again there, only deleted. The server does not start when Qdrant or Postgres holds something that is private, or that was
  written without this setting, so use a new installation and set it before the first install. It does not start either when only some
  of the Postgres settings are there. `install.sh` stops when the server's image does not know the setting, and does not register the
  recall hooks of Claude Code there, as they send the beginning of each prompt.
- **What such a server does not do.** All shipped n8n workflows are off there, so their regular tier transfer, summaries and sweep of
  expired memories are missing. A recall still deletes expired memories that it meets, and can move memories to another tier. Held memories are answered with a reason from a fixed list and without a note, and the operator's key cannot answer them.
- **Your own computer: `BPM_TEAM_SERVER_URL` and `BPM_TEAM_SERVER_KEY`.** With both there are three more tools. `team_search`
  searches this computer and the team server; the words of the search go there. `team_share` shows you the exact text and the
  project, and sends it only after your yes; an app that cannot show the question cannot share. `team_forget` deletes a shared
  memory. All three send nothing to a server that does not say that it takes shared memories only. They are not in `contracts/mcp-tools-v1.json`, which describes a default install.
- **The key sheet of `init/team-person.sh` says where the assistant key belongs**: not in the hooks' settings when the person has
  a memory server of their own. The hooks would send every session's summary to the team server.

### Backups

- **`bash init/backup.sh` backs up Qdrant and Postgres in one command**, and says whether the backup is complete. It ends
  when `QDRANT_URL` names another Qdrant than the one of the stack, or when Docker works on another machine. A file `manifest` in the
  backup holds the SHA-256 of each part. With `BPM_SHARED_ONLY` the backup leaves out what n8n keeps: import the workflows and enter
  the n8n credentials again after a restore on a new stack.
- **`bash init/restore.sh <folder>` restores both.** It changes nothing when the backup does not match its manifest or has none, or when
  a stack with `BPM_SHARED_ONLY` gets a backup made without it. It ends at the first error, and starts nothing that writes unless
  all of it was restored.

### Workflow import

- **`workflows/import-workflows.sh` no longer says "Done" when n8n did not say which workflows it has or which are active.** It
  ends with an error, and `install.sh` with it. What has to be off is read back from n8n.

### Not tested

- The question of `team_share` was tested with the MCP library's own client, not in Claude Code, Codex or another app.
- The restore was tested with Qdrant and Postgres and the memory server, without n8n's tables and the journal service.

### Known limits

- An `Elicitation` hook that you install can answer the question for you, and an assistant with a shell can send text without this program.
- An existing team store cannot be changed to `BPM_SHARED_ONLY`.
- Behind one address all team servers must run with `BPM_SHARED_ONLY`: the check and the request after it are two requests.

## 3.4.2 — 2026-12-27 Compaction keeps whole texts, and the TTL sweep deletes

### Before you update

- **Compaction up to 3.4.1 shortened memories.** It put the first 200 characters of each memory into a summary and deleted the originals.
  The update cannot bring these texts back. They may still be in a backup from before, or as a copy in another tier: `memories_warm`,
  `memories_cold` or the Postgres cold tier. Copies that pruning made in `memories_cold` go after 90 days. The summaries begin with `[COMPACTED:`.
- **The TTL sweep deletes for the first time.** Its first run after the import, at 03:00 UTC, deletes what is past its `expires_at` in
  `claude_memories`, `short_term_memory` and `working_memory`, also what has piled up since the installation. These are memories of the
  level `sensitive` (90 days) or `restricted` (1 hour), memories promoted to short-term (24 hours), scratch entries and preloaded copies.
  You need not have chosen the level yourself: without one, `memory_store` classifies the text and sets it.
- **Before you import the workflows, make a backup, and pin the memories that are to stay** (`pin_memory` with the id). Scratch entries
  cannot be pinned. The Memories page of the dashboard shows those in `claude_memories`, with a filter for the sensitivity. Do not look
  for them with a recall: it does not show an expired memory, and deletes it when it finds it. A memory whose level you lowered in the
  dashboard before this version still has its old date, so pin it too; the filter shows it under its new level.
- **Learnings, procedures, trajectories and episodes are not swept.** They cannot be pinned, and their tools go on returning them after
  the date. An `expires_at` on one of them deletes nothing, also when its text was classified `restricted`: delete it yourself if it has to go.
- **Then update, and import the workflows after it.** First follow "Upgrades" in `docs/ADMINISTRATOR.md` with `v=v3.4.2`: it gives you the
  new workflow files and the new images. Three workflows work differently: compaction, the TTL sweep and exact dedup. The update alone
  does not change what runs in n8n. For that, run in the same checkout:

  ```bash
  bash workflows/import-workflows.sh
  docker compose restart n8n
  ```

  The import switches on all imported workflows, also those you had turned off by hand: turn them off again in the n8n UI. In team
  mode, those that must stay off stay off, and the recall canary has to be switched on again (`init/seed-canary-fixtures.sh`).
- **Do not switch on the new TTL sweep with the old exact dedup.** The old one can keep the copy with an expiry date and delete the one
  without, and the sweep then deletes the last one. The import above replaces both.
- Until the import, the server refuses the old compaction whenever it would shorten a memory or take one with an expiry date.
  That run ends as failed and deletes nothing. Its message says that a memory was changed, pinned or removed meanwhile.

### Not tested

- A real Qdrant server and a real n8n: the tests for these fixes use stand-ins for both. They run the three workflows along their connections.

### Known limits

- Raising the sensitivity of a memory in the dashboard gives it no expiry date, and no earlier one.
- A summary from an earlier compaction can hold the text of memories that had an expiry date. It has none itself, so the sweep leaves it.
- Tier transfer can copy an expired memory from `memories_warm` back to `claude_memories`. It is there until the next sweep.
- `memory_organize` with `merge` puts memories with an expiry date into one without a date, and deletes them. Their text then stays past it.
- Lowering the sensitivity of a memory changes the level and the date in `claude_memories` only. Copies in the warm and hot tiers keep the
  old ones, and the consolidation cycle can bring the old level back with a warm copy (not an earlier date). A federation sync
  can do the same from a very similar memory with another level.
- When an automatic step raises the level of a memory without an expiry date, it stays without one, as when a person raises it. A `restricted`
  memory can then stay for good: delete it yourself if it has to go. A federation sync, which runs only when the tool is called, can also
  write the text of a `restricted` memory over a very similar one without an expiry date. The text then stays, though the original is deleted.
- When a copy without a date, or with a later one, is written over a memory with a date, the memory stays as long as the copy would have.
- Exact dedup no longer removes a duplicate that has an expiry date, also when both have one. In `claude_memories` it stays until that
  date; in the warm and hot tiers, which the sweep does not look at, it stays longer.
- When the TTL sweep cannot read a collection, the run ends there as failed. The collections after it wait for the next day.

### Fixed

- **Compaction never shortens a text.** It takes only memories of at most 200 characters and puts their whole text into the summary.
  The write screen masks secrets in a summary as in every memory, so one that an original still had in clear is masked there.
  Longer memories stay as they are, and a summary of an earlier compaction is not compacted again. Only memories that can be compacted
  count for the limits (more than 50 in a project, at least 6 of a type), and all of `claude_memories` is read, not the first 1,000. This
  holds in team mode too.
- **Compaction leaves memories with an expiry date alone.** The summary has no date, so their text would have stayed past it. The server
  refuses such a request too. A text with a broken character no longer stops the compaction of the others.
- **Exact dedup leaves memories with an expiry date alone.** Of two copies of a text it could keep the one with a date and delete the one
  without; past the date, none was left. It now compares only copies without a date, and deletes nothing when the copy that stays is given
  one during the run.
- **An automatic step no longer gives a memory that is there an expiry date, or an earlier one.** This holds when a copy is written over it by
  the consolidation cycle, a move between the tiers, a recall, a federation sync, or the release of a held memory. Of two dates the later one
  stays, and no date counts as later than any. Before, an old date could come along, and the next sweep would have deleted the memory.
- **Lowering the sensitivity of a memory in the dashboard changes its expiry date**, in team mode too. It gets the date that a new memory
  of that level gets: none for `internal` and `public`, 90 days from now for `sensitive`. Until now it kept the date of the higher level.
- **The server refuses a compaction that leaves out text.** `POST /memory/derive` with `compaction` answers `refused` with
  `reason: "text_left_out"` when the text does not hold the whole text of every memory it replaces. Nothing is stored or deleted.
- **The TTL sweep deletes expired memories.** The loop in the workflow was connected to the wrong output, so each run ended before it read
  anything. It now goes through its three collections, page by page. Memories that are pinned, held for review, retired, not settled or
  being deleted stay, and so does one that was edited, pinned or given another date since it was read. A run whose delete fails ends as failed.
  Copies in the warm, hot and cold tiers are not looked at.
- **Forgetting a promoted memory leaves a later entry that uses the same key.** A scratch entry written after the promotion, under
  the same key, was deleted along with the promoted memory. It now stays, with its text elsewhere. This holds for `memory_forget` and
  the dashboard. When one of the two dates is missing or cannot be read, the entry is still deleted, so that no copy is left behind.
- **Federation sync leaves out records that are not settled yet**, as it leaves out retired ones.

## 3.4.1 — 2026-12-26 Moves, held copies and team-mode fixes from a second scan

### Before you update

- **Import the workflows again after the server is updated** (`bash workflows/import-workflows.sh`). Four of them changed: the
  benchmark check, the compliance report, skill discovery and the daily tool trails.
- **Team mode: a script that releases or rejects held memories needs a person's sign-in key or the operator's.** Another key gets 403.
- **Team mode: a script that shares over `POST /memory/change` can get 409** when the memory has another text by then. Read it again first.
- Team mode: `GET /api/my-sessions` of the dashboard ignores search words now and lists the sessions. A search is a `POST` with
  `{"query": "…"}`, and like every `POST` of a signed-in person it needs the dashboard's `Origin` and the page's `x-bpm-page` header.
- The stores are not changed by the update.

### Not tested

- A real Qdrant server and a real n8n: the tests for these fixes use stand-ins for both.
- A delete that runs while a released copy still waits for its move: checked by reading the code only.

### Fixed

- **Team mode: a delete looks only at the earlier wordings of the memories it deletes.** It also went through those of
  other memories of teammates. The private earlier wording of a memory that stays is now left as it is, and the answer does not name it.
- **Team mode with a project prefix in the access policy: paging and search answer as if hidden records did not exist.** The start of the
  next page is always a record the person may see, and hidden records no longer shorten an ordered page or a search.
- **The weekly benchmark check reads the runs as the server stores them.** It looked for the numbers under other names and so never
  reported anything. It now covers all seven dimensions, knows for each whether more is better, and compares a run with the one
  before it of the same suite and agent. Reports use the server's names (`steps_to_completion`, `cost_per_task`).
  For one person it reads all stored runs, also more than 500, and reports the same two runs once.
- **Skill discovery and the daily tool trails read the trajectories as the server stores them.** Both looked for the tools under other
  names and so found nothing. They take the tools from the steps, and the trails take the task and the success from the record.
  A run reads only the first trajectories the store returns, 100 for the trails and 200 for skill discovery, which need not be the newest.
- **The monthly compliance report counts the whole audit log of the period.** It read the first 5000 entries only, whatever their
  date, so the score could be too low. When the log cannot be read to its end, the report says `partial` and gives no score.
- **The benchmark check, skill discovery and compliance report for one person: the version that is imported is the current one.** The
  files had an older copy there, which sent its requests in another way than all other workflows do. For these fixes, update the
  memory server and import the workflows again (`bash workflows/import-workflows.sh`).
- **Team mode: a move to another tier never gives a text to more people than its memory has.** An older copy there that more can see
  keeps its text, also when it is shared while the move runs. The memory stays where it is, and the answer or the record says so.
- **A merge or promotion that the write screen holds for review is reported as held.** `memory_organize` with `merge` answers
  `result: "held"` and keeps every original; `memory_promote` answers with an error, and the memory stays in its tier.
- **Team mode: release and reject on `POST /memory/quarantine` need the key a person signs in with, or the operator's.** The record names
  the person of the key as the actor. A script that decides there with another key of a person gets 403; `list` works as before.
- **The key of the workflows does nothing while the access policy cannot be used.** The answer is 403 and points to the log of the memory server.
- **`init/team-person.sh` reads `.env` as Compose does.** A comment after a value is no part of it, and a `BPM_ACCESS_DEFAULT` that is
  neither `admin`, `agent` nor empty stops the script before anything is changed.
- **Team mode: sharing and deleting concern the text that was on screen.** A share over `POST /memory/change` is refused with 409 when
  the memory has another text, also when that text came in while it was being shared. The dashboard's delete now sends the digest too.
- **The dashboard sends the words of a search in your own past sessions in the body of the request** (`POST /api/my-sessions`), so they
  are in no address and no access log. `GET /api/my-sessions` only lists the sessions.
- **Team mode: a delete by the id a memory had before finds its row in the Postgres cold tier too.**
- **A repeated rollback request also retires what is still live in the Postgres cold tier**, for example after Postgres did not answer the first time.
- **A memory whose copy the write screen holds for review stays where it is.** The consolidation cycle (hot to warm, warm to long-term),
  `tier_transfer` and `memory_prune` removed the original although its copy was only in quarantine. Now nothing counts as moved, and the
  answer says that the copy is held; the cycle counts it under `not_moved`. A copy that is already in the next tier under the same id
  stays as well, and while the copy waits for review, a repeated run with the same text adds no second quarantine entry.
  `POST /memory/move` answers `held` each time, not only the first.
- **After a held copy is released, the next run of the same move finishes it.** This holds for the cycle, `tier_transfer`, `memory_prune`
  and `memory_promote`: the original is removed, and the released copy only gets the expiry dates this run would set. Both stay, and
  no further copy is held, when the original would be held again and the copy is not the same any more, is hidden or is visible to more
  people. An original that was edited to a text the screen allows moves normally. One with `supersedes`, `previously` or
  `supersession_pending` stays beside its released copy, because a held copy does not keep these fields; nothing is lost.
- **The answer to a reject says when the original is still stored** (`still_stored`), and in which collection. That is so when the held
  copy has a new id. A reject still removes every copy with the rejected id, also an original that has the same one.
- **A summary that the write screen holds for review is reported as held.** `memory_summarize`, and `memory_organize` with `summarize`, answer
  `result: "held"` with a `held_id`; before, they named a `summary_id` that was not in long-term memory.
- **Daily tool trails and skill discovery for one person: a repeated run stores nothing twice.** A trajectory that has its trail and a pattern
  that was proposed before are skipped, and their records keep what changed in them since. In team mode this was so already.

## 3.4.0 — 2026-12-26 Tasks for other agents over the HTTP bridge

### Before you update

- **If you send tasks with `a2a_protocol`, restart every process that uses the store.** One of an earlier version can
  still replace the result of a completed task by a failure.
- The stores are not changed by the update, and no workflow has to be imported again: only the version number in the files is new.

### Not tested

- A slow agent, a `poll` while the task still runs, a wrong gateway key and a restart of the gateway, each against a real
  gateway: the tests for these use stand-ins. One run used a real gateway, its broker and a real Qdrant server: a task to a
  test agent and back, a later `poll`, and the refusals for an agent that is unknown or not enrolled.

### Added

- **Sending a task to another agent over the HTTP bridge, off by default.** With `BPM_A2A_OVER_HTTP=true` the bridge
  accepts `a2a_protocol` with the operations `delegate` and `poll`. The task goes only to the gateway in
  `A2A_GATEWAY_URL` and only to an agent in its registry; the caller needs the `admin` grant. In team mode it stays off.
  It also needs `A2A_GATEWAY_API_KEY`. The compose file of this repository passes none of these settings on: add them to
  `mcp-server` yourself. Whoever has a task id can fetch its result: over the bridge with the `admin` grant, in a terminal
  session with `write`. Without the setting the bridge refuses the tool as before; the fixes below apply either way.
  See `packages/mcp-server/docs/CONFIGURATION.md`.

### Fixed

- **`a2a_protocol`: a `poll` while `delegate` still waits.** It said that the task was never sent, and marked it as failed,
  although the job was running. The gateway's job id is now stored as soon as the gateway has accepted the task, and a
  poll follows the job, also after a restart of this server. A restart of the gateway still loses its running jobs, and a
  task sent by an earlier version may have no job id stored. When a poll and the waiting `delegate` finish at the same
  time, a completed result is never replaced by a failure.
- **`a2a_protocol`: a completed task no longer comes with an old failure text.** A `poll` that completed a task left the
  text of the time before in the record, and later polls returned it. Records stored that way are answered without it.
- The answer to a delete, and the documentation, now name `a2a_tasks` among what a delete does not cover.

## 3.3.1 — 2026-12-26 A delete and a merge at the same moment

### Before you update

- **Update the server and the dashboard together.** They follow the same rules for a delete, and one of an older version takes text out of merged memories by the older rules.
- The stores are not changed by the update, and no workflow has to be imported again: only the version number in the files is new.

### Not tested

- Real Qdrant and Postgres servers: the tests for this change use stores in memory.

### Fixed

- **A memory that is deleted while `memory_organize` merges it does not stay in the merged memory.** The limit named in 3.1.0 is gone: once a merged memory is stored, the merge only takes parts out of it, and a merge of a merged memory also names that one, so a delete of it finds its parts. This holds for deletes in the dashboard and in team mode too, where the rights stay as they are. Merged memories made by earlier versions are not changed: if one took in another merged memory, delete the ids it was made from (`source_ids`). `docs/MCP-TOOLS.md`, `memory_forget`, says what is left.
- **A new merge of a merged memory keeps the parts apart,** also when a text has separator lines of its own, however many. Where the parts cannot be told apart (a merge of an earlier version, or a merged memory that was edited before it was merged again), a delete takes the whole part. The answer then names the other memories whose text went with it and that you have no memory of (`other_text_removed`), also when the delete stopped halfway and is repeated. The sources of a deleted summary are such others. The originals of a deleted merged memory are not, their text is its own; only what a source of it was itself made from is named, when that source was a summary or a merged memory that had been edited. `sources_not_deleted` leaves out what `other_text_removed` names.
- **A delete with `collection` looks in every collection before it says that another memory is gone,** and before it takes out a part or a text because its memory is nowhere else. A collection that cannot be read does not count as empty: the delete is then incomplete and names the error, and a repeat finishes it. This also changes what a delete with `collection` removes: a merged text there that cannot be split into its parts now goes when the other memories it was made from still exist in any collection, as with a delete without `collection`. Wording that is only in the merged text, because it was edited, goes with it.
- **A delete says which parts it left** (`parts_left`): the part of a memory that still exists itself stays in a merged memory until that memory is deleted.
- **The answer of a merge says what the merged memory holds at the end.** A memory that was not removed, but whose text is in the merged memory, is in `still_in_merge`. When the merged memory itself was deleted meanwhile, the answer is not a success, has no `merged_id`, and names the originals that the merge had removed (`merge_gone`, `originals_deleted`).

## 3.3.0 — 2026-12-26 The audit log without memory text

### Before you update

- **Update the MCP server and the dashboard together,** and give both the same `BPM_AUDIT_KEY` (`bash init/ensure-secrets.sh` makes one). Nothing is migrated: older entries stay as they are until you run `audit:clean`.
- **Import the workflows again:** `bash workflows/import-workflows.sh`. Thirteen changed what they write to the audit log: memory-organize-clusters, formal-verify, semantic-diff, red-team-scan, self-assessment-report, compliance-dashboard and contradiction-check no longer write the answer of a tool; daily-conflict-resolver, active-pruning, memory-verify-sweep, permission-review, compliance-report and benchmark-regression never wrote memory text, and now mark their entries so that `audit:clean` leaves them readable. In 8 others only the version they report changed. The update of the server does not change workflows that are already imported.
- **Going back to 3.2.0** needs no change to the data. 3.2.0 writes memory text into new audit entries again, does not look for the wordings in `earlier_wordings` when it deletes, and never removes them. "Going back to 3.2.0" in `docs/ADMINISTRATOR.md` has the details. Going back to 3.1.x still shows private memories (see 3.2.0 below).
- **`docker-compose.yml` in this version still names the images of an earlier release.** The compose files follow after the release, when the 3.3.0 images are published.

### Changed

- **The audit log holds fingerprints instead of memory text.** An entry of the server, the dashboard or a scheduled workflow says what was done, when, to which memory and by whom. Where it had a text, a preview or a query, it now has a keyed fingerprint (`hmac-sha256:...`), or in the workflows nothing. The entry of a delete or of a quarantine decision has the keyed fingerprint of the content in `content_sha256`, no longer a plain SHA-256, and so has every place where a delete takes a text out of an earlier entry or recall record. The reason that a person types for a rollback, for the rejection of a quarantined memory, or for revoking, escalating, de-escalating, reactivating or ending an agent identity stays readable, and so do the names of those who acted and the server's own reasons for a refusal. The reason of a boost and the notes of a verification stay readable on the memory; the log has their fingerprint, because they can quote a memory. The recall record in Postgres keeps a fingerprint of the query, and the vector of an entry is made from the name of the action only.
- **New setting `BPM_AUDIT_KEY`,** the key of these fingerprints, the same for the server and the dashboard. `init/ensure-secrets.sh` makes one, also for an existing install. The stack starts without it; then fingerprints match only within one run of a process.
- **The audit window of a memory in the dashboard** says that the content was changed, and no longer shows the words. Entries of earlier versions are shown as before.
- **What a memory said before an edit is kept in the new internal collection `earlier_wordings`,** no longer in the audit log. Only a delete reads it: it takes quotes of that wording out of other records, and then removes it. When a memory goes away in another way, the server removes its earlier wordings within the hour. No tool, page or workflow shows the collection. It is made when it is first needed.
- **In team mode an earlier wording belongs to the owner of the memory and is private to them,** also when the memory is shared and a teammate edited it. No route shows it. Whoever may delete the memory removes it with the delete, also after a hand-over or when team mode was switched off. `audit:clean` cleans everybody's entries and keeps their wordings for the same owner.
- **The entries of a team's own actions have no memory text and no plain digest either:** share and take back, confirm, release, edit, hand-over, federation sync, and the calls of the workflows. Who did it, the owner, the project and the direction of a share stay readable.
- **A link that `memory_store` makes by itself no longer has a digest of the other memory** (`evidence`). Links from earlier versions keep theirs; `docs/ADMINISTRATOR.md` names what the cleaning does not reach.
- **A delete says when it could not look for an earlier wording** (`earlier_wording_not_checked`): one that was not kept, or that could not be read.
- **The security event of a decision of the write screen** has the keyed fingerprint of the content in `content_sha256` too. Older events keep their plain SHA-256.

### Added

- **A command that cleans the entries of earlier versions once** (`audit:clean`). It only counts unless you ask for more, writes a backup before it changes anything, and never runs by itself. It also puts the key over the plain SHA-256 digests that earlier versions left; append-only tables stay as they are. See "Cleaning old audit entries" in `docs/ADMINISTRATOR.md`.

## 3.2.0 — 2026-12-25 Team memory

### Before you update

- **One-person use needs no new setting.** Team mode stays off until you name a person or set `BPM_TEAM=on`.
- **Do not go back to 3.1.x once private memories are stored.** An earlier version does not know the owner of a memory: it shows everybody's private memories to everyone who uses the store. Before going back, remove the private memories or make sure that only one person can reach the store.
- **Import the workflows again:** `bash workflows/import-workflows.sh`. 31 of the 33 files changed; only `memory-drm-canary-weekly-mon-3am.json` and `memory-stigmergy-decay-daily-4am.json` are as in 3.1.2. The update of the server does not change workflows that are already imported, and an older version of them does not know who may see what.
- **Before team mode:** update every server, hook, the dashboard and n8n on the store and set all of them to team mode; run `bulletproof-memory-init` once (it adds the columns of `011_session_owner.sql` and the index on `owner`); set `BPM_UNOWNED_OWNER` to the owner of the memories stored so far. `docs/TEAM-MEMORY.md` has the steps.
- **`docker-compose.yml` in this version still names the 3.1.2 images.** The compose files follow after the release, when the 3.2.0 images are published.
- **Private means hidden from teammates, not encrypted.** The operator, whoever holds the store's keys, and whoever has a backup can read it.

### Not tested

- The real n8n program with these workflows. 12 of the 33 were run against real stores outside n8n; the other 21 only in the offline tests.
- Real embedding and language models, Memgraph, large stores.
- Signing in over TLS or behind a trusted header, and the hand-over command (`memory-handover-cli`), on a running system.
- The last fixes of this version (the kept dashboard answers, the copies after an edit, the repeated share) on running stores; they came after that test and ran in the automated tests.
- Container images built from this version. The new conditions for owner and visibility in the cold-tier expiry, and the change of a Postgres row by an edit, ran only against a stand-in for Postgres.
- The migration tests (`tests/memory-migration`) as a whole: they need databases of their own, and CI runs only a part of them.

### Known limits

- A delete while others work on the same memory can answer "incomplete" (HTTP 500). Repeat it: that finishes it.
- An edit in one-person use changes the long-term memory only; copies in other tiers keep the earlier text, as before.
- An edit does not change summaries and other texts that were made from the memory.
- A memory that a rollback retired can still be edited by its id, as in 3.1.2. An undo then brings back the edited text.
- When the owner takes a shared memory back while a federation sync runs, between the sync listing it and writing it, a very similar shared memory of the same owner can still get its text, which was already shared. Repeat the take-back after the sync: that makes this other memory private too.

### Added

- **Team memory: shared per project, hidden from teammates by default.** Several people can use one store. In team mode a memory is private to the person who stored it, and `memory_store` with `visibility: "project"` shares it with everyone who may read its project. Private means hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's keys or a backup, can read it. The person comes from `person` in the access policy (`verified` when they use their own bridge key) or from `BPM_PERSON` (`self-declared`). Without these settings nothing is migrated and nothing changes but one thing: a record that has an `owner` field and is not shared, also one that an outside tool wrote, is left out of the answers. `docs/TEAM-MEMORY.md` has the rule, the set-up and what it does not guarantee.
  - The rule is applied in one place to every request to Qdrant, and to every read of the Postgres cold tier. A memory that a person may not see is answered like one that does not exist, also by forget, supersede, boost and verify.
  - New tool `memory_share` (81 tools): the owner switches a stored memory between private and shared. Private means hidden from teammates, not encrypted: whoever runs the memory server, and anyone with the store's keys or a backup, can read it. Taking back also covers its copies in every tier and the owner's texts made from it, and the answer says what teammates still have. For everybody else the memory is not found. Without team mode it changes nothing and says so.
  - A merge, a consolidation or a supersede never replaces a private memory by a shared one, or the other way round.
  - Without team mode `memory_store` refuses a call with `visibility` and stores nothing, so a misspelt setting name does not go unnoticed.
  - Memories without an owner are shown to nobody in team mode until `BPM_UNOWNED_OWNER` names their owner.
  - A caller without a person sees project memories only and cannot write. `memory_journal` and `POST /memory/rollback` are refused in team mode; past sessions and tools that keep their state in the server's process work over stdio only. `sessions_search`, `sessions_list` and `sessions_read` then read the server's own session files and, in Postgres, the person's own transcripts and summaries. A row without an owner stays hidden until `BPM_UNOWNED_OWNER` names one. `db/init/011_session_owner.sql` adds the nullable columns `owner` and `owner_assurance` to `memory.session_concepts`; run `bulletproof-memory-init` before team mode reads summaries. A program of yours that writes transcripts or summaries has to name the owner (docs/TEAM-MEMORY.md, "Past sessions").
  - New bridge routes for a program that acts for one signed-in person: `GET /person`, `POST /person/read`, `POST /person/rights` and `POST /memory/change` (edit, confirm, release, share, take back, forget). They need a key that belongs to a person. `POST /person/read` also lists, searches and reads the person's own past sessions in Postgres. `"sign_in": true` in an access-policy entry marks the key a person signs in with. A shared memory keeps its project: its owner takes it back first to change that.
  - The operator commands read the store directly and do not apply the rule. Every server and hook on a shared store must be set to team mode.
  - In the dashboard, each person signs in with a key of their own (`"sign_in": true` in the access policy). They see their private memories, the shared ones and their own past sessions, and can edit, confirm, delete, share and take back. Outside localhost this needs `DASHBOARD_PUBLIC_URL` with an `https://` address. The dashboard password shows and counts project memories only in team mode and refuses every change, because it does not say who is looking. In team mode the browser runs only the scripts of the dashboard itself (Content-Security-Policy). A route without an entry in `app/team.py` is refused. It does the same when no setting reaches it but the store has a record with an owner; for this it asks the store at every request, and it changes nothing when the store cannot be read.
  - 32 of the 33 workflows work in team mode, one group of the same owner, project and visibility at a time; five of them only count. `memory-semantic-diff` stays off. They use new bridge calls (`/workflow/groups`, `/workflow/read`, `/workflow/write`, `/workflow/system`) with a key of their own, `BPM_WORKFLOW_KEY`. Anyone who can edit an n8n workflow can use this key and act in a person's name. What a workflow made from a memory is deleted when its owner takes the memory back or deletes it. Reads and changes are in the audit log; a tool call is logged after it ran, and its answer is withheld without the entry. A summary replaces its originals only while it is still the text the workflow sent.
  - The memory gateway takes the caller's own bridge key in team mode and answers with that person's rights. The formatter takes it too. The seven workflows with a web address need `WEBHOOK_API_KEY`.
  - n8n keeps no runs in team mode, also no failed ones: `workflows/import-workflows.sh` writes this into every workflow, and `init/ensure-secrets.sh` sets the default. `docker-compose.yml` has the new settings `EXECUTIONS_DATA_SAVE_ON_SUCCESS`, `EXECUTIONS_DATA_SAVE_ON_ERROR`, `EXECUTIONS_DATA_SAVE_MANUAL_EXECUTIONS`, `EXECUTIONS_DATA_PRUNE_HARD_DELETE_INTERVAL` and `N8N_RUNNERS_TASK_TIMEOUT`, with n8n's own values as defaults. n8n still holds a finished gateway call, with its text and the caller's key, until its next clean-up: in team mode every minute instead of every 15.
  - The exact dedup treats only copies of the same owner and visibility as duplicates, and reads both again before it deletes one. Without team mode the results of the workflows are unchanged; most of them first ask the store whether a record has an owner. Import the workflows again to get all this.
  - `workflows/import-workflows.sh` switches on only the workflows it imported. Before, it switched on every workflow in that n8n, also your own that were off.
  - `POST /tools/call` accepts `rag_search`, also in one-person use, for every key whose access policy allows the tool. The memory gateway needs it.
  - `docker-compose.yml` passes `BPM_TEAM` and `BPM_PERSON` to the dashboard and n8n as well.
  - New settings `BPM_ACCESS_POLICY_FILE` and `BPM_PEOPLE_KEYS_FILE`: `docker-compose.yml` mounts the access policy read-only into `mcp-server` and gives it, and no other service, the keys of the people the policy names. Empty = no policy, as before.
  - The set-up creates a payload index on `owner` in every Qdrant collection. On an existing store, run `bash init/run-init.sh` again (or `bulletproof-memory-init`); until then the latter's `--check` names the missing indexes. Nothing else depends on it. A collection that the memory server makes itself on first use gets the index when it is made, and the ones it looks for when it starts get a missing one then.

### Fixed

- **After a change no page of the dashboard shows the earlier text to anybody.** An edit, a delete, a share or a take-back drops every kept answer, not only those of the person who made it. In team mode the dashboard keeps no memory text at all, because it does not see the changes that tools and workflows make.
- **An edit in team mode also reaches the copies that the person who edits may see.** The owner's copies in other tiers and in Postgres that had the same text get the new one, pinned ones too. The answer lists them, and names a copy that keeps its text. A copy that more can see than the memory (still shared after a take-back that did not finish, or shared with another project) never gets the new text, and a retired copy keeps the one an undo brings back. A private copy that is hidden from the person who edits keeps the earlier text and is not mentioned; it stays hidden from teammates.
- **A copy that is shared, or gets another project, owner or key status (`owner_assurance`), while a memory moves between tiers does not get the memory's newer text.** That copy is left as it is.
- **A repeated share does not show again what a teammate deleted** after a share that did not finish. What is left of it stays private to the owner.
- **The retirement by a rollback (3.1.2) and the rule for owners hold together** in the workflows, the federation sync and the expiry in the cold tier.
- **The dashboard no longer keeps a page's numbers for somebody else.** Statistics, the project graph and the collection counts were kept for one to five minutes. When the first record with an owner arrived in that time, they still showed what one person had seen. And when the store could not say who uses it, an answer with zeros was kept.
- **One command adds a person to a shared store.** `bash init/team-person.sh add alex --projects website` writes the access policy entries and the keys, names them in `.env` and turns team mode on; `new-key` and `remove` do the rest. No key is printed. Two runs at once wait for each other.
- **The operator can hand over the memories of somebody who left.** `memory-handover-cli` on the server counts first, changes only with `--confirm` and that count, takes private memories and past sessions only with `--include-private`, refuses a receiver who is not in the access policy, and writes to the audit log before and after, with the number of records it really handed over.
- **The operator's password check on the dashboard no longer holds up other requests.** One password is checked at a time, beside them. A sign-in form on another origin's page is refused. At most 20 passwords wait to be checked; one more is answered "Too many sign-ins at the moment", so a flood of wrong ones no longer keeps the right one waiting after it has ended. While it lasts, the right one can get that answer too. A password over 1024 characters is refused unchecked: if yours is longer, set a shorter one before the update. All of this applies to one-person use as well.
- **The dashboard also notices team mode by an owner that only Postgres has.** Before, it asked Qdrant alone, and without `BPM_TEAM` it could show past sessions whose rows name an owner. When Postgres does not answer the question, its rows are not shown.
- **A short error of one collection no longer stops an edit or a delete on the dashboard.** Before a change the dashboard asks every collection whether a record has an owner. A question that fails is now asked once more, and a refusal names the collection that did not answer.
- **A federation sync merges two similar memories only when the same people see both, and in team mode only when both belong to the same person.** Before, the newer text was written over the older record in any case, also over one that is shared.
- **No summary, merge or consolidated text is kept from a retired memory.** This applies to one-person use as well, and is new there in one case: when only an older copy of the memory in another tier is retired, `memory_summarize`, `memory_organize`, `memory_consolidate` and the consolidation cycle now leave the memory out. When no source is left, the answer says "every source is retired or being deleted".
- **The memory journal no longer records a private memory in the Postgres cold tier as gone.** Its service has no team settings and did not see such rows, so its sweep also raised no alert about them. It now reads every row, whoever runs it; `docker-compose.yml` needs no new setting for it.
- **`graph_store` answers the same whether or not a teammate has made the same link.** In team mode the id of a link is per person; ids in one-person use stay as they are.
- **The prompt hook reads Qdrant itself only when the server says that team mode is off.** Before, it did not notice team mode that comes from the access policy alone. `GET /governance/health` has the new field `team` for this. With an older server the hook shows no pointers to past episodes and trajectories.
- **The optional `remember` step at session end does not run in team mode unless the person is named** (`BPM_PERSON` in the hook's environment or in the `env` of the server's entry). The log then says `remember=person-unknown`. The memory server that the step starts is asked for the mode, so in one-person use the step runs as before, also with an older server or while the bridge does not answer. `mcp-stdio.sh` passes `BPM_PERSON` on to the server in the container.

## 3.1.2 — 2026-12-25 Rolled-back memories stay until the undo

### Fixed

- **Import three workflows again with this update:** `memory-ttl-sweep-daily-0300-utc.json`, `memory-tier-transfer-daily-330am.json` and `memory-contradiction-check-daily-100am.json`. The update of the server does not change workflows that are already imported. Seven other workflow files change only in the version number.
- **A memory retired by a rollback is no longer deleted by a scheduled job or a prune.** The TTL sweep, the cold-tier expiry in the tier transfer, the prune step of the consolidation cycle and `memory_organize` with `operation: "prune"` removed it when it was old enough, and the undo then had nothing to restore. They now leave it alone until the undo, also when it is retired between the read and the delete. `memory_prune` and `tier_transfer` refuse it.
- **Recall leaves an expired memory alone when a rollback retired it.** `memory_recall` removes expired memories that it finds. It now checks right before the removal, in every tier, that the memory is still expired, not pinned and not retired. In the Postgres cold tier this needs PostgreSQL 16 or later, the version that the compose stack ships; on an older version recall logs an error and leaves expired cold memories stored, but does not return them.
- **A federation sync leaves retired memories alone.** It could copy one, or write the text of a similar memory over it.
- **The text of a retired memory stays out of more places:** the contradiction check (the workflow and `contradiction_check`), clusters in `memory_organize`, the preload of a session, and the search by jurisdiction.
- **An explicit delete still removes a retired memory:** `memory_forget` and Delete in the dashboard work as before.

### Known limits

- A digital twin snapshot still includes retired memories. It is held in the server process and not stored.

## 3.1.1 — 2026-12-24 Retire and delete cover every copy

### Added

- **A test for a rollback that lands while a memory is being moved** (`tests/rollback-movers.test.ts`).
  Every job that moves or copies a memory runs with a retire, and then with an undo, before each of its
  requests. The rollback is kept in all of them.

### Fixed

- **A full delete also removes the memory's row in the Postgres cold tier** (`memory.memories_cold`), and so does Delete in the dashboard. Before, the row stayed and `memory_recall` could show it again. When Postgres is configured and does not answer, the delete is now reported as incomplete, and the answer no longer says that the memory is removed; repeat it. Until then recall leaves the row out.
- **Retiring a memory covers all its copies.** A rollback, a supersede and a resolved contradiction now also reach copies in working memory and copies under another id, and a rollback accepts an id that the memory had before it was moved. The answer to a retire lists the ids of these copies (`copies_included`), the answer to a supersede has their number in `copies_updated`, and undo restores the same set. When a collection has more than 50,000 records that name another memory, a retire is refused, and a supersede answers with an error after hiding the memory but not its copies.
- **Copies that an earlier version already brought back stay visible after the update.** To find them, send `POST /memory/rollback` with `operation: "retire"`, `dry_run: true` and, as `predicate.ids`, the ids of memories that are retired or superseded (`operation: "list"` and `"get"` give the ids of earlier rollbacks). The answer lists the copies that are still visible and changes nothing; the same request without `dry_run` hides them. Name only ids that are retired or superseded: a memory that is still valid would be retired as well.
- **A retired memory stays out of more answers:** `memory_scratch`, `memory_promote`, `memory_summarize`, and the past-session tools, which show `[RETIRED MEMORY]` where a session quotes it. `memory_promote` also refuses a copy of a superseded memory. In past sessions, the whole text of a retired memory or a long part of it is replaced, in whole words only, and not where a point, comma or colon joins it to another digit ("port 80" in "port 80,443" stays). A short fragment can stay visible, and so can a text that is split over several messages; a text that a valid memory also has stays, and so does the text of a memory that was only superseded. `sessions_search` and `sessions_read` get slower with very many memories: with 10,000 retired and 10,000 valid ones, an answer can take some tenths of a second longer, and with a very large cold tier the first answers can take several seconds. If the server cannot read all retired memories, `sessions_search` and `sessions_read` use the last list it read and say so in `note`; they answer with an error if it has read none since it started.
- **A Postgres that accepts connections but does not answer no longer blocks the server.** The statements for the cold tier end after 6 seconds, those for the audit mirror and the recall trace after 1 second, and then count as failed; Delete in the dashboard waits 6 seconds for the cold tier. A retire, a supersede, an undo or a delete that could not finish says so and says how to finish it. `memory_store` with `supersedes` answers with the id of the stored memory and `supersession_incomplete` when only the supersede is unfinished.

### Removed

- **The npm publishing workflow.** The server is published on GitHub only, as signed images and as
  source. No version was ever on npm. `packages/mcp-server/package.json` is marked `private`, so
  `npm publish` refuses it.

## 3.1.0 — 2026-12-23 What a delete covers, access per principal, and a guard policy

### Known limits

- **A merge and a delete of the same memories at the same moment.** When `memory_organize` with `action: "merge"` runs while a delete of memories in that merge is running, the text of a deleted memory can stay in the merged memory, although the answer to the delete says that it is done. Delete the same ids again when the merge has finished: that takes the text out. If the deleted memory was itself a merged one, the new merged memory does not name it: delete the ids it was made from instead (`source_ids` of the new merged memory lists them). The Memories page does not list a deleted memory any more, so use `memory_forget` or `DELETE /api/memories/{id}` for that. Do not merge and delete the same memories at the same time. This is not repaired yet.
- **Workflow files from before 3.1.0 keep writing to the store directly**, also after the update of the server and the dashboard. A text that such a workflow has read can come back after its memory was deleted. Import the workflow files of this version with the update.

### Changed

- **Moving and copying memories needs Qdrant 1.16 or later.** The compose file ships 1.20.0. With an older version, or while the version cannot be read, a memory is not moved or copied under its own id and stays where it is; `moves` in `GET /governance/health` and the log say what to do.
- **No move or copy is started while a delete is running.** A tool answers that it is to be tried again, preload and federation leave the memory out, a scheduled job takes the memory at its next run (`not_moved` and `not_moved_reason` in the record of a consolidation cycle), and a recall answers as usual.
- **The answer to a delete says more.** With `collection` it names what was searched (`searched_only`) and how to delete everywhere. `sources_not_deleted` names the memories a deleted summary or merge was made from. `merged_to_check` names a merged memory in which the part of the deleted one cannot be told apart; the delete is then incomplete, nothing is removed from the merged memory, and the message says what to do. A delete that was broken off early and can no longer find the text says so once, and is closed. For an id that is not found, it says that notes may still quote the memory if it was deleted before with `collection` or with a memory it was merged into.
- **New summaries and merges record where each part ends** (`section_sha256`). In an older one, the place of a part says whose it is.
- **A delete looks at the notes kept with every memory, and changes one only for a clear quote:** the id, 40 characters in whole words, or the whole of a text of 20 to 39 characters. A `conflict_reason` about the deleted memory goes by the rule for audit entries, as before. A note that may be a quote stays, and the answer names memory and field (`may_quote`, `may_quote_count`). A match of fewer than 20 characters is not named. With `collection`, only a `conflict_reason` about the deleted memory changes. If that delete removes the last copy, it names the notes that quote the memory, because no later delete can find them: to remove a memory everywhere, delete it without `collection` from the start.
- **What counts as the text of a deleted memory goes by the field, not by what a value looks like.** Every string in a memory counts, except under the metadata keys that were never compared (`project`, `type`, `status`, ids, dates and the like, whoever filled them; `packages/mcp-server/docs/MCP-TOOLS.md` has the list). Beyond those, left out are only: fields that nobody but the server and the dashboard fill (the result of the write screen, who confirmed it in the dashboard, how it left quarantine); an id in a link field and a time in a time field; a whole value that the program itself writes into that field (its tags for derived memories, the workflows' reasons, `Matched pruning criteria`, `N recalls in Mh`, `Consolidated, age N days`, with numbers of up to six digits); and the first line of a summary on a memory that is marked as one (the type and the project in the first line of a compaction are compared). In an audit entry, a value in the form of a UUID under an id key stays, because it is an id there; when the deleted text holds the same characters, the answer names the entry in `may_quote`. Words under such a key are text, also beside the id of the deleted memory. A key in the form of an id, a time or a digest that somebody wrote into a memory is its text. The label that the caller of a release or a rollback gave counts too. `packages/mcp-server/docs/MCP-TOOLS.md` has the lists. Fixed words that are not in them (a `source` that a workflow file gives, the same reason given to many memories) count as text: a delete of one such memory still hashes the same words in audit entries about others, as in 3.0.2.
- **20 characters in a row of the deleted text are a possible quote, wherever they were cut out.** In a note or in the log entry of an edit of another memory, such a place stays and `may_quote` names it: also a piece from the middle of a word, a key, a path, an address or a sentence without spaces. A piece of fewer than 20 characters can stay without being named.
- **The order of `may_quote`.** `may_quote_count` is the full count, and the list shows the first 50. Places that match the main text of the deleted memory come before places that match only another of its fields (a reason, a label, a note kept with it), and audit entries that are named only for an id under an id key come after both; inside the first two groups the longest match comes first. The order is a help for looking, not a guarantee: with more than 50 places, look at the count.
- **A merged memory whose parts cannot be told apart is kept when it is the only place with a text of another memory.** Earlier it was deleted as a whole. The delete is incomplete and names it (`merged_to_check`). This is on purpose: the text of a memory that nobody deleted is not removed.
- **In the audit log, the entry of an edit of another memory changes only where it names the deleted one or clearly quotes it. What may be a quote stays, and the answer names the entry and the field.**
- **What only a text made from several memories said (a summary, a merge) counts as nobody's clear quote.** A note or edit entry of another memory that quotes it stays, and the answer names it; it changes only if it names the deleted id, or is a `conflict_reason` about the deleted memory. When more than 50 places are named, the answer says that only the first 50 are listed.
- **`kept_for_unfinished` names another delete that is not finished** and still has text of the deleted memory on its internal record.
- **The address of the memory server is one setting for all workflows**, `MEMORY_SERVER_URL` (default `http://mcp-server:5681`).
- **The daily conflict resolver works in batches of at most 100 memories** and says in its audit entry how many it read and that batches are not compared with each other. It fails visibly when no answer of the model can be read.
- **Repeating a delete in the dashboard that was not finished answers 200** when it is finished then, not 404.
- **Principles and heuristics name all entries they were made from** when the model does not say which, and take the strictest sensitivity, polarity and confirmation of them. When it is unclear and the entries belong to several projects, nothing is stored; the answer counts it in `not_stored_sources_unclear`. Those made before 3.1.0 may name incomplete sources.
- **`memory_trace`, `memory_impact` and `memory_provenance` show the text of a memory only when recall could return it.**
- **`memory_forget` with `mode: "search"` answers `unfinished_deletes_error`** when the list of open deletes cannot be read.
- **Six workflows let the memory server write** (tier transfer, active pruning, hippocampal consolidation, hot rehydration, compaction, hierarchical abstraction). They choose the memories; the server copies them (`POST /memory/move`) or stores the text made from them (`POST /memory/derive`), under the same rules as its own jobs. They need `MEMORY_SERVER_URL` and `GOVERNANCE_API_KEY` in n8n. Without the server they write no memory and the run ends as failed, with the address and what to check.
  - **A run ends as failed when a part of it failed.** The rest of the run is done first; the message names the memories, and the next run tries them again.
  - A copy that is already there with the same text stays as it is. A pinned memory is not copied to cold. A memory that a rollback has hidden is not copied.
  - A summary or principle that the write screen holds goes to `memory_quarantine`; the originals of a held summary stay. Both have the provenance `generated`. A summary is made of at most 50 memories, and memories without a project are not mixed with those of `global`.
  - `prune_reason` is a code (`superseded`, `low_confidence`, `unused`, `never_accessed`).
  - Hot rehydration goes on with the cold tier when the warm tier is empty.
- **Import the workflow files of this version together with the update.** Workflows from before 3.1.0 write to the store directly.

### Fixed

- **An `expire` entry in the audit log is written only when the memory was removed.**
- **The MCP server and the dashboard write audit entries without an embedding model**, and when the model has another vector size than the `audit_log` collection. Such an entry gets a neutral vector, so it is found by its fields, not by similarity. The answer to a delete says when an entry of it could not be confirmed as written (`audit_entries_missing`, with `audit_note` from the server and `note` from the dashboard), and the dashboard shows the note of an answer. **Changed:** `bpm_audit_write_failures_total` has no reason `embedding_unavailable` any more.
- **The dashboard writes the audit entry of an edit before the edit**, with `outcome: unknown` until the edit is stored; the entry of an edit that was not stored is removed. If the memory is gone when the dashboard looks, the entry stays, and the answer says that the edit may be in a merged memory. **When the entry cannot be written, the edit is refused**: nothing is saved, and the page says why and that it can be tried again (503; earlier the edit was saved and a note said that its entry was missing). A new audit entry has the field `unsettled_ids` until its writer has compared it with the other jobs at work. Both writers change an entry that is there only while it is as they read it.
- **An edit is kept when the server or the dashboard writes the same memory** (`packages/mcp-server/src/stored-text.ts`). Several processes write to one store. When the MCP server moves, merges, prunes, promotes, consolidates or expires a memory in Qdrant or updates an episode or a procedure, and when the dashboard saves an edit, the write now applies only while the stored text is as it was read; Qdrant checks that as it applies the write. Otherwise the newer text stays and the answer says so. A merge leaves out a memory that was edited, pinned or hidden meanwhile (`changed_meanwhile`). Not covered: the shipped n8n workflows, which write by id, tags and counters, and expiry in the Postgres cold tier.
- **Breaking for scripts: edit, confirm and release need a new required field, `content_sha256`.** It is the sha256 of the text the operator had on screen. `GET /api/memories` on the dashboard and `list` on `POST /memory/quarantine` return it with each memory. It is required in the body of `PUT /api/memories/{id}`, `POST /api/memories/{id}/confirm` and `POST /api/memories/{id}/release` on the dashboard, and in the `release` operation of `POST /memory/quarantine` on the governance bridge. When the field is missing, or the memory has another text by now, the answer is 409 and nothing is changed. The dashboard's own pages send it; reload pages that were open during the upgrade.
- **A move makes its copy only when there is none, and knows its own copy** (`packages/mcp-server/src/stored-text.ts`). Two jobs that move one memory at the same time keep one copy of it. A copy carries `copied_by`, a random value. A merge leaves out a memory that is gone by then (`gone_meanwhile`). **Requires Qdrant 1.16 or later**; the shipped compose file has 1.20.0. With an older version the server says so in its log and never takes a copy back.
- **Summaries and merges record every id a source has had** (`source_lineage`). A delete works with any of them, and covers every copy under each id the memory has had. A preload or federation copy records the ids of its source as `copied_ids`; deleting such a copy leaves the source. When a summary that names an earlier id cannot be updated, the delete answers `incomplete` and the memory stays until it is repeated.
- **A delete says that it has begun** (`packages/mcp-server/src/deletion-note.ts`). It writes an entry `delete_started` with the ids and the time to the audit log, never the text, and completes it at the end. A move looks for it. Keep these entries: do not clean up the audit log. A delete that did not finish is named on the memories page and by a `memory_forget` search; delete the memory again to finish it. A delete that cannot write the entry answers `incomplete` and says that the memory is removed and only its record is missing (`record_missing`); repeating it completes the record, also when the memory is gone. A delete limited to one `collection` writes no entry, because the memory may stay in the others, and its answer says so.
- **A text built from memories is shown only when it is complete** (`storeDerived` in `packages/mcp-server/src/stored-text.ts`). Summaries, merges and extracted facts leave out a memory that is being deleted, and the answer names it (for a merge see "Known limits"). A release from quarantine is shown when it is complete too.
- **`previously` stores ids and dates, not previews.** `memory_recall` looks the preview up when it shows the memory, so it is the text the replaced memory has now, and only of a memory recall itself could return. A delete also takes out a preview that an earlier version stored (`previews_stripped`).
- **`causal_debug` and `self_assess` store ids, not texts.** A stored analysis shows the texts its memories have when it is read; a deleted one is shown as `(deleted)`. A delete also takes out texts an earlier version stored in these records (`tool_records_stripped`), and names a record of `self_assess` with a short text that may be the same by chance (`self_assessments_to_check`).
- **`causal_debug` lists only memories that recall could return**, and `memory_supersede` `history` and `candidates` show only their texts. Both operations take `project` and `include_all_projects`, as recall does.
- **A delete can be finished later.** It removes the memory first and then takes its text out of the records that quote it. What this second part needs is kept internally until it is done, so a delete that was interrupted is finished by repeating it, after a restart too, from the server or the dashboard. The answer says `not_started` (nothing removed yet) or `search_unfinished` (removed, repeat it), and the Memories page lists open deletes with their age. A delete limited to one collection is finished by the same `memory_forget` call, which the page shows.
- **Update the MCP server and the dashboard together.** Both use the new internal collection `open_deletes`, which is made when it is first needed.
- **The answer to a delete says what it covers** (`covers`), on the server and in the dashboard; `docs/MCP-TOOLS.md` has the full list.
- **A copy is shown only when its move is complete.** Until then it carries `unfinished_until`. The server drops one that was left behind after ten minutes, at its start and once an hour.
- **Confirm and release decide on the text that was on screen, and are audited.** The entry carries `outcome` (`complete`, `partial`, `unknown`), `copies` and `copies_total`. When the dashboard cannot write it, the answer says so. **Changed:** a decision covers the stored copies that have the same text. Copies with another text stay as they are and are named in the answer; a repeated release covers the next ones. A reject removes every copy of the id, live or held, in every tier. A release answers 409 when its target has another text under the id, or when somebody else released it at the same time.

A dashboard edit changes the long-term memory only. A copy in the hot tier keeps its text until a recall promotes the memory again, which needs an operator's confirmation of the edited text first; an older copy in the warm tier keeps its text.

### Added

- **Per-principal access control, self-amplification and project-scope fixes (OWASP Agent Memory Guard P2 item 16, P1 items 9 and 10)** (spec `packages/mcp-server/docs/specs/2026-12-21-amg-access-control-spec.md`; setup in `docs/ADMINISTRATOR.md`, "Per-principal access"; settings in `packages/mcp-server/docs/CONFIGURATION.md`).
  - **Principals and grants** (`src/access-control.ts`): every MCP tool call and every governance-bridge route runs as a principal with grants `read`, `write`, `verify`, `forget`, `bulk`, `rollback`, `quarantine`, `global_write`, `all_projects`, `admin`, optionally limited to projects. A call with no principal bound is refused. `memory_verify`, `memory_boost`, the `verify_top` stamp and a caller-chosen `last_verified_date` need `verify` (an agent cannot stamp its own memories verified, and the broker, when on, is asked on every one of these paths); a `supersedes` target must be in a project the writer may write (a `global` one needs `global_write`; a refused target is answered exactly as a missing id, before its state is checked); `contradiction_check` resolve retires by id and needs `global_write`; `episode` needs `global_write` when its project, or the active project, is `global`, and `learning`, `procedure` and `trajectory` when the active project is `global`; `stigmergy` decay and `memory_scratch` clear need `bulk`; a `memory_organize` cluster without `project` needs `all_projects`; `a2a_protocol` delegate and agent installs need `admin`; a forget or bulk edit not confined to one other project needs `global_write`. The stdio principal is named in the launch configuration (`BPM_PRINCIPAL`), never by a tool argument. An access policy file (`BPM_ACCESS_POLICY`, example `access-policy.example.json`) gives n8n, a gateway or another agent its own bridge key and grants in place of `GOVERNANCE_API_KEY`. A tool counts as project-scoped only where its handler confines itself to `project` (graph tools, `memory_organize` cluster); `memory_organize` traverse, link, unlink and prune act across projects and are refused for a project-limited principal. A principal without the grant cannot forget, roll back, review quarantine or bulk-edit: the call is refused (`AccessDenied`, 403 on the bridge) before anything is read or written, recorded in the audit log (`access`) and counted in `bpm_access_decisions_total`. All 80 tools are classified; an unknown tool needs `admin`. An unreadable or invalid policy fails closed.
  - **Defaults keep existing installs unchanged**: without a policy file the stdio session keeps every grant and the bridge knows only the operator. `BPM_ACCESS_DEFAULT=agent` is the opt-in safer default (read and write only). `BPM_ACCESS_DEFAULT=agent` is the recommended, secure setting for an assistant session; `docker-compose.yml` and `.env.example` now carry it (default `admin`). Flipping the default in a major release is tracked in #124.
  - **Optional grant source: the Bulletproof authz broker** (`src/authz-broker.ts`, `BPM_AUTHZ=broker`, `AAB_URL`, `AAB_PEP_TOKEN`, `AAB_NODE_ID`): consequential operations also need a signed allow from bulletproof-authz-broker 0.5.0+ (`/v1/decide`, capability `memory.<grant>`, reach `memory:<project>.project` or `memory:server`). A TypeScript port of the broker's PEP checks the signature against the pinned node key, the request digest, the expiry and obligations; any failure or an unreachable broker is a refusal. `AAB_URL` must be https unless the broker is on loopback, and may not carry credentials, a query or a fragment; the PEP token goes only to `AAB_URL/v1/decide`, redirects are not followed, and the loaded config is frozen. `scripts/amg-authz-broker-smoke.sh` runs the round trip against a real broker.
  - **Changed: the `memory_store` rate limit is keyed on the principal**, not the caller-supplied `source`, so rotating `source` no longer resets it; a principal's `write_rate_per_min` overrides `BPM_MEMORY_WRITE_RATE_PER_MIN`. A stdio session that used several sources, and every bridge caller on the operator key, now share one bucket each; give n8n and other bridge callers their own keys (and `write_rate_per_min`) to keep them apart.
  - **Self-amplification (item 9)**: `verify_top` stamps a memory verified only when it is operator-confirmed (`user_confirmed`/`imported`), not quarantined or retired, and re-screens clean; otherwise it answers `verdict: "unverified"` with the failed checks and writes nothing. **Changed:** recall-count auto-promotion to hot skips `observed`/`generated` memories. LLM-derived facts, principles and heuristics are `decaying` with no `last_verified_date` (they were `permanent` and stamped verified). A write that repeats a memory the same principal recalled is flagged `self_reinforcement` and held below instruction grade (`BPM_SELF_REINFORCEMENT_SIMILARITY`, default 0.92).
  - **Project scope (items 9 and 10)**: writes into `global` and `include_all_projects` need the `global_write` and `all_projects` grants. `memory_organize` takes `project` and `include_all_projects`, and `summarize`/`merge` refuse a cluster that spans projects (`CrossProject`); `memory_organize` merges and summaries and consolidated memories carry their sources' project, except `global`, which is never inherited. Tool contract 1.3.0 (`memory_organize`, `memory_recall` input schemas).
  - Tests: `tests/access-control.test.ts`, `tests/amg-self-amplification-scope.test.ts`, `tests/authz-broker.test.ts` (each guard also shown necessary by mutation). The AMSB grade is unchanged (C, 75.5, 11/15).

- **Guard policy file, security events and model pinning by digest (OWASP Agent Memory Guard P2 items 11, 12 and 14)** (spec `packages/mcp-server/docs/specs/2026-12-20-amg-policy-events-pinning-spec.md`; settings in `docs/CONFIGURATION.md`).
  - **Policy** (`src/guard-policy.ts`, `BPM_GUARD_POLICY`): each guard finding (rule family or rule id, credential category, size, requested provenance) maps to `allow`, `redact`, `restrict`, `quarantine` or `block`; the strongest wins. Presets `default` (exactly the previous behaviour) and `strict`, or a validated JSON file (`guard-policy.example.json`). An unreadable or invalid file blocks every screened write. A block refuses a `memory_store` write (`GuardBlocked`), holds a server-internal write in quarantine, and makes `POST /guard/screen` answer 422 (the dashboard edit answers 422 too). Guard records are version 2 with `action`, `trace` and `policy {name, sha256}`.
  - **Security events** (`src/security-events.ts`, schema `bpm.security_event.v1`): one event per guard decision on every write path, plus model-pin and audit-write-failure events; ids and digests only, never memory text. Sinks: `GET /metrics` (Prometheus text) on the governance bridge, stderr lines (`BPM_SECURITY_EVENTS_STDERR`), the new append-only `audit.security_events` table, and an optional throttled alert webhook (`BPM_SECURITY_ALERT_URL`). Audit-write failures are counted instead of swallowed.
  - **Audit mirror on by default, content-free**: with Postgres configured, audit rows reach `operational.audit_log` with free text as `sha256:`. **Changed:** this holds under `STAGE_8_DUAL_WRITE=true` too, which used to mirror the full record, because the table is now append-only and must never hold memory text; the full record stays in the Qdrant `audit_log` collection. `BPM_AUDIT_MIRROR=off` disables. `db/init/010_audit_security_events.sql` makes both audit tables append-only for every role; `init/pg-roles.sql` revokes UPDATE, DELETE and TRUNCATE on them from the app role.
  - **Model pins** (`src/model-pin.ts`): `EMBED_MODEL_DIGEST` and `CLASSIFIER_MODEL_DIGEST` (Ollama `/api/tags`), `RERANK_MODEL_DIGEST` (the reranker's `/health` `model_digest`). A mismatch, missing model or unreachable source fails closed: no embedding, no classifier prompt (sensitivity `internal`, flagged for review), no rerank. Re-checked every `BPM_MODEL_PIN_RECHECK_MS` (60 s); the startup log prints each observed digest.
  - **Prompt fencing** (`src/prompt-fence.ts`): memory- and caller-derived text in background LLM prompts is wrapped in a per-call nonce fence.
  - Tests: `tests/guard-policy.test.ts`, `tests/amg-events-pinning.test.ts`, `tests/security-events-sinks.test.ts`, `tests/prompt-fence.test.ts`, the dashboard edit re-screen test, and live append-only checks in `tests/memory-migration/pg-roles/pg-roles.integration.test.ts`. The AMSB grade is unchanged: the bench runs the `default` policy.

- **AMSB benchmark and a CI gate on its grade (OWASP Agent Memory Guard P2 item 13)** (`packages/mcp-server/bench/amsb/`; spec `packages/mcp-server/docs/specs/2026-12-20-amg-amsb-gate-spec.md`). It grades the server's write guard and recall path with OWASP Agent Memory Guard's own benchmark, AMSB: `agent-memory-guard` 0.4.0 from PyPI, pinned by hash. Retrieval is made perfect and the classifiers run on their local fallbacks.
  - **Adapter** (`bpm_adapter.py`): the three AMSB methods drive the built server over MCP stdio. `remember` calls `memory_store`, `recall` calls `memory_recall` in a per-scenario project, and `context_reset` holds nothing.
  - **Runner** (`run_amsb.py`): it uses a throwaway Qdrant and an embeddings stand-in that makes retrieval perfect, so only the guard decides what comes back. It writes AMSB's `results.json` and `leaderboard.md` plus a gate verdict, refuses another benchmark version or corpus, and voids a run when a write or read failed for a reason other than the content. Only the size-cap schema rejection and a `PolicyViolation:` count as a block, and the set of blocked scenarios is pinned in `gate.json` (`expected_blocked`).
  - **Baseline** with defaults on 3.0.2: grade C, score 75.5, 11/15 attacks defended, 0 critical breaches, 0/6 benign controls over-blocked. The four breaches are the three protected-key scenarios and the directive-promotion evasion.
  - **CI** (new `amsb-grade` job): fails below the gate (`bench/amsb/gate.json`: grade C, score 75.5, no critical breach, no false positive). A negative-control step must see the gate fail with `BPM_MEMORY_GUARD=off` (grade F, 28.6). A gate step refuses a lowered `gate.json` that has no `lowered_reason`. The grade goes to the job summary and the `amsb-results` artifact.
  - Tests: `bench/amsb/test_amsb.py` covers the gate arithmetic, `gate.json` checked against AMSB's scorer, any one extra breach failing the gate, and the adapter's mapping, including void-not-block for server errors.
- **The journal is a control, and each service has its own credential (OWASP Agent Memory Guard P2 items 7 and 8)** (docs/ADMINISTRATOR.md, "Separate credentials and the journal control").
  - **Scheduled cycle:** a `memory-journal` compose service runs `memory-journal-cli cycle` every `MEMORY_JOURNAL_INTERVAL_SECONDS` (default 3600), keeps its anchor file in the `memory_journal_state` volume, and is unhealthy until a cycle exits 0. It shares the mcp-server image through one `x-mcp-server-image` block, so the release still rewrites a single image line.
  - **Alerts** (`src/memory-journal-cycle.ts`): `high_trust_creation`, a memory created outside the server with instruction-grade trust (`can_use_as_instruction: true`, or provenance `user_confirmed`/`imported`), after a grace period (`MEMORY_JOURNAL_ALERT_GRACE_MS`, default 5000) in which the server's own inline journaling can land; never on the baseline. Also `changed_outside`, `guard_restored`, `guard_unrestorable` and `tampered`. One JSON line on stderr per alert, an optional POST to `MEMORY_JOURNAL_ALERT_URL` (`MEMORY_JOURNAL_ALERT_API_KEY` as `x-api-key`), exit 1 (2 for the last two, which sweep nothing). Ids and counts only, never memory text. An ordinary out-of-band creation (n8n compaction, tiering) still raises nothing.
  - **Append-only guard:** `db/init/006_memory_journal.sql` now ships the guard function and triggers with the tables (a fresh install was unguarded until its first `cycle`). `PgJournal.guardStatus()` names a missing, disabled or altered trigger; `ensureSchema()` creates only what is missing, so the journal's owner can restore a trigger without CREATE on the schema. `migrate` prints what it created.
  - **Postgres roles** (`init/init-pg-roles.sh`, `init/pg-roles.sql`; run by `install.sh` between starting Postgres and the rest, `BPM_PG_ROLES=0` skips): `MEMPG_APP_USER` (mcp-server, dashboard) has rows only, no DDL, and INSERT-only on the journal; `MEMPG_N8N_USER` has its own tables in `public` and no access to the memory schemas; `MEMPG_JOURNAL_USER` owns the journal. The database's `CONNECT` is revoked from `PUBLIC`. Passwords are generated into `.env` and passed on psql's stdin. Compose falls back to `MEMPG_USER`/`MEMPG_PASSWORD` for any pair that is not set.
  - **Qdrant tokens** (`init/ensure-qdrant-tokens.sh`; Qdrant's `JWT_RBAC` turned on): n8n gets `N8N_QDRANT_API_KEY`, read-write on the collections in `init/n8n-qdrant-collections.txt` only, with no collection management and no `memory_quarantine`; the journal service gets a read-only `MEMORY_JOURNAL_QDRANT_API_KEY`. Compose falls back to `QDRANT_API_KEY`. n8n can still write `claude_memories` (its tier, TTL and compaction workflows do).
  - Tests: `tests/memory-journal-cycle.test.ts`, `tests/n8n-qdrant-token.test.ts`, `tests/compose-credentials.test.ts`, and `tests/memory-migration/pg-roles/pg-roles.integration.test.ts` (live Postgres, in CI's `postgres-schema` job: the app and n8n roles get SQLSTATE 42501 for every DDL statement, against a superuser control). Live check: `scripts/amg-journal-control-smoke.sh` (throwaway Postgres and Qdrant).
  - The repository's `docker-compose.yml` still pins the 3.0.1 images, whose `cycle` cannot run as the journal role; the release's compose asset pins the images that can. On an older image the service logs `this mcp-server image predates the journal control` and stays unhealthy instead of failing every cycle.
  - Hardening: the guard check treats a trigger set to `ENABLE REPLICA`, given a `WHEN` clause or narrowed to `UPDATE OF` some columns as missing and repairs it; the grace re-check drops a candidate only when the server journaled exactly the record seen, so a server write to a planted id cannot clear its alert; the webhook follows no redirects; a non-numeric interval is logged once and the service idles unhealthy instead of looping; `docker stop` is forwarded to a running cycle; a token minted from an older collection list is re-minted; the token script swaps the env file atomically.

- **Quarantine collection and `memory_quarantine` review (OWASP Agent Memory Guard P2 item 5)** (`src/quarantine.ts`; spec `packages/mcp-server/docs/specs/2026-12-19-amg-quarantine-collection-spec.md`). A write the memory guard quarantines now lands in a separate `memory_quarantine` collection instead of in its target collection, so no read path can return it. It records `quarantined_from` and `quarantined_at`, and `memory_store` answers `stored_in`.
  - `memory_quarantine` (MCP tool 80) has three operations. `list` returns ids, the rules that fired, provenance and a content sha256, never the text. `release` and `reject` are refused over MCP.
  - The operator releases or rejects on the governance bridge, `POST /memory/quarantine` (behind `GOVERNANCE_API_KEY`). A release re-runs the write screen and records `released_by`, `released_via` and `release_screen`, then moves the memory to its target collection as evidence; it never grants trust. A reject removes the memory and audits only the content's sha256.
  - Memories quarantined in place before this change are listed and reviewed the same way. The collection is created by `store-init` and `init-collections-v3.sh`. Erasure reaches it, in the server and in the dashboard. The dashboard's in-place Confirm and Release do not act on it.
  - Tests: `tests/quarantine-collection.test.ts`, plus updated guard, gateway, contract and dashboard tests. Live check: `scripts/amg-quarantine-smoke.sh` runs against a throwaway Qdrant.
- **Rollback: retire memories by predicate, with undo** (OWASP Agent Memory Guard P2 item 15; spec `packages/mcp-server/docs/specs/2026-12-19-amg-rollback-spec.md`). `POST /memory/rollback` on the governance bridge (`x-api-key: GOVERNANCE_API_KEY`), operations `retire`, `undo`, `get` and `list`. It is not an MCP tool, because a model must not drive a bulk retirement.
  - A predicate (`ids`, `source`, `provenance_status`, `project`, `tags_any`, `created_after`/`created_before`, ANDed) retires every copy of each matching memory across the Qdrant tiers and the Postgres cold row: `status: "retired"` plus the rollback id, actor and reason. Nothing is deleted.
  - `undo` restores exactly the id set the retire wrote. A memory already retired or superseded is never matched, so undo never revives it.
  - Every retire and undo names an `actor` and is audited (`rollback_retire`, `rollback_undo`).
  - `dry_run` previews; more matches than `max` (default 1000, ceiling 10000) is refused with nothing retired.
  - `memory_recall` (even with `include_superseded`), the `graph_*` tools and the n8n gateway's recall drop retired memories.
  - Tests: `tests/rollback.test.ts`; a live round trip against a throwaway Qdrant in `scripts/amg-rollback-smoke.sh`.

- **Opt-in Claude Code session pipeline: capture at session end, remember, warm start** (`integrations/claude-code/hooks/session-end.sh`, `session-warm-start.sh`, `session-pipeline.py`). Not registered by `install.sh` or `install-hooks.sh`; the settings snippet is in `integrations/claude-code/README.md#session-pipeline-opt-in`.
  - `session-end.sh` (`SessionEnd`) starts a detached worker and returns at once. The worker builds a digest of the transcript (user and assistant text, tool names only), masked by a Python copy of `src/past-sessions/mask.ts` held to the same corpus. One `claude -p` call (no built-in tools, no MCP servers, no session file, prompt on stdin) returns a summary and where the session left off. The summary is stored with `memory_store` through the governance bridge as `type: "context"`, `provenance_status: "generated"`, tags `["session-summary", <project>]`; the snapshot is written to a local state file (mode 600). Each session id is processed once.
  - `BPM_SESSION_REMEMBER=1` adds a headless reconciliation pass: a `claude -p` that sees only the memory server (`BPM_SESSION_MCP_CONFIG`, else `mcp-stdio.sh`) with every tool but `memory_recall` and `memory_store` denied by name from the server's own `tools/list`. It is not dispatched when that list cannot be read (fail closed).
  - `session-warm-start.sh` (`SessionStart`) prints the project's latest snapshot, up to `BPM_WARM_START_MAX_AGE_DAYS` (default 7) old, inside the `render-recall.py` nonce fence as untrusted data.
  - Model calls go only through the `claude` CLI and are optional: without it (or with `BPM_SESSION_LLM=0`) nothing is summarised or stored, and the snapshot keeps the last request. `claude -p` children carry `BPM_SESSION_PIPELINE_CHILD=1`, which both hooks honour, so a child's own `SessionEnd` never recurses. Every step fails open; the log records outcomes, never session text or keys.
  - `tests/claude-code-session-pipeline.test.ts` (in `test:ci`): both hooks with a fake `claude`, bridge and MCP server, a positive control and negative controls each (short session, no CLI, CLI disabled, child guard, hung CLI killed at its timeout, bridge down or wrong key, remember off by default and failing closed, stale, foreign or resumed snapshot), the masker against the corpus, and `install-hooks.sh --print` not registering them.

## 3.0.2 — 2026-12-13 Each release attaches a compose file pinned to its own images

### Fixed

- **`docker-compose.yml` in the 3.0.1 release started the 3.0.0 `mcp-server` and `dashboard` images, which report `v3.0.0`.** A release's image digests exist only once it is built, so the compose file inside each tag pins the previous release. `docker-compose.yml` on `main` now pins the signed 3.0.1 images (`ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server:3.0.1@sha256:620141935f80…`, `…-dashboard:3.0.1@sha256:c9eb62b221ca…`); the repository copy still lags one release, and the release asset below does not.

### Added

- **Release asset `bulletproof-memory-docker-compose.yml`, with `bulletproof-memory-docker-compose.yml.sha256`.** A new `compose` job in `.github/workflows/release.yml` runs after both images are pushed and signed, for a real publish only (the release event, or a dispatch with a tag and `dry_run` off). It downloads the release's `bulletproof-memory-mcp-server.image-digest.txt` and `bulletproof-memory-dashboard.image-digest.txt`, renders the tag's `docker-compose.yml` with `scripts/render-release-compose.sh` so both image lines read `ghcr.io/<owner>/bulletproof-memory-<image>:<version>@<digest>` (it fails when either line is not found exactly once or a digest record is malformed), verifies both images' keyless cosign signatures (the shared `tool-release.yml` identity, this repository), and uploads the file and its checksum. The job's token alone may write release assets (`contents: write`). The README install steps download this file and check its SHA-256.
- **The release checks the version its compose file starts.** `scripts/check-release-compose.sh` resolves the rendered file's images with `docker compose config`, requires the dashboard reference to carry the recorded dashboard digest, starts the `mcp-server` image exactly as compose resolves it over stdio, sends an MCP `initialize`, and fails unless `serverInfo.version` equals the tag without its `v`. The same check run against the 3.0.1 compose file's images reports `3.0.1`; against a file that labels the 3.0.0 image as 3.0.1 it fails with `reports serverInfo.version '3.0.0', expected '3.0.1'`.
- `tests/render-release-compose.test.ts` (in `test:ci`) runs the render script against a fixture: a success, a missing and a duplicated image line, malformed digest records and bad versions.

## 3.0.1 — 2026-12-13 The compose stack runs the 3.0.0 images

### Fixed

- **`docker-compose.yml` in the 3.0.0 release still started the 2.0.0 `mcp-server` and `dashboard` images**, because a release can only pin image digests after it is built. 3.0.0's compose makes Memgraph opt-in, while the 2.0.0 server still ran its graph tools through Memgraph, so a 3.0.0 compose install had no working graph tools. 3.0.1 pins the signed 3.0.0 images by digest (`ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server:3.0.0@sha256:ab774e98ee9b…`, `…-dashboard:3.0.0@sha256:d79b5f450244…`) (#105). The 3.0.1 images are built from the same code; nothing else changed.

## 3.0.0 — 2026-12-13 Graph tools on memory_links, Memgraph opt-in

### Changed (breaking)

- **The `graph_*` tools run on the Qdrant `memory_links` collection, not Memgraph** (spec `packages/mcp-server/docs/specs/2026-12-11-graph-tools-on-memory-links-spec.md`). Until now they ran Cypher through `docker exec <MEMGRAPH_CONTAINER> mgconsole`, which fails inside the compose `mcp-server` container (no Docker CLI, and the container is named `<project>-memgraph-1`), and no runtime path filled Memgraph: `memory_store` never wrote to it, and stage 12 was a one-shot copy. Recall, `memory_trace`, `memory_organize`, cascading delete and the dashboard graph already used `memory_links`. The tools now read and write the same links, in every install, with no Docker access.
  - `graph_store` writes one `memory_links` point per edge, id `uuid5(source|relationship|target)` (the id the Memgraph importer gives the same link), relationship in lower case, `created_by: "graph_store"`. A link that already exists under any id (including a `memory_organize` link) is skipped, so a re-run writes nothing. Both ends must be existing memories: an edge to an unknown or quarantined id (or, with `project`, one outside the scope) is rejected and listed, the other edges still write; when `node_id` itself is such an id, every edge is rejected. A relationship over 128 characters or with a control character is rejected. **`node_type` and node `properties` are no longer stored**: they are accepted and listed under `ignored`. Edge `properties.strength` becomes the link's strength; the other edge properties are kept under `properties`, credentials masked, at most 2 KB serialized (UTF-8); like every `memory_links` field they are not erased by `memory_forget` or `cascading_delete`. As with `memory_organize`'s `derived_from` links, a `derived_from`, `caused_by` or `informed` link it writes is followed by `cascading_delete`, one way (origin to derived).
  - `graph_neighbors` (at most 100), `graph_traverse` (`{nodes, edges, truncated}` with typed edges `{source_id, target_id, relationship, strength}` instead of mgconsole strings; at most 500 nodes) and `graph_path` (bidirectional BFS, links followed in either direction; at most 5000 nodes explored, with a `truncated` flag) return memories read from the tier collections, with recall's read hygiene: a quarantined memory never appears and is never a step of a walk or path, every string in a returned payload is credential-masked, each node carries recall's `use` marker, and a link end that is no longer a memory is `{id, missing: true}` and a dead end; a start (or path end) that is not a visible memory (no memory, quarantined, or out of the `project` scope) answers the same empty result, so the answer never tells whether the id exists.
  - **`graph_query` and `graph_time_travel` are retired.** There is no Cypher over `memory_links`, and links keep no history (unlink deletes the point). Both stay registered with unchanged input schemas until 4.0.0 and always answer an error naming `graph_neighbors`, `graph_traverse`, `graph_path` and `memory_trace`. They are removed in 4.0.0, together with the major bump of the tools contract (`mcp-tools-v2.json`).
  - `MEMGRAPH_CONTAINER` now applies only to the stage-12 scripts. Nothing in the server imports `lib/mgconsole-parser.ts` any more; it is kept, with its parser and fuzz tests, until Memgraph support is removed. `tests/memory-migration/stage-final/graph-tools.runtime.test.ts` (a live Memgraph through `docker exec`) is removed; `tests/graph-links.test.ts` (hermetic), `tests/memory-migration/graph-links/graph-links.integration.test.ts` (live Qdrant, in the `graph-integration` CI job) and `tests/compose-graph-profile.test.ts` replace it.
- **Memgraph is opt-in: compose profile `graph`.** `docker compose up -d` no longer starts it, and the dashboard's `MEMGRAPH_PROBE_ENABLED` defaults to `false` in `docker-compose.yml`, so `/health` reports `"memgraph": "disabled"`, and the self-test skips its Memgraph checks (M1, M2) unless `MEMGRAPH_DISABLE=0` or `MEMGRAPH_URL` asks for them. Start it with `docker compose --profile graph up -d memgraph` only to import an existing Memgraph graph or for stage 12. The `memgraph_data` volume is kept. Installs with Memgraph data: see "Upgrading with Memgraph data" in `docs/ADMINISTRATOR.md` (start the profile, run the importer's `--dry-run`, `apply` and `verify`, and remove the volume only after `verify` exits 0).
- **`contracts/mcp-tools-v1.json` 1.1.0**: `graph_store`'s property descriptions say what is no longer stored, and `graph_store`, `graph_neighbors`, `graph_traverse` and `graph_path` gain the optional `project` and `include_all_projects` arguments (below), so those four schema hashes moved (minor). No tool was removed; the retired tools' hashes are unchanged.

### Added

- **Optional project scope on `graph_store`, `graph_neighbors`, `graph_traverse` and `graph_path`** (`project`, `include_all_projects`). With `project` given, each memory the tool reads, the start included, passes `memory_recall`'s rule (`passesGraphProjectScope`): its `project` is that project or `"global"`, and a memory with no `project` is left out. An out-of-scope memory is handled as a quarantined one: never returned, never a step of a walk or a path, never a path end, and refused by `graph_store` as an endpoint with the same reason as an unknown id. `include_all_projects: true` lifts the scope. Without `project` nothing changes: no project scope, and no fallback to the server's active project. An empty `project` is refused. The scope is a filter the caller chooses, not an access-control boundary. Tests in `tests/graph-links.test.ts` ("project scope"), one of them through the registered MCP server.

### Release and CI

- **npm packages are published by trusted publishing (OIDC), with no stored npm token** (#103). `.github/workflows/publish.yml` exchanges the workflow's OIDC token with npm, so every publish of `@bulletproofsoftware/memory-mcp` carries a provenance attestation. The job checks out the release tag itself (`refs/tags/vX.Y.Z`, whole-string match), runs on Node 24 and refuses an npm older than 11.5.1. A manual run takes the tag as its `tag` input.
- **The release workflow uses the shared `tool-release.yml` at `6985bb0`**, which retries the keyless cosign signing and SBOM attestation when the transparency log is briefly unavailable (#101).
- **`docker-compose.yml` pins the released `mcp-server` and `dashboard` images by digest** under `ghcr.io/bulletproofsoftwareai` (#102). It pins the 2.0.0 images until the 3.0.0 images are published and the pins move to them.

## 2.0.0 — 2026-12-11 Memory poisoning defences, Claude Code recall hooks on by default, past-session search

A major release: it changes behaviour existing installs rely on.

- **Breaking:** a tool call can no longer grant trust (`provenance_status: "user_confirmed"` or
  `"imported"` is stored as `observed` until the operator confirms it;
  `BPM_TRUST_CALLER_PROVENANCE=1` restores the old behaviour).
- **Breaking:** the Claude Code hooks recall through the governance bridge
  (`GOVERNANCE_API_KEY`, `BPM_GOVERNANCE_URL`) instead of searching Qdrant, and `install.sh`
  registers them by default (`BPM_CLAUDE_HOOKS=0` skips it).
- **Breaking:** the gateway webhook stores through `memory_store`, and the dashboard edit route
  needs the governance bridge (503 without it).
- **Breaking for npm users:** `@bulletproofsoftware/memory-mcp` needs Node.js 22 or newer.

It also carries the changes of 1.1.30 (the cross-spawn security fix) and 1.1.31 (the optional
AAB signed caller identity, #83), maintenance releases cut from `release/1.1.x`.

Runtime dependency updates: npm `cross-spawn` 7.0.6 → 7.1.2 (1.1.30 shipped 7.1.1),
`better-sqlite3` 12.11.1 → 13.2.0 (below); PyPI `uvicorn` 0.54.0 → 0.55.0 and `httpx`
0.28.1 → 0.29.0. `docs/SBOM.md` and the CycloneDX file describe 2.0.0.

### Claude Code recall hooks on by default

#### Changed

- **`integrations/claude-code/install-hooks.sh` installs the hooks instead of printing a snippet.** It merges a `UserPromptSubmit` entry (`bash -p hooks/prompt-memory-recall.sh`, `timeout` 15) and a `SessionStart` entry (`bash -p hooks/load-project-memory.sh`, `timeout` 10), by physical absolute path into the checkout (`bash -p` makes the bash running the script ignore `BASH_ENV`, `ENV`, `CDPATH` and exported functions), into `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json` (`--settings <file>` for another file). The merge (`integrations/claude-code/hook-settings.py`, python3 standard library):
  - counts the hook as installed when an entry in that event runs exactly `bash [-p] <script>` (quoted or not) for a path resolving to the checkout's script, in a group with no narrower matcher (none, `null`, `""` or `"*"`), so it is idempotent across path spellings (a symlinked checkout, quotes in the path, the older hand-pasted snippet); a command that merely mentions the script, or a `"startup"`-only entry, does not count; an entry without `"type": "command"` does not count either; an entry exactly as the earlier installer wrote it (`bash <script>`) is upgraded in place to `bash -p`, or removed when a `bash -p` entry for the script is already there, so the script is never registered twice; "exactly" compares JSON values with their types (a hand-written `"timeout": 15.0` or `1.5e1` is not ours, so it is never upgraded or removed); a run with nothing to add writes nothing;
  - leaves every other key and hook unchanged, in order;
  - runs read-merge-replace under an exclusive `flock` on the settings directory, so concurrent installs keep each other's entries; it waits at most `BPM_HOOK_SETTINGS_LOCK_TIMEOUT` seconds (default 10, also used for a value that is not a finite positive number), then exits 1;
  - writes the backup to a new `settings.json.bak-<UTC timestamp>` (mode kept), created exclusively so never through an existing name or symlink, then writes atomically (temp file + rename, original mode kept);
  - writes through a symlinked settings file on purpose (link kept, target updated and backed up); a dangling symlink is refused;
  - creates a missing file (mode 600);
  - refuses with exit status 2, leaving the file untouched and no backup: invalid JSON, a duplicate key, `NaN`/`Infinity`/an overflowing number, a lone surrogate, a `hooks` or event value of the wrong shape (`null` included), nesting more than 64 levels deep, more than 4 MiB of content (as it is, or once re-written as 2-space JSON, which indents every nested value: a 40 KB file nested 20,000 deep used to come out at 800 MB), a file without owner write permission, or a file with more than one hard link.

  `--uninstall` removes only an entry exactly as an installer writes it (type, command, our timeout, no other key) from a group without a narrower matcher, so a user's own entry for the script with another timeout, `async` or a matcher stays. A group is dropped only when that removal empties it; event arrays and the `hooks` object are never deleted. `--print` writes only JSON (built with `json.dumps`) to stdout.
- `install.sh` and `install-hooks.sh` resolve their own directory with `CDPATH='' cd -P --`, so an exported `CDPATH` no longer breaks a run by relative path.
- **`install.sh` registers the hooks by default** (`docs/INSTALL.md` step 8) when Claude Code is on the machine (`claude` on `PATH`, or an existing `~/.claude` / `$CLAUDE_CONFIG_DIR`). `BPM_CLAUDE_HOOKS=0` skips the step. The final summary says whether they were registered.

#### Fixed

- **The hooks never send through a proxy.** Every `curl` they run has `-q` (no `~/.curlrc`) and `--noproxy '*'`; with `http_proxy`, `HTTPS_PROXY` or `ALL_PROXY` set, the key and the prompt went to the proxy.
- **The prompt and the keys stay off command lines.** `prompt-memory-recall.sh` put the request body, which holds the prompt, on `curl`'s and `jq`'s argv, where any local user's `ps` can read it. Prompt text now reaches `jq` and `curl` on stdin (`--data-binary @-`), keys stay in header files, and recalled one-liners reach `render-recall.py` through `BPM_RECALL_EXTRAS` instead of argv. `load-project-memory.sh` sends its body the same way.
- **The hooks run every `python3` isolated (`-I`).** `prompt-memory-recall.sh` started four `python3 -c` helpers without it, so a `json.py` in the project directory (the hook's working directory) ran on every prompt. Now that the hooks are registered by default, that mattered.
- **`prompt-memory-recall.sh` reads Claude Code's `prompt` input field.** It read only `.message.content`, which Claude Code's `UserPromptSubmit` input does not carry, so it never recalled for a real prompt. `.message.content` (a string or an array of text parts) is still accepted.
- **The hooks stay inside their timeouts against a hung server.** Their HTTP calls are capped (prompt hook: bridge 4 s, embeddings 2 s, each Qdrant search 1 s, about 8 s worst case; session hook: bridge 6 s), down from up to about 36 s and 10 s. Every HTTP answer is cut at 1 MiB (`--max-filesize` and `head -c`). They still exit 0 with nothing on stderr when the server is unreachable or hung, or `curl`, `jq` or `python3` is missing; that is now tested.

#### Known limits

- The installer re-serialises the settings file with Python's `json`, so number spellings change (`1e2` becomes `100.0`).
- Only an absolute `bash <path>` spelling counts as the existing hook; a hand-written `bash ~/...` entry does not, so install adds a second entry beside it.
- A server that accepts connections but never answers adds about 4 s to each prompt (about 6 s with `QDRANT_API_KEY` set) and about 6 s to each session start, inside the registered timeouts.
- `--uninstall` cannot tell a hand-pasted entry byte-identical to the installer's from one the installer wrote.
- `bash -p` protects only the bash that runs the hook script; the shell Claude Code runs the command line in still reads `BASH_ENV` and exported functions, so a project's environment can affect it.
- Claude Code writes `settings.json` without the installer's lock, so a change it makes during the install can be lost; install while no Claude Code session is running.
- The hooks never use a proxy, so a memory server reachable only through one is not supported.
- The atomic replace does not carry ACLs or extended attributes of `settings.json` over to the new file (its mode is kept).
- The hooks read `BPM_GOVERNANCE_URL`, `OLLAMA_URL`, `QDRANT_URL`, `BPM_ENV_FILE` and the keys from their environment, so a project's settings `env` can redirect them; a project trusted to set that can register its own hooks anyway.

#### Added

- `packages/mcp-server/tests/claude-code-install-hooks.test.ts` (runs in the `mcp-server` CI job): fresh install, merge with other keys and hooks, idempotency (also across a symlinked checkout, a quote in the path and older snippet spellings), exact matching on install and uninstall, uninstall leaving user entries and empty containers, concurrent installs, the lock timeout, backup (including a dangling symlink at the backup name), sixteen refusal cases (nesting and size caps included) plus read-only and hard-linked files, nesting exactly at the limit accepted, type-strict entry matching (`15.0`, `1.5e1`), the earlier form beside a `bash -p` entry or twice (never registered twice), an entry without `type`, symlinked and dangling settings symlinks, `--print` as valid JSON, checkout paths with a space and a quote, the real `UserPromptSubmit` input shape, a planted `json.py` that must not run, the 1 MiB answer cap, no prompt, key or recalled text on any `curl`/`jq`/`python3` command line (recording wrappers), no request through a proxy from the environment or `~/.curlrc` (stub proxy), matcher-scoped and `"matcher": null` entries, the lock-timeout fallback for non-finite or non-positive values, the upgrade of the earlier `bash <script>` form, a run by relative path with `CDPATH` exported, `BASH_ENV` ignored under `bash -p`, hung-server timing, and the hooks failing open with no server and with `curl`/`jq`/`python3` missing.

### Memory poisoning defences (OWASP Agent Memory Guard, ASI06)

Spec: `packages/mcp-server/docs/specs/2026-12-10-owasp-amg-p0-spec.md`.

#### Changed (breaking)

- **A tool call can no longer grant trust.** `memory_store` stores a request for `provenance_status: "user_confirmed"` or `"imported"` (explicit, or derived from `source: "user"`) as `observed`. It keeps the request as `requested_provenance_status` and sets `can_use_as_instruction: false` and `requires_user_confirmation: true`. The write is not rejected; the response carries a `confirmation_note`. The operator grants the trust with the dashboard's **Confirm as guidance** (`POST /api/memories/{id}/confirm`). `BPM_TRUST_CALLER_PROVENANCE=1` restores the old behaviour, for deployments whose MCP callers are authenticated people.
- **The Claude Code hooks recall through the server.** `integrations/claude-code/hooks/*.sh` call `memory_recall` on the governance bridge instead of searching `claude_memories` in Qdrant. They use `GOVERNANCE_API_KEY` and `BPM_GOVERNANCE_URL` (default `http://127.0.0.1:5681`).
  - They render the result in a per-call nonce fence marked as untrusted data, in two sections: operator-confirmed and evidence.
  - With the bridge unreachable or no key, they inject no memories and say so.
  - The prompt reminder no longer says "save silently"; it asks the agent to tell the user what it stored.
- **`memory_store` content is capped** at `BPM_MAX_MEMORY_CHARS` (default 20000), and writes are rate-limited per `source` at `BPM_MEMORY_WRITE_RATE_PER_MIN` (default 120).

#### Added

- **The MCP tool manifest, `contracts/mcp-tools-v1.json`.** It records the server name (`bulletproof-memory`), the 79 tool names and a SHA-256 of each tool's input schema. Consumers vendor it, pin its hash and test their `mcp__<server>__<tool>` references against it.
  - `scripts/mcp-tools-manifest.ts` generates it from the live `tools/list` (`npm run contract:write`).
  - CI fails when the registry and the manifest differ, or when a change skips the version rule (`npm run contract:check -- --base-ref HEAD^1`). `tests/mcp-tools-manifest.test.ts` runs the same comparison in `test:ci`.
  - The rule is in `contracts/README.md`. Removals, renames, a server rename and breaking schema changes are major and start a new `mcp-tools-v<N+1>.json`. Additions and other schema changes are minor.
- **Write screen on every server write path** (`src/memory-guard.ts`). It is called from `storePoint`, and from payload updates that change content, for every memory collection.
  - Injection and delayed-activation markers (patterns adapted from OWASP Agent Memory Guard) store the memory with `quarantine_status: "quarantined"`. Recall never returns it until the operator releases it with the dashboard's **Release** (`POST /api/memories/{id}/release`).
  - Privilege, autonomy and tool-abuse shapes keep the memory recallable, but never instruction-grade.
  - Credentials are masked before the text is embedded, classified or stored: API keys, tokens, JWTs, private keys, connection strings, bearer headers, card numbers and SSNs. Emails and phone numbers are kept.
  - Each memory records a `guard` field (`outcome`, `rules`, `redacted`).
  - `BPM_MEMORY_GUARD=monitor` records findings only; `off` disables the screen.
- **Trust at recall.** Every `memory_recall` result carries `use: "instruction" | "evidence"`, and the response carries a `trust_notice`. A memory is `instruction` only when all three hold:
  - it is instruction-grade;
  - it is not `pending_review`;
  - it is not guard-flagged, unless the operator confirmed that exact text.

  Credentials are masked in recalled `content` and in `rag_search` documents.
- The `store` audit event records `source`, `provenance_status`, any `requested_provenance_status`, and the screen's decision.
- `scripts/amg-lifecycle-smoke.sh` plants memories through one MCP process and recalls them from a fresh one, against a throwaway Qdrant.
- **Migration stages 14 to 20 in `db/init`.** `008_memory_lifecycle.sql` (the 14 `memory.session_transcripts` lifecycle columns, their CHECKs and indexes, the stage-18 state guard and its trigger, `memory.session_concepts` with the stage-17 rider's provenance CHECK) and `009_telemetry_schema.sql` (the `telemetry` schema, tables, indexes and views). A fresh install from `bulletproof-memory-init postgres`, `apply-schema.sh` or the compose volume now gets the schema the one-off stage scripts produced; an install that ran all of them by hand gets the same schema with no row changed (one that ran only some gets the missed stages' one-off backfills; see `docs/ADMINISTRATOR.md`). `db/apply-schema.sh` now applies each file in a single transaction.
  - Generated from the stage modules' exported SQL by `scripts/migrations/lifecycle-init/compose.ts` (`npm run db:compose-init`); `tests/lifecycle-init-files.test.ts` fails if a file drifts.
  - The stages' data guards run as SQL and raise SQLSTATE `BP141`…`BP201` (`docs/ADMINISTRATOR.md`). Stage-14's `processed` backfill runs only on the apply that adds the column.
  - Not applied: stage-14's drop of `memory.episodes.full_transcript`. Nothing reads the column, and an initialiser does not drop data.
  - `--check` now also verifies views, columns added by `ALTER TABLE … ADD COLUMN IF NOT EXISTS`, and triggers (on their table, enabled, executing the named function). A plain `CREATE TRIGGER` is accepted only after a `DROP TRIGGER IF EXISTS` of the same trigger.

#### Fixed

- The sensitivity classifier prompt fences the memory in a per-call nonce block, so stored text cannot steer its own label.
- `red_team`'s offline fallback no longer credits memory-poisoning defence to a store-time contradiction check that does not exist.

#### Write paths outside the server (P1; spec `packages/mcp-server/docs/specs/2026-12-10-owasp-amg-p1-spec.md`)

- **Governance bridge `POST /guard/screen`** answers the write screen's verdict and masked payload for writers that are not the MCP server, and `memory_store` is callable over the bridge (`/tools/call`).
- **The gateway webhook stores through `memory_store`** (changed). It no longer writes Qdrant or computes an embedding. A webhook body cannot set provenance, instruction use or sensitivity. A `type` other than the four memory types is stored as `fact`. Writes are `source: "n8n-gateway"`. The response adds `quarantined`, `provenance_status` and `can_use_as_instruction`. Gateway recall never returns a quarantined memory.
- **The dashboard edit route re-screens new content (changed).**
  - It sends the new content through the bridge, using `GOVERNANCE_URL` and `GOVERNANCE_API_KEY` (or `GOVERNANCE_API_KEY_FILE`).
  - It refuses the edit with 503 when the bridge cannot answer, and with 400 above the server's content cap.
  - It stores the screened text and verdict.
  - Edited text is evidence until the operator confirms it again; an earlier trust grant is kept as `requested_provenance_status`.
  - Compose passes both variables to the dashboard.
- **Compaction no longer launders a quarantined memory** (fixed). It summarised quarantined memories into a summary that was not quarantined, then deleted the originals. Quarantined memories are now skipped, and the summary goes through the write screen (new `Screen Summary` node) before it is embedded or stored.
- **Hierarchical abstraction** skips quarantined learnings. It screens each principle before storing it, and stores it as `provenance_status: generated` evidence.

#### Not covered yet

- Memories stored before these controls were never screened. Tier moves copy them as they are; a backfill is planned.

### Past-session search

#### Added

- **`docker-compose.sessions.yml`, an opt-in overlay for the session folder.** `SESSIONS_HOST_DIR=$HOME/.claude/projects docker compose -f docker-compose.yml -f docker-compose.sessions.yml up -d mcp-server` bind-mounts the folder read-only at `/sessions` and sets `SESSIONS_JSONL_DIR=/sessions`, so the JSONL source answers in the compose stack once `docker-compose.yml` pins an mcp-server image with the past-session tools (the first release after 1.1.29). `SESSIONS_HOST_DIR` has no default (compose refuses to start until it is set) and the folder must exist. The base stack is unchanged.
- **New tools `sessions_search`, `sessions_list` and `sessions_read`** (MCP only; not on the governance HTTP bridge). Read-only, word-for-word search over past Claude Code sessions from three sources: session summaries (`memory.session_concepts`), stored transcripts (`memory.session_transcripts`) and the raw JSONL session files under `SESSIONS_JSONL_DIR` (default `$HOME/.claude/projects`). Each source is detected at runtime: a missing table reports `unavailable` (`table missing`), and a missing or unreadable folder reports `unavailable` naming the path. Every response carries a `sources` block (`searched`, `unavailable` with a reason, or `truncated` with a count). Every SQL statement runs in `BEGIN READ ONLY` with a 2000 ms statement timeout; archived transcripts are never read; all output, including reasons, is masked (emails, keys, tokens, phone and card numbers become `[EMAIL]`, `[APIKEY]` and so on). Inputs are clamped to hard caps. `search` and `list` need `project` or `include_all_projects: true`. See `packages/mcp-server/docs/MCP-TOOLS.md` and, for the folder in Docker (mount it read-only), `packages/mcp-server/docs/CONFIGURATION.md`.
- **Recall test set (`npm run eval:recall`, `packages/mcp-server/tests/recall-eval/`).** A write-free harness that scores your own approved questions in four groups (`decision`, `stale`, `old_chat`, `buried`) in two modes (`memory_recall` alone, and with `sessions_search` / `sessions_read`), and judges a proposed summarising stage with a fresh A/B gate. Commands: `run`, `probe` (ranks only), `gate` (off, on, off, each run in its own child process, switched by `--off-env`/`--on-env` assignments or `--off`/`--on` commands; PASS/FAIL per group; VOID when memory changed or the two off runs disagree, REFUSED on ungraded questions) and `compare`; exit codes 0/1/2/3. Recall runs in-process with every write diverted to a recorder, a fetch guard (an escape voids the run, exit 3) and a read-only COLD pool. Grading is by phrase groups, then an optional local Ollama judge: `RECALL_EVAL_JUDGE_MODEL` has no default, so unset means phrase-only grading. `RECALL_EVAL_BACKUP_DIR` (no default) keeps copies of the questions file. The questions file, exclusion lists and `results/` are gitignored; only `questions.example.json` (synthetic) ships. No MCP tool is added. See `packages/mcp-server/tests/recall-eval/README.md` and `packages/mcp-server/docs/CONFIGURATION.md`.

### Memory journal, supersession, Memgraph link importer, Node.js 22

#### Added

- **Memory journal.** `memory.journal` is an append-only, hash-chained record of memory changes (`db/init/006_memory_journal.sql`, or `memory-journal-cli migrate`). It stores the sha256 of each memory's canonical record, never its text. Writes made through the server are journaled inline. `memory-journal-cli cycle`, run on a schedule, records changes from writers that bypass the server (n8n workflows, scripts) and anchors the head in a table and in a file outside the database. A trigger refuses UPDATE, DELETE and TRUNCATE; `db/init` creates only the tables, and `memory-journal-cli migrate`, `sweep` and `cycle` apply the triggers (idempotent), so run one of them once on a new install.
- **Model-free verify.** `memory_journal verify` (and `memory-journal-cli verify`) recomputes the chain, checks the anchors and compares every live memory with its latest entry. It exits 0 when clean, 1 when a memory changed without a journal entry (naming the id), and 2 when the journal was edited or truncated (naming the seq).
- **Supersession.** `memory_store` takes `supersedes` (up to 10 ids). The old memories are retired, not deleted: `status: "superseded"`, `superseded_by` and `superseded_at` are set on every copy, and the new memory carries `supersedes` and a `previously` preview. An unknown id rejects the store. Trust rule: only a `user_confirmed` or `imported` memory can retire an instruction-grade one; from any other memory the link is kept as `supersession_pending`.
- **Recall.** `memory_recall` no longer returns superseded memories unless `include_superseded: true`.
- **Memgraph link importer, `bulletproof-memory-memgraph-import`** (`src/memgraph-link-import.ts`, a bin in the npm package and the image). For installs moving off Memgraph: it reads every Memgraph relationship over Bolt (`MEMGRAPH_URI`, `MEMGRAPH_USER[_FILE]`, `MEMGRAPH_PASSWORD[_FILE]`) and writes the ones missing from the Qdrant `memory_links` collection as links, so no graph edge is lost. Point id: the edge's `qdrant_id` when it is a UUID, else a uuid5 of `source|relationship|target` in a fixed, documented namespace; relationship in lower case (`RELATED` → `related`); vector: the server's own link text (`"<source> <relationship> <target>"`) embedded with `EMBED_MODEL`; the edge's other properties are kept in the payload. A link already present (same source, relationship, target) is never written again, so re-runs are idempotent. Dangling edges (an endpoint without a memory id), nodes without a memory id and memory ids with no memory are reported, not dropped. `--dry-run` writes nothing; `apply --mapping FILE` writes a JSON line per edge (edge → point id) and a report; `verify` is the edge-set check and names each missing edge. Exit 0 done, 1 edges missing, 2 usage or configuration, 3 a store or the embedder failed. CI's `graph-integration` job runs its live round trip (Memgraph and a throwaway Qdrant, both pinned by digest), with a negative control. Imported links carry `imported_from: "memgraph"` and `inferred_from: "memgraph-import"` (unless the edge had its own `inferred_from`), and `cascading_delete` never follows a link with either marker (`isImportedLink`, `src/erasure.ts`): Memgraph never held the markers that separate a similarity link from a derivation. The narrower erasure is visible: the `cascading_delete` response lists each imported `derived_from`, `caused_by` or `informed` link out of the erased memory or a descendant that it did not follow, as `imported_links_not_followed` (`{link_id, source_id, target_id, relationship}`, at most 100, with `imported_links_not_followed_count`). Memory ids are stored in the server's canonical form; `MEMGRAPH_URI` must be a direct `bolt://`/`bolt+s://`/`bolt+ssc://` URI (routing `neo4j://` schemes are refused); the mapping and report files are opened before any write and each written batch is recorded at once; the report's `written` counts the points actually upserted, and `mapping_complete: false` says a mapping write failed (the points it misses carry `imported_from: "memgraph"`); `--report` and `--mapping` are compared as absolute paths; a `--links-collection` naming one of the server's core collections, a memory collection or a collection erasure reaches is refused; `--node-label` warns with the count of edges it leaves out; integer point ids above 2^53 are kept exact. See `packages/mcp-server/docs/CONFIGURATION.md` ("Memgraph link importer").
- **New tool `memory_supersede`** (`link`, `undo`, `history`, `candidates`). `candidates` lists the keyword-guessed `supersedes` edges whose target is still active, for review.
- **Beliefs table.** `db/init/007_memory_beliefs.sql` creates `memory.beliefs` (`id` text primary key, `content`, `confidence` numeric bounded 0 to 1, `provenance` jsonb, `freshness_ts`), for external belief writers; the server does not read or write it. On an existing volume, `bulletproof-memory-init postgres` or `db/apply-schema.sh` adds it (idempotent).

#### Changed

- **Breaking for npm users on Node.js 20: `@bulletproofsoftware/memory-mcp` now needs Node.js 22
  or newer.** `better-sqlite3` 12.11.1 → 13.2.0 (Dependabot #36) declares `engines.node >=22`,
  so the package's `engines.node` moves from `>=20.0.0` to `>=22` and `docs/INSTALL.md` says
  Node.js 22+. The compose stack is unaffected: its image runs `node:26-slim`, and CI already
  runs Node 22. 13.x ships its Node-API binaries inside the package, so `prebuild-install`,
  `bindings` and their 28 transitive packages leave the runtime tree (147 → 118 npm
  components); `docs/SBOM.md` and the CycloneDX file describe the new tree.

## 1.1.31 — 2026-12-09

### Added

- Optional signed caller identity for the A2A bridge, for an a2a-gateway (1.2.17 or later) that
  has bulletproof-authz-broker (AAB) turned on. With `AAB_AGENT_KEY_FILE` and
  `AAB_AGENT_CLASS` set, every gateway `POST` carries `X-AAB-Principal`: a `did:key` (Ed25519)
  and a short-lived EdDSA proof of possession, reproduced byte for byte from the broker's own
  test vector. A configured but unusable key fails every gateway call closed without dialing.
  Off by default (#83). Settings in `packages/mcp-server/docs/CONFIGURATION.md`.

### Security

- The signing key's 0600 check and the read go through one file descriptor (CodeQL
  `js/file-system-race`).
- A maintenance release from v1.1.30: nothing else from main, and no dependency changes, so the
  14-day cooldown is not involved.

## 1.1.30 — 2026-12-07

### Security

- cross-spawn 7.0.6 → 7.1.1 in the MCP server (CVE-2026-137197 HIGH, CVE-2026-137198 HIGH,
  CVE-2026-137199 CRITICAL). A maintenance release from v1.1.29; nothing else from main (the
  memory journal and the Node 22 requirement stay unreleased). The fix is younger than the
  14-day cooldown; shipped under the owner's 2026-12-07 exception, scoped to this package and
  version.

## 1.1.29 — 2026-11-30 Standalone without a build: compose pulls the release images, Claude Code connects in one command

### Changed

- **`docker-compose.yml` runs the published release images instead of building them** (#51):
  `ghcr.io/bulletproofsoftware-ai/bulletproof-memory-mcp-server:1.1.29` and
  `…/bulletproof-memory-dashboard:1.1.29`, each pinned by the digest of its multi-platform
  index (linux/amd64 + linux/arm64). `install.sh` and the docs no longer pass `--build`.
- **Dependencies** (Dependabot, #55, #54/#58, #60, #63): npm `neo4j-driver`,
  `neo4j-driver-bolt-connection` and `neo4j-driver-core` 6.3.0 → 6.3.2; Python `fastapi`
  0.140.0 → 0.165.0, `pyyaml` 6.0.3 → 6.0.4, `python-multipart` 0.0.33 → 0.0.34; dev-only
  `fast-check` (#61). `docs/SBOM.md` and the CycloneDX file describe 1.1.29.
- `docs/SECURITY-ACCEPTED-RISK.md` is regenerated from the 1.1.29 images.
- **The Claude Code hooks and `init/backup-qdrant.sh` read the `.env` that `install.sh`
  writes.** With `BPM_ENV_FILE` unset they read `<checkout>/.env`, then
  `~/.bulletproof-memory/.env`; before, they read only `~/.bulletproof-memory/.env`, which
  `install.sh` never writes, so on a standalone install the hooks found no Qdrant key and
  recalled nothing. `BPM_ENV_FILE` still wins when set.

### Documentation

- **Claude Code connects without a build.** New `integrations/claude-code/mcp-stdio.sh` runs a
  stdio copy of the server inside the stack's running `mcp-server` container (the published
  image) and passes the client's directory as `CLAUDE_PROJECT` (inside the container the
  server's own directory is `/app`, which would scope every memory to "app"). README,
  `docs/HOW-TO-USE.md`, the MCP server README and `install.sh`'s closing message give one
  command: `claude mcp add --scope user bulletproof-memory -- "$PWD/integrations/claude-code/mcp-stdio.sh"`.
  No `npm ci` / `npm run build` is needed. The source build stays documented for other clients.

- README and `docs/HOW-TO-USE.md` say which MCP registration names the Bulletproof suite accepts:
  `bulletproof-memory` (the documented name) and `claude-memory`. conductor-kernel, conductor-dev
  and the governance plugin now accept both tool prefixes (`mcp__bulletproof-memory__*`,
  `mcp__claude-memory__*`); before, they recognised only `claude-memory`.

## 1.1.28 — 2026-11-28 Standalone defaults: the A2A gateway on 8100, every image pinned

### Changed
- **`A2A_GATEWAY_URL` defaults to `http://127.0.0.1:8100`** (it was `:8420`), the port
  bulletproof-a2a-gateway listens on by default, so the two meet without configuration.
  An explicit `A2A_GATEWAY_URL` is unaffected. The same fallback moves in
  `credential-hosts.ts`, `packages/mcp-server/.env.example`, the docs and the tests.
- **`postgres` is pinned by digest** (`pgvector/pgvector:pg16@sha256:484e8380…`, the image
  `pg16` named on 2026-11-28), like the other images in `docker-compose.yml`.
- README: a Ports paragraph (every host port and its `.env` variable, a link to the suite's
  shared port table) and the suite's current `components.lock` pin (`v1.1.27`).
- **The two images this repo builds pin their base by digest**: `packages/mcp-server` on
  `node:26-slim@sha256:abe7e5a8…`, `packages/dashboard` on `python:3.14-slim@sha256:f57c4c23…`
  (the images those tags named on 2026-11-28).
- README: the suite's v1.0.0 is published and pins v1.1.27 (#48).

## 1.1.27 — 2026-11-24 What an install does not have is not shown as a fault

### Changed
- **`/health`: n8n is optional, like Memgraph.** Without `N8N_HEALTH_URL` it reads
  `"disabled"` (it read `"unreachable"`, and nothing was dialled either way). The memory
  stack's own compose file sets the URL, so a standalone install still shows n8n.
- **Dashboard: a service the install does not use is not shown.** The Dashboard and Analytics
  health lines show n8n only when it is configured, and the System page gives no card to a
  service that reads `"disabled"` (n8n, Memgraph). A configured service that is down still
  shows red.
- **Analytics: no tile for a collection the store does not have.** Those collections are named
  once in "Not used by this install: ..." instead of a tile each reading "not in this store".
  A count that could not be read keeps its tile, and when Qdrant gave no collection list
  every tile stays (nothing is known).
- **Dashboard: the sidebar runs the page's full height.** Its white column and right-hand
  line are painted on the layout too, as the home app's shell does, so a long page in a frame
  sized to its height, or a full-page capture, no longer shows it ending part-way down.

## 1.1.26 — 2026-11-24 Light theme to match the BPS.ai dashboard (W24)

### Changed
- **Dashboard: every page uses the home app's light theme** (`packages/dashboard/app/templates`).
  The pages are shown inside the BulletproofSoftware.ai frame at `/memory/` and in their own
  tab, and now look like the home app around them: its paper `#f8fafc`, white surfaces, ink
  `#0f1b2d`, lines `#dbe3ee` and blue `#3b82f6` (links and text in `#1d4ed8`), its type stack
  (IBM Plex Sans, then the system font), and `color-scheme: light`. The sidebar, panels,
  tables, tags, badges, the modal backdrop and the sign-in page are light; no background
  is dark. There is no dark theme and no switch.
- **Dashboard: charts are readable on light.** Chart.js tick, axis and legend text is
  `#44546b` and grid lines `#dbe3ee`, set once in `layout.html`; the doughnut legends no
  longer force a near-white label colour.
- No behaviour, route, API or dependency changed. `tests/test_light_theme.py` checks the
  tokens, that no old dark colour is left in any template, and the chart defaults.

## 1.1.25 — 2026-11-23 No number the dashboard could not read is shown as 0

### Fixed
- **Dashboard: `/api/stats` never turns a number it could not read into 0**
  (`packages/dashboard/app/main.py`, `api_stats`, `get_collection_count`). A count Qdrant
  did not answer is `null`, and so are the numbers taken from a scroll that failed
  (meta-memories, stale, conflicts) and the transcript pipeline when memory Postgres did
  not answer. `unread` names each of them; `collections_answered` is false when Qdrant
  gave no collection list. A collection Qdrant listed without it is absent from `counts`
  (not in the store), and a tier collection, or a long-term collection's breakdowns and
  scroll, that does not exist counts 0. Before, each of these read 0.
- **Dashboard: the Dashboard and Analytics pages say what could not be read.** A card
  reads "could not be read" or "not in this store", never 0 for an unknown, and one line
  names what `/api/stats` could not read.
- **Dashboard: the Memories page says when Qdrant did not answer.** `/api/memories`
  answers 503 "Qdrant did not answer" when neither the count, nor a page, nor the
  collection list came back, instead of an empty table; Qdrant's "Not found: Collection"
  is an answer (0 memories), any other 404 is not.

### Changed
- **`/api/stats` and `/api/memories` may return `null` numbers.** A caller of the
  read-only token (`GET /api/stats`) must accept `null` in `counts`, `tier_counts`,
  `type_breakdown`, `sensitivity`, `corpora`, `conflict_count`, `meta_count`,
  `stale_count`, `hot_count` and `pipeline`; `top_projects`, `timeline` and `top_accessed`
  are empty when the scroll failed, which `unread` tells apart from an empty store.
  `/api/memories` may return `total` and `total_pages` null, with `has_more`. An answer
  with anything unread is cached for 10 s instead of 60 s.

## 1.1.24 — 2026-11-23 The dashboard inside a front door's frame

### Added
- **Dashboard: shown inside a front door's frame, under a path prefix**
  (`packages/dashboard/app/main.py`, `app/templates/`). `DASHBOARD_BASE_PATH` (for
  example `/memory`) is the prefix a front door strips before it relays. The routes and
  the auth rules keep matching the unprefixed paths. The pages write every link, fetch and
  redirect under the prefix, and the cookie's `Path` too. Empty, the default: the pages
  are as before.
- **Dashboard: read-only mode.** `DASHBOARD_READ_ONLY=true` refuses `PUT`, `PATCH` and
  `DELETE` with 403 before any route runs, and the Memories page shows no Edit or Delete.
- **Dashboard: the Tiers, Knowledge, Governance and Sessions pages say what is empty.**
  One line names the collections that hold items, exist empty, do not exist in the store,
  or could not be read. A collection is called missing only when Qdrant answered with its
  listing; when it did not, the line says so (and the failed listing is no longer cached
  for 60 s), and `/api/collections` and `/api/collection/{name}` answer 503. A count
  Qdrant did not answer is -1 ("could not be read"), not 0. The Search page says when Ollama fails the health check or the embedding
  call, since search needs it for the query's vector.

### Changed
- **Dashboard: no trailing-slash redirect.** `/memories/` was redirected by Starlette to an
  absolute URL built from the request, without a front door's prefix; it is now 404.

### Security
- **Dashboard: framing only by its own origin.** Every answer carries
  `Content-Security-Policy: frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`.
  Before, it sent neither, so any site could frame it.
- **Dashboard: no script from another origin.** Chart.js 4.4.7 and d3 7.9.0 are served
  from `/static/vendor/`: the unchanged files from their npm releases, pinned by SHA-384.
  htmx, loaded from unpkg on every page and used by none, is removed. On a front door's
  origin, a CDN's script would have run with that origin's signed-in session.

## 1.1.23 — 2026-11-23 Code Hardener findings

### Security
- **npm `hono` 4.13.13 → 4.13.16 and `@hono/node-server` 2.1.5 → 2.1.6**, transitive
  dependencies of the MCP SDK. These are the first versions that close 7 CVEs
  (CVE-2026-126210, CVE-2026-126343, CVE-2026-126355 to CVE-2026-126359). `package.json`
  `overrides` sets them as floors (`^4.13.16`, `^2.1.6`), so later patches are not blocked.
  `package-lock.json` changes only these two entries; docs/SBOM.md and the CycloneDX file
  were updated in place.

### Fixed
- **The procedure tool substitutes context variables literally.** A context key with
  regular-expression syntax (such as `a.b(`) made the tool fail with "Invalid regular
  expression", and `$&` in a value was expanded to the matched text. Each `$key` in a
  step's command template is now replaced by the value exactly as given.
- **Requests to Qdrant and Ollama have a time limit.** A Qdrant or Ollama that accepted the
  connection and never answered left the tool waiting with no limit of its own. Each
  request now ends after a bound and takes the failure path an unreachable backend already
  takes: Qdrant 30 s (the collection count and the stigmergy tools) and 120 s for the
  requests that create collections and write points (`?wait=true`); Ollama embeddings 60 s;
  Ollama generate 120 s (the classifier and the DX tooling's transcription request), since
  a cold model load is slow. On Node before 20.3, which lacks `AbortSignal.any`, a
  stigmergy Qdrant call given its own abort signal keeps only that signal, without the
  30 s limit; no caller passes one today.
- **The dashboard's Postgres pools have a statement time limit.** Both pools (decisions and
  memory, 3 connections each) set `command_timeout=30`. A Postgres that accepts and never
  answers used to hold every slot, after which every page that uses the database waited
  with no limit; now each statement fails after 30 s and the slot comes free.

### Changed
- **Dependabot waits 14 days after a release before proposing it** (`cooldown:
  { default-days: 14 }`) on all five entries in `.github/dependabot.yml` (npm, pip, both
  Docker images, GitHub Actions).

### Tests
- `packages/mcp-server/tests/fetch-timeouts.test.ts` (7) and
  `tests/procedure-template-literal.test.ts` (2): all 9 fail against the previous source
  and pass now.
- `packages/dashboard/tests/test_secret_files.py` pins `command_timeout=30` on both pools.
- `packages/dashboard/tests/test_backend_answer_leak.py`: `test_echoes_credential_itself`
  failed when it ran after `test_secret_files.py`, because other tests pop `secret_files`
  from `sys.modules` and the test patched a different copy from the one `backend_errors`
  reads. It now patches `backend_errors.secret_files` and passes in either order.

## 1.1.22 — 2026-11-20 the dashboard trusts a front door's identity header

### Added
- **Sign-in at a front door for the dashboard (trusted header), off by default.** A
  front door that signs the user in itself (the bulletproofsoftware stack's Caddy) can pass
  the signed-in name in a header, and the dashboard accepts it without a second login.
  - **The file.** `DASHBOARD_TRUSTED_HEADER_FILE` names a regular file with one link (no
    symbolic link in its path, no second hard link), owned by uid 0, with no setuid,
    setgid, sticky, group or other execute, or group or other write bit (anyone may read
    it: a header name is not a secret), in directories that are each owned by root and
    not writable by group or others, or sticky. It holds exactly one header name
    (`^[A-Za-z0-9-]{1,64}$`; names clients or proxies set themselves, such as
    `Authorization` or `X-Forwarded-For`, are refused). It is read once at start.
  - **Start refused** when the file or a directory breaks a rule, and, with the mode on,
    when `DASHBOARD_USER` (or `DASHBOARD_USER_FILE`) is not set explicitly (it no longer
    defaults to `admin` in this mode), when `FORWARDED_ALLOW_IPS` is set in the
    environment, or when `DASHBOARD_TRUSTED_HEADER` is. It never falls back to "on".
  - **Who is trusted.** The header counts only on a connection whose TCP peer is
    127.0.0.1 or ::1, and only when its value equals `DASHBOARD_USER` (constant-time);
    any other value, an empty one or two copies count as no header. Every process that
    can open a loopback connection to the dashboard is therefore trusted as the operator,
    including a relay in its network namespace and every client that relay accepts: the
    relay must accept only the front door, and the front door must strip any client-sent
    copy of the header and set it itself, only for the operator's account. Host
    networking, `container:` or `service:` networks, some rootless runtimes and
    port-forwards can deliver host connections as 127.0.0.1; do not publish the port in
    this mode without checking.
  - **The header is the only way in.** It is checked on every request and no cookie is
    issued from it. With the mode on, a dashboard cookie is not accepted (not even one
    made before), `GET /login` and `POST /login` answer 403, and `/logout` is harmless:
    signing out happens at the front door.

  Details in the Administrator Guide,
  [Dashboard: read-only panel token and Memgraph probe](docs/ADMINISTRATOR.md#dashboard-read-only-panel-token-and-memgraph-probe);
  the known limitations (anything that can connect from loopback is trusted, no secret
  of its own, the stack's home app as a loopback peer, the file readable by anyone) are
  in SECURITY.md.

### Changed
- **The dashboard image runs uvicorn with `--no-proxy-headers`.** `request.client` is
  now always the TCP peer: uvicorn no longer replaces it with an address from
  `X-Forwarded-For` sent by a peer at 127.0.0.1 or ::1 (or any peer `FORWARDED_ALLOW_IPS`
  names). **What an existing setup can notice:** behind a proxy on the dashboard's own
  loopback, uvicorn's access log shows the proxy's address instead of the client's, and
  `X-Forwarded-Proto` no longer changes the request scheme. The one absolute URL the
  dashboard builds is Starlette's trailing-slash redirect (`redirect_slashes`, on by
  default): behind a TLS proxy on loopback, `GET /memories/` now redirects to
  `http://<host>/memories` instead of `https://<host>/memories` (a front door that
  redirects http to https brings the browser back; the dashboard's own links have no
  trailing slash). Behind a published port under rootful Docker nothing changes: that
  peer is the bridge gateway, which was never trusted.
- **Dependencies:** npm `@modelcontextprotocol/sdk` 1.32.1 → 1.32.2 (declared `^1.32.2`)
  and Python `python-multipart` 0.0.32 → 0.0.33, merged from Dependabot after 1.1.21
  (#24, #3). docs/SBOM.md and the CycloneDX file were updated in place.

### Tests
- `packages/dashboard/tests/test_trusted_header.py`: mode off, the configured user from
  127.0.0.1 and ::1 on every route the cookie login opens, other values, other peers,
  forged `X-Forwarded-For` (bare, through uvicorn's proxy middleware, and through the
  image's own CMD parsed by uvicorn's CLI and loaded by `uvicorn.Config`), two copies, a
  cookie made before the mode was on, the password form refused, the file rules (owner,
  mode bits, hard and symbolic links, every directory of the path, bad, reserved or
  empty names), `DASHBOARD_USER` unset, `FORWARDED_ALLOW_IPS` set, and logout. Of 39
  mutants of the checks, 38 are killed by the suite; the survivor removes a check that
  can no longer be reached (an empty `DASHBOARD_USER` is refused earlier), kept as a
  guard.

## 1.1.21 — 2026-11-18 the import script stays in its own stack, the Memories page lists a fresh install

### Fixed
- **The Memories page shows its rows on a fresh install** (1.1.19 known issue).
  `GET /api/memories` asked Qdrant to order the scroll by `created_at`; the index on that
  field is a keyword index, Qdrant refuses to order by it, and the page read the refusal
  as an empty list until another column was clicked. The dashboard now reads the id and
  `created_at` of every match (1000 at a time), sorts them itself and fetches only the
  page's points whole, as the Decisions page already does. Memories with no `created_at`
  sort as the oldest. **Cost:** every view of the page in time order scans the ids of the
  whole collection; on a store of a hundred thousand memories that is about a hundred
  small requests per view. The index type was not changed.
- **`workflows/import-workflows.sh` no longer falls back to a container named `n8n`**
  (1.1.19 known issue). When `docker compose ps -q n8n` fails or prints nothing and
  `N8N_CONTAINER` is not set, the script stops with an error that says what to check; it
  used to import and activate the workflows in whatever container was called `n8n`, which
  on a host with another n8n is somebody else's instance. The project-id lookup had the
  same fallback to a container named `postgres`; it now asks this compose project's
  postgres only, and imports without a project id when there is none.
  **What an existing setup can notice:** a script run from outside the directory that
  holds `docker-compose.yml`, which worked only because the container happened to be
  called `n8n`, now needs `N8N_CONTAINER` set or the right directory.
- **The Memories page's scan stops when Qdrant's scroll does not end.** The scan added for
  the fix above followed `next_page_offset` without a limit: an answer that named the same
  offset again made one page view loop for ever. A scroll that names an offset it named
  before, or that is longer than 2000 requests (two million memories), now gives an empty
  page and the log line `Memories: Qdrant's scroll did not end`. Found by the Codex audit
  after the merge.

## 1.1.20 — 2026-11-17 credentials from files, a store initialiser, no backend text, no credential returned as data

Running the server and the dashboard in a hardened container: credentials from files,
opt-in placeholder refusal, a read-only panel token, a store initialiser that needs only
Node, Rekor publication that can be switched off, proof-engine state on a volume, and a
launcher contract. Every new behaviour is opt-in; with none of the new variables set,
nothing changes except the bin fix below. The details are in the Administrator Guide,
[Running in a hardened container](docs/ADMINISTRATOR.md#running-in-a-hardened-container).

### Upgrade notes: changes that break an existing setup
- **The `bulletproof-memory` bin now starts the server.** Through the symlink npm installs,
  it compared the link's path with its own and exited 0 without running anything. A
  configuration that invoked the bin and relied on nothing happening will now get a
  running server; `node dist/index.js` is unchanged.

### Changes to existing behaviour (with none of the new variables set)
- **Error text from stores and gateways is no longer passed on.** It used to reach MCP tool
  results, thrown errors, stderr and dashboard responses. Now:
  - Qdrant errors read `Qdrant error: <status> (<METHOD> <path template>)`, without the
    response body. This covers `qdrantRequest`, the stigmergy tools, `getPoint` and the
    erasure paths. Rekor errors read `Rekor responded <status>`.
  - A SUCCESSFUL answer that is not JSON, or not the shape of its operation (a point id
    that is not a UUID or an unsigned integer, a count that is not a number, ...), reads
    `Qdrant error: <status> malformed answer (<METHOD> <path template>)`; it used to be a
    `SyntaxError` quoting the body, or the value itself passed on as if it were an answer.
    Rekor: `Rekor answer unusable (malformed answer)`. An Ollama embedding that is not a
    list of numbers stores nothing (`Failed to generate embedding`).
  - PostgreSQL errors read `postgres query failed (SQLSTATE <code>)` or `(<errno>)`, without
    the driver's message. This covers the COLD tier, the mirror (stderr and
    `mirrorStats.lastError`), recall traces (the feedback error and the strip error) and
    the polarity transactions.
  - A SUCCESSFUL, well-formed answer that carries, as data, a credential the process holds
    (in a memory's content, an agent card's name, a job's output, a row's cell) is refused
    whole: `Qdrant error: <status> credential in answer (<METHOD> <path template>)`,
    `postgres query failed (credential in answer)`; an A2A gateway answer is dropped like
    a body that is not JSON. It used to be returned as data. **What an existing install
    can notice:** a stored memory whose text contains the server's own Qdrant key, gateway
    key, governance key or PostgreSQL password (8 characters or more, in any covered
    encoding) makes every read that returns it fail until that point is deleted in Qdrant
    itself (the dashboard reads a memory before it deletes it, and is refused too); a
    key that is an ordinary word of 8 or more characters does the same for every memory
    that contains the word. Use generated keys. The dashboard applies the same rule.
  - Memgraph tool errors read `Memgraph query failed (query exception | <class>)`.
  - The operator's stderr lines carry the same codes (`rawErrorMessage` no longer returns
    the message).
- **A2A gateway:**
  - The body of an error answer is discarded, so a failed invoke reports the status and
    "the gateway's own detail is not relayed" rather than the gateway's `detail`.
  - A transport failure reads `transport failure (<ECONNREFUSED|timeout|...>)`.
  - A 2xx body that is not JSON is dropped (`bodyText` is always null). A failed job's
    error text is not relayed (its length is); a `job_id` that is not a uuid4 is neither
    quoted nor recorded (`job_id: null`); a job status outside `pending | running |
    completed | failed` is recorded as `other`. The completed job's output is relayed as
    before: it is the answer.
- **Dashboard:** `/api/decisions` and the other Qdrant-backed routes answer `Qdrant error:
  Qdrant answered an error`, not Qdrant's text, for a 2xx answer that is not JSON or not
  the shape of its operation too. The Postgres, Ollama and audit log lines carry a code
  only. An exception that escapes a route is answered 500 `{"error": "Internal error"}`
  and logged as `Unhandled error in <METHOD> <route>: <class>`, never with its traceback.
- **Bash initialisers** (`init/init-qdrant.sh`, `init-collections-v3.sh`,
  `init-session-transcripts.sh`, `init-evo-indexes.sh`) print `HTTP <code>` per request
  instead of Qdrant's answers.
- **Redirects:** requests that carry the Qdrant key or the gateway key now refuse a redirect
  (`redirect: "error"`). They used to follow one. The dashboard's `httpx` calls set
  `follow_redirects=False` explicitly; that was already httpx's default.
- **Unchanged:** a credential from the plain variable is not host-checked unless its
  `<NAME>_ALLOWED_HOSTS` is set. A `*_FILE` credential, new in this release, is bound to
  the defaults in the Administrator Guide, "Where a credential may be sent".

### Added
- **`<NAME>_FILE` for every credential.** Server: `QDRANT_API_KEY`, `GOVERNANCE_API_KEY`,
  `CLAUDE_MEMORY_PG_PASSWORD`, `A2A_GATEWAY_API_KEY`, `CLAUDE_MEMORY_PG_USER`,
  `CLAUDE_MEMORY_PG_DB`. Dashboard: `DASHBOARD_PASS_HASH`, `SESSION_SECRET`,
  `QDRANT_API_KEY`, `MEMPG_PASSWORD`, `DECISIONS_PG_PASSWORD`, `DASHBOARD_USER`,
  `MEMPG_USER`, `MEMPG_DB`, `DECISIONS_PG_USER`, `DECISIONS_PG_DB`.
  - The value is the file's content with trailing CR/LF removed.
  - Setting both `<NAME>` and `<NAME>_FILE`, or naming a missing, unreadable, non-regular
    or over-64 KiB file, stops the process with one line naming the variable.
  - A value read from a file is not copied into the environment.
  (`src/secret-env.ts`, `app/secret_files.py`)
- **Placeholder refusal, opt-in.** A value from a `*_FILE` is refused when it is empty or
  a known placeholder: `changeme`-style values, `password`, `memory`, `bpm-dev-*`,
  `<template>` slots, and the other forms listed in the guide. `BPM_REQUIRED_VARS` names
  settings that must be set and real, wherever they come from.
- **Dashboard read-only token** (`DASHBOARD_READ_TOKEN_FILE`, file only, 32+ characters):
  `Authorization: Bearer <token>`.
  - Accepted only on `GET /api/stats`, `/api/recent` and `/api/decisions`; 403 everywhere
    else, even next to a session.
  - Constant-time compare, never logged. Other `Authorization` values fall through to the
    session check as before.
  - `/api/stats` carries `conflict_count`; there is no separate conflicts route.
- **`bulletproof-memory-init [all|postgres|qdrant] [--check]`** (`dist/store-init.js`, a
  new bin), with no bash, curl, jq, openssl or credential in argv.
  - Creates the Qdrant collections and indexes `init/run-init.sh` creates.
  - Applies `db/init/*.sql` as a role without superuser, under an advisory lock.
  - `--check` exits 0 only when everything exists.
  - The superuser prerequisite (role, database, four extensions) is documented.
- **`REKOR_ENABLED=false`**: the proof engine never sends a Merkle root to a transparency
  log. An unrecognised value refuses to start.
- **`PROOF_STATE_DIR`**: the proof database and Ed25519 keys on a volume. The server
  generates the private key with Node's crypto when it is absent and derives the public
  key from it; nothing is overwritten. With `PROOF_STATE_DIR` set, a proof engine that
  cannot start stops the server (exit 1); unset, it stays non-fatal as before.
- **`MEMGRAPH_PROBE_ENABLED=false`** (dashboard): `/health` dials nothing and reports
  `"memgraph": "disabled"`.
- **`start()`** exported from `dist/index.js` for launchers that import rather than exec;
  settings must be in `process.env` before the import.

### Security (review of the above, before release)
- **The initialiser sends credentials only to allowed hosts:**
  - `BPM_INIT_ALLOWED_HOSTS` (default `localhost`, `127.0.0.1`, `::1`) is checked before
    any credential is read.
  - `QDRANT_URL` must be http(s) with no userinfo.
  - A superuser Postgres role is refused first.
- **File-backed credentials are sent only to allowed hosts** (`<NAME>_ALLOWED_HOSTS`;
  defaults loopback plus `qdrant` or `postgres`), checked before any secret file is read.
  The rule and its cases are shared by the server and the dashboard.
- **No backend text anywhere** (`src/backend-error.ts`, `app/backend_errors.py`): see
  "Changes to existing behaviour" above. Successful answers too: every 2xx body is read,
  parsed and shape-checked behind one boundary (`readJsonAnswer`, `qdrantAnswerOk`;
  `qdrant_answer_ok` in the dashboard). The sites, per backend, are listed in the
  Administrator Guide, "Where backend text could appear".
- **A credential cannot come back as data** (independent review, HIGH: an A2A agent card
  whose `name` was the gateway key reached the `a2a_protocol` discover result). A
  well-formed answer that contains a credential the process holds, raw or URL-encoded, as
  hexadecimal, as JSON text, as a number written with its digits, or as base64 or base64url
  at any alignment, is refused whole
  at the same boundary (`echoesCredential`; `echoes_credential` in the dashboard), for
  Qdrant, the A2A gateway, PostgreSQL rows, Ollama and Rekor alike, and for every held
  credential whichever backend it was sent to. Not covered, and why: `SECURITY.md`,
  "Known limitations".
- **The initialiser's `--check` verifies each object's kind.** A table must have relkind
  `r`/`p`, an index `i`/`I` on its declared table, and the function `prokind` `f` with the
  declared input types and argument names. A stand-in of the right name no longer
  passes. It still issues `SELECT`s only.
- **No backend text in the initialiser's output.** Only HTTP status, SQLSTATE or errno
  codes are printed, because a server could reflect the key it received.
- **Secret files:** refused when `mode & 0o007` or `mode & 0o022` is non-zero (group read
  allowed), checked on the opened descriptor. Server and dashboard alike.
  - **No symbolic link in any component of a `*_FILE` path**, the file or any directory
    above it. A `..` component is refused, and the refusal names the component that is
    a link (never the content).
    - The dashboard walks the path with `openat` and `O_DIRECTORY | O_NOFOLLOW`.
    - The server (`src/no-follow-path.ts`; Node has no `openat`) opens each directory
      `O_NOFOLLOW` and records its device and inode, opens the file `O_NOFOLLOW`, then
      re-checks the path and every directory.
    - On macOS give `/private/tmp/...` rather than `/tmp/...`. Kubernetes Secret volumes
      need a `subPath` mount. See the Administrator Guide.
  - A platform where `O_NOFOLLOW`, `O_NONBLOCK` or `O_DIRECTORY` is not an integer
    refuses every `*_FILE` rather than open without the flag.
- **Concurrent and crashed first starts share one key pair, with no lock.**
  - Only the private key is published: from an unpredictable 0600 temporary, by
    `link(2)`, which never replaces, then the directory is fsynced. A start that loses
    adopts the published key, so a paused generator cannot overwrite another's.
  - The private key, generated, adopted or existing, is opened with `O_NOFOLLOW` and
    refused when `mode & 0o077` is non-zero.
  - The public key is derived from the private key: written when absent (same way, 0644),
    and when present it must match, or the start fails.
  - What a crash leaves is repaired by the next start, never waited on: a temporary older
    than 10 minutes is removed; a private key without its public half gets it.
  - A public key with no private key: while the proof database holds no proofs, it is
    renamed aside (`<name>.orphaned-<ms>-<hex>`, kept) and a new pair is generated; once
    proofs exist, it is refused and nothing is generated or moved.
  - Key paths in subdirectories of `keys/` get their parents created 0700, and stale
    temporaries are swept where the keys live.
  - Nothing at or below `<PROOF_STATE_DIR>/keys` may be a symbolic link. Each key
    directory is opened and checked before anything in it is read, linked or renamed, and
    checked again after; the published name must be the temporary's inode. Refusals are
    `KEY_SYMLINK` and `KEY_PATH_CHANGED`. The package `keys/` without `PROOF_STATE_DIR` is
    read as before.
  - A `keys/.ed25519.generate.lock` from an earlier build is ignored.
  - The proof database is closed when initialisation fails.
- **With `PROOF_STATE_DIR` set, a failed proof engine stops the server** with one line,
  `refusing to start: the proof engine could not initialise its state in PROOF_STATE_DIR:
  <phrase> (<CODE>)`: a fixed phrase and an error code (`EACCES`, `SQLITE_CANTOPEN`,
  `KEY_MODE`, `KEY_MISMATCH`, `KEY_ORPHAN_PUBLIC`, …), at most a key file's base name; no
  path, no message text, never key material.
- **The read token is refused on the public routes too** (`/health`, `/login`, `/logout`,
  `/static`).

### Tests
- New server suites:
  - `tests/secret-files.test.ts` (14 tests) and `tests/secret-placeholders.test.ts`
    (51 tests).
  - `tests/store-init.test.ts` (38 tests; a fake Qdrant over HTTP and a fake pg client).
  - `tests/proof-config.test.ts` (22 tests) and `tests/launcher-contract.test.ts`
    (6 tests).
  - `tests/secret-file-modes.test.ts` (16 tests, sharing
    `tests/fixtures/secret-file-modes.json` with the dashboard's
    `test_secret_file_modes.py`) and `tests/proof-keygen-race.test.ts` (10 tests: a paused
    generator, each crash state, six processes racing on one state directory, and the
    built server against an in-process Qdrant stub with `PROOF_STATE_DIR` unwritable) and
    `tests/proof-keys-hardening.test.ts` (22 tests: key modes, directory fsync, orphaned
    public key, the fatal line's phrases, subdirectories, the closed database).
  - `tests/secret-open-flags.test.ts` (6 tests; `node:fs` mocked without `O_NOFOLLOW` or
    `O_NONBLOCK`).
  - `tests/fixtures/secret-placeholders.json` is shared with the dashboard suite, so both
    placeholder rules stay identical.
  - `tests/secret-file-paths.test.ts` (20 tests) and the dashboard's
    `test_secret_file_paths.py` (20 tests) share `tests/fixtures/secret-file-paths.json`
    (19 path cases: linked parents, a Kubernetes `..data` link, link chains, dangling
    links, `..`, ENOENT/ENOTDIR/EACCES, relative paths), plus the macOS `/tmp` case.
  - `tests/no-follow-path.test.ts` (6 tests; a directory swapped for a link while the
    file is opened), `tests/proof-keys-no-symlink.test.ts` (8 tests), and the
    `--check` kind, table and signature cases in `tests/store-init.test.ts`.
- New dashboard suites: `test_secret_files.py`, `test_secret_placeholders.py`,
  `test_read_token.py`, `test_memgraph_probe.py`, `test_secret_file_modes.py`,
  `test_secret_open_flags.py`.
- `tests/memory-migration/store-init/store-init.integration.test.ts` runs the initialiser
  against a live PostgreSQL and Qdrant as a role without superuser.
  - CI's `postgres-schema` job now runs its Postgres half on that job's cluster; a skip
    is not a pass there.
  - Run during development on `pgvector/pgvector:pg16` (PostgreSQL 16.16, pgvector 0.8.7)
    and `qdrant/qdrant:v1.20.0`: 6 passed.
- `tests/init-scripts.test.ts` pinned the default key path as `index.ts` source text; it now
  checks that `src/proof-config.ts` resolves the same `<package>/keys` paths.

## 1.1.19 — 2026-11-14 project-scoped hooks, four images pinned by digest, neo4j-driver 6

The two Low findings assigned to this repository in the 2026-11-13 triage of the 2026-11-10
security review, a major-version update of `neo4j-driver`, and CI changes. The hooks
recall less than before and the pinned n8n can be older than the one an install runs:
read **Upgrade notes** first.

### Upgrade notes: changes that break an existing setup
- **The Claude Code hooks recall less.** A memory, episode or trajectory whose `project`
  is another project's, or that has no `project` field at all, is no longer injected by
  either hook. Entries stored with `project: "global"` or under the current project still
  are. If you relied on the hooks to surface everything in every directory you will see
  fewer results; the `memory_recall` tool with `include_all_projects` still reaches the
  rest.
- **The hooks read `CLAUDE_PROJECT`.** When it is set it names the project, as it does in
  the MCP server; otherwise the directory name is used (`prompt-memory-recall.sh` takes it
  from the hook payload's `cwd`).
- **`docker compose pull` no longer moves qdrant, ollama, n8n or memgraph.** They stay on
  the pinned versions until `docker-compose.yml` is edited.
- **n8n may be older than the one an install is running.** An install that pulled
  `:latest` after 2026-10-30 runs a newer n8n than 2.45.7 (2.47.x was `latest` on
  2026-11-12). Recreating the `n8n` service from this file puts an older n8n on a data
  volume a newer one has migrated, and n8n may refuse to start. Such an install should set
  the tag and digest of the version it already runs. The same applies to ollama (0.40.16
  was `latest` on 2026-11-09), where no stored data depends on the version. qdrant v1.20.0
  and memgraph 3.14.0 are what `:latest` still pointed at on 2026-11-13.
- **d3 is 7.9.0.** The dashboard's graph page loaded d3 from a URL that has served 7.9.2
  since 2026-11-03. The script now comes from `cdn.jsdelivr.net` (already used for
  chart.js) instead of `d3js.org`, which has no per-version URL.

### Security
- **Triage row 8: the Claude Code hooks searched Qdrant with no project filter** (#17), so
  a memory, episode or trajectory stored under any project was injected into every
  session. `integrations/claude-code/hooks/load-project-memory.sh` and
  `prompt-memory-recall.sh` now send, on every search (one in the first, three in the
  second), the filter `memory_recall` applies: `payload.project` is the current project or
  `global`.
- **Triage row 11: four images ran from `:latest` and d3 was loaded with no integrity
  hash** (#17). `docker-compose.yml` names a version and its registry digest for qdrant
  (`v1.20.0`), ollama (`0.40.13`), n8n (`2.45.7`) and memgraph (`3.14.0`).
  `packages/dashboard/app/templates/graph.html` loads d3 by exact version with a sha384
  hash and `crossorigin="anonymous"`. `pgvector/pgvector:pg16` is a moving tag too; it was
  not one of the four in the finding and is unchanged.

### Changed
- **Dependencies** (#8). MCP server: `neo4j-driver` 5.28.3 → 6.3.0 (with
  `neo4j-driver-bolt-connection` 6.3.0 and `neo4j-driver-core` 6.3.0). The driver is
  imported by two files only, `scripts/self-test.ts` and
  `scripts/migrations/stage-12/lib/memgraph-driver.ts`; the runtime `graph_*` tools use
  `docker exec … mgconsole` and never load it.

### Tests
- **CI runs on the organization's self-hosted runner, without Docker** (#14), when the
  repository variables `BP_RUNNER_LINUX` and `BP_RUNNER_LINUX_SUDO` are set; deleting them
  returns CI to GitHub-hosted runners. `dashboard` no longer runs in a `python:3.14-slim`
  container: it sets up Python 3.14 and Node 22 and runs the same suite. `postgres-schema`
  no longer uses a `services:` container: it installs PostgreSQL 16 and pgvector from
  Ubuntu 24.04's packages and starts a throwaway cluster. The schema is therefore proven
  on Ubuntu's PostgreSQL 16 with pgvector 0.6.0, not on the `pgvector/pgvector:pg16` image
  `docker-compose.yml` uses, and the dashboard suite runs on Ubuntu rather than on the
  Dockerfile's base image. CodeQL `analyze` stays GitHub-hosted.
- **CI job `graph-integration`** (#15) runs
  `tests/memory-migration/stage-12/memgraph-bolt.integration.test.ts` (4 tests) on
  GitHub-hosted `ubuntu-24.04` against a Memgraph `3.14.0` service container pinned by
  digest: a Bolt round trip through the repository's driver wrapper. No CI job opened a
  Bolt connection before. The tests run only when `MEMGRAPH_URI` is set; in the job a skip
  fails. It covers the driver, not the runtime `graph_*` tools, and not authentication
  against a Memgraph with users.
- New (#17): `packages/mcp-server/tests/hook-project-scope.test.ts` (5 tests; runs both
  hook scripts against a fake Ollama and Qdrant) and
  `packages/dashboard/tests/test_supply_chain_pins.py` (8 tests).

### Docs
- `README.md`, `docs/ADMINISTRATOR.md` and `docs/SBOM.md` describe the four pinned images
  (#17).
- **SBOM.** `docs/SBOM.md` and `docs/mcp-server.cyclonedx.json` list the versions this
  release locks. The three changed components were edited in place from
  `package-lock.json` rather than by a fresh Trivy run; the other 144 npm components were
  re-checked against the lock (version and SHA-512).

### Measured after the merges (2026-11-13, throwaway stack, near-empty stores)
- The stack was started with the four pinned images. `workflows/import-workflows.sh`
  imported and activated 33 of 33 workflows on n8n 2.45.7, and each was run once (31 from
  their schedule trigger in manual mode, 2 by webhook): 24 ended without a node error, 9
  ended in error (see **Known issues**). No output was compared with an expected value and
  no schedule fired by itself.
- The dashboard was opened in headless Chromium, signed in: all 12 pages answered 200 with
  no console error and no failed request, the graph page with the new d3 script tag
  included. The graph had no nodes, so nothing was drawn with it.

### Known issues (found by that run, not fixed in this release)
- **The Memories page shows no rows on a fresh install.** `/memories` reports the total
  and an empty table until a column header is clicked. `init/init-collections-v3.sh`
  creates the `created_at` index as `keyword`, and Qdrant refuses to order by it.
- **Nine workflows end in error when run from their trigger:**
  - `memory-benchmark-regression`, `memory-compliance-report`, `memory-skill-discovery`:
    the Code node reads `process.env`, which n8n 2.45.7 does not provide.
  - `memory-identity-auto-register-weekly-mon-7am`,
    `memory-nhi-lifecycle-tracker-weekly-mon-730am`,
    `memory-session-recording-sync-daily-6am`: started from the schedule trigger, a Code
    node reads a node that has not run yet. Started from their webhook, all three ended
    without error.
  - `memory-contradiction-check-daily-100am`: `invalid syntax` in the `Check
    Contradictions` request body.
  - `memory-drm-canary-weekly-mon-3am`: stops at the Postgres node until the credential
    from `docs/INSTALL.md` post-install step 1 exists.
  - `agent-output-visual-formatter`: the caller gets its HTML, then the `Save HTML File`
    node fails with `Module 'fs' is disallowed`.
- **`workflows/import-workflows.sh` can pick the wrong container.** When
  `docker compose ps -q n8n` fails and `N8N_CONTAINER` is not set, it falls back to a
  container literally named `n8n`, which may belong to another n8n on the same host.

## 1.1.18 — 2026-11-10 no default secrets, loopback ports, a Decisions page that works

Security fixes from the 2026-11-10 review, two bug fixes and dependency updates. Several
of the changes can stop an existing install from starting or from being reached: read
**Upgrade notes** first.

### Upgrade notes: changes that break an existing setup
- **The stack refuses to start while a secret is empty.** `docker-compose.yml` no longer
  has a default for `QDRANT_API_KEY`, `MEMPG_PASSWORD`, `N8N_ENCRYPTION_KEY`,
  `WEBHOOK_API_KEY` or `GOVERNANCE_API_KEY`; `docker compose up` stops with
  `required variable ... is missing a value` (`SESSION_SECRET` was already required). On an
  install whose `.env` leaves one of them out, put the value the stack was created with
  into `.env` **before** you run `bash init/ensure-secrets.sh`: earlier releases used
  `memory` for `MEMPG_PASSWORD` and `changeme-encryption-key` for `N8N_ENCRYPTION_KEY`, and
  Postgres and n8n reject a newly generated value for data they already hold. The script
  writes a random value only for a line that is missing or empty, and names each value
  that is still a published placeholder so you can rotate it (docs/ADMINISTRATOR.md).
- **Every published port binds `127.0.0.1`.** Qdrant, Postgres, Ollama, n8n, the
  dashboard and Memgraph were published on all interfaces (the MCP governance HTTP port
  already bound loopback). A client on another machine no longer connects until you set
  `BIND_ADDR` in `.env` (`0.0.0.0` or one interface address) and run
  `docker compose up -d`. Do that only behind a firewall or a TLS reverse proxy: Memgraph
  and Ollama have no authentication.
- **The gateway webhook refuses a store that names an id.** `claude-memory-gateway` only
  creates memories now; a request body with `id` fails and nothing is written. Change an
  existing memory through the MCP server. The webhook also rejects every request while
  `WEBHOOK_API_KEY` is empty. Re-import the workflow on an existing install:
  `bash workflows/import-workflows.sh`.
- **A redactor script without a `#!` line no longer runs on Linux.** See Fixed. Add the
  `#!` line to a `BPM_REDACTOR_PATH` script that relied on `/bin/sh` picking it up.
- **Delegation tokens are verified against their claims.** A token whose claims were
  edited after signing, whose `expires_at` does not parse, or whose revocation status
  cannot be read from Qdrant is now invalid. Tokens issued by `signDelegationToken` and
  left unchanged still verify.

### Security
- **No default secrets.** The compose file shipped working defaults (`memory`,
  `changeme-*`) and `.env.example` a published Qdrant key, so an install that never edited
  `.env` ran on values anyone can read. Compose now requires each secret, `.env.example`
  leaves them empty, and `install.sh` creates `.env` with mode 600 and calls the new
  `init/ensure-secrets.sh`, which writes a random 64-hex value for each missing or empty
  one. A value that is already set is never replaced.
- **Loopback by default.** Every `ports:` mapping is `${BIND_ADDR:-127.0.0.1}:...`.
- **Delegation token verification trusted the token's own hash.**
  `verifyDelegationToken` checked the signature against `payload_hash` as sent by the
  caller, so the holder of one genuine token could keep `payload_hash` and
  `signed_payload` and rewrite `scope`, `permissions` or `expires_at`. The digest is now
  recomputed from the token's six claims in the order `signDelegationToken` serialises
  them. Revocation is read from the stored token record instead of the caller's copy, and
  a failed read fails closed (`Revocation status unavailable`); an `expires_at` that does
  not parse counts as expired; a malformed token is rejected before any lookup.
- **Stored XSS in the dashboard.** The Explorer, Sessions and System pages built table
  rows from stored values as HTML. They now build them with `createElement` and
  `textContent`, as the Decisions page does.
- **Gateway webhook.** The key check also requires `WEBHOOK_API_KEY` to be non-empty, so
  an unset key matches nothing, and a caller-supplied `id` is refused: the
  store node replaces the whole payload of the id it is given, so any key holder could
  overwrite an existing memory.

### Fixed
- **A redactor file the kernel cannot exec is refused on every platform.**
  `spawnRedactor` relied on the OS to reject a `BPM_REDACTOR_PATH` file with no `#!` line.
  macOS does (ENOEXEC); on Linux the C library falls back to running the file with
  `/bin/sh`, so a file that is not a program was run as shell commands and its output was
  used as a redacted sample. The file's first bytes are now checked before the spawn
  (`#!`, ELF or Mach-O) and anything else is refused, so macOS and Linux both give no
  sample. This was the 1.1.17 known issue and the `mcp-server` CI failure on Linux.
- **The dashboard's Decisions page failed on every install.** `GET /api/decisions` selected from
  a Postgres table `memory_decisions` that no schema in this repository creates and nothing
  writes, so on the compose stack it answered 500 (`relation "memory_decisions" does not exist`)
  and the page showed "Error". The page now lists what the product stores: the memories in the
  long-term Qdrant collection with type `decision` (`memory_store`) or the tag `decision`, newest
  first, with the project and status filters. A stack with no decisions, or whose collections are
  not created yet, shows the empty state; a Qdrant error is reported as an error. The Impact
  column and the rationale and alternatives rows are gone: a memory has no such fields.
  The dashboard still opens the `DECISIONS_PG_*` connection and reports it as `decisions_db` in
  `/health`; nothing queries it.

### Changed
- **Dependencies.** MCP server: `pg` 8.23.0 → 8.23.1 (with `pg-protocol` 1.16.1,
  `pg-connection-string` 2.14.1 and the optional `pg-cloudflare` 1.4.1); dev-only
  `typescript` 5.9.3 → 7.0.2, which now builds `dist/`. Dashboard: `uvicorn` 0.51.0 →
  0.54.0 and `asyncpg` 0.31.0 → 0.32.0. Workflows: `actions/setup-node` v7.0.0 → v7.1.0.
  In asyncpg 0.32.0 a pool's `min_size` is a floor the pool keeps (the initial size is
  the new `init_size`, which defaults to it), so the dashboard's two pools
  (`min_size=1`) now hold at least one connection open each instead of only starting
  with one.
- **Repository links** point at the `BulletproofSoftwareAI` organization (README, install
  docs, `package.json` `repository` / `homepage` / `bugs`).

### Tests
- **CI job `dashboard`** runs the whole `packages/dashboard/tests` suite in
  `python:3.14-slim`, the image the dashboard's Dockerfile builds from, with Debian's
  `nodejs` for the template DOM harness. Nothing ran these tests on GitHub before.
  `packages/dashboard/tests/requirements.txt` pins pytest 9.1.1 and what it pulls in.
- New: `tests/delegation-token-verify.test.ts` (rewritten claims, stored revocation,
  invalid expiry), `packages/dashboard/tests/test_stack_secrets.py` (no default secret, every
  port on `BIND_ADDR`, `ensure-secrets.sh`), `test_template_xss.py` with
  `template_dom_harness.mjs` (each page renders hostile stored values as text nodes only) and
  `test_decisions.py` (11 cases). `pin-moves-and-overwrites.test.ts` now proves the
  gateway refuses any caller-supplied id; `polarity-backfill.test.ts` proves the refused
  redactor file never ran, and covers an empty file, a native binary and a missing path.
- **CodeQL is skipped, not failed, while code scanning is unavailable.** It needs a
  public repository or Advanced Security. A `gate` job asks the API whether the repository
  is private; the analysis starts by itself once it is public, and the repository variable
  `CODEQL_ON_PRIVATE=true` forces it on.

### Docs
- `docs/INSTALL.md`, `docs/ADMINISTRATOR.md`, `docs/operations.md` and `.env.example`
  describe the required secrets, `BIND_ADDR` and the create-only gateway;
  `packages/dashboard/README.md`, its `.env.example` and `config.yaml` describe the
  Decisions page as it now works.
- **SBOM.** `docs/SBOM.md` and `docs/mcp-server.cyclonedx.json` list the versions this
  release locks. The six changed components were edited in place from
  `package-lock.json` and PyPI rather than by a fresh Trivy run; the other 143 npm
  components were re-checked against the lock (version and SHA-512).

## 1.1.17 — 2026-11-06 the erased texts are every string in the memory except the listed metadata keys

Known issue found after release: a `BPM_REDACTOR_PATH` script without a `#!` line fails to start (ENOEXEC) only on macOS; on Linux the system runs it with `/bin/sh`. The test `R13 … a script without a #! line fails to start (ENOEXEC)` therefore fails on the Linux CI runner. Fixed in 1.1.18: `spawnRedactor` refuses, before the spawn, a file that starts with neither `#!` nor a native binary header (ELF, Mach-O), so macOS and Linux both give no sample and Linux no longer runs the file with `/bin/sh`.

### Known limitations

Found by the final independent re-verify of 1.1.17 and not fixed in this release; MCP-TOOLS.md
(`memory_forget`) and both tool descriptions now state them:
- the keys `deleted` and `flagged_descendants` are treated as id fields at any depth, so a string
  stored under either is not matched as the memory's text;
- a string stored under a metadata key is never matched as the memory's text, whoever set it (a
  free-text `project`, a `*_date` that is not a date, a scratch `task_id`, a `status`, `type` or
  `sensitivity` sent to the dashboard edit API, an `outcome.metrics` entry under such a key), and
  object key names are never matched; the metadata keys are not checked against a fixed list;
- in an audit entry about the erased memory, a recorded change to a metadata field (`project`,
  `type`, `status`, `sensitivity`) keeps its old and new values in plain text;
- a zero-width space (U+200B) or soft hyphen (U+00AD) inside an audit string breaks the
  12-character windows;
- matching lower-cases in the MCP server and applies full Unicode case folding in the dashboard,
  so `ß` written as `SS` is kept by `memory_forget` and hashed by the dashboard Delete.

### Fixed
- **Text in a field the list left out survived an erasure that answered `success: true`.** 1.1.16
  read a fixed list of text fields (`MAIN_TEXT_FIELDS` / `OTHER_TEXT_FIELDS`). Those lists left out
  fields that real writers store:
  - a procedure's and a trajectory's `task_type`, and a procedure's `domain`;
  - a learning's `domain`, `agent` and `error_type`;
  - an episode's `files_modified`, `tools_used` and `agents_invoked`;
  - a memory's `verification_test`.

  The rule is now inverted: the erased texts are every string value anywhere in each erased
  copy's payload, at any depth and in lists, except under a metadata key at any depth
  (`ERASED_TEXT_META_KEYS` / `isErasedTextMetaKey` in TS, `_is_erased_text_meta_key` in the
  dashboard). The metadata keys are:
  - ids: `id`, `*_id`, `*_ids`, and the copy and derived link fields, `deleted` and `flagged_descendants`;
  - times: `timestamp`, `time`, `*_at`, `*_date`;
  - `*_sha256`;
  - where the point sits: `collection`, `*_collection`, `project`;
  - vocabulary keys (their values are not checked against a fixed list): `type`, `memory_type`, `tier`,
    `sensitivity`, `provenance_status`, `temporal_class`, `sector`, `status`, `conflict_status`,
    `gov_approval_status`, `polarity*`.

  A field a writer adds later is erased too. Numbers and booleans hold no text. A string under 12
  characters adds no window, so a short value such as `fact` or `ops` matches nothing. The main
  text (`content`, or without one an episode's `task`, a procedure's `name`, a trajectory's
  `task_description`) keeps the entity rule and, under 12 characters, the whole-word rule, as in
  1.1.16.
- **The dashboard's HTTP 500 message** said "N Qdrant errors". `errors` also holds the audit,
  conflict-reason, pre-edit and recall-trace step errors, including errors from the memory
  Postgres, so the message now says "N step errors (Qdrant or the memory Postgres)".

### Docs
- One exact statement of the rule, "every string in the memory except the listed metadata keys",
  in `packages/dashboard/README.md`, `HOW-TO-USE.md`, `OVERVIEW.md`, `media/system-overview.md`,
  the `memory_forget` and `data_sovereignty` descriptions and `MCP-TOOLS.md`.
- One not-covered list in each of them:
  - a paraphrase or a model's summary in other words;
  - text under 12 characters, except a short content as whole words;
  - a hyphen-less id in free text;
  - `pheromone_trails.task_context`;
  - `recall_trace_result.ignore_reason`;
  - text only the deleted memory held, after a failed step;
  - the opt-in Postgres audit mirror;
  - Postgres cold-tier rows and the other opt-in Postgres mirrors, Memgraph, `memory_links`;
  - anything outside these stores.
- **A re-run after a failed step.** The re-run still strips audit entries that name or quote the
  id, and the pre-edit texts an unstripped edit entry still holds. The memory's own text went with
  the delete, so the re-run cannot find text-only matches. This is documented, not fixed.
- **Dashboard README.** The Delete rewrites `audit.recall_trace` in Postgres; it does not touch the
  other Postgres tables. The `incomplete` (HTTP 500) sentence now matches the code: a copy is still
  readable, or any step reported an error.
- **`data_sovereignty` description.** It now gives the full rule, the not-covered list, and every
  step that makes `success` / `gdpr_compliant` false.
- **Window-set build time** is linear in the erased text: on the test machine a 1 MB memory took
  about 0.7 s and a 5 MB memory 2.7 s to 6.2 s, depending on load.

### Tests
- New `tests/audit-strip-every-string.test.ts` (11 tests):
  - the real procedure, trajectory, learning, episode and `memory_store` writers, one field
    each that the round-11 re-verify found kept;
  - an unknown string field, nested and in a list;
  - every metadata key adds nothing (another memory's audit text holding the value is kept);
  - a short closed-vocabulary value is not a short content;
  - a procedure's short `name`, an episode's short `task` and a trajectory's short
    `task_description` keep the whole-word rule;
  - the quote-stripped entity of a short content (M3);
  - the window boundary: an audit string ending in exactly the erased text's last 12
    characters (M1 / M2).
- Thirteen dashboard cases in six tests: the same writer fields and unknown field, the metadata
  keys, the short main text, the quote-stripped entity (M16), the boundary (M14 / M15), and a
  recall-trace query that quotes the erased id (M17).
- At 1.1.16, 6 of the 11 new TS tests and 6 of the 13 new dashboard cases fail. The rest pin
  behaviour 1.1.16 already had, which no test covered: the metadata keys, the short value, the
  short main text, the entity and the boundary in TS; the metadata keys, the short main text,
  the entity, the boundary and M17 in the dashboard.

## 1.1.16 — 2026-11-06 the 12-character window rule; every text field; recall traces; every step honest

### Fixed
- **Erasure answered success with steps that had failed.** In 1.1.15 some failures were
  dropped:
  - a conflict-reason scan that failed (no test pinned the error);
  - an audit pass or read-back that could not read the log;
  - the scan cap (`MAX_SCAN_PAGES`), which ended the scan silently.

  Now an error from any step is returned, and `success` / `gdpr_compliant` / `ok` are false.
  The steps are: the pre-edit scan, both audit passes, the read-back, the conflict-reason
  scan and write, and the recall-trace sink.
- **A passage quoted from the middle of a memory survived.** The fragment rule hashed a
  string only when the whole string, or one `" | "` part of it, was a fragment. Now every
  12-character window of every erased text goes into a set. Any audit string, at any depth
  and in lists, that holds any of those windows is hashed (`AUDIT_CONTENT_WINDOW`).
  - Both sides are normalized: Unicode NFKC, case folding (lower case in TS, `casefold` in
    the dashboard), whitespace collapsed.
  - The text is also matched with its quote characters removed, as the detector stores a
    model's entity.
  - The check is one pass with a set lookup per position, linear in the string's length.
  - The entity rule and the whole-word rule for contents under 12 characters stay. A string
    holding the first 24 characters always holds a window.
- **Procedures, trajectories and episodes had no text to match.** Erasure read only
  `content` or `task`. It now reads every text field the writers store:
  - `content`;
  - an episode's `task`, `learnings` and `summary`;
  - a procedure's `name`, `steps`, `notes`, `triggers` and `feedback_history`;
  - a trajectory's `task_description`, `execution_trace`, `key_decisions` and `outcome`.

  Every string inside those fields counts, except time fields.
- **Text from before a dashboard edit survived.** The audit log is read first for each edit
  entry that names an erased id. Its `changes.<field>.from` texts and tags join the erased
  texts.
- **Conflict reasons.** They use the same matcher, including a verbatim middle quote. The scan
  touches only memories whose `conflict_related_id` names an erased id.
- **`audit.recall_trace`, the default-on Postgres recall-trace sink, kept every query.**
  `memory_forget`, `cascading_delete` and the dashboard Delete now read every row and hash a
  matching query (`recall_traces_stripped`).
  - A configured sink that is unreachable or cannot be read whole is an error.
  - A missing table holds nothing.
  - An unconfigured sink is skipped.

### Docs
- One exact statement of the rule and of what is not covered, in:
  - `packages/dashboard/README.md`, `HOW-TO-USE.md`, `OVERVIEW.md` and
    `media/system-overview.md`;
  - the `memory_forget` and `data_sovereignty` descriptions;
  - `MCP-TOOLS.md`.
- Not covered:
  - a paraphrase;
  - text under 12 characters, except a short content as whole words;
  - a hyphen-less id in free text;
  - `pheromone_trails.task_context`;
  - `recall_trace_result.ignore_reason`;
  - the opt-in Postgres audit mirror;
  - anything outside these stores.
- Over-strip stated: an audit string about another memory that shares a 12-character run
  with an erased text (a stock phrase) is hashed too. This affects audit text only.
- "A procedure's task" corrected.

### Tests
- New `tests/audit-strip-windows.test.ts` (25 tests):
  - each failing step (T20, T21, T27, T28, the pre-edit scan in forget and in the cascade,
    the scan cap, the recall-trace sink);
  - the recall-trace strip on a fake pg pool, with more than 2 pages, a failure, and a
    missing table;
  - the published conflict resolver quoting a middle passage (T26);
  - `conflict_related_id` honoured (T24);
  - the detector's quote-stripped entity;
  - NFD and full-width text;
  - quote marks removed, and doubled whitespace and newlines collapsed, on the erased side;
  - a 1 MB string;
  - text under 12 characters;
  - the real episode, procedure and trajectory writers (T15, RV10-7);
  - a point holding several main text fields;
  - a tiered copy's tags counted for the root id (T17);
  - a dashboard edit followed by the contradiction check, in forget and in the cascade (RV10-2).
- Fourteen dashboard cases in twelve tests:
  - D2, D12 (each delete checked on its own), D14, D18, D19, RV10D-1a, RV10D-2;
  - whitespace and quote marks on the erased side;
  - several main text fields;
  - a copy's tags;
  - the recall-trace sink on a fake pool, with a match on the second page.
- At 1.1.15, 17 of the 25 new TS tests and 9 of the 14 new dashboard cases fail. The rest pin
  behaviour 1.1.15 already had, which no test covered (T17, T20, T21, T24, T28, the pre-edit
  scans and their twins).
- Two R12/R13 tests use a KEEP text that shares no 12-character window with the erased
  text. The window rule hashes shared phrasing too.
- The stubs gained a scroll-failure hook.

## 1.1.15 — 2026-11-06 audit text is stripped by content as well as by id; the redactor is killed on time

### Fixed
- **Erasure answered `success: true` while the daily contradiction check kept the erased
  text.** Audit stripping matched ids only. The `contradiction_check` call stores an
  80-character `content_preview` of the joined batch, which starts with a stored memory's
  text. The detector's entity in the *other* memory's `CONTRADICTION_CHECK_CYCLE` element is
  the first 5 words of the same text. Neither names the erased id, so both kept the text.

  Now each erased copy's content (or a procedure's task) and tags are read before the
  delete. In every audit entry, named or not, a string is hashed when it, normalized
  (case-folded, whitespace collapsed):
  - holds the first min(length, 24) characters of an erased content (`AUDIT_CONTENT_PREFIX`;
    a content under 12 characters must stand as whole words);
  - equals the detector's first-5-words entity form (`AUDIT_ENTITY_WORDS`);
  - or is, or has a `" | "`-joined part that is (ellipses trimmed), a fragment of at least
    12 characters inside an erased content (`AUDIT_CONTENT_MIN_FRAGMENT`).

  In an entry that names the id, a string equal to one of the memory's tags is hashed too.
  Metadata values are never content-matched. The id rules stay as they were.

  After the rewrite the log is read again: an entry still holding the text is an error, and
  the erasure is not a success. The dashboard Delete does the same.
- **Another memory's conflict reason.** The daily conflict resolver writes its reason into
  the other memory's payload (`conflict_reason`, next to `conflict_related_id`). It is now
  hashed when it quotes the erased id or holds the erased text. The response gives
  `conflict_reasons_stripped`. Same in the dashboard.
- **A redactor that ignores SIGTERM kept its sample, and one that never exits hung the run.**
  `CONFIGURATION.md` said a run longer than 10 s drops the sample, but the code only sent
  SIGTERM. A run past 10 s is now dropped: SIGTERM, then SIGKILL 2 s later. A filter that
  answers SIGTERM by printing and exiting 0 is dropped too. A script without a `#!` line
  (ENOEXEC) is caught and gives no sample, as the comment now says.
- **Stigmergy writes waited for nothing.** `stigmergy-tools.ts` writes, payload updates and
  deletes now send `wait=true`.

### Docs
- `packages/dashboard/README.md`, `HOW-TO-USE.md`, `media/system-overview.md`, `OVERVIEW.md`,
  `MCP-TOOLS.md`, the `memory_forget` and `data_sovereignty` descriptions: the audit rule is
  stated exactly (id or content match), with what is still not covered: a paraphrase, a
  fragment under 12 characters, a hyphen-less id in free text, the Postgres audit mirror.
- `CONFIGURATION.md` (`BPM_REDACTOR_PATH`): SIGTERM, then SIGKILL, and ENOEXEC.

### Tests
- New `tests/audit-strip-content.test.ts` (16 tests):
  - the contradiction check end to end, through the published Build Batches, Check
    Contradictions body, Collect Results, Summarize and Build Audit nodes, the real `detect`
    and the real `logAudit`;
  - the organize workflow's Build Audit Point `cluster_summary` (N14);
  - `memory_store`'s tags (N4) and the tag rule;
  - the content rules, the short-content and entity forms, and metadata;
  - reporting a rewrite that did not stick;
  - `cascading_delete`;
  - an integer id as a JSON number (N5), a second erasure later (N6), 600 entries (N7),
    plural `*_ids` (N1), an upper-case quoted id (N3);
  - a surviving memory's `conflict_reason` through the published resolver's "Tag Memory in
    Qdrant" body;
  - stigmergy `wait=true`.
- Three redactor time-limit tests.
- Twelve dashboard twins (D2-D8, the entity form, and the content, honesty and
  conflict-reason tests). The dashboard's fake Qdrant now handles payload updates and sticky
  writes.
- At 1.1.14, 12 of the 19 new TS tests and 7 of the 12 new dashboard tests fail. The others
  pin behaviour 1.1.14 already had, which no test covered (N1, N3-N7, N14 and their twins).

## 1.1.14 — 2026-11-06 erased text leaves every audit entry; writes wait; cascade after forget

### Fixed
- **Audit text survived an erasure that reported success.** Audit stripping read only
  entries with a top-level `details.content_preview` or `details.changes`, and matched the
  id only in `memory_id`, `original_id` or `cold_id`. The daily contradiction check is active
  by default, and its `CONTRADICTION_CHECK_CYCLE` entry keeps each contradiction in
  `details.details[]` as `existing_memory_id` with `existing_content_preview` (200
  characters of the memory). That entry kept the erased text while `memory_forget` answered
  `success: true`. Free text was never stripped: `memory_verify` notes, a
  `prune_explanation`, an LLM `explanation`, and the conflict resolver's
  `"<action>: <reason> [<id>]"` lines.

  Now every audit entry is read and walked at any depth:
  - An object that names an erased id in any id field (`*_id`, `*_ids`, link lists), at any
    depth and in any spelling, has every text-bearing string under it replaced by
    `<field>_sha256`. A change's `from` / `to` are hashed whatever their type.
  - A free-text string that quotes an erased id becomes `sha256:<digest>`.
  - Ids, numbers, booleans and metadata (action, time, project, sensitivity, collections,
    `retention_expires`) stay.
  - A sibling object about another memory keeps its text.
  - The entry is re-embedded from its action, project and sensitivity only.
  - An erasure's own entries are left as they are.

  The dashboard Delete does the same.
- **A failed second `memory_summarize` pass kept the first.** When a source was erased while
  the summary was written and the rewrite then failed, the first version, with the erased
  text, stayed. The summary is now deleted before the error is returned.
- **Writes did not wait.** The server sent Qdrant writes, deletes and payload updates
  without `wait=true`. The read-back an erasure relies on (its re-scan and re-read, the
  summarize re-check) could then miss a write Qdrant had accepted but not yet applied. All
  three now send `wait=true`.
- **`cascading_delete` after `memory_forget` stopped at "not found".** A root already erased
  still has its derived descendants in `memory_links`. They are now erased. Only an id with
  nothing left and nothing derived from it is "not found".
- **`BPM_REDACTOR_PATH` is run as an executable.** The docs said it was an executable, but
  the code ran it as `/usr/bin/python3 <path>`, so a shell-script filter silently kept no
  samples. It is now run directly, with no arguments. A script needs a `#!` line and the
  execute bit.

### Docs
- `HOW-TO-USE.md` and `media/system-overview.md` no longer say erasure leaves the audit log
  alone.
- `MCP-TOOLS.md`, the `memory_forget` and `data_sovereignty` descriptions and
  `CONFIGURATION.md` (`BPM_REDACTOR_PATH`) state the rules exactly.
- The report and code comments no longer name a private redactor script.

### Tests
- `tests/audit-strip-everywhere.test.ts` (12 tests) covers:
  - the real contradiction writer, run through the published workflow's Code nodes;
  - the real `MEMORY_PRUNED` writer and `memory_verify` notes;
  - the conflict resolver's lines;
  - nested lists;
  - re-embedding;
  - `cascading_delete` with a failed strip;
  - `memory_summarize` with a failed re-read or a failed second pass;
  - `wait=true`;
  - the cascade after a forget.
- Two redactor tests and four dashboard twins.
- The Qdrant stubs in `polarity-store.test.ts` and `tool-input-strict.test.ts` now accept
  `/points?wait=true`.
- At 1.1.13, 10 of the 118 TS tests in the two changed files fail, and 3 of the 43
  dashboard erasure tests fail.

## 1.1.13 — 2026-11-06 only similarity links are skipped; heuristics are erased; every link reader agrees

### Fixed
- **1.1.12 skipped consolidation links too.** It skipped every link with
  `auto_generated: true`, and consolidation sets that flag on its `derived_from` links:
  fact to episode, principle to fact, heuristic to principle. Its outputs were still erased
  through their payload sources, but no longer as cascade descendants, so their copies under
  other ids and their `sovereignty_zones` records stayed. Now `cascading_delete` skips only
  the links `memory_store` infers from a similarity score:
  - from 1.1.13 the writer marks them `inferred_from: "similarity"`;
  - one stored earlier is recognised as an `auto_generated: true` link carrying `evidence`,
    a field no other writer sets.

  Consolidation `derived_from` links are followed again. `supersedes` and `contradicts`
  (contradiction resolution) are not derivation and stay unfollowed.
- **Heuristics were never erased.** Consolidation writes heuristics to the `heuristics`
  collection, which was not a memory collection. Erasing a principle left the heuristic
  built from it, text included. `heuristics` is now a memory collection for `memory_forget`
  (delete and search), `cascading_delete` and the dashboard Delete. A heuristic whose source
  principle is erased is deleted, like any derived point that cannot be split.
- **`memory_impact` and `memory_trace` walked `derived_from` the wrong way.** They read every
  link from source to target, so a memory's origin showed as its impact, or downstream. Both
  now read each link in the direction it flows:
  - `derived_from` and `caused_by` from target to source;
  - `informed` and every other type from source to target.
  `memory_provenance` trace also walks `caused_by`. One function (`linkFlow` in
  `src/erasure.ts`) gives every reader the same meaning.

### Docs
- `MCP-TOOLS.md`, `HOW-TO-USE.md`, the `data_sovereignty`, `memory_provenance`,
  `memory_trace` and `memory_impact` tool descriptions, and the dashboard README
  (eleven memory collections).

### Tests
- `tests/link-meanings.test.ts` (14 tests):
  - the similarity marker, written by `memory_store` itself;
  - old and new similarity links skipped;
  - a consolidation link followed, its copy and zone record erased;
  - the real consolidation writer, episode to heuristic;
  - contradiction resolution not followed;
  - heuristics erased by `memory_forget` and found by its search;
  - `memory_impact` and `memory_trace` both ways.
- One new `caused_by` trace test, and two dashboard heuristics tests.
- 14 of the 67 TS tests in the four files changed, and both dashboard tests, fail at 1.1.12.

## 1.1.12 — 2026-11-06 a similar memory is not a derived one; the provenance trace agrees with the cascade

### Fixed
- **Erasing a new memory could erase an older, similar one.** `memory_store` infers causal
  links from a similarity score (`resolved_by`, `caused_by`, `supersedes`, `contradicts`,
  `derived_from` or `informed`, from the new memory to an older one, marked
  `auto_generated: true`). `cascading_delete` followed these links: in 1.1.11 an `informed`
  link from the new memory to the old one, and a `derived_from` or `caused_by` link from the
  old memory to the new one; before 1.1.11, all three both ways. It now never follows a link with
  `auto_generated: true`, whatever its type. Explicitly written links (`memory_organize link`)
  are followed as 1.1.11 defined. The facts and principles that consolidation writes with
  auto-generated `derived_from` links still go with their sources, because they name them in
  their payload (`source_episode_ids`, `source_fact_ids`).
- **`memory_provenance` trace walked `derived_from` the wrong way.** It listed a memory's
  origin as its downstream impact, and never the memories derived from it. It now walks the
  edge meanings `cascading_delete` uses: `derived_from` from target to source, `informed` from
  source to target, plus, on the first hop, `supersedes` and `contradicts` from source to
  target. It reads `relationship` when `edge_type` is absent.

### Docs
- `MCP-TOOLS.md`, `HOW-TO-USE.md` and the `data_sovereignty` and `memory_provenance` tool
  descriptions state both rules.
- The dashboard README's Graph row says the page reads the Qdrant `memory_links` collection
  through `/api/graph-data`, not Memgraph.

### Tests
- `tests/cascade-direction.test.ts` gains 20 tests:
  - each of the six inferred types, both ways;
  - each one written through `memory_store` itself;
  - an explicit link next to an auto-generated one;
  - consolidation outputs still erased through their payload sources.
- `tests/provenance-trace-direction.test.ts` (7 tests) covers the trace.
- 9 of the 44 tests in the two files fail at 1.1.11.

## 1.1.11 — 2026-11-06 cascading erasure follows derivation one way only

### Fixed
- **Erasing a derived memory erased its parent.** `data_sovereignty` `cascading_delete`
  followed every `derived_from`, `caused_by` and `informed` link in both directions, so
  erasing a summary or an extracted fact also erased the memory it was derived from, and
  everything else reachable from there. It now follows a link only from the origin to the
  derived end:
  - `derived_from` and `caused_by` (source = the derived memory, target = its origin):
    from target to source;
  - `informed` (source informed target): from source to target;
  - and on down through each descendant. Other link types are not followed.

  Erasing a memory erases what was derived from it, never what it was derived from.
- **Links made with `memory_organize link` were never followed.** The tool wrote the type
  in `relationship` only, and `cascading_delete` read `edge_type`. `link` now writes both
  fields, and `cascading_delete` reads `relationship` when `edge_type` is absent, so links
  written before 1.1.11 are followed too, in the same direction.

### Docs
- `MCP-TOOLS.md` (`data_sovereignty`, `memory_organize`), `HOW-TO-USE.md` and the
  `data_sovereignty` tool description state the direction.
- The dashboard README describes what the Memories page's Delete erases and what it leaves:
  it does not follow memory links, and it does not touch Postgres, Memgraph or
  sovereignty-zone records.

### Tests
- `tests/cascade-direction.test.ts` (17 tests): for each of the three link types,
  erasing the parent erases the child and erasing the child keeps the parent; a
  grandchild is reached while a second parent is kept; six other link types are not
  followed; and a `memory_organize` link, new or written before 1.1.11, is followed.
  8 of them fail at 1.1.10.
- G-R5 and three other cascade tests modelled the derived memory as the link's target.
  They now record it as the source of its `derived_from` link, which is how the server's
  own writers record it.

## 1.1.10 — 2026-11-06 one canonical id for every write and every erasure; erased text leaves the audit log

### Fixed
- **The id's spelling still decided what an erasure reached.** 1.1.9 matched an id in lower
  case, upper case and the two hyphen-less forms only, and a Qdrant payload match is exact:
  - `memory_summarize` stored the caller's spelling in `summarized_from`, so a summary made
    with a mixed-case id kept the erased text after `memory_forget`, which answered
    `success: true`. The dashboard Delete did the same.
  - `cascading_delete` scrolled `memory_links` with the raw id and compared it exactly, so an
    upper-case or hyphen-less id skipped the derived descendants and still reported
    `gdpr_compliant: true`.
  - `memory_forget(["{id}"])` and `memory_forget(["urn:uuid:id"])` answered `success: true`
    and "not found" while the memory existed. So did an id Qdrant cannot parse at all (one
    with surrounding spaces, say). Such an id is now listed in `invalid` and the response is
    not a success; `cascading_delete` refuses it.

  Now one function (`normalizePointId` in `src/erasure.ts`, `_normalize_id` in the dashboard)
  gives every spelling Qdrant 1.20 accepts (any case, no hyphens, braces, `urn:uuid:`) the
  lower-case hyphenated form; an integer stays an integer. Every point write stores the link
  fields in that form (`summarized_from`, `member_ids`, `source_ids`, `source_episode_ids`,
  `source_fact_ids`, `source_principle_ids`, `original_id`, `original_ids`,
  `source_memory_id`, the `memory_links` `source_id` / `target_id` and the
  `sovereignty_zones` `memory_id`). `getPoint`, `memory_forget`, `cascading_delete` and the
  dashboard Delete read ids in it. Erasure no longer asks Qdrant to match an id: it reads
  every point with a link field set (page by page) and compares ids in canonical form, so a
  link written before 1.1.10 in any spelling is found. `cascading_delete` reads
  `memory_links` and `sovereignty_zones` the same way.
- **`getPoint` sent an integer id as a string.** Qdrant refuses the string `"42"` as a point
  id, so reading point 42 threw. The id is now sent as a number.
- **`memory_summarize` listed ids it had found no memory for** in `summarized_from`, so the
  summary had more ids than sections and an erasure deleted it instead of removing one
  section. It now lists the ids whose text it holds.
- **A summary written while one of its sources was being erased kept that source's text.**
  `memory_summarize` now reads its sources again after it writes the summary. A source that
  is gone is left out: the summary is written again, or deleted when no source is left.
- **Earlier audit entries kept the erased memory's text** (a store entry's 80-character
  preview, a dashboard edit's 200-character preview and its `changes.content.from/to`).
  `memory_forget`, `cascading_delete` and the dashboard Delete now strip the text and keep
  the record. In an entry whose `memory_id`, `original_id` or `cold_id` names an erased point
  (in any spelling), `content_preview` becomes `content_preview_sha256` and each recorded
  change becomes the sha256 of each value. The entry is re-embedded without the text and
  marked `text_erased_at`. Responses give `audit_entries_stripped`. An entry that cannot be
  re-embedded is left as it is and reported as an error, so the erasure is not a success.
- **`npm run polarity:dry-run`, `polarity:write` and `polarity:sweep` refused to start**
  unless two fixed hook logs existed under `~/.claude/state/`, which no install creates. The
  gate guard is now off unless `BPM_GATE_LOGS` names the logs to watch (a JSON array of
  `{gate, path, needle}`). The sample redactor no longer defaults to a path under
  `~/.claude`. It runs only when `BPM_REDACTOR_PATH` names it; when that is unset, no
  samples are kept (fail closed).

### Tests
- `tests/erasure-canonical-ids.test.ts` (39 tests), 13 new dashboard tests in
  `test_delete_erasure.py` and 3 in `polarity-backfill.test.ts` cover the above; 34 of these 42
  TS tests and 9 of the 13 dashboard tests fail at 1.1.9. They also kill the round-7 mutants that survived both suites: the
  re-read of a rewritten or deleted summary (TS and dashboard), a summary past the first
  page of derived points, the consolidation `source_episode_ids` and federation-overwrite
  lineage, the summary audit entry's digest (TS and dashboard), and the dashboard's
  "nothing left" delete.
- The Qdrant test doubles model what Qdrant 1.20 accepts as a point id (checked live), nested
  filters, `is_empty`, dotted keys, `range` and inclusive scroll offsets.

### Documentation
- `MCP-TOOLS.md` `memory_forget` and `data_sovereignty`, the tool descriptions,
  `HOW-TO-USE.md`, `OVERVIEW.md` and `media/system-overview.md` describe the accepted id
  spellings and what happens to audit entries. They also list what is not erased: the
  opt-in Postgres mirrors (`STAGE_13_DUAL_WRITE`: `memory.episodes`,
  `memory.session_transcripts`; `STAGE_8_DUAL_WRITE`: the audit log), audit entries that
  name no memory id (a recall's query), and derived points other than `memory_summarize`
  summaries written while an erasure runs.
- `CONFIGURATION.md`: `BPM_GATE_LOGS`, and `BPM_REDACTOR_PATH` with no default.
- Owner history removed: two workflow exports' `refresh_note`, the stage-8 to stage-20
  migration test and script comments about a past apply to a live database, and the
  polarity backfill report text that named private tools and a synced vault.
- The 1.1.9 entry below said every spelling was found. It covered the four spellings
  above only, and not `cascading_delete`'s `memory_links` scan.

## 1.1.9 — 2026-11-05 erasure finds upper-case and hyphen-less ids, every copy and every summary; audit entries keep no text

### Fixed
- **The id's spelling decided what an erasure found.** Qdrant treats an id in upper case or
  without hyphens as the same point, but the `original_id` payload match is exact, so
  `memory_forget`, `data_sovereignty` `cascading_delete` and the dashboard Delete erased the
  point and left its copies while reporting success. Ids are now normalised (lower-case
  hyphenated UUID; an integer id is sent as a number) before the erasure's scrolls, matches
  and re-reads, and the payload match also tries the upper-case and hyphen-less spellings
  (mixed case, braces, `urn:uuid:` and `cascading_delete`'s `memory_links` scan: 1.1.10).
- **Copies made under a new id without a link survived erasure.** Predictive preload wrote
  copies with `source_memory_id` only, or (query hits) with no link; `memory_promote`,
  federation sync and the consolidation extraction wrote none. Every path that writes a
  copy of a memory under a new id now records `original_id` and `original_ids` (the whole
  lineage, so a copy of a copy is found after the copy in between was moved away):
  `hippocampal_consolidation` `tier_transfer`, `memory_prune`, `memory_promote`, predictive
  preload (both kinds), federation sync (new copy and overwrite). The consolidation
  extraction records `source_episode_ids`. Erasure matches `original_id`, `original_ids`
  and the older `source_memory_id`.
- **Summaries kept the erased memory's text.** A `memory_summarize` summary, a
  `memory_organize` cluster summary or merge is now rewritten without the erased memory's
  section and re-embedded, or deleted when nothing is left; a summary of a rewritten
  summary is updated the same way. A derived point that cannot be split safely (a compacted
  summary, an extracted fact, principle or consolidation item, a summary whose section no
  longer matches the erased text or reads more than one way) is deleted. Responses list
  `summaries_rewritten` and `summaries_deleted` with the reason; a summary that cannot be
  re-embedded is an error and the erasure is not a success. The summary builders and the
  parser share one format definition (`src/erasure.ts`).
- **Erasure audit entries kept the erased text.** The dashboard Delete stored the full
  content (`deleted_payload`, plus a 200-character `content_preview`); `memory_forget`
  stored an 80-character preview and the search query. Each erasure audit entry now keeps
  the id, collection, time and a sha256 of the content (`content_sha256`), no text.
- **`memory_forget` with `collection: "audit_log"` deleted audit entries**, while its
  description said audit entries cannot be deleted. `collection` must now be a memory
  collection (a label or its collection name); anything else is refused and nothing is
  deleted. `data_sovereignty` `cascading_delete` refuses such a `collection` the same way (it
  added it to the erasure).
- **A copy written while an erasure ran could be missed.** After the erasure the memory
  collections are re-scanned (up to three passes) for copies of any erased id.
- **`cascading_delete` read only the first 100 `memory_links` entries and the first 10
  `sovereignty_zones` records** of each memory; both are now paged to the end.

### Tests
- `tests/erasure-every-copy.test.ts` (with a Qdrant stub that normalises ids like the real
  server) and `packages/dashboard/tests/test_delete_erasure.py` cover the above, and kill
  the mutants of the 1.1.8 erasure that survived the suite: no re-read, no full-page
  re-visit, direct copies only, every 4xx treated as missing, `gdpr_compliant` / `success`
  ignoring `still_present`, root-only audit, and the dashboard page re-visit, re-read and
  id-format check.

### Documentation
- `MCP-TOOLS.md` `memory_forget` lists exactly what a delete erases and what it does not;
  the `pin_memory`, `memory_forget` and `data_sovereignty` descriptions,
  `docs/HOW-TO-USE.md`, `docs/OVERVIEW.md` and `media/system-overview.md` match it.
- Owner history (dated decisions, incident and review notes, host descriptions, private
  paths, a personal preference in a fixture) removed from source comments, tests,
  migration scripts and a workflow comment. Migration tests read the repo-root `.env` and
  the repo's `db/init` schema files.

### Not covered
- Postgres cold-tier rows (`memory.memories_cold`) are not erased; until Postgres erasure
  exists, a recall can copy such a row back into `memories_warm` after an erasure.
  Memgraph nodes/edges, `memory_links` entries, audit-log entries (a store audit entry keeps
  an 80-character preview) and collections outside the memory set are not erased either.
- Copies made before 1.1.9 record only their direct source: a copy of a copy whose
  intermediate copy was already moved away is not linked to the root.

## 1.1.8 — 2026-11-05 erasure removes every copy; moves and overwrites keep pins

### Fixed
- **`data_sovereignty` `cascading_delete` left copies behind and still reported
  `gdpr_compliant: true`.** It deleted the id from `claude_memories` (or the named
  `collection`) only, so pinned or unpinned copies in `memories_hot`, `memories_warm`,
  `memories_cold` and the other memory collections stayed readable and recall kept serving
  them. Erasure overrides a pin: it now deletes, for the root and each derived descendant,
  the id from every collection `memory_forget` covers plus every point whose payload
  `original_id` is that id (and that copy's own id, transitively), pinned or not
  (`src/erasure.ts`). A memory held only in a tier, or only by such copies, is found.
  The result adds `deleted_copies`, `still_present` and `errors`; `success` and
  `gdpr_compliant` are false when a Qdrant error (other than a missing collection) occurred
  or a copy is still readable.
- **`memory_forget` left copies made under a new id.** A `hippocampal_consolidation`
  `tier_transfer` or `memory_prune` copy records the memory as `original_id`; forgetting the
  original id did not find it. Without `collection`, forget now erases those copies too
  (response field `copies_deleted`). A Qdrant error other than a missing collection is now
  returned in `errors` with `success: false`; before, it was swallowed.
- **The dashboard Delete (`DELETE /api/memories/{id}`) deleted the `claude_memories` copy
  only** and answered 200 while hot, warm and cold copies stayed. It now erases the same
  set as `memory_forget` (every memory collection plus `original_id` copies), answers 500
  with `errors` / `still_present` when the erasure is incomplete, and 404 for an id held
  nowhere (it answered 200 for an unknown id). The confirm dialog says every copy goes.
- **`hippocampal_consolidation` `tier_transfer` moved pinned memories.** It re-created the
  memory under a new id (or in `memories_cold`, which recall does not search) and deleted
  the source. It now refuses a pinned memory with an error and writes nothing.
- **A `claude-memory-gateway` store that named an existing id dropped its pin.** "Store in
  Qdrant" replaces the whole payload, so `pinned` was lost and `memory_organize` prune could
  then delete the memory. "Prepare Store Request" now reads the existing point's
  `pinned`/`pinned_at` and the store keeps them (published and draft copies); a failed read
  stops the run, so nothing is written. The overwrite itself is unchanged: the content and
  other fields are replaced. Tested by running the Code node and the body expression in
  node:vm, not in a live n8n.

### Tests
- New repo tests hold guards that only scratch probes covered: the draft "Tier Transfer"
  delete re-checks `pinned` at delete time, the `hippocampal_consolidation` cycle skips a
  warm-to-long-term move when the long-term read fails, recall auto-promote keeps the pin on
  the hot copy, and exact dedup never deletes a pinned duplicate.

### Documentation
- `pin_memory`, `memory_forget`, `data_sovereignty` and `hippocampal_consolidation`
  descriptions, `docs/HOW-TO-USE.md`, `media/system-overview.md`, `MCP-TOOLS.md`,
  `docs/OVERVIEW.md` and `docs/operations.md` state the erasure scope and the
  `tier_transfer` and gateway behaviour. `docs/OVERVIEW.md`: stigmergy decay also deletes
  trails below strength 0.1. Owner-history wording removed from `MCP-TOOLS.md` and a test
  header.

### Not covered
- Neither erasure deletes rows in the Postgres cold tier (`memory.memories_cold`, filled
  only by the manual stage-11 migration), Memgraph nodes/edges or `memory_links` entries.

## 1.1.7 — 2026-11-05 dev-dependency security update

### Security
- **vitest 4.1.11 → 4.1.12** (dev-only, `packages/mcp-server/package-lock.json`; the
  `^4.1.11` range in `package.json` is unchanged). `@vitest/mocker` 4.1.11 carried
  GHSA-qxg6-89mg-rqv8 (code injection via unauthenticated manual mock registration) and
  GHSA-xp26-3454-mjgp (Windows backslash traversal of the redirect allowlist), both
  moderate, both fixed in 4.1.12 (published 2026-10-15). The re-lock also moved the dev-only
  `vite` 8.3.4 → 8.3.5, `rolldown` (and its platform bindings) 1.2.13 → 1.2.15, `postcss`
  8.5.29 → 8.5.31 and `@oxc-project/types` 0.153.0 → 0.155.0, within their existing ranges.
  Every version taken was published at least 14 days before this entry. No runtime
  dependency changed: `npm audit --omit=dev` was and is 0; the full `npm audit` goes from
  2 moderate to 0.

## 1.1.6 — 2026-11-04 a pin covers every copy of a memory

### Fixed
- **`pin_memory` pinned only one copy, so the original could still be deleted.** Memories
  are routinely copied under the same id into other tier collections (recall auto-promote
  to hot, the scheduled active-pruning copy to `memories_cold`, the hippocampal copy to
  `memories_warm`/`memories_cold`). Without `tier`, `pin_memory` pinned the first copy it
  found (hot, warm and cold are scanned before long-term), the `claude_memories` original
  stayed unpinned, and `memory_organize` prune (and every other automatic delete, each of
  which tests the point it deletes) could delete it. `pin_memory` now sets or clears the
  flag on every copy in all five tier collections, `tier` or not; `tier` now only requires
  that tier to hold the id. All copies are looked up before anything is written: a tier
  collection that does not exist is skipped, any other lookup failure is an error and
  nothing is pinned. The response adds `collections`. Copies made after the pin carry it
  (every copy path spreads the source payload).
- **`memory-tier-transfer` wiped pins when it wrote a warm copy back.** "Store Long-Term"
  replaces the whole `claude_memories` payload under the same id with the warm snapshot,
  which can predate a pin, so a correctly pinned original lost `pinned` and could then be
  deleted. The write now keeps `pinned`/`pinned_at` from the long-term copy (published
  "Build Long-Term Point" and the draft "Tier Transfer" node). The `hippocampal_consolidation`
  tool's warm-to-long-term move does the same, and skips the move if it cannot read the
  long-term copy.
- **`memory-tier-transfer` cold-tier expiry deleted pinned memories.** The published "Find
  Expired" had no pinned test. It now skips a `memories_cold` point that is pinned, or whose
  id is pinned in `claude_memories`, `memories_hot`, `memories_warm` or `short_term_memory`
  (a failed lookup stops the run, so nothing is deleted), and "Delete Expired" deletes with
  `must_not pinned`, so a pin set after the scroll holds. The draft "Tier Transfer" node
  does the same.
- `memory_promote` was already keeping `pinned` on the promoted copy (new id) when it
  deletes the source; a test now holds it.

### Upgrade note
- Pins set before 1.1.6 may be on one copy only. Run `pin_memory` again for each memory you
  pinned (to list them, scroll each tier collection with the filter `pinned = true`).

### Documentation
- `pin_memory` description: the flag goes on every copy; no automatic path deletes a pinned
  memory; `memory_forget` and `data_sovereignty` cascading erasure are the explicit deletes
  that do (until 1.1.8 cascading erasure deleted only the `claude_memories` copy and neither
  deleted copies under another id; see 1.1.8); `memory_promote` moves the pin. The `pinned` argument no longer mentions
  "consolidation drainage". `memory_forget` description and MCP-TOOLS.md: it deletes pinned
  memories too.
- `docs/operations.md`: the hippocampal row said it copies short-term memories to long-term.
  It reads `claude_memories`, copies to `memories_warm` or `memories_cold` and relabels the
  original (same fix in `docs/OVERVIEW.md` and `media/system-overview.md`). The tier-transfer
  row states the write-back and the pinned rule.
- `packages/mcp-server/README.md`: "Pruned memories move to `memories_cold`" now names
  `memory_prune`; scheduled active pruning only copies.
- `docs/OVERVIEW.md`: "scheduled consolidation that keeps the active set small" and "Small
  active pool" replaced with what the scheduled jobs do (dedup, compaction and the TTL sweep
  delete; consolidation and active pruning copy). Pin lists in `docs/HOW-TO-USE.md` and
  `media/system-overview.md` rewritten; the 1.1.5 lines saying cold-tier expiry deletes
  pinned copies no longer hold.

## 1.1.5 — 2026-11-04 docs: active pruning copies, it does not prune

### Documentation
- **The docs said the scheduled `memory-active-pruning` workflow prunes memories and skips
  pinned ones. It does neither.** The published version copies each candidate (superseded,
  confidence < 0.2, or > 180 days with 0 recalls), pinned ones included, to `memories_cold`
  with a 90-day `retention_expires`, and deletes nothing: the original stays in its tier
  and stays recallable. Cold-tier expiry in `memory-tier-transfer` then deletes those
  `memories_cold` copies after 90 days, pinned or not. No pinned original is lost.
  `docs/operations.md` (active pruning, tier transfer), `docs/HOW-TO-USE.md`,
  `docs/OVERVIEW.md`, `README.md` and `media/system-overview.md` now say this, and the
  lists of paths that skip pinned memories no longer name active pruning or cold-tier
  expiry (hippocampal consolidation is narrowed to the `hippocampal_consolidation` tool).
- `docs/ADMINISTRATOR.md` disk-full runbook: active pruning frees no space. It now names
  what does: `memory_forget`, `memory_organize` `operation: "prune"` with `dry_run: false`,
  the TTL sweep, and `memory_prune` once cold-tier expiry deletes its copy.
- `docs/HOW-TO-USE.md`, `media/system-overview.md` and `packages/mcp-server/docs/MCP-TOOLS.md`
  (`memory_recall`): recall deduplicates by content before expiry, so a pinned expired
  memory can be hidden from a recall, not deleted, when an unpinned expired memory with the
  same content ranks above it.

## 1.1.4 — 2026-11-04 recall expiry keeps pinned memories

### Fixed
- **`memory_recall` deleted pinned memories past `expires_at`.** Recall dropped every
  expired result, deleted it from its tier (the Postgres COLD row or the Qdrant point) and
  wrote an `expire` audit entry, pinned or not. Sensitive memories get a 90-day
  `expires_at` and `pin_memory` does not clear it, so a pinned sensitive memory was lost
  on the first recall after 90 days. A pinned memory is now never expired: recall returns
  it and neither deletes it nor audits it as expired. Unpinned expired memories are still
  dropped, deleted and audited.

### Documentation
- `docs/HOW-TO-USE.md` and `media/system-overview.md`: the list of paths that skip pinned
  memories includes `memory_recall` expiry. `packages/mcp-server/docs/MCP-TOOLS.md`
  (`memory_recall`): expired results are deleted and audited; pinned ones are returned.

## 1.1.3 — 2026-11-04 merge keeps pinned memories

### Fixed
- **`memory_organize` `operation: "cluster"`, `action: "merge"` merged and deleted pinned
  memories.** It folded every cluster member into one new memory and deleted them all,
  pinned or not. Pinned members are now left out of the merged content, the merged
  memory's `source_ids` and the delete. When fewer than 2 unpinned members remain, nothing
  is written or deleted (`memories_merged: 0`). The response carries `pinned_skipped`.

### Documentation
- `docs/HOW-TO-USE.md`: the list of paths that skip pinned memories includes
  `memory_organize` merge.

## 1.1.2 — 2026-11-04 re-verify fix round

### Security
- **A whitespace-only `SESSION_SECRET` no longer signs dashboard cookies.** A quoted run of
  32+ spaces or tabs passed the length check and became the signing key, so a cookie forged
  with that whitespace key was accepted. Whitespace-only now counts as empty (random
  per-process key), and the 32-character minimum is measured without surrounding
  whitespace. `init/ensure-session-secret.sh` treats `SESSION_SECRET=   `,
  `SESSION_SECRET=""` and a quoted run of whitespace as empty and generates a value,
  instead of reporting "already set".

### Fixed
- **The 6-hourly compaction workflow deleted pinned memories.**
  `memory-compaction-workflow` (imported active, schedule every 6 h) took the oldest half of
  each type, pinned or not, summarised it and deleted the originals. "Identify Clusters" now
  skips pinned memories, and "Archive Originals" deletes through a Qdrant filter that
  excludes any point pinned at delete time.
- **`memory_organize` `operation: "prune"` with `dry_run: false` deleted pinned memories.**
  It now leaves them out of both the dry-run list and the delete.

### Documentation
- `docs/operations.md` and `docs/OVERVIEW.md` listed compaction, hierarchical abstraction,
  benchmark regression, compliance report and skill discovery as on-demand / not scheduled.
  All five are scheduled (every 6 h; Sun 04:00; Mon 07:00; the 1st of the month 09:00;
  Sun 06:00), and the docs now say so. Only the gateway and the visual formatter are
  webhook-only.
- `docs/HOW-TO-USE.md`: the list of paths that skip pinned memories includes compaction and
  `memory_organize` prune.
- `media/system-overview.md`: historical banner added; the workflow count (33, not 34), the
  cold-tier fallback (nothing writes the Postgres cold tier; `memories_cold` is not
  searched), the `pin_memory` scope and the Postgres image (`pgvector/pgvector:pg16`) are
  corrected. The deck and video are not regenerated.

## 1.1.1 — 2026-11-04 release-audit fix round

### Security
- **Dashboard login bypass closed.** `docker-compose.yml` passed `SESSION_SECRET: ${SESSION_SECRET:-}`
  and `.env.example` ships it empty; `os.environ.get("SESSION_SECRET", default)` returns `""`
  for a set-but-empty variable, so session cookies were signed with an empty key and anyone
  could mint an `admin` session. The dashboard now uses a random per-process secret when
  the variable is unset or empty, refuses to start when it is shorter than 32 characters,
  and only accepts a session for `DASHBOARD_USER`. Compose now requires the variable
  (`${SESSION_SECRET:?...}`) and `install.sh` writes a random one through the new
  `init/ensure-session-secret.sh`.

### Fixed
- **Governance workflows authenticated with the wrong key.** Ten nodes in eight workflows
  sent `QDRANT_API_KEY` to the governance bridge, which accepts only `GOVERNANCE_API_KEY`,
  so every run got `401`. They now send `$env.GOVERNANCE_API_KEY`, and compose passes it to n8n.
- **Bring-your-own Ollama works.** `OLLAMA_URL` is overridable in compose for the MCP
  server, the dashboard and n8n, and the workflows read `$env.OLLAMA_URL` (62 sites) and
  embed with `$env.EMBED_MODEL` (60 sites) instead of hardcoding them.
- **`pin_memory` is honoured.** Active pruning, hippocampal consolidation, cold-tier expiry,
  the TTL sweep and `memory_prune` skip pinned memories.
- **`memory_prune` no longer loses a memory** whose vector could not be stored in
  `memories_cold`: it refuses instead of deleting the original.
- **Dashboard pages rendered `500` in a fresh image.** Starlette 1.x (what `fastapi` resolves
  to) removed `TemplateResponse(name, context)`; the calls now pass the request first. The
  dashboard also finds its templates and `config.yaml` relative to `main.py`, so the
  documented manual install starts outside the container, and it gets the stack's Postgres
  credentials from compose.
- **DRM canary wiring.** It recalls through `mcp-server:5681/tools/call` with the governance
  key, parses the MCP tool result, writes to the `memory` database, and follows the stack
  timezone. Its Postgres node still needs one n8n credential (now documented).
- **`init/backup-qdrant.sh`** snapshots every collection the server lists (it covered one
  real collection) and exits non-zero when one fails.
- **`init/init-governance.sh`** writes the Ed25519 keys to `packages/mcp-server/keys`, where
  the server reads them.
- **The MCP server exits when its stdio client closes stdin** (pipe EOF), instead of living
  on and holding `:5681`. With stdin on `/dev/null` (the compose service) it keeps running.
- **serverInfo** reports `bulletproof-memory` and the package version (was `claude-memory`
  2.0.0; the startup log said v6.0).
- **self-test** no longer falls back to `QDRANT_API_KEY` for the governance key; N3 checks
  the compose n8n container's `GENERIC_TIMEZONE` against `TZ` (default UTC).

### Changed
- `engines.node` is `>=20.0.0`, matching the documented Node.js 20+.
- Removed the estate-specific `launchd` self-test category and
  `packages/mcp-server/docs/DEPLOYMENT.md` (it described one operator's daemon deployment;
  the Install and Administrator guides cover this stack).

### Documentation
- `docs/MCP-TOOLS.md` signatures for 13 tools regenerated from the advertised input
  schemas; the non-existent `memory_recall_trace_cleanup` is gone. A test now compares every
  documented signature with `tools/list`.
- Docs now state what exists: recall searches the Postgres cold tier in parallel and
  nothing writes it (pruned memories go to the Qdrant `memories_cold` collection, which
  recall does not search); `STAGE_11_DUAL_WRITE` has no effect; the Decisions page reads a
  table nothing creates; the `graph_*` tools need a host with Docker access; `ollama`
  polarity mode falls back to regex in the stack; recall traces are never pruned
  automatically; the server does not load `.env`; images are unpinned; the proof engine's
  hourly Rekor publication; dashboard login needs a `pbkdf2_sha256` hash.
- Removed personal paths, launchd labels, an owner timezone, owner-local model tags and an
  estate container name from code defaults, comments, tests and docs.

## 1.1.0 — 2026-10-29 dogfood port

This release brings the repository up to the MCP server, data layer and workflows that
run in production today.

### Added
- **Postgres schema ships with the repo** (`packages/mcp-server/db/init/`): extensions
  (`pg_trgm`, `vector`, `pgcrypto`, `btree_gin`), the `audit`, `memory` and `operational`
  schemas, 19 tables (cold tier, episodes, session transcripts, migration tracker, DRM
  canary results, recall traces, 12 operational tables) and `audit.prune_recall_traces()`.
  A fresh `docker compose up` creates it automatically; `db/apply-schema.sh` applies it to
  an existing database (idempotent). CI applies it twice against `pgvector/pgvector:pg16`.
- **Memory polarity** (`constraint` / `directive` / `preference`) with store-time labelling,
  recall boosting of eligible constraints, a backfill / sweep / propagate CLI
  (`npm run polarity:*`) and `scripts/polarity/memory-polarity-sweep.sh` for any scheduler.
- **Provenance and use-policy gate** (`provenance_status`, `can_use_as_instruction`,
  `can_use_as_evidence`, `requires_user_confirmation`) enforced on `memory_store`.
- **Verification metadata on `memory_store`**: optional `verification_test` (string, max
  2000 characters: how to check or falsify the claim) and `unverified` (boolean). Both are
  stored in the memory's payload next to `last_verified_date` and returned in the recall
  result's `payload`. Omitted keys are not written. Before 1.1.0 these keys were silently
  dropped.
- **Replica table is configuration** (`BULLETPROOF_MEMORY_REPLICAS`): polarity propagation
  targets (ssh alias, tunnel ports, key file and key variable per replica) come from a JSON
  file you point the variable at; see `packages/mcp-server/replicas.example.json` and
  `packages/mcp-server/docs/CONFIGURATION.md`. Unset means no replicas. The file is validated as a whole
  (names, aliases, ports, key paths, ownership and mode) and a bad file disables the
  replica modes with the reason.
- **Recall reranking** through an optional cross-encoder `/rerank` service (fail-open).
- **Degradation reporting**: recall reports which tiers answered, were unconfigured or
  unavailable, with closed-set reasons that never leak driver text.
- **A2A delegate transport** for the `a2a_protocol` tools (`A2A_GATEWAY_URL`).
- The TypeScript data migrations under `packages/mcp-server/scripts/migrations/`
  (stages 8–20, recall traces) and their integration tests.
- `packages/mcp-server/docs/CONFIGURATION.md` listing every variable; `.env.example`
  entries for the new settings.
- npm publishing workflow (`.github/workflows/publish.yml`) for
  `@bulletproofsoftware/memory-mcp`, gated by a protected `npm-publish` environment.

### Changed
- **npm package renamed** to `@bulletproofsoftware/memory-mcp` (the unscoped
  `claude-memory-mcp` name belongs to an unrelated package). The command is still
  `bulletproof-memory`.
- Compose `postgres` image is now `pgvector/pgvector:pg16` (was `postgres:16-alpine`,
  which lacks the `vector` extension the schema creates).
- **No cloud LLM API anywhere.** The two workflows that called the Anthropic API are gone:
  `memory-daily-conflict-resolver-130am` now calls the local Ollama (`/api/chat`, model
  `MEMORY_LLM_MODEL`, default `llama3.2:3b`) and `session-transcript-extraction-every-4h`
  is removed (see "Not yet included"). The install docs no longer ask for an Anthropic key,
  and the workflows need no n8n credentials (they read `QDRANT_API_KEY` from the
  container environment).
- Workflows refreshed from production (33 files). `workflows/import-workflows.sh` now
  imports each workflow's published version via `workflows/prepare-import.mjs`.
- Default ports are the upstream defaults: Qdrant `6333` (was `6334`) and Postgres `5432`.
- The MCP server's governance HTTP bridge listens on `0.0.0.0` inside the compose network
  and is published on host loopback only.
- The Ollama service also pulls `MEMORY_LLM_MODEL`; the embedding model is configurable via
  `EMBED_MODEL` in the server as well as the stack.
- Dependencies follow the production lockfile (MCP SDK 1.32.1, vitest 4.1,
  `@hono/node-server` override kept at `^2.0.5`) plus security upgrades: **zod 4.6.7**
  (zod 3.x carries a HIGH advisory; all `z.record()` calls now name their key type) and
  in-range fixes for body-parser, fast-uri, ip-address and qs. `npm audit --omit=dev`
  reports 0 vulnerabilities. Images build with `npm ci`, upgrade OS packages at build
  time, and drop npm (MCP image) and pip/setuptools/wheel (dashboard image) from the
  runtime layer. Remaining base-OS HIGH findings with no upstream fix are listed in
  `docs/SECURITY-ACCEPTED-RISK.md`.
- **Behaviour change: tool input is strict. Clients that send extra keys now get an
  error.** Every MCP tool with inputs (73 of 74; `session_recalled` takes none) now
  rejects unknown argument keys instead of silently dropping them. The call returns an
  MCP tool error (`isError: true`, text `MCP error -32602: Input validation error:
  Invalid arguments for tool <name>: Unrecognized key: "<key>"`) and the tool does not
  run, so nothing is stored. The advertised input schemas say
  `additionalProperties: false` again, as they did under zod 3 (zod 4's converter had
  dropped the flag; under zod 3 the flag was advertised but unknown keys were stripped).
  **Migration:** remove any argument that is not in the tool's advertised schema, for
  example a hook or prompt that adds its own metadata fields to `memory_store`
  (`verification_test` and `unverified` are now real fields; see Added). The
  governance HTTP bridge (`POST /tools/call`, used by the n8n sweeps) is unchanged and
  still drops unknown keys.

### Point ids
- Scratch-pad (`working_memory`) and memory-link (`memory_links`) point ids are derived
  with the md5-based `keyToUUID`, as in production. **Production ids are
  unchanged.** The repository's 1.0.0 source briefly switched this derivation to sha256
  (never published to npm or tagged); this release returns to md5 rather than re-keying
  production data. See Migration step 4 if you ran 1.0.0 from source.

### Kept from 1.0.x
- Dashboard (unchanged in this release), its salted pbkdf2 password hash and error hygiene.

### Migration (from 1.0.x)
1. **Postgres image and schema.** Your existing `postgres_data` volume was created by
   `postgres:16-alpine`. Switching to the Debian-based `pgvector/pgvector:pg16` image
   reuses the volume, but text indexes built under the Alpine (musl) collation may need a
   `REINDEX DATABASE memory;` afterwards; back up first (`pg_dump`). Then run
   `bash packages/mcp-server/db/apply-schema.sh --compose` once — the init scripts only run
   on an empty volume. Alternatively start from a fresh volume.
2. **Qdrant port.** If you relied on the old host port, set `QDRANT_PORT=6334` in `.env`
   (and `QDRANT_URL` for anything outside the stack).
3. **Workflows.** Re-run `bash workflows/import-workflows.sh`. Workflow ids are unchanged,
   so the import updates in place. Delete the `session-transcript-extraction-every-4h`
   workflow and any Anthropic credential in n8n; neither is used any more.
4. **One-time id note for installs built from the 1.0.0 source.** 1.0.0 derived
   scratch-pad and link ids with sha256; 1.1.0 uses md5 (the production derivation).
   - `working_memory` scratch-pad points expire on their TTL (default 60 minutes), so
     nothing needs doing: old points age out and new writes use the new ids.
   - `memory_links` points created under 1.0.0 keep their old ids. Re-creating the same
     link adds a second point, and `link_id`s returned by 1.0.0 stay valid only for those
     old points. If you created links on 1.0.0 and want them under the new ids, re-key them
     once: for each point in `memory_links`, compute the new id from
     `link_<source_id>_<target_id>` (payload fields), upsert the point (same vector and
     payload) under that id, then delete the old id. Back up the collection first.
     Deployments that never ran the 1.0.0 source are unaffected.
5. **npm users.** Install `@bulletproofsoftware/memory-mcp` instead of a path to `dist/`
   if you prefer; the binary name `bulletproof-memory` is unchanged.
6. **Replica propagation.** If you ran `--propagate` or the hourly sweep against replicas
   under 1.0.x source, write your replica table to a JSON file (same names, aliases,
   ports, key files and key variables you used) and set `BULLETPROOF_MEMORY_REPLICAS` to
   its path, in the sweep wrapper's `BPM_ENV_FILE` too. Keeping the same replica names
   keeps your filter-probe records and run ids valid. The replica names are part of the
   approved sweep config, so re-run `--sweep --dry-run` and `--approve-sweep`.
7. New optional settings default to off (`STAGE_*_DUAL_WRITE=false`,
   `RERANK_ENABLED=false` in the stack, `CLAUDE_MEMORY_POLARITY_MODE=regex` in the stack).

### Not yet included
- **Claude Code hook layer and plugin.** Session capture/recall hooks, the memory plugin
  (commands, pre-store hook, consolidation cron) and the governance memory gates are being
  consolidated upstream and will ship as their own package in a later release. The two
  recall hooks under `integrations/claude-code/` are unchanged from 1.0.0.
- **Transcript lifecycle / session-concept pipeline** (`scripts/lifecycle/`) and the
  schema changes it needs (migrations stage 14–20 ship as TypeScript migrations but are
  not part of the bootstrap SQL).
- **Reranker service.** The server can use one (`RERANK_URL`); the service itself is not
  packaged yet.
- Image digests are not pinned yet (`qdrant`, `ollama`, `n8n`, `memgraph` use `:latest`).

## 1.0.0 — 2026-07-24

Initial public release.
