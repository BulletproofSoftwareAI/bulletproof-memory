"""Dashboard Delete is an explicit erasure: it removes every copy of a memory.

Before 1.1.8, DELETE /api/memories/{id} deleted the id from claude_memories
only and answered 200, while pinned copies in the hot, warm and cold tiers (and
copies made under a new id that record it as original_id) stayed readable and
recall kept serving them. The page says the delete "cannot be undone".

The endpoint erases the id from every memory collection memory_forget covers,
plus every point that names it as the source of a copy (original_id,
original_ids, source_memory_id), and that copy's own id, pinned or not; it
rewrites the summaries built from it without its section (or deletes them); a
collection that does not exist is skipped, any other Qdrant error is reported
and the response is not 200. Its audit entries hold a keyed fingerprint of the
content, never the text.

Qdrant is a stateful fake of qdrant_request that answers like the real REST
API (dashboard qdrant_request returns the JSON body even on an error status):
point ids are normalised (upper case or no hyphens name the same point), a
payload match is exact, and a match on an array field holds for any element.
"""
import hashlib
import hmac
import importlib
import json
import re
import secrets
import sys

import pytest
from fastapi.testclient import TestClient
from itsdangerous import URLSafeTimedSerializer

X = "aaaaaaaa-2222-4ccc-8ddd-eeeeeeeeeeee"
Y = "aaaaaaaa-2222-4ccc-8ddd-0000000000f1"
C1 = "11111111-2222-4333-8444-0000000000c1"
KEEP = "11111111-2222-4333-8444-999999999999"
SECRET = "personal data to erase"
MEMORY_COLLECTIONS = [
    "claude_memories", "short_term_memory", "working_memory", "memories_hot", "memories_warm",
    "memories_cold", "learnings", "procedures", "trajectories", "episodes", "heuristics",
]
_UUID = re.compile(r"^[0-9a-fA-F]{8}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{4}-?[0-9a-fA-F]{12}$")


def cid(n):
    return f"00000000-0000-4000-8000-{n:012d}"


def canon(pid):
    s = str(pid)
    if _UUID.match(s):
        h = s.replace("-", "").lower()
        return f"{h[:8]}-{h[8:12]}-{h[12:16]}-{h[16:20]}-{h[20:]}"
    return s


def _field_holds(v, pred):
    return any(pred(x) for x in v) if isinstance(v, list) else pred(v)


def _at(p, key):
    """A payload value by key; a dotted key reads a nested object, and `list[]` every element of a list, as Qdrant does."""
    k, _, rest = key.partition(".")
    v = p.get(k.replace("[]", "")) if isinstance(p, dict) else None
    if not rest:
        return v
    if k.endswith("[]"):
        return [x for e in v for x in [_at(e, rest)] if x is not None] if isinstance(v, list) else None
    return _at(v, rest)


def _holds(pid, payload, cond):
    if any(k in cond for k in ("must", "should", "must_not")):
        return _matches(pid, payload, cond)
    if "has_id" in cond:
        return pid in [canon(i) for i in cond["has_id"]]
    if "nested" in cond:
        held = _at(payload, cond["nested"]["key"])
        return isinstance(held, list) and any(_matches(pid, e, cond["nested"]["filter"]) for e in held)
    if "is_empty" in cond:
        v = _at(payload, cond["is_empty"]["key"])
        return v is None or v == []
    v = _at(payload, cond["key"])
    if "values_count" in cond:
        n = len(v) if isinstance(v, list) else 0 if v is None else 1
        return cond["values_count"].get("gte", 0) <= n <= cond["values_count"].get("lte", n)
    m = cond["match"]
    if "value" in m:
        return _field_holds(v, lambda x: x == m["value"] and type(x) is type(m["value"]))
    return _field_holds(v, lambda x: x in m["any"])


def _matches(pid, payload, flt):
    if not flt:
        return True
    if not all(_holds(pid, payload, c) for c in flt.get("must", [])):
        return False
    should = flt.get("should", [])
    if should and not any(_holds(pid, payload, c) for c in should):
        return False
    return not any(_holds(pid, payload, c) for c in flt.get("must_not", []))


@pytest.fixture
def env(monkeypatch):
    key = secrets.token_hex(32)
    monkeypatch.setenv("SESSION_SECRET", key)
    monkeypatch.delenv("DASHBOARD_USER", raising=False)
    sys.modules.pop("main", None)
    sys.modules.pop("routes_extended", None)
    main = importlib.import_module("main")

    store = {c: {} for c in MEMORY_COLLECTIONS}
    state = {"missing": set(), "failing": set(), "sticky": set(), "sticky_writes": set(), "calls": [], "embed_down": False, "fail_scroll": None}

    def err(msg):
        return {"status": {"error": msg}, "time": 0.0}

    def ids_of(lst):
        for i in lst:
            if not (isinstance(i, int) or _UUID.match(str(i))):
                raise AssertionError(f"Qdrant would refuse point id {i!r}")
        return [canon(i) for i in lst]

    def chosen(body, pts):
        return [i for i, p in list(pts.items()) if _matches(i, p, body["filter"])] if "filter" in body else ids_of(body.get("points", []))

    async def fake_qdrant(method, path, body=None, *a, **k):
        state["calls"].append(f"{method} {path}")
        parts = path.split("?")[0].strip("/").split("/")
        assert parts[0] == "collections", path
        c = parts[1]
        if c in state["missing"]:
            return err(f"Not found: Collection `{c}` doesn't exist!")
        if c in state["failing"]:
            return err("Service internal error")
        pts = store.setdefault(c, {})
        rest = parts[2:]
        if method == "POST" and rest == ["points"]:
            return {"result": [{"id": i, "payload": dict(pts[i])} for i in ids_of(body["ids"]) if i in pts], "status": "ok"}
        if method == "POST" and rest == ["points", "scroll"]:
            if state["fail_scroll"] and state["fail_scroll"](c, body):
                return err("Service internal error")
            hits = sorted(((i, p) for i, p in pts.items() if _matches(i, p, body.get("filter"))), key=lambda h: h[0])
            if body.get("offset") is not None:  # inclusive, as Qdrant's
                hits = [h for h in hits if h[0] >= canon(body["offset"])]
            return {"result": {"points": [{"id": i, "payload": json.loads(json.dumps(p))} for i, p in hits[: body.get("limit", 10)]],
                               "next_page_offset": None}, "status": "ok"}
        if method == "POST" and rest == ["points", "delete"]:
            if c not in state["sticky"]:
                for i in chosen(body, pts):
                    pts.pop(i, None)
            return {"result": {"status": "completed"}, "status": "ok"}
        if method == "POST" and rest == ["points", "payload"]:
            if c in state.get("refused_writes", ()):
                return err("Service internal error")
            for i in chosen(body, pts) if c not in state["sticky_writes"] else ():
                if i in pts:  # null removes a field, as in Qdrant
                    pts[i] = {k: v for k, v in {**pts[i], **json.loads(json.dumps(body["payload"]))}.items() if v is not None}
            return {"result": {"status": "completed"}, "status": "ok"}
        if method == "PUT" and rest == ["points", "vectors"]:
            return {"result": {"status": "completed"}, "status": "ok"}
        if method == "PUT" and rest == ["points"]:
            if c in state.get("refused_writes", ()):
                return err("Service internal error")
            if c in state["sticky_writes"]:  # accepted, not applied
                return {"result": {"status": "completed"}, "status": "ok"}
            for p in body["points"]:
                pts[ids_of([p["id"]])[0]] = json.loads(json.dumps(p.get("payload") or {}))
            return {"result": {"status": "completed"}, "status": "ok"}
        raise AssertionError(f"unexpected Qdrant call {method} {path}")

    async def fake_embed(text):
        state.setdefault("embedded", []).append(text)
        return None if state["embed_down"] else [0.1, 0.2]

    monkeypatch.setattr(main, "qdrant_request", fake_qdrant)
    monkeypatch.setattr(main, "embed_text", fake_embed)
    audits = []
    real_audit = main._log_audit

    async def record_audit(*a, **k):
        audits.append(a)
        return await real_audit(*a, **k)

    monkeypatch.setattr(main, "_log_audit", record_audit)
    client = TestClient(main.app)
    cookie = URLSafeTimedSerializer(key).dumps(main.DASH_USER)
    store["claude_memories"][KEEP] = {"content": "keep", "pinned": True}
    store["memories_hot"][KEEP] = {"content": "keep", "pinned": True}

    def delete(mid):
        return client.delete(f"/api/memories/{mid}", cookies={"session": cookie})

    return {"store": store, "state": state, "delete": delete, "audits": audits, "main": main}


