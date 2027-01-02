# Software Bill of Materials — bulletproof-memory

This SBOM inventories the third-party software dependencies of `bulletproof-memory`,
generated from the repository's **actual dependency manifests**, not hand-authored. It
covers the two shipped packages:

- **MCP server** (`packages/mcp-server/`) — Node.js / TypeScript
- **Dashboard** (`packages/dashboard/`) — Python / FastAPI

**Release: 1.1.0** (regenerated 2026-10-29 from `packages/mcp-server/package-lock.json` and
`packages/dashboard/app/requirements.txt`).
Releases 1.1.1, 1.1.2, 1.1.3, 1.1.4, 1.1.5 and 1.1.6 change no dependency (`package-lock.json` packages and `requirements.txt`
are unchanged), so this SBOM also describes 1.1.1, 1.1.2, 1.1.3, 1.1.4, 1.1.5 and 1.1.6.
Release 1.1.7 (2026-11-05) changes dev dependencies only (vitest 4.1.12 and its dev-only
tree in `package-lock.json`); every runtime package and `requirements.txt` are unchanged, so
this SBOM, which excludes dev dependencies, also describes 1.1.7.
Releases 1.1.8, 1.1.9 (2026-11-05), 1.1.10 to 1.1.17 (2026-11-06) change no dependency, so this SBOM also describes 1.1.8 to 1.1.17.
**Release 1.1.18 (2026-11-10) changes six runtime components**: npm `pg` 8.23.1,
`pg-protocol` 1.16.1, `pg-connection-string` 2.14.1 and the optional `pg-cloudflare` 1.4.1;
Python `uvicorn` 0.54.0 and `asyncpg` 0.32.0. This document and the CycloneDX file describe
1.1.18. Those six entries were edited in place (version, purl, and the publisher hash from
`package-lock.json` `integrity` or PyPI), not produced by a fresh Trivy run; the file's
`metadata.properties` says so, its BOM `version` is 2, and the other 143 npm components
were re-checked against the lock (version and SHA-512). The dev-only `typescript` 7.0.2 is
outside this inventory.
**Release 1.1.29 (2026-11-30) changes six runtime components**: npm `neo4j-driver`,
`neo4j-driver-bolt-connection` and `neo4j-driver-core`, each 6.3.0 → 6.3.2 (declared
`^6.3.2`); Python `fastapi` 0.140.0 → 0.165.0, `pyyaml` 6.0.3 → 6.0.4 and `python-multipart`
0.0.33 → 0.0.34. This document and the CycloneDX file describe 1.1.29. Those six entries were
edited in place (version, purl, and the publisher hash from `package-lock.json` `integrity` or
PyPI), not produced by a fresh Trivy run; the file's `metadata.properties` says so, its BOM
`version` is 6, and the other 144 npm components were re-checked against the lock (version and
SHA-512). The licences are unchanged. The dev-only `fast-check` moved too and is outside this
inventory.
**Release 4.1.0 (2027-01-01) changes no component**: the runtime entries of `package-lock.json` and the Python requirements are as in 4.0.0, so the CycloneDX file was unchanged for it.
**Release 4.0.0 (2027-01-01) changes five runtime components**: npm `@modelcontextprotocol/sdk` 1.32.2 → 1.32.3
(declared `^1.32.3`) and Python `fastapi` 0.166.0 → 0.168.3, `uvicorn` 0.56.0 → 0.58.0, `pyyaml` 6.0.4 → 6.0.5 and `python-multipart`
0.0.34 → 0.0.37. This document and the CycloneDX file describe 4.0.0 and 4.1.0. The five entries were edited in place (version,
purl and the publisher hash from `package-lock.json` `integrity` or PyPI), not produced by a fresh Trivy run; the
licences are unchanged. The dev-only `typescript` and `fast-check` moved too and are outside this inventory.
The 15 Python packages that the dashboard's direct dependencies bring along are listed for the first time, because
4.0.0 pins them too; before, a build took their newest versions.
**Releases 3.6.0 (2026-12-30), 3.5.1 (2026-12-29), 3.5.0 (2026-12-29), 3.4.2 (2026-12-27), 3.4.1 (2026-12-26), 3.4.0 (2026-12-26), 3.3.1 (2026-12-26), 3.3.0 (2026-12-26), 3.2.0 (2026-12-25), 3.1.2 (2026-12-25) and 3.1.1 (2026-12-24) change no component**: the runtime entries of `package-lock.json` and the Python requirements are as in 3.1.0, so the CycloneDX file was unchanged for them.
**Release 3.1.0 (2026-12-23) changes two runtime components**: Python `fastapi` 0.165.0 → 0.166.0
and `uvicorn` 0.55.0 → 0.56.0. `package-lock.json` is as in 3.0.2 apart from the version. This document
and the CycloneDX file described 3.1.0, 3.1.1, 3.1.2, 3.2.0, 3.3.0, 3.3.1, 3.4.0, 3.4.1, 3.4.2, 3.5.0, 3.5.1 and 3.6.0. The two entries were edited in place (version, purl and the
publisher hash from PyPI), not produced by a fresh Trivy run; the licences are unchanged.
**Releases 3.0.2, 3.0.1 and 3.0.0 (2026-12-13) change no component**: `package-lock.json` and the Python requirements are as in 2.0.0, so the CycloneDX file was unchanged for them.
**Release 2.0.0 (2026-12-11) changes the npm runtime tree**: `better-sqlite3` 12.11.1 → 13.2.0
(declared `^13.2.0`; Dependabot #36). 13.x is a Node-API addon that ships its prebuilt binaries
inside the package, so `prebuild-install`, `bindings` and their 28 transitive packages leave the
tree and `node-addon-api` 8.9.2 joins it: 147 → 118 npm components. It requires Node.js 22 or
newer, so `engines.node` is now `>=22`. The component list and dependency edges come from a Trivy
0.69.1 run on the updated lock; the two new entries carry the `package-lock.json` `integrity`
hash, the other npm entries (115 of them unchanged since 1.1.29) and the Python entries are as before, the file's
`metadata.properties` says so. 2.0.0 also moves npm `cross-spawn` 7.0.6 → 7.1.2 (transitive,
through `@modelcontextprotocol/sdk`) and Python `uvicorn` 0.54.0 → 0.55.0 and `httpx` 0.28.1 →
0.29.0 (same dependencies, same licences). Those three entries were edited in place (version,
purl, and the publisher hash from `package-lock.json` `integrity` or the PyPI wheel), not
produced by a fresh Trivy run; the file's `metadata.properties` says so and its BOM `version`
is 8. This document and the CycloneDX file describe 2.0.0.
**Release 1.1.28 (2026-11-28) changes no component either**: `package-lock.json`,
`requirements.txt` and the vendored scripts are as in 1.1.27 (the base images are now pinned
by digest; the digests are the ones the tags named on 2026-11-28).
**Release 1.1.27 (2026-11-24) changes no component either**: `package-lock.json`,
`requirements.txt` and the vendored scripts are as in 1.1.26.
**Release 1.1.26 (2026-11-24) changes no component either**: `package-lock.json`,
`requirements.txt` and the vendored scripts are as in 1.1.25 (a theme change only).
**Release 1.1.25 (2026-11-23) changes no component either**: `package-lock.json`,
`requirements.txt` and the vendored scripts are as in 1.1.24.
**Release 1.1.24 (2026-11-23) changes no npm or Python component**: `package-lock.json` and
`requirements.txt` are as in 1.1.23, so the CycloneDX file (the MCP server's npm components
and the dashboard's PyPI requirements) is unchanged. The dashboard now serves two browser scripts itself, Chart.js 4.4.7 and d3
7.9.0, which it loaded from jsDelivr before (see "Dashboard (Python)" below); htmx, loaded
from unpkg and used by no page, is gone.
**Release 1.1.23 (2026-11-23) changes two runtime components**: npm `hono` 4.13.13 →
4.13.16 and `@hono/node-server` 2.1.5 → 2.1.6, transitive dependencies of the MCP SDK
(`overrides` `^4.13.16` and `^2.1.6`). This document and the CycloneDX file describe 1.1.23.
Those two entries were edited in place (version, purl, and the publisher hash from
`package-lock.json` `integrity`), not produced by a fresh Trivy run; the file's
`metadata.properties` says so and its BOM `version` is 5. No other component changed in
`package-lock.json` or `requirements.txt`.
**Release 1.1.22 (2026-11-20) changes two runtime components**: npm
`@modelcontextprotocol/sdk` 1.32.1 → 1.32.2 (declared `^1.32.2`) and Python
`python-multipart` 0.0.32 → 0.0.33. This document and the CycloneDX file describe 1.1.22.
Those two entries were edited in place (version, purl, and the publisher hash from
`package-lock.json` `integrity` or PyPI), not produced by a fresh Trivy run; the file's
`metadata.properties` says so and its BOM `version` is 4. No other component changed in
`package-lock.json` or `requirements.txt`.
**Releases 1.1.20 (2026-11-17) and 1.1.21 (2026-11-18) change no dependency**: the component list and the
CycloneDX file were those of 1.1.19; only the package version differed.

**Release 1.1.19 (2026-11-14) changes three runtime components**: npm `neo4j-driver`,
`neo4j-driver-bolt-connection` and `neo4j-driver-core`, each 5.28.3 → 6.3.0. This document
and the CycloneDX file describe 1.1.19. Those three entries were edited in place (version,
purl, and the publisher hash from `package-lock.json` `integrity`), not produced by a fresh
Trivy run; the file's `metadata.properties` says so, its BOM `version` is 3, and the other
144 npm components were re-checked against the lock (version and SHA-512). `requirements.txt`
is unchanged.

A machine-readable CycloneDX 1.6 SBOM covering both packages is committed alongside this
document at [`mcp-server.cyclonedx.json`](mcp-server.cyclonedx.json) (Trivy 0.69.1; 118 npm
runtime components and the 23 pinned Python packages). Every library component carries a
publisher integrity hash: npm components the lockfile's `integrity` digest (SHA-512), Python
components PyPI's published SHA-256 for one named artifact; the source of each hash is
recorded in a `bulletproof:hash-source` property. Code Hardener's
`syft`/`cdxgen` scanners also inventory the dependency graph during the security scan (see
the [Scan Report](scan/scan-report.md)).

> **Regenerate at any time:**
> ```bash
> # Both packages — CycloneDX (run npm ci in packages/mcp-server first so licences resolve)
> trivy fs --format cyclonedx --skip-dirs packages/dashboard/.venv \
>   --skip-dirs packages/mcp-server/dist --output docs/mcp-server.cyclonedx.json .
> # then add the publisher hashes: npm from package-lock.json `integrity`, Python from
> # https://pypi.org/pypi/<name>/<version>/json (digests.sha256), as described above
> ```

---

## MCP server (Node.js)

`package.json` name `@bulletproofsoftware/memory-mcp@4.1.0`. **5 direct runtime dependencies**,
resolving to **118 total runtime components** (transitive included; dev dependencies excluded).

### Direct runtime dependencies

| Package | Range (`package.json`) | Locked | License |
|---------|---------|--------|---------|
| `@modelcontextprotocol/sdk` | ^1.32.3 | 1.32.3 | MIT |
| `better-sqlite3` | ^13.2.0 | 13.2.0 | MIT |
| `neo4j-driver` | ^6.3.2 | 6.3.2 | Apache-2.0 |
| `pg` | ^8.23.1 | 8.23.1 | MIT |
| `zod` | ^4.6.7 | 4.6.7 | MIT |

`overrides` pins `@hono/node-server` to `^2.1.6` (locked 2.1.6) and `hono` to `^4.13.16`
(locked 4.13.16), transitive dependencies of the MCP SDK.

`better-sqlite3` is a native (Node-API) addon; from 13.0 its prebuilt binaries ship inside
the package (`prebuilds/`) instead of being downloaded by `prebuild-install` (its
`package.json` sets `gypfile: false`, so `npm ci` does not compile it). The multi-stage
`Dockerfile` still installs a build toolchain in its build stage. `pg` talks to the Postgres tiers; `neo4j-driver`
to Memgraph for the link importer (`bulletproof-memory-memgraph-import`); `zod` validates tool inputs; the MCP SDK provides the
protocol server.

### License distribution (118 runtime components, transitive)

| Count | License |
|-------|---------|
| 100 | MIT |
| 9 | ISC |
| 4 | Apache-2.0 |
| 3 | BSD-3-Clause |
| 1 | BSD-2-Clause |
| 1 | 0BSD |

**All permissive.** No copyleft (GPL/LGPL/AGPL), no source-available or commercial
licenses. Compatible with the project's own Apache-2.0 license and with commercial
redistribution.

*Dev-only dependencies* (`typescript`, `vitest`, `tsx`, and `@types/*`) are excluded from
this runtime inventory — they don't ship in the production image (`npm ci --omit=dev`)
and aren't part of the deployed attack surface.

---

## Dashboard (Python)

Pinned in [`packages/dashboard/app/requirements.txt`](../packages/dashboard/app/requirements.txt).
**8 direct dependencies, all exact-pinned** (`==`):

| Package | Version | License | Role |
|---------|---------|---------|------|
| `fastapi` | 0.168.3 | MIT | Web framework |
| `uvicorn` | 0.58.0 | BSD-3-Clause | ASGI server |
| `httpx` | 0.29.0 | BSD-3-Clause | Async HTTP client (talks to Qdrant/Ollama) |
| `jinja2` | 3.1.6 | BSD-3-Clause | HTML templating |
| `pyyaml` | 6.0.5 | MIT | Config parsing (`config.yaml`) |
| `asyncpg` | 0.32.0 | Apache-2.0 | Async Postgres driver |
| `python-multipart` | 0.0.37 | Apache-2.0 | Form parsing |
| `itsdangerous` | 2.2.0 | BSD-3-Clause | Session-cookie signing |

They bring along **15 more packages, exact-pinned in the same file**:

| Package | Version | License | Needed by |
|---------|---------|---------|-----------|
| `annotated-doc` | 0.0.7 | MIT | `fastapi` |
| `annotated-types` | 0.8.0 | MIT | `pydantic` |
| `anyio` | 4.16.0 | MIT | `fastapi`, `httpx`, `starlette` |
| `certifi` | 2026.11.20 | MPL-2.0 | `httpcore`, `httpx` |
| `click` | 8.5.1 | BSD-3-Clause | `uvicorn` |
| `h11` | 0.16.0 | MIT | `httpcore`, `uvicorn` |
| `httpcore` | 1.0.9 | BSD-3-Clause | `httpx` |
| `idna` | 3.22 | BSD-3-Clause | `anyio`, `httpx` |
| `markupsafe` | 3.0.4 | BSD-3-Clause | `jinja2` |
| `opentelemetry-api` | 1.46.2 | Apache-2.0 | `fastapi` |
| `pydantic` | 2.14.4 | MIT | `fastapi` |
| `pydantic-core` | 2.50.5 | MIT | `pydantic` |
| `starlette` | 1.11.0 | BSD-3-Clause | `fastapi` |
| `typing-extensions` | 4.16.0 | PSF-2.0 | `anyio`, `fastapi`, `opentelemetry-api`, `pydantic`, `pydantic-core`, `typing-inspection` |
| `typing-inspection` | 0.4.5 | MIT | `fastapi`, `pydantic` |

**All permissive** except `certifi` (MPL-2.0, file-level copyleft). Exact pinning means reproducible
builds — the same versions install every time.

Two browser scripts are vendored in
[`packages/dashboard/app/static/vendor/`](../packages/dashboard/app/static/vendor/README.md)
(since 1.1.24; before, the pages loaded them from jsDelivr, and htmx from unpkg, which no
page used). Each is the unchanged file from its npm release, pinned by SHA-384 in
`packages/dashboard/tests/test_supply_chain_pins.py`:

| Package | Version | License | Role |
|---------|---------|---------|------|
| `chart.js` | 4.4.7 | MIT | Charts on the Dashboard page |
| `d3` | 7.9.0 | ISC | The Graph page |

---

## Base images

The runtime is delivered as containers built on official upstream base images (see each
package's `Dockerfile` and `docker-compose.yml`):

| Image | Used by |
|-------|---------|
| `node:26-slim` | MCP server |
| `python:3.14-slim` | Dashboard |
| `qdrant/qdrant:v1.20.0` | Vector store |
| `pgvector/pgvector:pg16` | Relational tiers (needs the `vector` extension) |
| `ollama/ollama:0.40.13` | Embeddings |
| `n8nio/n8n:2.45.7` | Scheduled workflows |
| `memgraph/memgraph:3.14.0` *(optional)* | Link graph |

OS-level CVEs reported against these base images originate upstream, not from this
project's code. Every image is pinned by digest, so `docker compose pull` does not move it:
to update one, change its tag and digest (see the
[Administrator Guide](ADMINISTRATOR.md#upgrades)); the two images this repo builds run
`apt-get upgrade` at build time. For the 1.1.0 images, the OS-package
findings with no upstream fix are listed in [SECURITY-ACCEPTED-RISK.md](SECURITY-ACCEPTED-RISK.md);
the [Scan Report](scan/scan-report.md) covers the 1.0.0 tree.

---

## Provenance & integrity

- Both packages' dependency graphs are captured in the committed CycloneDX SBOM
  ([`mcp-server.cyclonedx.json`](mcp-server.cyclonedx.json)), with publisher integrity hashes.
- Each security scan produces an **Ed25519 in-toto attestation** over the scanned
  artifact — see [`scan/attestation.json`](scan/attestation.json).
- Secret scanning (gitleaks) runs clean — **0 secrets** in the tree or history.

---

Apache-2.0 © 2026 bulletproofsoftware-ai. See [LICENSE](../LICENSE) and [NOTICE](../NOTICE).
