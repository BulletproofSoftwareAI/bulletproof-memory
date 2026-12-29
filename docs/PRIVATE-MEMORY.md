# Private memories on your own computer, shared ones on a team server

With [team memory](TEAM-MEMORY.md) alone, everything is in one store, and whoever runs it can read the
private memories too. This page describes the other set-up: every person runs bulletproof-memory on their
own computer, and a separate team server keeps what is shared and nothing else.

> Your private memories, and everything the memory system does by itself, stay on your computer. The team
> server sees what you confirm to share, and the words your assistant uses when it searches team memories,
> which can include parts of your current conversation.

Two warnings:

- **An `Elicitation` hook that you install can answer the question for you.** Then a text is shared without
  you having seen it.
- **An assistant with a shell can also send text without this program.** The question protects only what goes
  through the tools below.

"Your computer" here is where the memory system's own server and stores run. If you installed the session-end hook, it
also sends a digest of each session to the model provider, as before ([Team memory](TEAM-MEMORY.md#what-it-does-not-guarantee)).

## What the assistant can do

| Tool | What it does | What the team server gets |
|---|---|---|
| `team_search` | Searches the memories on this computer and those of the team, and returns both, marked | the words of the search and the project |
| `team_share` | Shows you the exact text and the project. Only your yes sends it | that text and the project |
| `team_forget` | Deletes one shared memory for everybody | its id |

- `memory_store`, `memory_recall`, the hooks and all other tools use this computer only, as before.
- Credentials that the program recognises are masked before the question, so you see what is sent. It does not recognise
  every secret: read the text. The words of a search are masked in the same way, without a question.
- A text of more than 4000 characters, or with characters that cannot be seen, is not shared.
- An app that cannot show the question cannot share. The question is MCP elicitation.
- If the answer of the team server gets lost, the tool says that the text may have been shared. It does not try again
  by itself: search first, then decide. A text can be there twice.
- Before each of the three, your computer asks the team server whether it takes shared memories only. One that does not say
  so, also because it is older, gets no words, no text and no id.
- Without a connection `team_search` returns the memories of this computer and says so.
- What comes from the team was written by other people. It is marked as data, and the assistant is told not to follow
  instructions in it. That is a request to the model, not a barrier.

## Setting up the team server

Use a new installation with an empty store. A store that already holds private memories, or memories without an
owner, is refused.

1. **Before the first `./install.sh`**, set in `.env`:

   ```bash
   BPM_TEAM=on
   BPM_SHARED_ONLY=on
   ```

   With `BPM_SHARED_ONLY` set later, the test memories of the installation are already there, and the server does not start.
2. Run `./install.sh`. It starts the memory server first and goes on only when that server says that it takes shared
   memories only. An image from before this setting ignores it: the installation then stops, and you need a release that has it.
   `docker compose up -d` alone does not check this. Then add the people: [Team memory](TEAM-MEMORY.md#setting-it-up), steps 1 and 3.
3. People reach the memory server (port 5681, on `127.0.0.1` only) through an HTTPS proxy with a certificate that their
   computers trust. The key and the texts go over this connection, so do not publish the port without encryption.

   **One address must lead to one server, or to several that all run with `BPM_SHARED_ONLY`.** The question whether a server takes
   shared memories only, and the request after it, are two requests. If a proxy sends the second one to a server without the setting,
   that one gets the text. So change all servers behind the address before people connect.

`install.sh` does not register the recall hooks of Claude Code on such a server, also not with `BPM_CLAUDE_HOOKS=1`: they would
send the beginning of each prompt typed on that machine to it. They belong to the memory on a person's own computer.

The server then

- stores a memory only when the call says `visibility: "project"` and names the project. Anything else is refused
  before the text goes to a model, a log or the store;
- lets nobody make a shared memory private again. Delete it instead;
- closes, for every key and also for a program inside its container, all other tools and addresses that take a text. Reading,
  searching, editing and deleting shared memories go on working, also in the dashboard;
- leaves every workflow of n8n switched off. So their upkeep is missing: the regular tier transfer, clean-up of duplicates,
  summaries, the sweep of expired memories and the weekly checks. A recall still deletes expired memories that it meets, and can move
  memories to another tier. Delete by hand what is out of date. Workflows of your own are not looked at;
- keeps no typed words about its work. In the logs and the audit a project's name appears only when it looks like a
  label, else as a fingerprint. The answer to a held memory carries one of the reasons `unsafe`, `untrue`, `duplicate`,
  `not_for_the_team` or `other`, and no note;
- does not start when team mode is off, when `BPM_PERSON` is set, when the setting has another value than `on` or
  `off`, when only some of the Postgres settings (`CLAUDE_MEMORY_PG_HOST`, `_PORT`, `_USER`, `_DB` and `_PASSWORD`) are there or the
  port is not a number, or when its stores hold something that may be private. The shipped `docker-compose.yml` sets all five.

For that last check it reads every record of every Qdrant collection, and every table of Postgres outside the schema `public`:

- a memory must be shared: a named project, an owner, visible to the project. That holds in every tier;
- every record in Qdrant must have been written with this setting on: also past sessions, earlier wordings, audit entries and
  held memories. The server marks what it writes;
- the audit, search and journal tables of Postgres may hold labels, times and fingerprints, and no free text. Every other table
  must be empty.

It then names the places and the numbers, not the texts. **Never run the server without the setting, not even for a short
time.** What it writes then usually keeps it from starting with the setting again, but not every such run leaves something that the
check finds. It does not look into the schema `public`, where n8n keeps workflows, their runs and credentials, at large objects of Postgres, the old snapshots that Qdrant keeps, the graph database of the optional profile `graph`,
the files of the journal service and the proof log, or container logs from before.

It cannot tell whether a shared text says something private. The words of a search go to its embedding model and are
not kept; only a fingerprint of them is logged.

## Setting up your own computer

1. Install bulletproof-memory as for one person ([INSTALL](INSTALL.md)).
2. Set in the `.env` of that installation, with the **assistant key** you were given:

   ```bash
   BPM_TEAM_SERVER_URL=https://memory.example.org
   BPM_TEAM_SERVER_KEY=<your assistant key>
   ```

   **Do not put this key in `GOVERNANCE_API_KEY`** or in the env file of the hooks, and leave the hooks' address on this
   computer. The hooks would otherwise send what they store and look for to the team server. The server on your computer does not
   offer the team tools when both keys are the same.
3. Apply it with `docker compose up -d`, and start the assistant again.

The address must begin with `https://`. `http://` works only for the same computer, seen from where the server runs: in
the shipped container that is the container itself, so an SSH tunnel on your computer does not work there. When a setting
cannot be used, the tools are missing and the server's log says why, in a line that begins with `Team server settings`.
Without the two settings there are no such tools, and nothing changes.

With an [access policy](ADMINISTRATOR.md#per-principal-access) of your own on this computer, only a principal with the
grant `admin` gets these three tools.

**Deleting** needs the right `forget`, which the assistant key does not have at first. The dashboard key has it. For the
assistant, the operator adds `"forget"` to the `grants` of that person's assistant entry in `team/access-policy.json` and applies it.
That right also covers what teammates shared in the person's projects.

## Backups

The backup of the team server holds the shared memories, the backup of your computer your private ones. Each is made with
`bash init/backup.sh`, on its own machine: [Backups](ADMINISTRATOR.md#backups). Nobody else has a copy of your private
memories, so without a backup of your own they are gone when your disk is.

On the team server the command makes the check of the start before and after it copies the databases. If it finds something, or
cannot look, there is no backup. The memory server must be running for this, and Postgres must be set up in it,
with the same database name as in the Postgres container (`MEMPG_DB` sets both). The check asks the
database that the memory server uses: a compose override that points the memory server at another Postgres server, and
`CLAUDE_MEMORY_PG_DB_FILE`, are not supported for this backup.

**What n8n keeps is not in that backup.** The check does not look into the schema `public`, so the command leaves it out, and large objects of Postgres too. After a
restore on a new stack, import the workflows with `bash workflows/import-workflows.sh` and enter the n8n credentials again.

Such a stack takes back only a backup that was made with `BPM_SHARED_ONLY` on. The backup says so itself, in its file `manifest`. That
protects against a mix-up, not against somebody who changes the files on purpose.
