"""Stored rows must never be parsed as HTML by the dashboard pages.

Explorer, Sessions and System used to build their tables as strings and assign
them to innerHTML through an `esc()` that returned its input unchanged, so a
memory containing `<img src=x onerror=...>` ran script in the operator's
session. The pages now build rows with createElement + textContent. Decisions
lists stored memories the same way and is held to the same rule.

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

# A <script> element as a browser reads one: any case, with attributes, and closed by any
# end tag a browser accepts ("</script >", "</SCRIPT foo>"). Matching only "<script>" let a
# block written another way go unchecked, and the checks below would pass without it.
_SCRIPT_RE = re.compile(r"<script\b([^>]*)>(.*?)</script\b[^>]*>", re.S | re.I)


def inline_scripts(html):
    """The body of every <script> element without a src, in page order. Every "<script" in
    the page must open one of the elements read, so a block this cannot read fails the
    caller instead of being skipped."""
    found = _SCRIPT_RE.findall(html)
    opened = len(re.findall(r"<script\b", html, flags=re.I))
    assert len(found) == opened, f"{opened} <script> tags, {len(found)} read"
    return [body for attrs, body in found if not re.search(r"\bsrc\s*=", attrs, flags=re.I)]


RESPONSES = {
    "decisions.html": {
        "__click": True,  # open every row: the modal renders the full decision text
        "/api/decisions": {
            "total": 1,
            "decisions": [{"id": PAYLOAD, "project": PAYLOAD, "title": PAYLOAD, "decision": PAYLOAD + " full text",
                           "type": ATTR_PAYLOAD, "status": ATTR_PAYLOAD, "tags": [PAYLOAD, ATTR_PAYLOAD],
                           "decided_at": PAYLOAD}],
        },
    },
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
def test_an_opened_decision_renders_its_full_text_as_text(tmp_path):
    """The row's click handler fills the modal; that path writes text nodes only as well."""
    out = _run("decisions.html", RESPONSES["decisions.html"], tmp_path)
    assert out["html_sinks"] == []
    assert PAYLOAD + " full text" in out["texts"], "the modal never rendered the decision text"
    closed = dict(RESPONSES["decisions.html"], __click=False)
    assert PAYLOAD + " full text" not in _run("decisions.html", closed, tmp_path)["texts"]


# How a page may open and close its script: each must still be run by the harness.
WRAPPERS = {
    "plain": ("<script>\n", "</script>\n"),
    "upper case": ("<SCRIPT>\n", "</SCRIPT>\n"),
    "attribute": ('<script type="text/javascript">\n', "</script>\n"),
    "spaced end tag": ("<script >\n", "</script >\n"),
    "end tag with junk": ("<script>\n", "</script\t\n bar>\n"),
    "second block": ('<script src="/static/x.js"></script>\n<script>var a = 1;</script>\n<script>\n', "</script>\n"),
}


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("wrapper", sorted(WRAPPERS))
def test_harness_detects_an_innerhtml_write(tmp_path, wrapper):
    """Negative control: the pre-fix Explorer rendering is caught by the harness, however
    its script element is written."""
    start, end = WRAPPERS[wrapper]
    vulnerable = tmp_path / "vulnerable.html"
    vulnerable.write_text(
        start +
        "function esc(s) { return (s == null ? '' : String(s)); }\n"
        "async function render() {\n"
        "  var d = await (await fetch('/api/collection/x')).json();\n"
        "  var rows = d.points.map(function(p) { return p.payload; });\n"
        "  document.querySelector('#tbl tbody').innerHTML = rows.map(function(r) {\n"
        "    return '<tr><td>' + esc(r.content) + '</td></tr>'; }).join('');\n"
        "}\n" +
        end
    )
    path = tmp_path / "responses.json"
    path.write_text(json.dumps(RESPONSES["explorer.html"]))
    proc = subprocess.run(["node", HARNESS, str(vulnerable), str(path)], capture_output=True, text=True, timeout=60)
    assert proc.returncode == 0, proc.stderr
    out = json.loads(proc.stdout.strip().splitlines()[-1])
    assert any(PAYLOAD in s for s in out["html_sinks"])


@pytest.mark.parametrize("template", sorted(RESPONSES))
def test_templates_do_not_assign_html(template):
    """Static guard that runs without node: no HTML-parsing sink in these pages."""
    src = open(os.path.join(TEMPLATES, template)).read()
    scripts = inline_scripts(src)
    assert scripts, "no inline script read"
    for script in scripts:
        assert not _assigns_html(script)


def _assigns_html(script):
    code = "\n".join(line.split("//")[0] for line in script.splitlines())
    return re.search(r"\.(innerHTML|outerHTML)\s*[+]?=|insertAdjacentHTML|document\.write", code) is not None


@pytest.mark.parametrize("wrapper", sorted(WRAPPERS))
def test_the_static_guard_reads_every_script_element(wrapper):
    """Negative control: an HTML sink in a script element written any of these ways is found."""
    start, end = WRAPPERS[wrapper]
    page = start + "el.innerHTML = x;\n" + end
    assert any(_assigns_html(s) for s in inline_scripts(page))


def test_a_script_tag_that_cannot_be_read_fails_the_check():
    with pytest.raises(AssertionError):
        inline_scripts("<script>var a = 1;</script>\n<script>el.innerHTML = x;\n")
