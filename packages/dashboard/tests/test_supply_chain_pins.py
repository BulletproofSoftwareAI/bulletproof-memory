"""Third-party code the stack pulls at run time is pinned to exact content.

docker-compose.yml used to run qdrant, ollama, n8n and memgraph from `:latest`, and
the graph page loaded d3 from a URL that follows the newest 7.x release with no
integrity hash, so whatever those names pointed at on the day was what ran. Now each
of the four images names a version and its registry digest, and every script a
template loads from another origin names an exact version and carries a
Subresource Integrity hash.
"""
import os
import re

import pytest

HERE = os.path.dirname(__file__)
REPO = os.path.abspath(os.path.join(HERE, "..", "..", ".."))
TEMPLATES = os.path.join(HERE, "..", "app", "templates")
PINNED_IMAGES = ["qdrant/qdrant", "ollama/ollama", "n8nio/n8n", "memgraph/memgraph"]


def _images():
    text = open(os.path.join(REPO, "docker-compose.yml")).read()
    return re.findall(r"^\s*image:\s*(\S+)\s*$", text, flags=re.M)


def _external_scripts():
    found = []
    for name in sorted(os.listdir(TEMPLATES)):
        text = open(os.path.join(TEMPLATES, name)).read()
        for tag in re.findall(r"<script\b[^>]*\bsrc=[\"'](?:https?:)?//[^>]*>", text):
            found.append((name, tag))
    return found


def test_compose_runs_no_image_from_latest_or_without_a_tag():
    images = _images()
    assert len(images) == 5, images  # qdrant, postgres, ollama, n8n, memgraph
    for image in images:
        name_and_tag = image.split("@", 1)[0]
        assert ":" in name_and_tag, image
        assert name_and_tag.rsplit(":", 1)[1] != "latest", image


@pytest.mark.parametrize("repository", PINNED_IMAGES)
def test_compose_pins_image_to_a_version_and_a_digest(repository):
    matching = [i for i in _images() if i.split(":", 1)[0].split("@", 1)[0] == repository]
    assert len(matching) == 1, matching
    assert re.fullmatch(re.escape(repository) + r":v?\d+\.\d+\.\d+@sha256:[0-9a-f]{64}", matching[0]), matching[0]


def test_templates_load_external_scripts():
    # Guards the two tests below against passing on an empty list.
    names = {name for name, _ in _external_scripts()}
    assert {"layout.html", "graph.html"} <= names, names


def test_every_external_script_carries_an_integrity_hash():
    for name, tag in _external_scripts():
        assert re.search(r"\bintegrity=\"sha(384|512)-[A-Za-z0-9+/]+=*\"", tag), f"{name}: {tag}"
        assert re.search(r"\bcrossorigin=\"anonymous\"", tag), f"{name}: {tag}"


def test_every_external_script_url_names_an_exact_version():
    for name, tag in _external_scripts():
        src = re.search(r"\bsrc=[\"']([^\"']+)[\"']", tag).group(1)
        assert re.search(r"@\d+\.\d+\.\d+(/|$)", src), f"{name}: {src} follows a moving release"
