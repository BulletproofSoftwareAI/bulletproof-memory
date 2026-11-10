"""Stored rows must never be parsed as HTML by the dashboard pages.

Explorer, Sessions and System used to build their tables as strings and assign
them to innerHTML through an `esc()` that returned its input unchanged, so a
memory containing `<img src=x onerror=...>` ran script in the operator's
session. The pages now build rows with createElement + textContent.

Each template's inline script is run by node against a fake DOM
(template_dom_harness.mjs) that records every HTML-parsing sink. The test is
skipped when node is not installed; the static check below always runs.
"""
import json
import os
import re
import shutil
import subprocess

import pytest

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATES = os.path.abspath(os.path.join(HERE, "..", "app", "templates"))
HARNESS = os.path.join(HERE, "template_dom_harness.mjs")
PAYLOAD = '<img src=x onerror="fetch(\'/api/memories/1\',{method:\'DELETE\'})">'
ATTR_PAYLOAD = '"><script>alert(1)</script>'

RESPONSES = {
    "explorer.html": {
        "__kind": "qdrant",
        "__target": "claude_memories",
        "/api/collections": {"collections": [{"name": "claude_memories", "count": 1}]},
        "/api/collection/": {
            "total": 1,
            "points": [{"id": "p1", "payload": {"content": PAYLOAD, "type": ATTR_PAYLOAD,
                                                 PAYLOAD: "key is hostile too", "tags": [PAYLOAD]}}],
        },
    },
    "sessions.html": {
        "/api/sessions": {
            "cards": [{"label": PAYLOAD, "count": 1}],
            "transcripts": {"available": True, "count": 1,
                            "recent": [{"session_id": "s1", "content": PAYLOAD, PAYLOAD: ATTR_PAYLOAD}]},
            "sections": [{"label": PAYLOAD, "count": 1,
                          "recent": [{"payload": {"content": PAYLOAD, "timestamp": ATTR_PAYLOAD}}]}],
        },
    },
    "system.html": {
        "/health": {"status": "ok"},
        "/api/pg2/tables": {"tables": [{"schema": PAYLOAD, "table": ATTR_PAYLOAD, "rows": 3}]},
    },
}


def _run(template, responses, tmp_path):
    path = tmp_path / "responses.json"
    path.write_text(json.dumps(responses))
    proc = subprocess.run(
        ["node", HARNESS, os.path.join(TEMPLATES, template), str(path)],
        capture_output=True, text=True, timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout.strip().splitlines()[-1])


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("template", sorted(RESPONSES))
def test_hostile_rows_reach_text_nodes_only(template, tmp_path):
    out = _run(template, RESPONSES[template], tmp_path)
    assert out["html_sinks"] == [], "row data was written to an HTML-parsing sink"
    # Not vacuous: the page did fetch and did render the hostile value, as text.
    assert out["fetched"], "the page script fetched nothing"
    assert any(PAYLOAD in t for t in out["texts"]), "the hostile value was never rendered"


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_harness_detects_an_innerhtml_write(tmp_path):
    """Negative control: the pre-fix Explorer rendering is caught by the harness."""
    vulnerable = tmp_path / "vulnerable.html"
    vulnerable.write_text(
        "<script>\n"
        "function esc(s) { return (s == null ? '' : String(s)); }\n"
        "async function render() {\n"
        "  var d = await (await fetch('/api/collection/x')).json();\n"
        "  var rows = d.points.map(function(p) { return p.payload; });\n"
        "  document.querySelector('#tbl tbody').innerHTML = rows.map(function(r) {\n"
        "    return '<tr><td>' + esc(r.content) + '</td></tr>'; }).join('');\n"
        "}\n"
        "</script>\n"
    )
    path = tmp_path / "responses.json"
    path.write_text(json.dumps(RESPONSES["explorer.html"]))
    proc = subprocess.run(["node", HARNESS, str(vulnerable), str(path)], capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    out = json.loads(proc.stdout.strip().splitlines()[-1])
    assert any(PAYLOAD in s for s in out["html_sinks"])


@pytest.mark.parametrize("template", sorted(RESPONSES))
def test_templates_do_not_assign_html(template):
    """Static guard that runs without node: no HTML-parsing sink in these three pages."""
    src = open(os.path.join(TEMPLATES, template)).read()
    script = re.search(r"<script>([\s\S]*?)</script>", src).group(1)
    code = "\n".join(line.split("//")[0] for line in script.splitlines())
    assert not re.search(r"\.(innerHTML|outerHTML)\s*[+]?=|insertAdjacentHTML|document\.write", code)
