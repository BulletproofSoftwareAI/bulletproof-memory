"""Third-party code the stack pulls at run time is pinned to exact content.

docker-compose.yml used to run qdrant, ollama, n8n and memgraph from `:latest`, and
the graph page loaded d3 from a URL that follows the newest 7.x release with no
integrity hash, so whatever those names pointed at on the day was what ran. Now each
of the four images names a version and its registry digest.

Since 1.1.24 no template loads a script from another origin: a front door may show the
pages on its own origin, where a CDN's script would run with its signed-in session.
Chart.js and d3 are served from app/static/vendor/, each file pinned here by its
SHA-384 (app/static/vendor/README.md says where each came from).
"""
import base64
import hashlib
import importlib.metadata
import os
import re

import pytest
from packaging.requirements import Requirement

HERE = os.path.dirname(__file__)
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
TEMPLATES = os.path.join(HERE, "..", "app", "templates")
VENDOR = os.path.join(HERE, "..", "app", "static", "vendor")
# Each vendored file and its SHA-384, as in app/static/vendor/README.md.
VENDORED = {
    "chart-4.4.7.umd.js": "zYPBGXwO4633CABX/5Spf6emCKUJCfoOkhOMYyxMsatqQZPnDblmmOewfjsIVWCM",
    "d3-7.9.0.min.js": "CjloA8y00+1SDAUkjs099PVfnY2KmDC2BZnws9kh8D/lX1s46w6EPhpXdqMfjK6i",
}
PINNED_IMAGES = ["qdrant/qdrant", "ollama/ollama", "n8nio/n8n", "memgraph/memgraph",
                 "ghcr.io/bulletproofsoftwareai/bulletproof-memory-mcp-server",
                 "ghcr.io/bulletproofsoftwareai/bulletproof-memory-dashboard"]


def _images():
    text = open(os.path.join(REPO, "docker-compose.yml")).read()
    return re.findall(r"^\s*image:\s*(\S+)\s*$", text, flags=re.M)


# Written here, not taken from elsewhere: reviewed with the rest of the code, so without a hash.
OWN = {"team.js", "my-sessions.js", "chart-theme.js"}


def _script_tags():
    found = []
    for name in sorted(os.listdir(TEMPLATES)):
        text = open(os.path.join(TEMPLATES, name)).read()
        for tag in re.findall(r"<script\b[^>]*\bsrc=[^>]*>", text):
            found.append((name, tag))
    return found


def test_compose_runs_no_image_from_latest_or_without_a_tag():
    images = _images()
    assert len(images) == 7, images  # qdrant, postgres, ollama, n8n, memgraph, mcp-server, dashboard
    for image in images:
        name_and_tag = image.split("@", 1)[0]
        assert ":" in name_and_tag, image
        assert name_and_tag.rsplit(":", 1)[1] != "latest", image


@pytest.mark.parametrize("repository", PINNED_IMAGES)
def test_compose_pins_image_to_a_version_and_a_digest(repository):
    matching = [i for i in _images() if i.split(":", 1)[0].split("@", 1)[0] == repository]
    assert len(matching) == 1, matching
    assert re.fullmatch(re.escape(repository) + r":v?\d+\.\d+\.\d+@sha256:[0-9a-f]{64}", matching[0]), matching[0]


def test_templates_load_their_scripts_from_the_dashboard_itself():
    tags = _script_tags()
    # Guards the tests below against passing on an empty list.
    assert {name for name, _ in tags} >= {"layout.html", "graph.html"}, tags
    for name, tag in tags:
        src = re.search(r"\bsrc=[\"']([^\"']+)[\"']", tag).group(1)
        assert re.fullmatch(r"\{\{ base \}\}/static/(vendor/[A-Za-z0-9.-]+\.js|" + "|".join(map(re.escape, sorted(OWN))) + ")", src), f"{name}: {src}"


def test_every_script_a_template_loads_is_a_pinned_vendored_file():
    for name, tag in _script_tags():
        if any(f"/static/{own}\"" in tag for own in OWN):
            continue
        file = re.search(r"/static/vendor/([A-Za-z0-9.-]+\.js)", tag).group(1)
        assert file in VENDORED, f"{name}: {file} is not pinned in this test"


@pytest.mark.parametrize("file", sorted(VENDORED))
def test_vendored_file_matches_its_pinned_hash(file):
    with open(os.path.join(VENDOR, file), "rb") as f:
        digest = base64.b64encode(hashlib.sha384(f.read()).digest()).decode()
    assert digest == VENDORED[file], file


def test_vendor_holds_only_the_pinned_scripts_their_licences_and_the_readme():
    expected = set(VENDORED) | {"LICENSE-chart.js.md", "LICENSE-d3.txt", "README.md"}
    assert set(os.listdir(VENDOR)) == expected


def test_no_template_names_another_origin():
    for name in sorted(os.listdir(TEMPLATES)):
        text = open(os.path.join(TEMPLATES, name)).read()
        assert not re.search(r"(?:src|href|action)=[\"'](?:https?:)?//", text), name
        assert "unpkg.com" not in text and "cdn.jsdelivr.net" not in text, name


def _unpinned(text):
    """The packages that the pinned ones need on this system and that `text` doesn't pin itself."""
    pins = {re.sub(r"[-_.]+", "-", name).lower(): version
            for name, version in re.findall(r"^([A-Za-z0-9_.-]+)==([^\s;]+)$", text, flags=re.M)}
    missing = set()
    for name, version in pins.items():
        assert importlib.metadata.version(name) == version, name
        for need in map(Requirement, importlib.metadata.requires(name) or []):
            if need.marker is None or need.marker.evaluate({"extra": ""}):
                needed = re.sub(r"[-_.]+", "-", need.name).lower()
                if needed not in pins:
                    missing.add(needed)
    return missing


def test_every_package_the_dashboard_installs_is_pinned():
    text = open(os.path.join(HERE, "..", "app", "requirements.txt")).read()
    assert _unpinned(text) == set()
    # The check sees a pin that is gone.
    assert _unpinned(re.sub(r"(?m)^starlette==.*$", "", text)) == {"starlette"}


def test_the_image_installs_nothing_but_the_pinned_packages():
    dockerfile = open(os.path.join(HERE, "..", "Dockerfile")).read()
    installs = re.findall(r"pip3? install ([^\\\n&]*)", dockerfile)
    assert [line.split() for line in installs] == [
        ["--no-cache-dir", "--only-binary", ":all:", "-r", "requirements.txt"]]
