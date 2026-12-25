"""Delete in the dashboard covers the memory's rows in the Postgres cold tier (memory.memories_cold), as the server does
(packages/mcp-server/tests/delete-cold-row.test.ts). While Postgres does not answer, the delete is not a success."""
import asyncio
import json
import time
from pathlib import Path

import pytest
from test_delete_erasure import C1, KEEP, SECRET, X, Y, _FakePool, env  # noqa: F401 - env is the fixture

SERVER = Path(__file__).resolve().parents[2] / "mcp-server"


class _ColdConn:
    """The statements of main.py _cold_rows on rows {id: [content, payload]}."""

    def __init__(self, rows, error=None):
        self.rows, self.error, self.asked = rows, error, 0

    def _start(self):
        self.asked += 1
        if self.error:
            raise self.error

    async def fetch(self, sql, *p):
        if "audit.recall_trace" in sql:
            return []
        self._start()
        if "= ANY(" in sql:
            ids = [i for i in p[0] if i in self.rows]
        else:
            assert "?| $1" in sql and "ORDER BY qdrant_id LIMIT $3" in sql, sql
            ids = sorted(i for i, (_, x) in self.rows.items() if i >= p[1] and any(f in x for f in p[0]))[: p[2]]
        return [{"id": i, "content": self.rows[i][0], "payload": json.dumps(self.rows[i][1])} for i in ids]

    async def execute(self, sql, *p):
        self._start()
        row = self.rows.get(p[0])
        same = "AND coalesce(content, payload->>'content') IS NOT DISTINCT FROM $2::text" in sql
        if row is None or same and (row[0] if row[0] is not None else row[1].get("content")) != p[1]:
            return
        if sql.startswith("DELETE FROM memory.memories_cold"):
            del self.rows[p[0]]
        else:
            assert sql.startswith("UPDATE memory.memories_cold"), sql
            kept = {k: v for k, v in row[1].items() if k not in p[3]}
            self.rows[p[0]] = [p[2] if p[2] is not None else row[0], {**kept, **json.loads(p[4])}]


def _row(content=SECRET, **more):
    return [content, {"content": content, **more}]


@pytest.fixture
def cold(env, monkeypatch):  # noqa: F811
    conn = _ColdConn({})
    monkeypatch.setattr(env["main"], "_mempg_params", {"host": "postgres"})

    async def pool():
        return None if conn.error == "down" else _FakePool(conn)
    monkeypatch.setattr(env["main"], "ensure_mempg_pool", pool)
    return conn


def test_the_row_goes_with_the_memory(env, cold):  # noqa: F811
    env["store"]["claude_memories"][X] = {"content": SECRET}
    cold.rows.update({X: _row(), C1: _row(original_id=X), KEEP: _row("keep")})
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert list(cold.rows) == [KEEP]
    assert "memory.memories_cold" in r.json()["deleted_from"]
    assert r.json()["copies_deleted"] == [{"collection": "memory.memories_cold", "id": C1}]


def test_the_row_goes_before_the_points(env, cold, monkeypatch):  # noqa: F811
    """So that nothing is left to copy from when the points are gone."""
    points = env["store"]["claude_memories"]
    points[X] = {"content": SECRET}
    cold.rows[X] = _row()
    there, execute = [], cold.execute

    async def watched(sql, *p):
        there.append(X in points)
        await execute(sql, *p)
    monkeypatch.setattr(cold, "execute", watched)
    assert env["delete"](X).status_code == 200
    assert there[0] is True
    assert cold.rows == {} and X not in points


def test_a_row_is_deleted_only_while_it_has_the_text_that_was_read(env, cold):  # noqa: F811
    def delete(text):
        must = [{"has_id": [X]}, {"key": "content", "match": {"value": text}}]
        asyncio.run(env["main"]._cold_rows(cold, "/delete", {"filter": {"must": must}}))
    cold.rows[X] = _row("saved meanwhile")
    delete("the text that was read")
    assert X in cold.rows
    delete("saved meanwhile")
    assert cold.rows == {}


def test_a_memory_that_is_only_there_is_found(env, cold):  # noqa: F811
    cold.rows[X] = _row()
    assert env["delete"](X).status_code == 200
    assert cold.rows == {}


def test_a_summary_there_loses_the_section(env, cold):  # noqa: F811
    env["store"]["claude_memories"].update({X: {"content": SECRET}, Y: {"content": "the other part"}})
    cold.rows[C1] = _row(f"[SUMMARIZED from 2 memories]\n\n[1] {SECRET}\n\n---\n\n[2] the other part", is_summary=True, summarized_from=[X, Y])
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    content, payload = cold.rows[C1]
    assert SECRET not in json.dumps(cold.rows) and "the other part" in content
    assert payload["content"] == content and payload["summarized_from"] == [Y]