def _copies(store, mid):
    return sorted(
        f"{c}:{i}" for c, pts in store.items() for i, p in pts.items() if i == mid or p.get("original_id") == mid
    )


def _holding_secret(store):
    return sorted(f"{c}:{i}" for c in MEMORY_COLLECTIONS for i, p in store.get(c, {}).items() if SECRET in json.dumps(p))


def test_delete_erases_every_pinned_copy_and_original_id_copies(env):
    store = env["store"]
    for c in ["claude_memories", "memories_hot", "memories_warm", "memories_cold", "short_term_memory"]:
        store[c][X] = {"content": "pinned", "pinned": True}
    store["memories_cold"][C1] = {"content": "pinned", "pinned": True, "original_id": X}
    store["memories_hot"][C1] = {"content": "pinned", "pinned": True, "original_id": X}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _copies(store, X) == []
    body = r.json()
    assert body["deleted"] == X
    assert sorted(body["deleted_from"]) == sorted(
        ["claude_memories", "memories_hot", "memories_warm", "memories_cold", "short_term_memory"]
    )
    assert sorted(f"{d['collection']}:{d['id']}" for d in body["copies_deleted"]) == [
        f"memories_cold:{C1}", f"memories_hot:{C1}",
    ]
    assert KEEP in store["claude_memories"] and KEEP in store["memories_hot"]
    assert len(env["audits"]) == 7  # one audit entry per erased point


def test_delete_finds_a_memory_held_only_in_a_tier(env):
    env["store"]["memories_warm"][X] = {"content": "warm only", "pinned": True}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _copies(env["store"], X) == []


def test_delete_removes_a_memory_that_a_rollback_retired(env):
    marks = {"status": "retired", "retired_by_rollback": cid(7)}
    for c in ("claude_memories", "memories_hot", "memories_cold"):
        env["store"][c][X] = {"content": SECRET, **marks}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _copies(env["store"], X) == []
    assert _holding_secret(env["store"]) == []


