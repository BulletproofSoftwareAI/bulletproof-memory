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
  (`credential in answer`). The point has to be deleted in Qdrant itself: the dashboard
  reads a memory before it deletes it and is refused too. A key that is an ordinary
  word of 8 or more characters has the same effect on every memory containing the word.
- **The operator commands do not apply the rule** (`packages/mcp-server/src/store-init.ts`,
  `polarity-backfill-cli.ts`, `polarity-tunnel.ts`). They read Qdrant answers with their
  own shape checks and were not changed in this round. Accepted: they run in the
  operator's terminal with the operator's own key, and relay nothing to an MCP caller.
  Memgraph's answers (`packages/mcp-server/src/lib/mgconsole-parser.ts`) are not checked
  either: it is read through `docker exec mgconsole` and is sent no credential.
- **With the trusted-header sign-in on, the dashboard trusts anything that can connect
  from loopback** (`packages/dashboard/app/trusted_header.py`, `signed_in_user`). When
  `DASHBOARD_TRUSTED_HEADER_FILE` is set, any process that can open a connection to the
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
- **The trusted header carries no secret of its own** (same file). Trust rests on the
  network position alone: the review of 1.1.22 suggested a second header holding a
  secret only the front door knows, so that a process that can reach the dashboard from
  loopback cannot sign in without it. Not done in 1.1.22. Accepted for now: the plan for
  the stack (Task 3.4, option 2) is an identity header from a relay only the front door
  can reach, and the rules above say so; a shared secret is a possible later hardening.
- **The stack's home app is a loopback peer too** (outside this repository: the
  bulletproofsoftware stack's relay). If the relay accepts the home container as well as
  the front door, home's requests reach the dashboard from loopback, and if home can
  ever send an arbitrary header to the dashboard (a proxied request that copies client
  headers, or a request forgery inside home) it can sign in as the operator. Not
  confirmed here: the relay and home are not in this repository. Accepted on the
  dashboard's side: the dashboard cannot tell its loopback peers apart; the stack must
  strip the trusted header from home's traffic, or treat home as operator-equivalent.
- **The trusted-header file may be read by anyone** (`trusted_header.py`,
  `FORBIDDEN_MODE_BITS`). Group and other read are allowed on the file (0644): it holds a
  header name, not a secret, and the dashboard does not run as root. Setuid, setgid,
  sticky, group or other execute and group or other write are refused.
- **Behind a TLS proxy on loopback, a trailing-slash redirect names `http`**
  (`packages/dashboard/Dockerfile`, `--no-proxy-headers`; Starlette's `redirect_slashes`,
  on in `FastAPI()` in `packages/dashboard/app/main.py`). With proxy headers off,
  uvicorn no longer takes the scheme from `X-Forwarded-Proto`, so `GET /memories/`
  redirects to `http://<host>/memories` instead of `https://`. Accepted: it is the only
  absolute URL the dashboard builds, it carries no credential, and a TLS front door that
  redirects http to https (Caddy does by default) brings the browser back; the pages link
  without a trailing slash.
- **`workflows/import-workflows.sh` reports success when n8n's import failed**
  (`workflows/import-workflows.sh`, the `n8n import:workflow` step). The step's exit
  status is discarded, so a partial import still ends with "Done" and exit 0; the count
  printed on the last line is the only sign. Accepted for now: the behaviour is older
  than 1.1.19, and which exit codes a healthy n8n import returns has not been checked
  against a real n8n, so failing on it could break installs that work today.
