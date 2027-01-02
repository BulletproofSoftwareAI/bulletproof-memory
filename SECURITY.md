# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in bulletproof-memory, please report it
responsibly. **Do not open a public issue for security problems.**

Instead, use GitHub's private vulnerability reporting:
**[Report a vulnerability](https://github.com/BulletproofSoftwareAI/bulletproof-memory/security/advisories/new)**

Please include:

- A description of the vulnerability and its impact
- Steps to reproduce (proof-of-concept if possible)
- Affected version(s) and configuration

We aim to acknowledge reports within 5 business days and to provide a remediation
timeline after triage.

## Supported Versions

Security fixes are applied to the latest release on the `main` branch.

## Scope

This project is self-hosted. Deployments are responsible for their own infrastructure
hardening (secrets rotation, network exposure, TLS). See
[`docs/ADMINISTRATOR.md`](docs/ADMINISTRATOR.md#security-hardening) for the hardening guide.

## Known limitations

Accepted for now, each with the file it lives in and why.

- **Private memories of a team are separated by the memory server, not by the store**
  (`packages/mcp-server/src/visibility.ts`). Whoever runs the server, holds the Qdrant key or
  the Postgres credentials, or runs the operator commands can read every person's memories,
  private ones included. In team mode the dashboard shows a person what the memory
  server lets them see, and holds the keys of those signed in in its memory; the password shows
  only memories shared with a project. The n8n workflows get one group of records at a time from
  the server. Whoever can edit a workflow in n8n can misuse their key (`BPM_WORKFLOW_KEY`) to read
  private memories and to act in a person's name. A `self-declared` person is a setting of the launch
  configuration, not a proof; only a person with their own bridge key is `verified`. Accepted:
  the store has no notion of a person. Private memories are not encrypted per person, so a
  backup of the store holds them readable as well. `docs/TEAM-MEMORY.md` lists what is not guaranteed.
- **A credential that comes back transformed is not recognised**
  (`packages/mcp-server/src/backend-error.ts`, `echoesCredential`;
  `packages/dashboard/app/backend_errors.py`, `echoes_credential`). An answer from a store or gateway is
  refused when it contains a credential the process holds, raw or URL-encoded, as
  hexadecimal, as JSON text, or as base64 or base64url. A remote that splits the value
  across two fields, reverses, compresses or encrypts it, or encodes it twice, gets it
  through as stored data. Accepted: no finite list of transformations closes this, and the
  remote in question already holds the credential it was sent; the rule stops the echo
  that needs no cooperation from the caller.
- **A credential shorter than 8 characters is not looked for** (same files). It would
  match ordinary text and make ordinary answers fail. Accepted: a key that short is not
  a secret worth the false refusals; use generated keys.
- **A memory that contains one of the server's own credentials blocks the reads that
  return it** (same files). The whole answer is refused, not the one point. Accepted: a
  partial answer would hide data without saying so; the error names the class
  (`credential in answer`). No tool and no page can remove such a memory, as they read it
  first. From 4.2.0 on a command on the server finds it and deletes it by its id, without showing its
  text (`docs/ADMINISTRATOR.md`, "Removing a memory that contains a credential"). It does
  not reach session files and transcripts, the other Postgres mirrors, backups or what was
  already sent elsewhere, so replace the credential too. A key that is an ordinary word of
  8 or more characters has the same effect on every memory containing the word.
- **The operator commands do not apply the rule** (`packages/mcp-server/src/store-init.ts`,
  `polarity-backfill-cli.ts`, `polarity-tunnel.ts`). They read Qdrant answers with their
  own shape checks and were not changed in this round. Accepted: they run in the
  operator's terminal with the operator's own key, and relay nothing to an MCP caller.
  `forget-by-id-cli.ts` (from 4.2.0 on) lifts the rule for what it reads from Qdrant and Postgres, as it
  has to find such a memory; it prints ids, places and counts, never a text.
  Memgraph's answers (`packages/mcp-server/src/lib/mgconsole-parser.ts`) are not checked
  either: it is read through `docker exec mgconsole` and is sent no credential.
- **Read-only mode is enforced by method, not by route** (`packages/dashboard/app/main.py`,
  `auth_middleware`; 1.1.24). `DASHBOARD_READ_ONLY=true` refuses `PUT`, `PATCH` and
  `DELETE`; `POST` still reaches `/login` and `/api/search`, which change no store.
  `tests/test_frame_and_prefix.py` lists every non-GET route, so a new write route fails
  that test until the rule covers it. A search still costs one embedding call per query.
- **With the trusted-header sign-in on, the dashboard trusts anything that can connect
  from loopback** (`packages/dashboard/app/trusted_header.py`, `signed_in_user`). When
  `DASHBOARD_TRUSTED_HEADER_FILE` is set without `DASHBOARD_TRUSTED_HEADER_SECRET_FILE`
  (the next entry, from 4.2.0 on), any process that can open a connection to the
  dashboard from 127.0.0.1 or ::1 and send the configured header with the value
  `DASHBOARD_USER` is signed in as that user, with no password. That includes any relay
  or sidecar in the dashboard's network namespace and **every client such a relay
  accepts**, and, under host networking, a shared container network, some rootless
  runtimes or a port-forward, clients on the host. Accepted: the mode is off by default,
  and it exists for a front door that signs users in itself and reaches the dashboard
  through a relay that accepts only that front door; the front door must strip client
  copies of the header and set it itself, only for the operator's account, and nothing
  else may reach the dashboard from loopback (`docs/ADMINISTRATOR.md`, the trusted
  header).
- **The trusted header carries a secret only when you configure one** (same file, from 4.2.0 on; before, it carries none).
  `DASHBOARD_TRUSTED_HEADER_SECRET_FILE` holds a secret that the front door must send as
  `X-Dashboard-Proxy-Secret` beside the user header; a request without it is not signed
  in. It is off by default, because every front door has to be told to send it; without it
  trust rests on the network position alone, as the entry above says. What it does not
  cover: whatever can read that file, the front door's configuration or the traffic
  between the front door and the dashboard (plain HTTP) has the secret, and a front door
  that sends both headers for the wrong account signs that account in as the operator.
- **The stack's home app is a loopback peer too** (outside this repository: the
  bulletproofsoftware stack's relay). If the relay accepts the home container as well as
  the front door, home's requests reach the dashboard from loopback, and if home can
  ever send an arbitrary header to the dashboard (a proxied request that copies client
  headers, or a request forgery inside home) it can sign in as the operator. Not
  confirmed here: the relay and home are not in this repository. The secret above (from 4.2.0 on) closes
  this only when the stack configures it, its front door sends it, and home neither knows
  it nor passes its traffic through the place that adds it. Until then the stack must
  strip the trusted header from home's traffic, or treat home as operator-equivalent.
- **The trusted-header file may be read by anyone** (`trusted_header.py`,
  `FORBIDDEN_MODE_BITS`). Group and other read are allowed on the file (0644): it holds a
  header name, not a secret, and the dashboard does not run as root. Setuid, setgid,
  sticky, group or other execute and group or other write are refused.

### Accepted after the last review round of the trusted-header sign-in (1.1.22)

Two independent reviews passed in round 2: a fresh code review, and a security review of the header handling. These findings are accepted for 1.1.22:

- **Medium.** Without `DASHBOARD_USER` the dashboard's user name is `admin`, and it logs one warning at the start. A later major version will require the setting. The repo's `docker-compose.yml` fills in `admin`, so under that file the rule that header mode needs an explicitly set `DASHBOARD_USER` never refuses it. Set your own name, above all with header mode on.
- **Low.** The start refusal reads the environment only (`FORWARDED_ALLOW_IPS`, `UVICORN_FORWARDED_ALLOW_IPS`, `UVICORN_PROXY_HEADERS`). It does not see `--proxy-headers` or `--forwarded-allow-ips` on uvicorn's command line, or the same settings passed to `uvicorn.run(...)`. Either can let a forged `X-Forwarded-For: 127.0.0.1` count as a loopback peer. The image starts uvicorn with `--no-proxy-headers`. Any other launcher must do the same.
- **Low, not run.** The environment variable alone can turn the mode on with a file the operator never wrote. A root-owned 0644 file such as `/etc/hostname` in a container holds a valid header name. The front door would then not strip that header. `DASHBOARD_TRUSTED_HEADER_FILE` must name a file made for this purpose.
- **Low.** The last part of the path is opened before the regular-file check, so a device node named in the variable is opened before it is refused.
- **Low.** A link on another site can sign somebody out, because `GET /logout` ends the dashboard's own session. No other GET route changes anything (`packages/dashboard/tests/test_get_changes_nothing.py`).