def test_missing_collection_is_skipped_failing_one_is_reported(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": "x", "pinned": True}
    store["memories_warm"][X] = {"content": "x", "pinned": True}
    env["state"]["missing"].add("trajectories")
    env["state"]["failing"].add("memories_cold")
    r = env["delete"](X)
    assert X not in store["claude_memories"] and X not in store["memories_warm"]
    assert r.status_code == 500, r.text
    errs = r.json()["errors"]
    assert [e["collection"] for e in errs] == ["memories_cold"]


def test_unknown_id_is_404(env):
    r = env["delete"](X)
    assert r.status_code == 404, r.text


# ── F1a: the id's spelling does not decide what is erased ─────────────────────
@pytest.mark.parametrize("spell", [str.upper, lambda s: s.replace("-", "")], ids=["upper", "no-hyphens"])
def test_any_spelling_of_the_id_erases_the_copies(env, spell):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["memories_warm"][C1] = {"content": SECRET, "original_id": X}
    r = env["delete"](spell(X))
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []
    assert r.json()["deleted"] == X


def test_a_copy_whose_original_id_is_upper_case_is_erased(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["memories_hot"][C1] = {"content": SECRET, "original_id": X.upper()}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []


def test_an_integer_id_is_sent_as_a_number(env):
    store = env["store"]
    store["claude_memories"]["42"] = {"content": SECRET}
    store["memories_warm"][C1] = {"content": SECRET, "original_id": 42}
    r = env["delete"]("42")
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []


# ── F1b: copies linked by original_ids / source_memory_id ─────────────────────
def test_preload_and_lineage_copies_are_erased(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["working_memory"][C1] = {"content": SECRET, "source_memory_id": X}
    store["memories_hot"][cid(2)] = {"content": SECRET, "original_id": cid(9), "original_ids": [X, cid(9)]}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []


# ── F1c: summaries ─────────────────────────────────────────────────────────────
def test_a_summary_is_rewritten_without_the_erased_section(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["claude_memories"][Y] = {"content": "keep y"}
    store["claude_memories"][cid(50)] = {
        "content": f"[SUMMARIZED from 2 memories]\n\n[1] {SECRET}\n\n---\n\n[2] keep y",
        "is_summary": True, "summarized_from": [X, Y],
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []
    s = store["claude_memories"][cid(50)]
    assert s["content"] == "[SUMMARIZED from 1 memories]\n\n[1] keep y"
    assert s["summarized_from"] == [Y]
    assert r.json()["summaries_rewritten"] == [{"collection": "claude_memories", "id": cid(50)}]


def test_an_unsplittable_summary_is_deleted_and_reported(env):
    store = env["store"]
    store["claude_memories"][cid(51)] = {"content": f"compacted {SECRET}", "is_compacted": True, "source_ids": [X, Y]}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert cid(51) not in store["claude_memories"]
    assert r.json()["summaries_deleted"][0]["id"] == cid(51)


def test_a_summary_that_cannot_be_re_embedded_is_an_error(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["claude_memories"][cid(52)] = {
        "content": f"[SUMMARIZED from 2 memories]\n\n[1] {SECRET}\n\n---\n\n[2] keep y",
        "is_summary": True, "summarized_from": [X, Y],
    }
    env["state"]["embed_down"] = True
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert cid(52) in [e["id"] for e in r.json()["errors"]]


# ── erasure audit entries: sha256, no text ───────────────────────────────────
def test_delete_audit_entries_hold_a_digest_not_the_text(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET, "type": "fact"}
    store["memories_warm"][C1] = {"content": SECRET, "original_id": X}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert SECRET not in json.dumps(store["audit_log"])
    entries = [e for e in store["audit_log"].values() if e["action"] != "delete_started"]  # its note is in test_delete_note.py
    assert sorted(e["details"]["memory_id"] for e in entries) == sorted([X, C1])
    for e in entries:
        assert SECRET not in json.dumps(e)
        assert e["details"]["content_sha256"] == env["main"].audit_text.fingerprint(SECRET)
        assert "content_preview" not in e["details"]
        assert e["timestamp"] and e["details"]["collection"]


# ── F3: the erasure checks themselves ─────────────────────────────────────────
def test_more_copies_than_a_page_are_all_erased(env):
    # 1100 > 256 (one page) + 3 x 256 (the final re-scan passes): only the page re-visit reaches them all.
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    for n in range(1, 1101):
        store["memories_warm"][cid(n)] = {"content": SECRET, "original_id": X}
    r = env["delete"](X)
    assert r.status_code == 200, r.text[:300]
    assert _holding_secret(store) == []
    assert len(r.json()["copies_deleted"]) == 1100


def test_a_delete_that_does_not_stick_is_reported(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["memories_hot"][X] = {"content": SECRET}
    env["state"]["sticky"].add("memories_hot")
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert {"collection": "memories_hot", "id": X} in r.json()["still_present"]


@pytest.mark.parametrize("bad", ["..%2F..%2Fcollections", "%2E%2E", "1%20OR%201", "abc", "*", "-1"])
def test_a_malformed_id_reaches_no_qdrant_call(env, bad):
    r = env["delete"](bad)
    assert r.status_code == 404, r.text
    assert env["state"]["calls"] == []


def test_a_copy_that_lands_mid_erasure_is_caught_by_the_re_scan(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["episodes"][X] = {"content": SECRET}
    orig = env["state"]
    raced = {"done": False}
    real_pop = dict.pop

    class RacingDict(dict):
        def pop(self, k, *d):
            if not raced["done"] and k == X:
                raced["done"] = True
                store["claude_memories"][cid(77)] = {"content": SECRET, "original_id": X}
            return real_pop(self, k, *d)

    store["episodes"] = RacingDict(store["episodes"])
    r = env["delete"](X)
    assert raced["done"] and orig is env["state"]
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []


def test_copies_that_keep_arriving_past_the_last_re_scan_are_reported(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    made = {"n": 0}
    real_pop = dict.pop

    class StreamingDict(dict):
        def pop(self, k, *d):
            out = real_pop(self, k, *d)
            if made["n"] < 20:
                made["n"] += 1
                self[cid(600 + made["n"])] = {"content": SECRET, "original_id": X}
            return out

    store["claude_memories"] = StreamingDict(store["claude_memories"])
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert r.json()["still_present"]


def test_a_summary_in_two_tiers_and_a_summary_of_it_are_rewritten(env):
    store = env["store"]
    s1 = f"[SUMMARIZED from 2 memories]\n\n[1] {SECRET}\n\n---\n\n[2] keep y"
    store["claude_memories"][X] = {"content": SECRET}
    for c in ("claude_memories", "memories_hot"):
        store[c][cid(60)] = {"content": s1, "is_summary": True, "summarized_from": [X, Y]}
    store["claude_memories"][cid(61)] = {
        "content": f"[SUMMARIZED from 2 memories]\n\n[1] {s1}\n\n---\n\n[2] keep z",
        "is_summary": True, "summarized_from": [cid(60), "aaaaaaaa-2222-4ccc-8ddd-0000000000f2"],
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []
    assert store["memories_hot"][cid(60)]["summarized_from"] == [Y]
    assert store["claude_memories"][cid(61)]["content"] == (
        "[SUMMARIZED from 2 memories]\n\n[1] [SUMMARIZED from 1 memories]\n\n[1] keep y\n\n---\n\n[2] keep z"
    )


# ── Round 8 (1.1.10): one canonical id; erasure compares ids itself ──────────
MIXED = "Aaaaaaaa-2222-4CCC-8DDD-eEEEEEEEEEEE"


def _audit_holding_secret(store):
    return sorted(i for i, e in store.get("audit_log", {}).items() if "personal data" in json.dumps(e))


def test_normalize_id_takes_every_spelling_qdrant_accepts(env):
    main = env["main"]
    for s in (MIXED, X.replace("-", "").upper(), "{" + X.upper() + "}", "urn:uuid:" + X):
        assert main._normalize_id(s) == X, s
    for s in ("URN:UUID:" + X, "{" + X.replace("-", "") + "}", "aaaaaaaa-22224ccc-8ddd-eeeeeeeeeeee", X + "\n", "²"):
        assert main._normalize_id(s) != X, s
    assert main._normalize_id("042") == "42"


def test_rv7_d1_a_summary_naming_the_id_in_mixed_case_is_rewritten(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["claude_memories"][cid(10)] = {
        "content": f"[SUMMARIZED from 2 memories]\n\n[1] {SECRET}\n\n---\n\n[2] keep y",
        "is_summary": True, "summarized_from": [MIXED, Y],
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []
    assert store["claude_memories"][cid(10)]["summarized_from"] == [Y]
    assert r.json()["summaries_rewritten"] == [{"collection": "claude_memories", "id": cid(10)}]


def test_legacy_links_in_other_spellings_are_found(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["memories_hot"][cid(11)] = {"content": SECRET, "original_id": MIXED}
    store["working_memory"][cid(12)] = {"content": SECRET, "source_memory_id": "{" + X + "}"}
    store["claude_memories"][cid(13)] = {
        "content": f"[CLUSTER SUMMARY - 2 memories]\n\n1. {SECRET}\n\n2. keep y", "is_cluster_summary": True, "member_ids": [MIXED, Y],
    }
    store["claude_memories"][cid(14)] = {"content": f"compacted {SECRET}", "is_compacted": True, "source_ids": [X.replace("-", "").upper()]}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert _holding_secret(store) == []
    assert store["claude_memories"][cid(13)]["member_ids"] == [Y]


@pytest.mark.parametrize("spell", ["{" + X.upper() + "}", "urn:uuid:" + X, MIXED], ids=["braces", "urn", "mixed"])
def test_rv7_s_braces_and_urn_ids_resolve(env, spell):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["memories_warm"][C1] = {"content": SECRET, "original_id": X}
    r = env["delete"](spell)
    assert r.status_code == 200, r.text
    assert r.json()["deleted"] == X
    assert _holding_secret(store) == []


def test_od2_a_summary_audit_entry_holds_a_digest_not_the_text(env):
    store = env["store"]
    before = f"[SUMMARIZED from 2 memories]\n\n[1] {SECRET}\n\n---\n\n[2] keep y"
    store["claude_memories"][X] = {"content": SECRET}
    store["claude_memories"][cid(15)] = {"content": before, "is_summary": True, "summarized_from": [X, Y]}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    entry = next(e for e in store["audit_log"].values() if e["details"]["memory_id"] == cid(15))
    assert entry["action"] == "dashboard_delete"
    assert entry["details"]["content_sha256"] == env["main"].audit_text.fingerprint(before)
    assert "content_preview" not in entry["details"]
    assert _audit_holding_secret(store) == []


def test_od4_a_summary_with_nothing_left_is_deleted(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["claude_memories"][cid(16)] = {"content": f"[SUMMARIZED from 1 memories]\n\n[1] {SECRET}", "is_summary": True, "summarized_from": [X]}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert cid(16) not in store["claude_memories"]
    assert r.json()["summaries_deleted"][0]["id"] == cid(16)
    assert re.search("nothing left", r.json()["summaries_deleted"][0]["reason"])


def test_od5_a_summary_delete_that_does_not_stick_is_reported(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["memories_warm"][cid(17)] = {"content": f"[SUMMARIZED from 1 memories]\n\n[1] {SECRET}", "is_summary": True, "summarized_from": [X]}
    env["state"]["sticky"].add("memories_warm")
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert r.json()["still_present"] == [{"collection": "memories_warm", "id": cid(17)}]


def test_g2_earlier_audit_entries_about_the_memory_lose_their_text(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["audit_log"] = {
        cid(900): {"action": "dashboard_edit", "timestamp": "2026-01-02T00:00:00+00:00", "session_id": "dashboard",
                   "details": {"memory_id": MIXED, "collection": "claude_memories", "content_preview": SECRET,
                               "changes": {"content": {"from": SECRET, "to": SECRET + "!"}, "tags": {"from": None, "to": ["a"]}}}},
        cid(901): {"action": "store", "details": {"memory_id": X, "content_preview": SECRET[:20]}},
        cid(902): {"action": "store", "details": {"memory_id": KEEP, "content_preview": "keep"}},
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["audit_entries_stripped"] == 2
    assert _audit_holding_secret(store) == []
    e = store["audit_log"][cid(900)]
    assert e["action"] == "dashboard_edit" and e["timestamp"] == "2026-01-02T00:00:00+00:00" and e["text_erased_at"]
    assert e["details"]["content_preview_sha256"] == _keyed(SECRET)
    assert e["details"]["changes"] == {
        "content": {"from_sha256": _keyed(SECRET), "to_sha256": _keyed(SECRET + "!")},
        "tags": {"from_sha256": _keyed("null"), "to_sha256": _keyed('["a"]')},
    }
    assert store["audit_log"][cid(902)]["details"]["content_preview"] == "keep"


def test_g2_an_audit_entry_that_cannot_be_written_without_it_is_reported(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["audit_log"] = {cid(903): {"action": "store", "details": {"memory_id": X, "content_preview": SECRET}}}
    env["state"]["refused_writes"] = {"audit_log"}
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert cid(903) in [e["id"] for e in r.json()["errors"]]
    # From the refused write itself, not only from the read-back.
    assert not any("still holds" in e["error"] for e in r.json()["errors"]), r.text
    assert r.json()["audit_entries_stripped"] == 0


def test_audit_entries_store_the_canonical_id(env):
    import asyncio
    asyncio.run(env["main"]._log_audit("edit", MIXED, "claude_memories", {"content": "a"}, {"content": "b"}))
    assert [e["details"]["memory_id"] for e in env["store"]["audit_log"].values()] == [X]


def test_a_rewritten_summary_stores_the_ids_it_keeps_in_canonical_form(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["claude_memories"][cid(18)] = {
        "content": f"[SUMMARIZED from 2 memories]\n\n[1] {SECRET}\n\n---\n\n[2] keep y",
        "is_summary": True, "summarized_from": [X, Y.upper()],
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["claude_memories"][cid(18)]["summarized_from"] == [Y]


# ── Round 11 (1.1.13): heuristics are a memory collection ──────────────────

def test_r11_a_heuristic_derived_from_the_erased_principle_is_deleted(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET, "type": "principle"}
    store["heuristics"][cid(19)] = {"content": f"heuristic from {SECRET}", "type": "heuristic", "source_principle_ids": [X]}
    store["heuristics"][cid(20)] = {"content": "an unrelated heuristic", "type": "heuristic", "source_principle_ids": [KEEP]}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert cid(19) not in store["heuristics"]
    assert cid(20) in store["heuristics"]
    assert [d["id"] for d in r.json()["summaries_deleted"]] == [cid(19)]
    assert _holding_secret(store) == []


AUDIT_KEY = "k" * 32


def _keyed(s):
    """What a delete puts in the audit log and in the recall record in place of a text."""
    return "hmac-sha256:" + hmac.new(AUDIT_KEY.encode(), s.encode(), hashlib.sha256).hexdigest()


@pytest.fixture(autouse=True)
def _audit_key(monkeypatch):
    monkeypatch.setenv("BPM_AUDIT_KEY", AUDIT_KEY)


def _h(s):
    return hashlib.sha256(s.encode()).hexdigest()


# ── Round 12 (1.1.14): audit text is stripped wherever the entry holds it ────

def test_r12_b8_a_pruned_entry_naming_original_id_and_cold_id_is_stripped(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["audit_log"] = {cid(30): {"action": "MEMORY_PRUNED", "project": "p", "sensitivity": "internal", "details": {
        "original_id": X, "original_collection": "claude_memories", "cold_id": C1, "cold_collection": "memories_cold",
        "prune_explanation": f"stale: {SECRET}", "content_preview": SECRET[:80]}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["audit_entries_stripped"] == 1
    d = store["audit_log"][cid(30)]["details"]
    assert d == {"original_id": X, "original_collection": "claude_memories", "cold_id": C1, "cold_collection": "memories_cold",
                 "prune_explanation_sha256": _keyed(f"stale: {SECRET}"), "content_preview_sha256": _keyed(SECRET[:80])}


def test_r12_b12_a_stripped_entry_is_re_embedded_without_the_text(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["audit_log"] = {cid(31): {"action": "store", "project": "p", "sensitivity": "internal",
                                    "details": {"memory_id": X, "content_preview": SECRET}}}
    env["state"]["embedded"] = []
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert "store p internal" in env["state"]["embedded"]
    assert not any(SECRET in t for t in env["state"]["embedded"])


def test_r12_a_contradiction_cycle_entry_loses_only_the_erased_memorys_element(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    store["audit_log"] = {cid(32): {"action": "CONTRADICTION_CHECK_CYCLE", "project": "global", "sensitivity": "internal", "details": {
        "status": "completed", "total_contradictions": 2, "details": [
            {"existing_memory_id": X, "existing_content_preview": SECRET, "similarity": 0.9, "entity": "key", "explanation": "LLM"},
            {"existing_memory_id": KEEP, "existing_content_preview": "keep text", "similarity": 0.8},
        ]}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    mine, other = store["audit_log"][cid(32)]["details"]["details"]
    assert mine == {"existing_memory_id": X, "existing_content_preview_sha256": _keyed(SECRET), "similarity": 0.9,
                    "entity_sha256": _keyed("key"), "explanation_sha256": _keyed("LLM")}
    assert other == {"existing_memory_id": KEEP, "existing_content_preview": "keep text", "similarity": 0.8}
    assert _audit_holding_secret(store) == []


def test_r12_free_text_quoting_the_id_and_verify_notes_are_hashed(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET}
    line = f"tag_conflict: says {SECRET} [{X}]"
    store["audit_log"] = {
        cid(33): {"action": "CONFLICT_RESOLUTION_CYCLE", "details": {"status": "resolved", "details": [line, f"tag_duplicate: dup [{KEEP}]"]}},
        cid(34): {"action": "verify", "details": {"memory_id": X, "collection": "claude_memories", "notes": f"still true: {SECRET}"}},
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(33)]["details"]["details"] == [_keyed(line), f"tag_duplicate: dup [{KEEP}]"]
    assert store["audit_log"][cid(34)]["details"] == {"memory_id": X, "collection": "claude_memories", "notes_sha256": _keyed(f"still true: {SECRET}")}
    assert r.json()["audit_entries_stripped"] == 2


def test_r11_a_heuristic_held_under_the_erased_id_is_erased(env):
    store = env["store"]
    store["heuristics"][X] = {"content": SECRET, "type": "heuristic"}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["deleted_from"] == ["heuristics"]
    assert X not in store["heuristics"]


# ── Round 13 (1.1.15): audit text is stripped by content as well as by id ────
ERASED13 = "personal data phrase: the deploy key is not correct"
BODY13 = "integer memory body text"
NOTE13 = "personal data note written about it"


def test_r13_contradiction_check_preview_and_entity_are_stripped_by_content(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": ERASED13}
    batch = f"{ERASED13} | keep note: rotation is weekly"
    store["audit_log"] = {
        cid(40): {"action": "contradiction_check", "project": "global", "sensitivity": "internal",
                  "details": {"content_preview": batch[:80], "contradictions_found": 1, "has_contradiction": True}},
        cid(41): {"action": "CONTRADICTION_CHECK_CYCLE", "details": {"details": [
            {"existing_memory_id": KEEP, "existing_content_preview": "keep note: rotation is weekly",
             "entity": "personal data phrase: the deploy", "similarity": 0.9}]}},
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["audit_entries_stripped"] == 2
    assert store["audit_log"][cid(40)]["details"] == {"content_preview_sha256": _keyed(batch[:80]), "contradictions_found": 1, "has_contradiction": True}
    assert store["audit_log"][cid(41)]["details"]["details"] == [
        {"existing_memory_id": KEEP, "existing_content_preview": "keep note: rotation is weekly",
         "entity_sha256": _keyed("personal data phrase: the deploy"), "similarity": 0.9}]
    assert _audit_holding_secret(store) == []


def test_r13_d6_organize_top_level_cluster_summary_is_hashed_and_stays_hashed(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": ERASED13}
    summary = '[{"type":"text","text":"{\\n  \\"success\\": true,\\n  \\"cluster\\": {\\"members\\": [{\\"id\\": \\"' + X + '\\", \\"content\\": \\"' + ERASED13 + '\\"'
    store["audit_log"] = {cid(42): {"action": "MEMORY_ORGANIZE", "tool": "memory_organize", "cluster_summary": summary,
                                    "prune_summary": '{"success":true}', "timestamp": "t", "source": "n8n_scheduled"}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    e = store["audit_log"][cid(42)]
    assert {k: v for k, v in e.items() if k != "text_erased_at"} == {
        "action": "MEMORY_ORGANIZE", "tool": "memory_organize", "cluster_summary_sha256": _keyed(summary),
        "prune_summary": '{"success":true}', "timestamp": "t", "source": "n8n_scheduled"}


def test_r13_d4_store_entry_tags_are_hashed_and_a_tag_named_elsewhere_too(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": "a memory about builds", "tags": ["Proj-Zeta", "personal data tag"]}
    store["audit_log"] = {
        cid(43): {"action": "store", "details": {"memory_id": X, "tags": ["Proj-Zeta", "personal data tag"]}},
        cid(44): {"action": "tagger", "details": {"memory_id": X}, "extra": {"topic": "proj-zeta", "other": "kept text"}},
        cid(45): {"action": "tagger", "details": {"memory_id": KEEP}, "extra": {"topic": "proj-zeta"}},
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(43)]["details"] == {"memory_id": X, "tags_sha256": _keyed('["Proj-Zeta","personal data tag"]')}
    assert store["audit_log"][cid(44)]["extra"] == {"topic_sha256": _keyed("proj-zeta"), "other": "kept text"}
    assert store["audit_log"][cid(45)]["extra"] == {"topic": "proj-zeta"}


def test_r13_content_rules_prefix_fragment_joined_and_short_whole_words(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": ERASED13}
    store["claude_memories"][Y] = {"content": "Ok"}
    store["audit_log"] = {
        cid(46): {"action": "recall", "details": {"query": "what is the PERSONAL  data\tphrase: the deploy key"}},
        cid(47): {"action": "recall", "details": {"results": [{"preview": "…phrase: the deploy key is not"}]}},
        cid(48): {"action": "recall", "project": "ok", "details": {"a": "token count", "b": "is it ok?"}},
    }
    assert env["delete"](X).status_code == 200
    assert env["delete"](Y).status_code == 200
    assert store["audit_log"][cid(46)]["details"] == {"query_sha256": _keyed("what is the PERSONAL  data\tphrase: the deploy key")}
    assert store["audit_log"][cid(47)]["details"] == {"results": [{"preview_sha256": _keyed("…phrase: the deploy key is not")}]}
    assert store["audit_log"][cid(48)]["project"] == "ok"
    assert store["audit_log"][cid(48)]["details"] == {"a": "token count", "b_sha256": _keyed("is it ok?")}


def test_r13_the_detectors_first_5_words_entity_of_a_short_worded_memory_is_hashed(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": "I a b c d then more words follow here"}
    store["audit_log"] = {cid(55): {"action": "CONTRADICTION_CHECK_CYCLE", "details": {"details": [{"existing_memory_id": KEEP, "entity": "I a b c d"}]}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(55)]["details"]["details"] == [{"existing_memory_id": KEEP, "entity_sha256": _keyed("I a b c d")}]


def test_r13_the_delete_is_not_ok_while_an_audit_entry_still_holds_the_text(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": ERASED13}
    store["audit_log"] = {cid(49): {"action": "recall", "details": {"query": ERASED13}}}
    env["state"]["sticky_writes"].add("audit_log")
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert any(e["id"] == cid(49) and "still holds the erased text" in e["error"] for e in r.json()["errors"])


def test_r13_d3_an_integer_id_as_a_json_number_names_the_memory(env):
    store = env["store"]
    store["claude_memories"]["4242"] = {"content": BODY13}
    store["audit_log"] = {cid(50): {"action": "CONTRADICTION_CHECK_CYCLE", "details": {"details": [{"existing_memory_id": 4242, "explanation": NOTE13}]}}}
    r = env["delete"]("4242")
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(50)]["details"]["details"] == [{"existing_memory_id": 4242, "explanation_sha256": _keyed(NOTE13)}]


def test_r13_d5_an_entry_stripped_once_loses_a_second_memorys_text_later(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": BODY13}
    store["claude_memories"][Y] = {"content": "second memory body"}
    store["audit_log"] = {cid(51): {"action": "pair", "details": {"a": {"memory_id": X, "notes": NOTE13}, "b": {"memory_id": Y, "notes": "personal data second"}}}}
    assert env["delete"](X).status_code == 200
    assert store["audit_log"][cid(51)]["details"]["b"] == {"memory_id": Y, "notes": "personal data second"}
    assert store["audit_log"][cid(51)].get("text_erased_at")
    r = env["delete"](Y)
    assert r.status_code == 200, r.text
    assert r.json()["audit_entries_stripped"] == 1
    assert store["audit_log"][cid(51)]["details"]["b"] == {"memory_id": Y, "notes_sha256": _keyed("personal data second")}
    assert _audit_holding_secret(store) == []


def test_r13_d2_d7_plural_ids_key_and_upper_case_quoted_id(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": BODY13}
    line = f"personal data moved {{{X.upper()}}} to the archive"
    store["audit_log"] = {
        cid(52): {"action": "merge", "details": {"related_ids": [KEEP, X], "notes": NOTE13}},
        cid(53): {"action": "log", "details": {"lines": [line]}},
    }
    assert env["delete"](X).status_code == 200
    assert store["audit_log"][cid(52)]["details"] == {"related_ids": [KEEP, X], "notes_sha256": _keyed(NOTE13)}
    assert store["audit_log"][cid(53)]["details"] == {"lines": [_keyed(line)]}
    assert _audit_holding_secret(store) == []


def test_r13_an_audit_log_longer_than_one_page(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": BODY13}
    store["audit_log"] = {cid(1000 + i): {"action": "recall", "details": {"query": f"q{i}"}} for i in range(600)}
    store["audit_log"]["ffffffff-0000-4000-8000-000000000001"] = {"action": "verify", "details": {"memory_id": X, "notes": NOTE13}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["audit_entries_stripped"] == 1
    assert _audit_holding_secret(store) == []


def test_r13_a_surviving_memorys_conflict_reason_quoting_the_erased_text_is_hashed(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": ERASED13}
    reason = f'contradicts "{ERASED13}"'
    store["claude_memories"][Y] = {"content": "keep: the deploy key is correct", "conflict_status": "tag_conflict",
                                   "conflict_reason": reason, "conflict_related_id": X}
    store["claude_memories"][C1] = {"content": "keep: another", "conflict_reason": "same wording", "conflict_related_id": X}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["conflict_reasons_stripped"] == 1
    assert store["claude_memories"][Y] == {"content": "keep: the deploy key is correct", "conflict_status": "tag_conflict",
                                           "conflict_reason": f"sha256:{_h(reason)}", "conflict_related_id": X}
    assert store["claude_memories"][C1]["conflict_reason"] == "same wording"
    # Both rewrites wait until Qdrant has applied them.
    assert [c for c in env["state"]["calls"] if "claude_memories/points/payload" in c] == ["POST /collections/claude_memories/points/payload?wait=true"]


def test_r13_d8_the_audit_rewrite_waits_until_it_is_applied(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": ERASED13}
    store["audit_log"] = {cid(54): {"action": "recall", "details": {"query": ERASED13}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["audit_entries_stripped"] == 1
    # The one stripped entry is changed in place with wait=true, its vector too, and the note is written with it at the start, and changed in place when the text is on record and at the end (the delete's own new entries are plain writes).
    writes = [c for c in env["state"]["calls"] if c.startswith(("PUT /collections/audit_log/points", "POST /collections/audit_log/points/payload")) and c != "PUT /collections/audit_log/points"]
    assert sorted(writes) == [*["POST /collections/audit_log/points/payload?wait=true"] * 3, "PUT /collections/audit_log/points/vectors?wait=true", "PUT /collections/audit_log/points?wait=true"]


# ── Round 14 (1.1.16): honest errors, the window rule, every text field ──────
XT14 = "personal data note from the call: the vault passphrase is orange-kettle-41 until Friday"
BODY14 = "keep: rotation is weekly"


def _audit_scrolls(env):
    return sum(1 for c in env["state"]["calls"] if c == "POST /collections/audit_log/points/scroll")


def _setup14(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": XT14}
    store["audit_log"] = {cid(80): {"action": "recall", "details": {"query": "an unrelated question"}}}
    return store


@pytest.mark.parametrize("nth", [1, 2, 3], ids=["pre-edit-scan", "strip-pass", "read-back-D19"])
def test_r14_an_audit_scan_that_fails_makes_the_delete_incomplete(env, nth):
    _setup14(env)
    env["state"]["fail_scroll"] = lambda c, body: c == "audit_log" and _audit_scrolls(env) == nth
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert any(e["collection"] == "audit_log" and e["id"] == "*" for e in r.json()["errors"])


def test_r14_d14_a_conflict_reason_scan_that_fails_makes_the_delete_incomplete(env):
    _setup14(env)
    env["state"]["fail_scroll"] = lambda c, body: c == "claude_memories" and "conflict_reason" in json.dumps(body.get("filter"))
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert any(e["collection"] == "claude_memories" and e["id"] == "*" for e in r.json()["errors"])


def test_r14_d18_a_reason_on_another_pair_goes_when_it_quotes_the_memory_and_stays_when_it_does_not(env):
    store = _setup14(env)
    store["claude_memories"][Y] = {"content": "keep", "conflict_reason": "quotes the vault passphrase is orange-kettle-41",
                                   "conflict_related_id": C1}
    store["claude_memories"][C1] = {"content": "keep too", "conflict_reason": "both name a day", "conflict_related_id": Y}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["claude_memories"][Y]["conflict_reason"] == f"sha256:{_h('quotes the vault passphrase is orange-kettle-41')}"
    assert store["claude_memories"][C1]["conflict_reason"] == "both name a day"


def test_r14_rv10d_1a_a_middle_passage_in_a_list_string_and_a_conflict_reason_is_hashed(env):
    store = _setup14(env)
    reason = 'older note says "the vault passphrase is orange-kettle-41"'
    line = f"tag_conflict: {reason} [{KEEP}]"
    store["claude_memories"][KEEP].update({"conflict_status": "tag_conflict", "conflict_reason": reason, "conflict_related_id": X})
    store["audit_log"][cid(81)] = {"action": "CONFLICT_RESOLUTION_CYCLE", "project": "global", "sensitivity": "internal",
                                   "details": {"status": "resolved", "details": [line]}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["conflict_reasons_stripped"] == 1
    assert store["audit_log"][cid(81)]["details"]["details"] == [_keyed(line)]
    assert store["claude_memories"][KEEP]["conflict_reason"] == f"sha256:{_h(reason)}"
    assert store["claude_memories"][KEEP]["content"] == "keep"


def test_r14_d2_a_memory_that_is_not_first_in_its_batch_and_the_quote_stripped_entity(env):
    store = env["store"]
    xt = 'Dana\'s "prod" vault password is orange-kettle-41 and must not be shared'
    store["claude_memories"][X] = {"content": xt}
    batch = f"{BODY14} | {xt}"
    store["audit_log"] = {
        cid(82): {"action": "contradiction_check", "details": {"content_preview": batch[:80], "contradictions_found": 0}},
        cid(83): {"action": "CONTRADICTION_CHECK_CYCLE", "details": {"details": [{"existing_memory_id": KEEP, "entity": "Danas prod vault password"}]}},
    }
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(82)]["details"] == {"content_preview_sha256": _keyed(batch[:80]), "contradictions_found": 0}
    assert store["audit_log"][cid(83)]["details"]["details"] == [{"existing_memory_id": KEEP, "entity_sha256": _keyed("Danas prod vault password")}]


def test_r14_nfd_and_full_width_queries_and_a_1_mb_string(env):
    import time as _time
    import unicodedata as _ud
    store = env["store"]
    t = "personal data Café Zürich: the façade alarm code is 4471-crème"
    store["claude_memories"][X] = {"content": _ud.normalize("NFC", t)}
    big = "lorem ipsum dolor sit amet " * 40_000
    store["audit_log"] = {
        cid(84): {"action": "recall", "details": {"query": _ud.normalize("NFD", t)}},
        cid(85): {"action": "recall", "details": {"query": "ｔｈｅ ｆａçａｄｅ ａｌａｒｍ ｃｏｄｅ"}},
        cid(86): {"action": "log", "details": {"text": big + "the façade alarm"}},
        cid(87): {"action": "log", "details": {"text": big}},
        cid(88): {"action": "recall", "details": {"query": "alarm code"}},  # under 12 characters of it: kept
    }
    t0 = _time.monotonic()
    r = env["delete"](X)
    assert _time.monotonic() - t0 < 20
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(84)]["details"] == {"query_sha256": _keyed(_ud.normalize("NFD", t))}
    assert store["audit_log"][cid(85)]["details"] == {"query_sha256": _keyed("ｔｈｅ ｆａçａｄｅ ａｌａｒｍ ｃｏｄｅ")}
    assert "text_sha256" in store["audit_log"][cid(86)]["details"]
    assert store["audit_log"][cid(87)]["details"]["text"] == big
    assert store["audit_log"][cid(88)]["details"] == {"query": "alarm code"}


def test_r14_d12_every_text_field_of_an_episode_a_procedure_and_a_trajectory(env):
    store = env["store"]
    store["episodes"][X] = {"task": "personal data migrate the plum-harbor billing database"}
    store["procedures"][Y] = {"name": "rotate the orange-kettle vault passphrase", "notes": "ask the night-heron on-call first",
                              "steps": [{"step": 1, "action": "open the cobalt-ledger admin console"}]}
    store["trajectories"][C1] = {"task_description": "migrate the amber-quarry billing database", "key_decisions": ["kept the violet-anchor replica"],
                                 "execution_trace": [{"step": 1, "action": "dump", "output_summary": "wrote the saffron-dune backup"}],
                                 "outcome": {"success": True, "metrics": {"note": "finished at the teal-lantern window"}}}
    queries = ["migrate the plum-harbor billing", "rotate the orange-kettle vault", "the cobalt-ledger admin", "ask the night-heron",
               "the amber-quarry billing", "the saffron-dune backup", "the violet-anchor replica", "the teal-lantern window"]
    store["audit_log"] = {cid(90 + i): {"action": "recall", "details": {"query": qq}} for i, qq in enumerate(queries)}
    # Each delete is checked on its own: its own texts go, the others' stay until their delete
    # (the window rule would otherwise let a later delete strip an earlier one's query).
    needles = {X: ("plum-harbor",), Y: ("orange-kettle", "cobalt-ledger", "night-heron"),
               C1: ("amber-quarry", "saffron-dune", "violet-anchor", "teal-lantern")}
    pending = [n for ns in needles.values() for n in ns]
    for mid in (X, Y, C1):
        assert env["delete"](mid).status_code == 200
        for n in needles[mid]:
            pending.remove(n)
        dump = json.dumps(store["audit_log"])
        assert [n for n in needles[mid] if n in dump] == [], mid
        assert [n for n in pending if n not in dump] == [], mid


def test_r14_rd8_dw1_whitespace_collapsed_and_quote_marks_removed_on_the_erased_side(env):
    store = env["store"]
    spaced = "Vault  token  is  under  the  blue\n\ndesk  lamp"
    quoted = "'Wire' 'pin' “sits” \"beneath\" ‘our’ 'rug' 'by' 'the' 'sofa'"
    store["claude_memories"][X] = {"content": spaced}
    store["claude_memories"][Y] = {"content": quoted}
    q1, q2 = "vault token is under the blue desk lamp", "note:  token\tis  under   the   blue  desk"
    q3 = "model says: wire pin sits beneath our rug by the sofa"
    store["audit_log"] = {cid(100): {"action": "recall", "details": {"query": q1}},
                          cid(101): {"action": "log", "details": {"text": q2}},
                          cid(102): {"action": "log", "details": {"note": q3}}}
    assert env["delete"](X).status_code == 200
    assert env["delete"](Y).status_code == 200
    assert store["audit_log"][cid(100)]["details"] == {"query_sha256": _keyed(q1)}
    assert store["audit_log"][cid(101)]["details"] == {"text_sha256": _keyed(q2)}
    assert store["audit_log"][cid(102)]["details"] == {"note_sha256": _keyed(q3)}


def test_r14_dw5_a_point_holding_several_main_text_fields_has_each_one_read(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": "a memory about builds", "name": "personal data the saffron-quarry escrow code",
                                   "task_description": "personal data unlock the teal-orchard cabinet"}
    store["audit_log"] = {cid(103): {"action": "recall", "details": {"query": "what is the saffron-quarry escrow code"}},
                          cid(104): {"action": "recall", "details": {"query": "how to unlock the teal-orchard cabinet"}}}
    assert env["delete"](X).status_code == 200
    assert not any(n in json.dumps(store["audit_log"]) for n in ("saffron-quarry", "teal-orchard"))


def test_r14_dt17_a_copys_tags_count_for_the_root_id_an_entry_names(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": "a memory about builds"}
    store["memories_warm"][C1] = {"content": "a memory about builds", "original_id": X, "tags": ["Proj-Kappa"]}
    store["audit_log"] = {cid(105): {"action": "tagger", "details": {"memory_id": X}, "extra": {"topic": "proj-kappa", "other": "kept text"}}}
    assert env["delete"](X).status_code == 200
    assert C1 not in store["memories_warm"]
    assert store["audit_log"][cid(105)]["extra"] == {"topic_sha256": _keyed("proj-kappa"), "other": "kept text"}


def test_r14_rv10d_2_a_dashboard_edit_then_the_contradiction_check_then_delete(env):
    import asyncio
    store = env["store"]
    old = "personal data customer IBAN DE89 3704 0044 0532 0130 00 for the refund"
    new = "customer refund details removed"
    store["claude_memories"][X] = {"content": old}
    batch = "refunds go through finance | " + old
    store["audit_log"] = {cid(100): {"action": "contradiction_check", "details": {"content_preview": batch[:80], "contradictions_found": 0}},
                          cid(101): {"action": "recall", "details": {"query": "customer IBAN DE89 3704 0044 0532 0130 00"}}}
    old_payload = dict(store["claude_memories"][X])
    store["claude_memories"][X].update({"content": new})
    # As an earlier version logged the edit, with the wording. A new entry has a fingerprint (test_audit_without_text.py).
    store["audit_log"][cid(102)] = {"action": "dashboard_edit", "timestamp": "2026-01-01T00:00:00Z", "session_id": "dashboard", "details": {
        "memory_id": X, "collection": "claude_memories", "content_preview": old[:200], "changes": {"content": {"from": old_payload["content"], "to": new}}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert [i for i, e in store["audit_log"].items() if "DE89 3704" in json.dumps(e) or "0532 0130" in json.dumps(e)] == []


class _FakeConn:
    def __init__(self, rows, fail=False):
        self.rows, self.fail = rows, fail

    async def fetch(self, sql, after, *_):
        if self.fail:
            raise RuntimeError("connection reset")
        if "audit.recall_trace" not in sql:  # the cold tier (test_delete_cold_rows.py)
            return []
        keys = sorted(k for k in self.rows if after is None or k > after)[:500]
        return [{"trace_id": k, "query": self.rows[k]} for k in keys]

    async def execute(self, sql, trace_id, query):
        self.rows[trace_id] = query


class _FakePool:
    def __init__(self, conn):
        self.conn = conn

    def acquire(self):
        pool = self

        class _Ctx:
            async def __aenter__(self):
                return pool.conn

            async def __aexit__(self, *a):
                return False
        return _Ctx()


def test_r14_recall_trace_queries_are_hashed_and_an_unreachable_sink_is_an_error(env, monkeypatch):
    main = env["main"]
    _setup14(env)
    rows = {cid(2000 + i): f"unrelated {i}" for i in range(700)}
    rows[cid(1999)] = "is the vault passphrase is orange-kettle-41 valid?"
    rows[cid(2800)] = "again: the vault passphrase is orange-kettle-41"  # sorts after row 500: page 2 (DE6)
    monkeypatch.setattr(main, "_mempg_params", {"host": "postgres"})

    async def pool_up():
        return _FakePool(_FakeConn(rows))
    monkeypatch.setattr(main, "ensure_mempg_pool", pool_up)
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["recall_traces_stripped"] == 2
    assert rows[cid(1999)] == _keyed('is the vault passphrase is orange-kettle-41 valid?')
    assert rows[cid(2800)] == _keyed('again: the vault passphrase is orange-kettle-41')
    assert rows[cid(2000)] == "unrelated 0"

    _setup14(env)

    async def pool_down():
        return None
    monkeypatch.setattr(main, "ensure_mempg_pool", pool_down)
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert any(e["collection"] == "audit.recall_trace" for e in r.json()["errors"])

    _setup14(env)

    async def pool_failing():
        return _FakePool(_FakeConn(rows, fail=True))
    monkeypatch.setattr(main, "ensure_mempg_pool", pool_failing)
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    # Final-review round 2: the driver's message is not passed on, only its class.
    assert any(e["collection"] == "audit.recall_trace" and e["error"] == "audit.recall_trace: postgres strip failed (RuntimeError)" for e in r.json()["errors"])


# Round 15 (1.1.17): the erased texts are every string in the memory except the listed
# metadata keys (main.py _is_erased_text_meta_key), the window boundary, and a recall
# trace that quotes the erased id.

def _quote_each(store, needles, base):
    for i, n in enumerate(needles):
        store["audit_log"][cid(base + i)] = {"action": "recall", "details": {"query": f"what about {n}?"}}


@pytest.mark.parametrize("coll,payload,needles", [
    ("procedures", {"name": "drain the cluster", "task_type": "saffron-weasel-maintenance-window",
                    "domain": "puffin-harbour-platform-ops", "steps": [{"step": 1, "action": "cordon"}]},
     ["saffron-weasel-maintenance", "puffin-harbour-platform"]),
    ("trajectories", {"task_description": "a plain trajectory", "task_type": "walrus-point-ledger-migration",
                      "execution_trace": [], "key_decisions": [], "outcome": {"success": True}}, ["walrus-point-ledger"]),
    ("learnings", {"content": "plain learning body", "domain": "puffin-cove-billing-domain",
                   "agent": "agent-of-the-kestrel-ridge", "error_type": "timeout-at-the-gannet-proxy"},
     ["puffin-cove-billing", "agent-of-the-kestrel", "timeout-at-the-gannet"]),
    ("episodes", {"task": "a plain episode", "files_modified": ["/srv/customers/okapi-meadow-contracts.csv"],
                  "tools_used": ["marmot-valley-exporter"], "agents_invoked": ["heron-lake-reconciler"]},
     ["okapi-meadow-contracts", "marmot-valley-export", "heron-lake-reconcil"]),
    ("claude_memories", {"content": "the depot health check is green", "type": "fact",
                         "verification_test": "curl -s https://depot.example/health?key=heron-77-plover"}, ["heron-77-plover"]),
    ("claude_memories", {"content": "a memory about builds", "favourite_snack": "salted-heron crackers",
                         "extra": {"nested": [{"remark": "the lantern-moth cupboard"}]}}, ["salted-heron crack", "the lantern-moth cup"]),
], ids=["procedure", "trajectory", "learning", "episode", "verification_test", "unknown-field"])
def test_r15_every_string_a_writer_stores_is_an_erased_text(env, coll, payload, needles):
    store = env["store"]
    store[coll][X] = payload
    store["audit_log"] = {}
    _quote_each(store, needles, 10)
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    left = [n for n in needles if n in json.dumps(store["audit_log"])]
    assert left == []


def test_r15_the_metadata_keys_add_no_text(env):
    store = env["store"]
    store["claude_memories"][X] = {
        "content": "personal data the vault passphrase is orange-kettle-41", "type": "long_term_fact", "domain": "ops",
        "project": "EXAMPLE-shared-project-name", "collection": "claude_memories", "source_collection": "memories_warm_tier",
        "memory_type": "semantic_memory", "tier": "long_term_tier", "sensitivity": "internal_only",
        "provenance_status": "user_confirmed", "temporal_class": "permanent_class", "sector": "procedural_sector",
        "status": "archived_status", "conflict_status": "tag_conflict", "polarity": "constraint_rule",
        "polarity_source": "backfill_ollama", "gov_approval_status": "pending_review", "created_at": "2026-11-06T10:00:00.000Z",
        "last_verified_date": "2026-11-06-verified", "timestamp": "2026-11-05T09:00:00.000Z", "time": "08:15:30.250 UTC+2",
        "content_sha256": "0123456789abcdef0123456789abcdef", "related_memory_id": C1, "summarized_from": [C1],
    }
    kept = ["store in EXAMPLE-shared-project-name", "copied from claude_memories", "tier memories_warm_tier",
            "the semantic_memory class", "tier long_term_tier", "is internal_only", "status user_confirmed",
            "permanent_class decay", "procedural_sector row", "archived_status row", f"tag_conflict: duplicate wording [{C1}]",
            "a constraint_rule here", "the backfill_ollama run", "ran at 2026-11-06T10:00:00.000Z", "2026-11-06-verified ok",
            "at 2026-11-05T09:00:00.000Z", "digest 0123456789abcdef0123456789abcdef", f"linked {C1}", "a long_term_fact entry", "logged 08:15:30.250 UTC+2",
            "is this a fact about ops", "queued as pending_review"]
    store["audit_log"] = {cid(100 + i): {"action": "log", "details": {"note": s, "memory_id": C1}} for i, s in enumerate(kept)}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    for i, s in enumerate(kept):
        assert store["audit_log"][cid(100 + i)]["details"] == {"note": s, "memory_id": C1}, s


@pytest.mark.parametrize("coll,payload,query", [
    ("procedures", {"name": "drain-db", "steps": [{"step": 1, "action": "cordon the node"}]}, "how do I drain-db today"),
    ("episodes", {"task": "fix-vpn", "status": "completed"}, "did fix-vpn work"),
    ("trajectories", {"task_description": "ship-it", "outcome": {"success": True}}, "when did we ship-it"),
], ids=["procedure-name", "episode-task", "trajectory-task-description"])
def test_r15_a_short_main_text_without_a_content_keeps_the_whole_word_rule(env, coll, payload, query):
    store = env["store"]
    store[coll][X] = payload
    store["audit_log"] = {cid(150): {"action": "recall", "details": {"query": query}},
                          cid(152): {"action": "recall", "details": {"query": "drain-dbx and fix-vpnx are other words"}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(150)]["details"] == {"query_sha256": _keyed(query)}
    assert store["audit_log"][cid(152)]["details"] == {"query": "drain-dbx and fix-vpnx are other words"}


def test_r15_m16_the_quote_stripped_entity_of_a_short_content_is_hashed(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": '"Al" is ok'}
    store["audit_log"] = {cid(160): {"action": "CONTRADICTION_CHECK_CYCLE", "details": {"details": [{"entity": "Al is ok"}]}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(160)]["details"] == {"details": [{"entity_sha256": _keyed("Al is ok")}]}


def test_r15_m14_m15_an_audit_string_ending_in_the_last_12_characters_is_hashed(env):
    store = env["store"]
    store["claude_memories"][X] = {"content": '"Al" is at 12 Elm Rd, the spare key sits under the third flowerpot'}
    store["audit_log"] = {cid(140): {"action": "recall", "details": {"query": "found: rd flowerpot"}},
                          cid(141): {"action": "recall", "details": {"query": "rd flowerpot"}}}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert store["audit_log"][cid(140)]["details"] == {"query_sha256": _keyed("found: rd flowerpot")}
    assert store["audit_log"][cid(141)]["details"] == {"query_sha256": _keyed("rd flowerpot")}


def test_r15_m17_a_recall_trace_query_quoting_the_erased_id_is_hashed(env, monkeypatch):
    main = env["main"]
    store = env["store"]
    store["claude_memories"][X] = {"content": "a memory about builds"}
    store["audit_log"] = {}
    q1, q2 = f"why was {X.upper()} recalled", "an unrelated question"
    rows = {cid(3000): q1, cid(3001): q2}
    monkeypatch.setattr(main, "_mempg_params", {"host": "postgres"})

    async def pool_up():
        return _FakePool(_FakeConn(rows))
    monkeypatch.setattr(main, "ensure_mempg_pool", pool_up)
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert r.json()["recall_traces_stripped"] == 1
    assert rows[cid(3000)] == _keyed(q1)
    assert rows[cid(3001)] == q2


@pytest.mark.parametrize("marks", [{}, {"quarantine_status": "quarantined"}])
def test_copies_that_read_differently_can_be_deleted(env, marks):
    store = env["store"]
    store["claude_memories"][X] = {"content": SECRET, **marks}
    store["memories_warm"][X] = {"content": "another text under the same id", **marks}
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert X not in store["claude_memories"] and X not in store["memories_warm"]