@pytest.mark.parametrize("how", ["down", RuntimeError("connection reset")])
def test_no_success_while_postgres_does_not_answer_and_a_repeat_finishes(env, cold, how):  # noqa: F811
    env["store"]["claude_memories"][X] = {"content": SECRET}
    cold.rows[X] = _row()
    cold.error = how
    r = env["delete"](X)
    assert r.status_code == 500, r.text
    assert r.json()["status"] == "incomplete"
    assert any(e["error"].startswith("memory.memories_cold: ") for e in r.json()["errors"])
    assert "connection reset" not in r.text
    assert cold.asked <= 1  # each try may take as long as a timeout
    cold.error = None
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert cold.rows == {}


@pytest.mark.parametrize("where", ["the connection", "the query"])
def test_a_postgres_that_hangs_counts_as_one_that_does_not_answer(env, cold, monkeypatch, where):  # noqa: F811
    """It may accept a connection and then say nothing: the answer comes after a few seconds and is true."""
    main = env["main"]
    monkeypatch.setattr(main, "_COLD_ANSWER_S", 0.05, raising=False)
    env["store"]["claude_memories"][X] = {"content": SECRET}
    cold.rows[X] = _row()
    asked = []

    async def hang(*_a):
        asked.append(where)
        try:
            await asyncio.sleep(3)
        except asyncio.CancelledError:
            await asyncio.sleep(3)  # as asyncpg, which waits for the server also when it is cancelled
        raise RuntimeError("too late")
    if where == "the query":
        monkeypatch.setattr(cold, "fetch", hang)
    else:
        monkeypatch.setattr(main, "ensure_mempg_pool", hang)

    async def timed():
        start = time.monotonic()
        r = await main.api_delete_memory(X)
        return r, time.monotonic() - start
    loop = asyncio.new_event_loop()
    try:
        r, took = loop.run_until_complete(timed())
    finally:
        loop.close()
    body = json.loads(r.body)
    assert took < 1 and r.status_code == 500 and asked == [where]
    assert body["status"] == "incomplete" and "removed" not in body, body
    assert body["error"] == main._COLD_UNFINISHED
    assert f'COLD_UNFINISHED = "{main._COLD_UNFINISHED}"' in (SERVER / "src/erasure.ts").read_text()
    assert X not in env["store"]["claude_memories"] and list(cold.rows) == [X]


def test_a_table_that_does_not_exist_has_no_rows(env, cold):  # noqa: F811
    env["store"]["claude_memories"][X] = {"content": SECRET}
    cold.error = type("UndefinedTableError", (Exception,), {"sqlstate": "42P01"})("no table")
    assert env["delete"](X).status_code == 200


def test_without_a_memory_postgres_it_is_not_asked(env):  # noqa: F811
    env["store"]["claude_memories"][X] = {"content": SECRET}
    assert env["delete"](X).status_code == 200


def test_an_older_wording_in_the_row_is_searched_for_too(env, cold):  # noqa: F811
    old = "the tangerine wording from before it was moved"
    env["store"]["claude_memories"][X] = {"content": SECRET}
    env["store"]["audit_log"] = {KEEP: {"action": "recall", "details": {"query": old}}}
    cold.rows[X] = [None, {"content": old}]
    r = env["delete"](X)
    assert r.status_code == 200, r.text
    assert cold.rows == {} and "tangerine" not in json.dumps(env["store"])


def test_a_row_that_keeps_changing_is_reported(env, cold, monkeypatch):  # noqa: F811
    env["store"]["claude_memories"][X] = {"content": SECRET}
    cold.rows[X] = _row()
    texts, execute = iter(range(10_000)), cold.execute

    async def changed(sql, *p):
        cold.rows[X] = _row(f"text {next(texts)}")
        await execute(sql, *p)
    monkeypatch.setattr(cold, "execute", changed)
    r = env["delete"](X)
    assert r.status_code == 500 and r.json()["status"] == "incomplete", r.text
    assert "memory.memories_cold" in r.text


def test_a_delete_that_removed_nothing_leaves_the_row(env, cold):  # noqa: F811
    env["store"]["claude_memories"][X] = {"content": SECRET}
    cold.rows[X] = _row()
    env["state"]["failing"].add("open_deletes")
    r = env["delete"](X)
    assert r.status_code == 500 and r.json().get("not_started") is True, r.text
    assert X in cold.rows and X in env["store"]["claude_memories"]
