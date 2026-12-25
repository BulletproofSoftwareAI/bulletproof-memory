"""A delete on the dashboard also removes the memory's rows in the Postgres cold tier (memory.memories_cold), which
hold the full text: main.py _erase_cold_rows, as erasure.ts does with the table on the server."""
import json

import pytest

from test_edit_and_copies import HOT, LT, OLD, X, cid, env  # noqa: F401

COPY, OTHER = cid(70), cid(71)


class NoTable(Exception):
    sqlstate = "42P01"


class ColdConn:
    """The one table, and an empty audit.recall_trace."""

    def __init__(self, rows, fail=None, on_delete=lambda: None):
        self.rows, self.fail, self.on_delete = rows, fail, on_delete

    async def fetchval(self, sql):
        return 1

    async def fetch(self, sql, *args):
        if "memories_cold" not in sql:
            return []
        if self.fail:
            raise self.fail
        ids, fields = args
        return [{"id": i, "content": r["content"], "payload": json.dumps(r["payload"])} for i, r in sorted(self.rows.items())
                if i in ids or any(f in r["payload"] for f in fields)]

    async def execute(self, sql, *args):
        assert sql.startswith("DELETE FROM memory.memories_cold")
        self.on_delete()
        i, text = args
        row = self.rows.get(i)
        if row is None or (row["content"] if row["content"] is not None else row["payload"].get("content")) != text:
            return "DELETE 0"
        del self.rows[i]
        return "DELETE 1"


@pytest.fixture
def cold(env, monkeypatch):  # noqa: F811
    main, rows = env["main"], {}

    def use(conn):
        class Pool:
            def acquire(self):
                return self

            async def __aenter__(self):
                return conn

            async def __aexit__(self, *exc):
                return False

        async def pool():
            return Pool() if conn else None
        monkeypatch.setattr(main, "_mempg_params", {"host": "postgres"})
        monkeypatch.setattr(main, "ensure_mempg_pool", pool)
    use(ColdConn(rows))
    return {**env, "rows": rows, "use": use}


def _row(content, **payload):
    return {"content": content, "payload": payload}


def test_the_rows_of_the_memory_and_of_its_copies_go(cold):
    cold["rows"].update({
        X: _row(OLD, project="blue"), COPY: _row(OLD, original_id=X.upper()), OTHER: _row("another memory", original_id=cid(72)),
    })
    r = cold["delete"]()
    assert r.status_code == 200, r.text
    assert list(cold["rows"]) == [OTHER]
    assert {"collection": "memory.memories_cold", "id": COPY} in r.json()["copies_deleted"]
    assert "memory.memories_cold" in r.json()["deleted_from"]
    logged = [p for p in cold["store"]["audit_log"].values() if p.get("action") == "dashboard_delete" or p.get("action") == "delete"]
    assert OLD not in json.dumps(logged)


def test_an_older_wording_in_the_row_is_searched_for_too(cold):
    cold["rows"][X] = {"content": None, "payload": {"content": "the tangerine wording from before it was moved"}}
    cold["store"]["audit_log"][cid(73)] = {"action": "recall", "details": {"query": "the tangerine wording from before it was moved"}}
    assert cold["delete"]().status_code == 200
    assert cold["rows"] == {} and "tangerine" not in json.dumps(cold["store"])


def test_without_the_table_nothing_is_there(cold):
    cold["use"](ColdConn({}, fail=NoTable()))
    r = cold["delete"]()
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("conn", [None, ColdConn({}, fail=RuntimeError("connection reset by 10.0.0.9"))])
def test_any_other_error_is_an_incomplete_delete_and_a_repeat_finishes_it(cold, conn):
    cold["rows"][X] = _row(OLD)
    cold["use"](conn)
    r = cold["delete"]()
    assert r.status_code == 500, r.text
    assert r.json()["status"] == "incomplete" and "cold tier" in r.json()["error"]
    assert "memory.memories_cold" in [e["collection"] for e in r.json()["errors"]]
    assert "10.0.0.9" not in r.text and OLD not in r.text
    cold["use"](ColdConn(cold["rows"]))
    again = cold["delete"]()
    assert again.status_code == 200, again.text
    assert cold["rows"] == {}
    assert X not in cold["store"][LT] and X not in cold["store"][HOT]


def test_a_row_that_changes_meanwhile_goes_as_it_is_then(cold):
    texts = iter(["a newer text"])

    def change():
        text = next(texts, None)
        if text:
            cold["rows"][X] = _row(text)
    cold["rows"][X] = _row(OLD)
    cold["use"](ColdConn(cold["rows"], on_delete=change))
    assert cold["delete"]().status_code == 200
    assert cold["rows"] == {}


def test_a_row_that_keeps_changing_is_reported(cold):
    n = iter(range(10_000))
    cold["rows"][X] = _row(OLD)
    cold["use"](ColdConn(cold["rows"], on_delete=lambda: cold["rows"].update({X: _row(f"text {next(n)}")})))
    r = cold["delete"]()
    assert r.status_code == 500 and "cold tier" in r.json()["error"]


def test_a_delete_that_removed_nothing_leaves_the_row(cold, monkeypatch):
    cold["rows"][X] = _row(OLD)
    cold["state"]["refuse"] = lambda m, c, rest: c == "open_deletes"
    r = cold["delete"]()
    assert r.status_code == 500 and r.json().get("not_started") is True, r.text
    assert X in cold["rows"]
