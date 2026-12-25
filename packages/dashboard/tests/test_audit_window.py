"""The audit window of the memories page: entries with fingerprints, entries of older versions and entries a delete
has taken the text out of are all shown, and none as a row of digits."""
import shutil

import pytest

from test_template_xss import _run

MARK = "hmac-sha256:" + "ab" * 32
OLD = {"action": "dashboard_edit", "timestamp": "2026-12-01T10:00:00+00:00",
       "details": {"changes": {"content": {"from": "the old words", "to": "the new words"}}, "content_preview": "the new words"}}
NEW = {"action": "dashboard_edit", "timestamp": "2026-12-25T10:00:00+00:00",
       "details": {"changes": {"content": {"from": MARK, "to": MARK.replace("a", "c")},
                               "tags": {"from": [MARK], "to": []},
                               "type": {"from": "fact", "to": "decision"}}}}
ERASED = {"action": "dashboard_edit", "timestamp": "2026-12-02T10:00:00+00:00",
          "details": {"changes": {"content": {"from_sha256": "cd" * 32, "to_sha256": "ef" * 32}}, "content_preview_sha256": "cd" * 32}}


def _window(entries, tmp_path):
    row = {"id": "m1", "content": "words", "tags": [], "type": "fact"}
    return _run("memories.html", {
        "/api/memories?": {"items": [row], "memories": [row], "total": 1}, "/api/projects": [], "/api/tags": [],
        "/api/unfinished-deletes": {"deletes": []}, "/api/audit": {"entries": entries}, "__click": True, "__press": ["Audit Log"],
        "/api/memories/m1": {"__http_status": 404, "error": "gone"}, "__yes": 0,
    }, tmp_path)["texts"]


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_a_text_change_reads_as_changed_and_not_as_digits(tmp_path):
    for entry in (NEW, ERASED):
        texts = _window([entry], tmp_path)
        assert "content: changed" in texts, texts
        assert not any("hmac-sha256" in t or "cdcd" in t for t in texts), texts
        assert "The audit log keeps that a text changed, not the words." in texts
    texts = _window([NEW], tmp_path)
    assert "tags: changed" in texts
    assert "type: fact → decision" in texts


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_an_entry_of_an_older_version_is_shown_as_before(tmp_path):
    texts = _window([OLD], tmp_path)
    assert "content: the old words → the new words" in texts
    assert "the new words" in texts
    assert not any("keeps that a text changed" in t for t in texts)
