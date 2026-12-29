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
2. Install, then add the people: [Team memory](TEAM-MEMORY.md#setting-it-up), steps 1 and 3.
3. People reach the memory server (port 5681, on `127.0.0.1` only) through an HTTPS proxy with a certificate that their
   computers trust. The key and the texts go over this connection, so do not publish the port without encryption.

The server then

- stores a memory only when the call says `visibility: "project"` and names the project. Anything else is refused
  before the text goes to a model, a log or the store;
- lets nobody make a shared memory private again. Delete it instead;
- closes, for people's keys, all other tools and addresses that take a text. Reading, searching, editing and deleting
  shared memories go on working, also in the dashboard;
- leaves the memory gateway and the visual formatter in n8n switched off;
- does not start when team mode is off, when `BPM_PERSON` is set, when the setting has another value than `on` or
  `off`, or when the store holds a memory that is private or belongs to nobody.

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
