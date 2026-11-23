# Vendored scripts

The dashboard's pages load two third-party scripts. Both are served by the dashboard
itself, from `/static/vendor/`, and never from another origin. A front door can show
these pages on its own origin, and there a script from a CDN would run with that
origin's signed-in session (SECURITY.md).

Each file is copied unchanged from its npm release tarball. The tarball's integrity
matched the one the npm registry publishes for it (`npm view <name>@<version>
dist.integrity`). `tests/test_supply_chain_pins.py` pins each file's SHA-384.

| File | Package | From the tarball | Published | Tarball integrity (sha512) | File (sha384) | Licence |
|---|---|---|---|---|---|---|
| `chart-4.4.7.umd.js` | chart.js 4.4.7 | `package/dist/chart.umd.js` (already minified) | 2024-12-01 | `pwkcKfdzTMAU/+jNosKhNL2bHtJc/sSmYgVbuGTEDhzkrhmyihmP7vUc/5ZK9WopidMDHNe3Wm7jOd/WhuHWuw==` | `zYPBGXwO4633CABX/5Spf6emCKUJCfoOkhOMYyxMsatqQZPnDblmmOewfjsIVWCM` | MIT, `LICENSE-chart.js.md` |
| `d3-7.9.0.min.js` | d3 7.9.0 | `package/dist/d3.min.js` | 2024-03-12 | `e1U46jVP+w7Iut8Jt8ri1YsPOvFpg46k+K8TpCb0P+zjCkjkPnV7WzfDJzMHy1LnA+wj5pLT1wjO901gLXeEhA==` | `CjloA8y00+1SDAUkjs099PVfnY2KmDC2BZnws9kh8D/lX1s46w6EPhpXdqMfjK6i` | ISC, `LICENSE-d3.txt` |

The d3 file's SHA-384 is the Subresource Integrity hash the graph page pinned for the
jsDelivr copy before 1.1.24. Chart.js's hash differs from the old jsDelivr pin, because
jsDelivr served its own minification (`chart.umd.min.js`) of the same `chart.umd.js`.

htmx was loaded too, but no page used it (no `hx-` attribute anywhere), so it was
removed rather than vendored.

To update a file: run `npm pack --ignore-scripts <name>@<version>` in an empty directory,
compare the tarball's sha512 with `npm view <name>@<version> dist.integrity`, copy the
file and its licence here, and update this table, the template's `<script src>` and the
pin in the test.
