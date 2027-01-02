"""Signing in as a person (app/people.py, docs/TEAM-MEMORY.md).

Each person signs in with their own key and sees and changes what the memory server lets them. The
server here is a fake: it knows keys, shows a person their own records and the shared ones, and
writes down every request, so the tests see who asked for what. Nothing is dialled.
"""
import asyncio
import importlib
import json
import pathlib
import re
import shutil
import subprocess
import sys
import threading
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from request_schema import SCHEMAS, accepted
from test_team_memory import READS, SECRET, SHARED, UNOWNED, FakePool, FakeStore, LISTED, _holds, _owned, _point, _uuid, hidden_records, shared_records

SERVER = "http://mcp-server:5681"
ANA, BEN, TOOL, OPERATOR = ("k-ana-" + "a" * 40, "k-ben-" + "b" * 40, "k-tool-" + "c" * 40, "k-operator-" + "d" * 40)
BENS = "badger-bens-private-text"
LOCAL = {"origin": "http://localhost:8085"}
HOST = "http://localhost:8085"


class FakeTeam(FakeStore):
    """The store, and the memory server's routes for a signed-in person."""

    def __init__(self, *parts):
        super().__init__(*parts)
        self.people = {ANA: ("ana", True), BEN: ("ben", True), TOOL: ("ana", False), OPERATOR: (None, False)}
        self.asked, self.changed, self.down, self.answer, self.slow = [], [], False, None, None
        self.refused = []

    async def request(self, method, url, json=None, headers=None, **kw):
        if not str(url).startswith(SERVER):
            return await super().request(method, url, json=json, **kw)
        assert kw.get("follow_redirects") is False, "a request with a key never follows a redirect"
        path, key = httpx.URL(url).path, (headers or {}).get("x-api-key")
        self.asked.append((method, path, key, json))
        if self.down:
            raise httpx.ConnectError("refused")
        if self.answer and path in self.answer:
            return httpx.Response(self.answer[path][0], json=self.answer[path][1])
        if key not in self.people:
            return httpx.Response(401, json={"error": "Unauthorized"})
        who, sign_in = self.people[key]
        if who is None:
            return httpx.Response(403, json={"error": "This key belongs to no person."})
        if (method, path) == ("GET", "/person"):
            return httpx.Response(200, json={"person": who, "assurance": "verified", "principal": who + "-dashboard", "sign_in": sign_in,
                                             "grants": ["read", "write", "verify", "forget"], "projects": ["*"]})
        if path in SCHEMAS and not accepted(path, json):
            self.refused.append((path, json))
            return httpx.Response(400, json={"error": "Invalid request"})
        if (method, path) == ("POST", "/person/read"):
            return self.read(who, json)
        if (method, path) == ("POST", "/person/rights"):
            return httpx.Response(200, json={"memories": [{"id": p["id"], "owner": p["payload"].get("owner"), "mine": p["payload"].get("owner") == who, "may": {"edit": True, "share": p["payload"].get("owner") == who}}
                                                          for p in self.seen(who, json["collection"]) if p["id"] in json["ids"]]})
        if (method, path) == ("POST", "/memory/change"):
            if not any(p["id"] == json["id"] for p in self.seen(who, "claude_memories")):
                return httpx.Response(404, json={"error": "Memory not found"})
            self.changed.append((who, json))
            return httpx.Response(200, json={"status": "ok"})
        return httpx.Response(404, json={"error": "Not found"})

    def seen(self, who, collection):
        return [p for p in self.records.get(collection, []) if p["payload"].get("owner") == who
                or (p["payload"].get("owner") and p["payload"].get("visibility") == "project" and p["payload"].get("project"))]

    def read(self, who, b):
        kind, rows = b["read"], self.seen(who, b.get("collection"))
        if kind == "collections":
            return self._ok({"collections": [{"name": c} for c in LISTED]})
        if kind == "sessions":
            row = {"session_id": f"s-{who}", "project": "blue", "date": "2026-12-01", "turns": 2, "sources": ["transcript"]}
            return httpx.Response(200, json={"hits": [{**row, "source": "transcript", "turn": 0, "snippet": b["query"], "score": 1}]} if b.get("query") else {"sessions": [row]})
        if kind == "session":
            mine = b["id"] == f"s-{who}"
            return httpx.Response(200, json={"found": mine, "source": "transcript", "turns": [{"index": 0, "role": "user", "text": f"words of {who}"}] if mine else [], "truncated": False,
                                             **({} if mine else {"reason": "jsonl: not read here; transcript: archived or absent"})})
        if b.get("collection") not in LISTED:
            return httpx.Response(404, json={"status": {"error": "Not found"}})
        hits = [p for p in rows if _holds(b["filter"], p)] if b.get("filter") else rows
        if kind == "collection":
            return self._ok({"status": "green", "config": {"params": {"vectors": {"size": 4, "distance": "Cosine"}}}})
        if kind == "count":
            return self._ok({"count": len(hits)})
        if kind == "scroll":
            return self._ok({"points": [self._shown(p, b.get("with_payload", True)) for p in hits], "next_page_offset": None})
        if kind == "search":
            return self._ok([{**self._shown(p, b.get("with_payload")), "score": 0.9} for p in hits])
        if kind == "points":
            return self._ok([self._shown(p, b.get("with_payload", True)) for p in rows if p["id"] in b["ids"]])
        found = [p for p in rows if p["id"] == b["id"]]
        return self._ok(self._shown(found[0], True)) if found else httpx.Response(404, json={"status": {"error": "Not found"}})


def records():
    return shared_records(), hidden_records(), {c: [_point(30, BENS, **_owned("private", "ben"))] for c in LISTED}


@pytest.fixture
def load(monkeypatch):
    stores = []

    def _load(store, **env):
        stores.append(store)
        for name in ("BPM_TEAM", "BPM_PERSON", "BPM_UNOWNED_OWNER", "DASHBOARD_READ_TOKEN_FILE", "SESSION_SECRET_FILE", "BPM_REQUIRED_VARS",
                     "DASHBOARD_PUBLIC_URL", "DASHBOARD_READ_ONLY", "DASHBOARD_BASE_PATH", "DASHBOARD_TRUSTED_HEADER_FILE"):
            monkeypatch.delenv(name, raising=False)
        monkeypatch.setenv("SESSION_SECRET", "k" * 48)
        monkeypatch.setenv("MEMGRAPH_PROBE_ENABLED", "false")
        monkeypatch.setenv("DASHBOARD_USER", "admin")
        for k, v in {"BPM_TEAM": "on", **env}.items():
            monkeypatch.setenv(k, v)
        for mod in ("main", "routes_extended", "team", "people"):
            sys.modules.pop(mod, None)
        main = importlib.import_module("main")

        async def embed(text):
            return [1.0, 0.0, 0.0, 0.0]

        main.config, main.http_client = main.load_config(), store
        main.pg_pool = main.mempg_pool = FakePool()
        main.governance_url, main.governance_api_key = SERVER, OPERATOR
        monkeypatch.setattr(main, "embed_text", embed)
        monkeypatch.setattr(main.people, "FAILED_TAKES", 0)
        return main
    yield _load
    for mod in ("main", "routes_extended", "team", "people"):  # the next file reads its own settings
        sys.modules.pop(mod, None)
    assert [r for s in stores for r in getattr(s, "refused", [])] == [], "the memory server would refuse these requests"


class Browser:
    """One browser of one person: its cookies, and the page value that the pages send along."""

    def __init__(self, main, base=HOST):
        self.main, self.http = main, TestClient(main.app, base_url=base, follow_redirects=False, raise_server_exceptions=False)
        self.origin, self.page = base, None

    def sign_in(self, key, **headers):
        r = self.http.post("/login/key", data={"key": key}, headers={"origin": self.origin, **headers})
        if r.headers.get("location") == "/":
            self.page = re.search(r'PAGE = "([^"]+)"', self.http.get("/memories").text)[1]
        return r

    def send(self, method, path, body=None, **headers):
        return self.http.request(method, path, json=body, headers={"origin": self.origin, **({"x-bpm-page": self.page} if self.page else {}), **headers})

    def get(self, path, **headers):
        return self.http.get(path, headers=headers)


@pytest.fixture
def two(load):
    store = FakeTeam(*records())
    main = load(store)
    ana, ben = Browser(main), Browser(main)
    assert ana.sign_in(ANA).headers["location"] == ben.sign_in(BEN).headers["location"] == "/"
    return store, main, ana, ben


# ── Signing in ──────────────────────────────────────────────────────────────

def test_the_cookie_holds_no_key_and_is_not_for_scripts(load):
    main = load(FakeTeam(*records()))
    r = Browser(main).sign_in(ANA)
    cookies = [c for c in r.headers.get_list("set-cookie") if c.startswith("bpm_person=")]
    assert r.status_code == 303 and len(cookies) == 1
    low = cookies[0].lower()
    assert "httponly" in low and "samesite=strict" in low and "secure" not in low and ANA not in cookies[0]
    value = cookies[0].split("=", 1)[1].split(";")[0]
    assert len(value) >= 43 and value not in repr(main.people._sessions), "only a digest of it is kept"


@pytest.mark.parametrize("key,text", [
    ("nobody" * 8, "This key is not valid."), (TOOL, "This key is for tools. Ask the operator for your sign-in key."),
    (OPERATOR, "This is the operator key, not a person's."), ("two words", "This key is not valid."), ("", "This key is not valid."), ("x" * 5000, "This key is not valid.")])
def test_a_key_that_does_not_sign_in_says_why(load, key, text):
    b = Browser(load(FakeTeam(*records())))
    r = b.sign_in(key)
    assert r.status_code == 303 and "/login?error=" in r.headers["location"] and "bpm_person=" not in str(r.headers)
    shown = b.get(r.headers["location"]).text
    assert text in shown.replace("&#39;", "'") and (not key or key not in shown)


@pytest.mark.parametrize("answer,text", [((404, {"error": "Not found"}), "too old"), ((500, {}), "does not answer"), ((200, {"person": 5}), "does not answer"),
                                         ((302, {}), "does not answer")])
def test_a_server_that_cannot_say_who_it_is_signs_nobody_in(load, answer, text):
    store = FakeTeam(*records())
    store.answer = {"/person": answer}
    b = Browser(load(store))
    r = b.sign_in(ANA)
    assert r.headers["location"] != "/" and text in b.get(r.headers["location"]).text


def test_the_error_of_the_page_is_never_text_from_the_address(load):
    text = Browser(load(FakeTeam())).get("/login?error=Call+0800-EVIL").text
    assert "EVIL" not in text


@pytest.mark.parametrize("headers", [{"origin": "https://evil.example"}, {"origin": "null"}, {"origin": "http://localhost:9999"}])
def test_a_page_of_another_origin_signs_nobody_in(load, headers):
    store = FakeTeam(*records())
    r = Browser(load(store)).http.post("/login/key", data={"key": ANA}, headers=headers)
    assert r.status_code == 403 and store.asked == [] and "set-cookie" not in r.headers


def test_a_key_form_that_is_too_long_is_not_read_to_its_end(load):
    """As the form with the password: the rest of it is not read, and the answer is the one for a wrong key."""
    store = FakeTeam(*records())
    main, sent = load(store), []

    def body():
        yield b"key=" + ANA.encode() + b"&more="
        for _ in range(100):
            sent.append(1)
            yield b"x" * 4096
    messages = body()

    async def post():
        answer = []

        async def receive():
            chunk = next(messages, None)
            return {"type": "http.request", "body": chunk or b"", "more_body": chunk is not None}

        async def send(message):
            answer.append(message)
        host = HOST.split("//")[1]
        await main.app({"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": HOST.split(":")[0], "path": "/login/key", "raw_path": b"/login/key",
                        "query_string": b"", "root_path": "", "client": ("127.0.0.1", 1), "server": (host.split(":")[0], int(host.split(":")[1]) if ":" in host else 80),
                        "headers": [(b"host", host.encode()), (b"origin", HOST.encode()), (b"content-type", b"application/x-www-form-urlencoded")]}, receive, send)
        return answer[0]
    start = asyncio.run(post())
    headers = dict(start["headers"])
    assert start["status"] == 303 and headers[b"location"] == b"/login?error=key" and b"set-cookie" not in headers
    assert len(sent) <= 5 and store.asked == []


def test_a_form_without_a_key_is_answered_as_before(load):
    b = Browser(load(FakeTeam(*records())))
    for data in ({}, {"key": ""}, {"other": "x"}):
        r = b.http.post("/login/key", data=data, headers={"origin": HOST})
        assert (r.status_code, r.headers.get("location")) == (303, "/login?error=key")


def test_no_origin_no_sign_in(load):
    assert Browser(load(FakeTeam())).http.post("/login/key", data={"key": ANA}).status_code == 403


def test_over_the_network_only_with_https(load):
    lan = Browser(load(FakeTeam(*records())), "http://192.168.7.7:8085")
    page = lan.get("/login").text
    assert 'name="key"' not in page and "https" in page and "SSH" in page
    assert lan.sign_in(ANA).status_code == 403
    main = load(FakeTeam(*records()), DASHBOARD_PUBLIC_URL="https://memory.example.org")
    for address in ("http://192.168.7.7:8085", HOST, "https://memory.example.org"):  # only the browser knows how it got here
        text = Browser(main, address).get("/login").text
        assert re.search(r'<input[^>]* name="key"[^>]* disabled', text) and re.search(r"<button[^>]* disabled", text), "off until the script has asked the browser"
        assert "isSecureContext" in text and "not encrypted" in text and "SSH" in text and "without scripts" in text
    https = Browser(main, "https://memory.example.org")
    r = https.sign_in(ANA)
    assert r.headers["location"] == "/" and "; secure" in [c for c in r.headers.get_list("set-cookie") if "bpm_person=" in c][0].lower()
    assert Browser(main, "http://memory.example.org").sign_in(ANA).status_code == 403
    assert Browser(main).sign_in(ANA).headers["location"] == "/"  # a tunnel to this machine goes on working


@pytest.mark.parametrize("url", ["http://memory.example.org", "memory.example.org", "https://", "https://u:p@memory.example.org", "https://memory.example.org/x", "https://a b"])
def test_an_address_that_is_not_https_refuses_to_start(load, url):
    with pytest.raises(SystemExit) as e:
        load(FakeTeam(), DASHBOARD_PUBLIC_URL=url)
    assert "DASHBOARD_PUBLIC_URL" in str(e.value)


def test_a_failed_sign_in_takes_time_and_a_good_one_none(load, monkeypatch):
    main = load(FakeTeam(*records()))
    slept = []

    async def sleep(s):
        slept.append(s)
    monkeypatch.setattr(main.people, "FAILED_TAKES", 1.0)
    monkeypatch.setattr(main.people.asyncio, "sleep", sleep)
    Browser(main).sign_in("wrong" * 9)
    assert slept and slept[0] > 0.9
    slept.clear()
    assert Browser(main).sign_in(ANA).headers["location"] == "/" and slept == []
    monkeypatch.setattr(main.people, "_slowed", main.people.MAX_SLOWED)
    assert "error=key" in Browser(main).sign_in("wrong" * 9).headers["location"] and slept == [], "too many wait already: this one is answered at once"
    assert Browser(main).sign_in(ANA).headers["location"] == "/"
    monkeypatch.setattr(main.people, "_asking", main.people.MAX_ASKING)
    assert "error=busy" in Browser(main).sign_in(ANA).headers["location"], "only against filling the memory"


def test_a_flood_of_wrong_keys_keeps_nobody_out(load, monkeypatch):
    main = load(FakeTeam(*records()))
    people, ask = main.people, main._ask_server
    monkeypatch.setattr(people, "FAILED_TAKES", 0.5)
    now, most = {"asked": 0}, {"asked": 0, "slowed": 0}

    async def slow_server(*a, **kw):
        now["asked"] += 1
        most["asked"], most["slowed"] = max(most["asked"], now["asked"]), max(most["slowed"], people._slowed)
        try:
            await asyncio.sleep(0.002)
            return await ask(*a, **kw)
        finally:
            now["asked"] -= 1
    monkeypatch.setattr(main, "_ask_server", slow_server)

    async def play():
        over, wrong = False, 0
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url=HOST) as web:
            async def flood(n):
                nonlocal wrong
                while not over:
                    r = await web.post("/login/key", data={"key": f"wrong-{n}-" + "x" * 40}, headers=LOCAL)
                    assert r.headers["location"] == "/login?error=key"
                    wrong += 1
            busy = [asyncio.create_task(flood(n)) for n in range(120)]
            await asyncio.sleep(0.2)
            took = []
            for _ in range(7):
                began = time.monotonic()
                r = await web.post("/login/key", data={"key": ANA}, headers=LOCAL)
                took.append(time.monotonic() - began)
                assert r.headers["location"] == "/"
            over = True
            await asyncio.gather(*busy)
        return took, wrong
    took, wrong = asyncio.run(play())
    assert wrong > 120 and max(took) < 1.0, took
    assert 1 < most["asked"] <= people.AT_ONCE and 0 < most["slowed"] <= people.MAX_SLOWED
    assert (people._asking, people._slowed) == (0, 0)


def test_the_password_check_does_not_hold_up_the_others(load, monkeypatch):
    main = load(FakeTeam(*records()))
    now, most = [], []

    def slow(password):
        now.append(1)
        most.append(len(now))
        time.sleep(0.15)
        now.pop()
        return password == "right"
    monkeypatch.setattr(main, "verify_password", slow)

    async def play():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url=HOST) as web:
            tries = [asyncio.create_task(web.post("/login", data={"username": "admin", "password": p})) for p in ("a", "b", "right")]
            await asyncio.sleep(0.05)
            await web.get("/login")
            return sum(not t.done() for t in tries), [r.headers["location"] for r in await asyncio.gather(*tries)]
    waiting, answers = asyncio.run(play())
    assert waiting == 3 and max(most) == 1, "another page answers meanwhile, and one password is checked at a time"
    assert answers == ["/login?error=invalid", "/login?error=invalid", "/"]


def _send_password(web, password):
    return web.post("/login", data={"username": "admin", "password": password})


@pytest.mark.parametrize("team", ["on", ""])
def test_after_a_flood_of_wrong_passwords_the_right_one_gets_through_quickly(load, monkeypatch, team):
    main = load(FakeTeam(*records()), BPM_TEAM=team)
    checked = []

    def slow(password):
        checked.append(password)
        time.sleep(0.02)
        return password == "right"
    monkeypatch.setattr(main, "verify_password", slow)

    async def play():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url=HOST) as web:
            flood = [asyncio.create_task(_send_password(web, "wrong")) for _ in range(300)]
            await asyncio.wait(flood, return_when=asyncio.FIRST_COMPLETED)
            began = time.monotonic()
            while (r := await _send_password(web, "right")).headers["location"] == "/login?error=busy":
                await asyncio.sleep(0.02)
            took = time.monotonic() - began
            return took, r.headers["location"], {a.headers["location"] for a in await asyncio.gather(*flood)}
    took, answer, others = asyncio.run(play())
    assert answer == "/" and took < 2, took
    assert others == {"/login?error=invalid", "/login?error=busy"} and len(checked) < 60


@pytest.mark.parametrize("team", ["on", ""])
def test_at_most_20_passwords_wait_and_one_more_is_told_so(load, monkeypatch, team):
    main = load(FakeTeam(*records()), BPM_TEAM=team)
    go, checked = threading.Event(), []
    monkeypatch.setattr(main, "verify_password", lambda p: checked.append(p) or (go.wait(20) and p == "right"))

    async def play():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url=HOST) as web:
            try:
                tries = [asyncio.create_task(_send_password(web, f"wrong-{n}")) for n in range(21)]  # one is checked, 20 wait
                await asyncio.sleep(0.3)
                early = [t for t in tries if t.done()]
                more = await asyncio.wait_for(_send_password(web, "right"), 5)
            finally:
                go.set()
            return early, more, await asyncio.gather(*tries), await _send_password(web, "right")
    early, more, tries, after = asyncio.run(play())
    assert early == [] and more.status_code == 303 and more.headers["location"] == "/login?error=busy" and "session=" not in str(more.headers)
    assert [r.headers["location"] for r in tries] == ["/login?error=invalid"] * 21
    assert after.headers["location"] == "/" and len(checked) == 22, "a check that has finished frees its place"
    assert "Too many sign-ins at the moment" in Browser(main).get("/login?error=busy").text


def test_a_password_check_that_fails_frees_its_place(load, monkeypatch):
    main = load(FakeTeam(*records()), BPM_TEAM="")

    def check(password):
        if password != "right":
            raise RuntimeError("no memory left")
        return True
    monkeypatch.setattr(main, "verify_password", check)

    async def play():
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=main.app), base_url=HOST) as web:
            failed = {(await _send_password(web, "x")).status_code for _ in range(25)}
            failed |= {r.status_code for r in await asyncio.gather(*(_send_password(web, "x") for _ in range(20)))}
            return failed, await _send_password(web, "right")
    failed, right = asyncio.run(play())
    assert failed == {500} and right.headers["location"] == "/"


@pytest.mark.parametrize("password,looked_at", [("a" * 1024, True), ("\U0001f511" * 1024, True), ("a" * 1025, False), ("a" * 900_000, False)],
                         ids=["1024", "1024 of four bytes", "1025", "900000"])
def test_a_password_over_1024_characters_is_refused_unchecked(load, monkeypatch, password, looked_at):
    main = load(FakeTeam(*records()), BPM_TEAM="")
    checked = []
    monkeypatch.setattr(main, "verify_password", lambda p: checked.append(p) or True)
    r = _send_password(Browser(main).http, password)
    assert r.status_code == 303 and r.headers["location"] == ("/" if looked_at else "/login?error=invalid")
    assert checked == ([password] if looked_at else [])


@pytest.mark.parametrize("kind,first", [
    ("application/x-www-form-urlencoded", b"username=admin&password="),
    ("multipart/form-data; boundary=b", b'--b\r\nContent-Disposition: form-data; name="password"\r\n\r\n')])
def test_an_oversized_sign_in_is_not_read_to_its_end(load, monkeypatch, kind, first):
    main = load(FakeTeam(*records()), BPM_TEAM="")
    monkeypatch.setattr(main, "verify_password", lambda p: pytest.fail("checked"))
    read, sent = [], []

    async def receive():
        read.append(1)
        return {"type": "http.request", "body": first if len(read) == 1 else b"x" * 8192, "more_body": len(read) < 200}

    async def send(message):
        sent.append(message)
    scope = {"type": "http", "asgi": {"version": "3.0"}, "http_version": "1.1", "method": "POST", "scheme": "http", "path": "/login", "raw_path": b"/login",
             "query_string": b"", "root_path": "", "headers": [(b"host", b"localhost"), (b"content-type", kind.encode())], "client": ("127.0.0.1", 1), "server": ("localhost", 80)}
    asyncio.run(main.app(scope, receive, send))
    assert len(read) < 10, "8 KB each"
    assert sent[0]["status"] == 303 and dict(sent[0]["headers"])[b"location"] == b"/login?error=invalid"


@pytest.mark.parametrize("form,status", [
    ({"data": {"username": "admin"}}, 422), ({"data": {}}, 422), ({"files": {"username": (None, "admin"), "password": (None, "right")}}, 303),
    ({"files": {"username": (None, "admin"), "password": ("a.txt", b"right")}}, 422)], ids=["no password", "nothing", "multipart", "a file"])
def test_other_forms_at_the_sign_in_are_answered_as_before(load, monkeypatch, form, status):
    main = load(FakeTeam(*records()), BPM_TEAM="")
    monkeypatch.setattr(main, "verify_password", lambda p: p == "right")
    r = Browser(main).http.post("/login", **form)
    assert r.status_code == status and (status == 422 or r.headers["location"] == "/")


@pytest.mark.parametrize("team,headers,status", [
    ("on", {"sec-fetch-site": "cross-site"}, 403), ("on", {"sec-fetch-site": "same-site"}, 403), ("on", {"sec-fetch-site": "same-origin"}, 303),
    ("on", {"origin": "https://evil.example"}, 403), ("on", {"origin": HOST}, 303), ("on", {}, 303),
    ("", {"sec-fetch-site": "cross-site"}, 403), ("", {"sec-fetch-site": "same-origin", "origin": "https://proxy.example"}, 303),
    ("", {"origin": "http://proxy.example"}, 303), ("", {}, 303)])
def test_a_page_of_another_origin_cannot_send_the_password(load, monkeypatch, team, headers, status):
    """One-person use may have a proxy that changes the Host header, so there only the browser's own word counts."""
    main = load(FakeTeam(*records()), BPM_TEAM=team)
    checked = []
    monkeypatch.setattr(main, "verify_password", lambda p: checked.append(p) or True)
    r = Browser(main).http.post("/login", data={"username": "admin", "password": "x"}, headers=headers)
    assert r.status_code == status and checked == (["x"] if status == 303 else [])


def test_one_person_use_has_no_key_form_and_no_new_route(load):
    main = load(FakeStore({c: [_point(1, SHARED)] for c in LISTED}), BPM_TEAM="")
    main.get_request_user = lambda request: None
    b = Browser(main)
    page = b.get("/login")
    assert 'name="key"' not in page.text and 'name="password"' in page.text and "script-src 'self' 'nonce-" in page.headers["content-security-policy"]
    assert b.sign_in(ANA).status_code == 404
    main.get_request_user = lambda request: "admin"
    for method, path in [("POST", "/logout/everywhere"), ("POST", f"/api/memories/{_uuid(1)}/share"), ("POST", f"/api/memories/{_uuid(1)}/take-back"),
                         ("POST", "/api/rights"), ("GET", "/api/my-sessions"), ("POST", "/api/my-sessions"), ("GET", "/api/my-sessions/x")]:
        assert b.send(method, path, {} if method == "POST" else None).status_code == 404, path
    shown = b.get("/memories")
    assert "team.js" not in shown.text and "cache-control" not in shown.headers


# ── What each of them sees ──────────────────────────────────────────────────

def test_each_sees_their_own_and_the_shared(two):
    _, _, ana, ben = two
    a, b = ana.get("/api/memories").text, ben.get("/api/memories").text
    assert SECRET in a and SHARED in a and BENS not in a and UNOWNED not in a
    assert BENS in b and SHARED in b and SECRET not in b and UNOWNED not in b


def test_no_route_shows_one_what_is_the_others(two):
    """Every read of the app, in turns, so that nothing kept for one is given to the other."""
    _, _, ana, ben = two
    own = {"ana": 0, "ben": 0}
    for path in READS * 2:
        for who, browser, mine, other in (("ana", ana, SECRET, BENS), ("ben", ben, BENS, SECRET)):
            r = browser.get(path)
            assert r.status_code < 500, (path, r.text[:200])
            assert other not in r.text and UNOWNED not in r.text, (who, path)
            own[who] += mine in r.text
    assert min(own.values()) >= 10, own  # and the check above looked at pages that do show something
    for browser, mine, other in ((ana, SECRET, BENS), (ben, BENS, SECRET)):
        r = browser.send("POST", "/api/search", {"query": "text", "limit": 50})
        assert mine in r.text and other not in r.text


def test_the_numbers_are_the_persons_own(two):
    store, _, ana, ben = two
    rows = store.records["claude_memories"]
    want = {who: len(store.seen(who, "claude_memories")) for who in ("ana", "ben")}
    assert want["ana"] != want["ben"] < len(rows)
    for _ in range(2):
        assert ana.get("/api/memories").json()["total"] == want["ana"]
        assert ben.get("/api/memories").json()["total"] == want["ben"]
        assert ana.get("/api/stats").json()["counts"] != ben.get("/api/stats").json()["counts"]


def test_every_read_of_a_person_goes_through_the_server_with_their_key(two):
    store, _, ana, _ = two
    store.requests.clear(), store.asked.clear()
    for path in READS:
        ana.get(path)
    assert {k for _, _, k, _ in store.asked} == {ANA}
    assert store.requests == [], "the dashboard's own store key is not used for a person"


def test_a_write_for_a_person_is_never_sent_to_the_store(two):
    _, main, _, _ = two
    for method, path in [("PUT", "/collections/claude_memories/points"), ("POST", "/collections/claude_memories/points/delete"), ("GET", "/telemetry"),
                         ("POST", "/collections/claude_memories/points/scroll/x")]:
        assert main.people.as_read(method, path, {}) is None


def test_what_is_shown_says_whose_it_is(two):
    _, _, ana, ben = two
    said = {m["id"]: m["sharing"] for m in ana.get("/api/memories").json()["memories"]}
    assert said[_uuid(1)] == {"text": "Shared by you with blue", "mine": True, "shared": True}
    assert said[_uuid(2)] == {"text": "Shared by ben with blue", "mine": False, "shared": True}
    assert said[_uuid(10)] == {"text": "Private: only you", "mine": True, "shared": False}
    assert ben.get("/api/recent").json()["memories"][0]["sharing"]["text"]
    assert ben.send("POST", "/api/search", {"query": "x"}).json()["results"][0]["sharing"]["text"]
    assert all(d["sharing"]["text"] for d in ben.get("/api/decisions").json()["decisions"])


def test_past_sessions_are_the_persons_own(two):
    _, _, ana, ben = two
    assert ana.get("/api/my-sessions").json()["sessions"][0]["session_id"] == "s-ana"
    assert ana.send("POST", "/api/my-sessions", {"query": " hello "}).json()["hits"][0]["snippet"] == "hello"
    for bad in ({}, {"query": ""}, {"query": "x" * 1001}, {"query": 1}, []):
        assert ana.send("POST", "/api/my-sessions", bad).status_code == 400
    assert ana.get("/api/my-sessions/s-ana").json()["turns"][0]["text"] == "words of ana"
    r = ben.get("/api/my-sessions/s-ana")
    assert r.status_code == 404 and "words" not in r.text
    assert "s-ben" in ben.get("/api/sessions").text and "s-ana" not in ben.get("/api/sessions").text


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
def test_the_page_puts_the_words_of_a_search_in_no_address():
    page = pathlib.Path(__file__).parents[1] / "app" / "static" / "my-sessions.js"
    script = """
const el = () => ({ value: "", style: {}, on: {}, appendChild() {}, replaceChildren() {}, addEventListener(t, f) { this.on[t] = f; } });
const ids = {}, asked = [];
globalThis.BASE = "";
globalThis.document = { createElement: el, getElementById: (id) => (ids[id] ??= el()) };
globalThis.fetch = async (url, init) => { asked.push([init?.method ?? "GET", url, init?.body ?? null]); return { ok: true, json: async () => ({}) }; };
(0, eval)(require("node:fs").readFileSync(process.argv[1], "utf8"));
ids["session-query"].value = " some words ";
ids["session-search"].on.click();
console.log(JSON.stringify(asked));
"""
    out = subprocess.run(["node", "-e", script, str(page)], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    assert json.loads(out.stdout) == [["GET", "/api/my-sessions", None], ["POST", "/api/my-sessions", '{"query":"some words"}']]


DOWN, JSONL = {"status": "unavailable", "reason": "connection refused"}, {"status": "unavailable", "reason": "not read here"}


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("sources, rows, said", [
    ({"summary": {"status": "searched"}, "transcript": {"status": "searched"}, "jsonl": JSONL}, [], ["No past session is stored for you yet."]),
    ({"summary": DOWN, "transcript": DOWN, "jsonl": JSONL}, [], ["Your past sessions could not be read."]),
    ({"summary": {"status": "searched"}, "transcript": DOWN, "jsonl": JSONL}, [{"session_id": "s"}], ["Some of your past sessions could not be read."]),
])
def test_the_page_does_not_say_there_are_no_sessions_when_they_could_not_be_read(sources, rows, said):
    page = pathlib.Path(__file__).parents[1] / "app" / "static" / "my-sessions.js"
    script = """
const said = [], keep = (...es) => { for (const e of es) if (e.tag === "p") said.push(e.textContent); };
const el = (tag) => ({ tag, value: "", style: {}, appendChild(e) { keep(e); }, replaceChildren: keep, addEventListener() {} });
const ids = {};
globalThis.BASE = "";
globalThis.document = { createElement: el, getElementById: (id) => (ids[id] ??= el("x")) };
globalThis.fetch = async () => ({ ok: true, json: async () => JSON.parse(process.argv[2]) });
(0, eval)(require("node:fs").readFileSync(process.argv[1], "utf8"));
setTimeout(() => console.log(JSON.stringify(said)), 20);
"""
    out = subprocess.run(["node", "-e", script, str(page), json.dumps({"sessions": rows, "sources": sources})], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    assert json.loads(out.stdout) == said


@pytest.mark.skipif(shutil.which("node") is None, reason="node is not installed")
@pytest.mark.parametrize("answer, said", [
    ({"turns": [{"index": 0, "role": "user", "text": "x", "cut": True}], "truncated": True}, ["This turn is longer; the rest is not shown."]),
    ({"turns": [{"index": 0, "role": "user", "text": "x"}], "truncated": True, "more": True}, ["Next part"]),
    ({"turns": [{"index": 0, "role": "user", "text": "x"}], "truncated": False}, []),
    ({"turns": [{"index": 0, "role": "user", "text": "x"}], "truncated": True}, ["Next part"]),  # a server from before `more` and `cut`
])
def test_the_page_offers_a_next_part_only_when_there_are_more_turns(answer, said):
    page = pathlib.Path(__file__).parents[1] / "app" / "static" / "my-sessions.js"
    script = """
const said = [], made = [];
const el = (tag) => { const e = { tag, value: "", style: {}, on: {}, appendChild(c) { if (c.tag === "p" || c.textContent === "Next part") said.push(c.textContent); }, replaceChildren() {}, addEventListener(t, f) { this.on[t] = f; } }; made.push(e); return e; };
const ids = {};
globalThis.BASE = "";
globalThis.document = { createElement: el, getElementById: (id) => (ids[id] ??= el("x")) };
globalThis.fetch = async (url) => ({ ok: true, json: async () => (url === "/api/my-sessions" ? { sessions: [{ session_id: "s" }] } : JSON.parse(process.argv[2])) });
(0, eval)(require("node:fs").readFileSync(process.argv[1], "utf8"));
setTimeout(() => made.find((e) => e.textContent === "Read").on.click(), 20);
setTimeout(() => console.log(JSON.stringify(said)), 40);
"""
    out = subprocess.run(["node", "-e", script, str(page), json.dumps(answer)], capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    assert json.loads(out.stdout) == said


def test_an_outage_is_not_an_empty_list_of_past_sessions(two, monkeypatch):
    _, main, ana, _ = two
    answers = {"sessions": {"sessions": [], "sources": {"summary": DOWN, "transcript": DOWN, "jsonl": JSONL}},
               "session": {"found": False, "reason": "jsonl: not read here; transcript: connection refused", "turns": []}}

    async def answer(path, body, *a, **k):
        return main.JSONResponse(answers[body["read"]])
    monkeypatch.setattr(main, "_person_answer", answer)
    monkeypatch.setitem(sys.modules["routes_extended"]._deps, "person_answer", answer)
    tx = ana.get("/api/sessions").json()["transcripts"]
    assert tx["available"] is False and tx["error"] == "Your past sessions could not be read."
    assert ana.get("/api/my-sessions/s-ana").status_code == 502
    answers["session"]["reason"] = "jsonl: not read here; transcript: archived or absent"
    assert ana.get("/api/my-sessions/s-ana").status_code == 404
    answers["sessions"]["sources"] = {"summary": {"status": "searched"}, "transcript": {"status": "searched"}, "jsonl": JSONL}
    assert ana.get("/api/sessions").json()["transcripts"]["available"] is True


def test_the_database_tables_stay_refused_and_say_why(two):
    _, _, ana, _ = two
    for path in ("/api/pg2/tables", "/api/pg2/table/memory/session_transcripts"):
        r = ana.get(path)
        assert r.status_code == 403 and "do not say whose they are" in r.json()["error"] and "operator" in r.json()["error"]


# ── Changes ─────────────────────────────────────────────────────────────────

SHA = "a" * 64


def test_changes_go_to_the_server_as_the_person(two):
    store, _, ana, _ = two
    one = f"/api/memories/{_uuid(10)}"
    for method, path, body, sent in [
        ("PUT", one, {"content_sha256": SHA, "content": "new", "owner": "ben", "visibility": "project"}, {"action": "edit", "content_sha256": SHA, "fields": {"content": "new"}}),
        ("POST", one + "/confirm", {"content_sha256": SHA}, {"action": "confirm", "content_sha256": SHA}),
        ("POST", one + "/release", {"content_sha256": SHA}, {"action": "release", "content_sha256": SHA}),
        ("POST", one + "/share", {"content_sha256": SHA}, {"action": "share", "content_sha256": SHA}),
        ("POST", one + "/take-back", {"content_sha256": SHA}, {"action": "take_back"}),  # the page sends it; the server refuses it here
        ("DELETE", one, {"content_sha256": SHA}, {"action": "forget", "content_sha256": SHA}),
        ("DELETE", one, None, {"action": "forget"}),
    ]:
        store.changed.clear(), store.requests.clear()
        r = ana.send(method, path, body)
        assert (r.status_code, r.json()["status"]) == (200, "ok"), (path, r.text)
        assert store.changed == [("ana", {"id": _uuid(10), **sent})] and store.requests == []


def test_a_change_to_the_others_private_memory_is_answered_like_one_that_does_not_exist(two):
    store, _, _, ben = two
    for n in (10, 999):
        r = ben.send("PUT", f"/api/memories/{_uuid(n)}", {"content_sha256": SHA, "content": "x"})
        assert (r.status_code, r.json()) == (404, {"error": "Memory not found"})
        assert ben.send("POST", "/api/rights", {"ids": [_uuid(n)]}).json() == {"memories": []}
    assert store.changed == []


@pytest.mark.parametrize("bad", ["../../person", "x", "1;2", "00000000-0000-4000-8000-00000000000g"])
def test_an_id_that_is_none_is_not_sent(two, bad):
    store, _, ana, _ = two
    store.asked.clear()
    assert ana.send("POST", f"/api/memories/{bad.replace('/', '%2F')}/share", {"content_sha256": SHA}).status_code == 404
    assert all(path == "/person" for _, path, _, _ in store.asked)


@pytest.mark.parametrize("status,body", [(403, {"error": "Your access does not allow this."}), (409, {"error": "other text"}), (500, {"status": "incomplete", "error": "Repeat it."})])
def test_the_servers_answer_is_shown(two, status, body):
    store, _, ana, _ = two
    store.answer = {"/memory/change": (status, body)}
    r = ana.send("DELETE", f"/api/memories/{_uuid(10)}")
    assert (r.status_code, r.json()) == (status, body)


def test_a_change_without_an_answer_says_that_it_is_not_known(two):
    store, _, ana, _ = two
    real = store.request

    async def request(method, url, **k):
        if str(url).endswith("/memory/change"):
            raise httpx.ReadTimeout("slow")
        return await real(method, url, **k)
    store.request = request
    r = ana.send("DELETE", f"/api/memories/{_uuid(10)}")
    assert r.status_code == 502 and "not known" in r.json()["error"]


def test_a_change_is_seen_at_once_in_the_numbers(two):
    store, _, ana, _ = two
    before = ana.get("/api/stats").json()
    store.records["claude_memories"].append(_point(40, SECRET, **_owned("private")))
    assert ana.get("/api/stats").json() == before
    ana.send("DELETE", f"/api/memories/{_uuid(10)}")
    assert ana.get("/api/stats").json() != before


TEXT = "the wording that was taken away"
_CHANGES = {
    "take back": ("POST", "/take-back", lambda rows, p: p["payload"].update(visibility="private")),
    "forget": ("DELETE", "", lambda rows, p: rows.remove(p)),
    "edit": ("PUT", "", lambda rows, p: p["payload"].update(content="the new wording")),
    "leave its project": (None, "", lambda rows, p: p["payload"].update(project="")),
}


@pytest.mark.parametrize("name,by_ana", [(n, True) for n in _CHANGES if _CHANGES[n][0]] + [(n, False) for n in _CHANGES])
def test_nobody_is_shown_a_text_from_before_a_change(two, name, by_ana):
    """By a person on the dashboard, or by a tool or a workflow, of which the dashboard hears nothing."""
    store, _, ana, ben = two
    rows, (method, path, apply) = store.records["claude_memories"], _CHANGES[name]
    memory = _point(40, TEXT, **{**_owned("project"), "access_count": 99})
    rows.append(memory)
    for who in (ana, ben):
        assert TEXT in who.get("/api/stats").text
    if by_ana:
        real = store.request

        async def request(m, url, **k):
            answer = await real(m, url, **k)
            if str(url).endswith("/memory/change"):
                apply(rows, memory)
            return answer
        store.request = request
        assert ana.send(method, f"/api/memories/{_uuid(40)}{path}", {"content_sha256": SHA, "content": "the new wording"}).status_code == 200
    else:
        apply(rows, memory)
    seen = ben.get("/api/stats")
    assert TEXT not in seen.text and seen.json()["top_accessed"] and seen.json()["unread"] == ben.get("/api/stats").json()["unread"]
    assert (TEXT in ana.get("/api/stats").text) == (name in ("take back", "leave its project"))
    assert ("the new wording" in seen.text) == (name == "edit")


def test_what_a_person_shares_is_in_everybodys_numbers_at_once(two):
    store, _, ana, ben = two
    memory = _point(40, TEXT, **_owned("private"))
    store.records["claude_memories"].append(memory)
    before = ben.get("/api/stats").json()["counts"]
    memory["payload"]["visibility"] = "project"
    assert ben.get("/api/stats").json()["counts"] == before
    assert ana.send("POST", f"/api/memories/{_uuid(40)}/share", {"content_sha256": SHA}).status_code == 200
    now = ben.get("/api/stats")
    assert now.json()["counts"] != before and TEXT in now.text


def test_kept_numbers_without_an_answer_about_the_texts_show_no_text(two):
    store, _, _, ben = two
    first = ben.get("/api/stats").json()
    assert first["top_accessed"] and not [u for u in first["unread"] if "most accessed" in u]
    real = store.request

    async def request(method, url, json=None, **k):
        if (json or {}).get("read") == "points":
            return httpx.Response(500, json={"error": "no"})
        return await real(method, url, json=json, **k)
    store.request = request
    now = ben.get("/api/stats").json()
    assert now["top_accessed"] == [] and [u for u in now["unread"] if "most accessed" in u]
    store.request = real
    assert ben.get("/api/stats").json() == first


def test_an_answer_that_holds_a_key_is_not_passed_on(two):
    store, _, ana, _ = two
    store.answer = {"/memory/change": (200, {"status": "ok", "note": f"your key {ANA}"})}
    r = ana.send("DELETE", f"/api/memories/{_uuid(10)}")
    assert ANA not in r.text and r.status_code == 502


def test_read_only_refuses_every_change_of_a_person(load):
    store = FakeTeam(*records())
    ana = Browser(load(store, DASHBOARD_READ_ONLY="true"))
    ana.sign_in(ANA)
    one = f"/api/memories/{_uuid(10)}"
    for method, path in [("PUT", one), ("DELETE", one), *(("POST", f"{one}/{x}") for x in ("confirm", "release", "share", "take-back"))]:
        r = ana.send(method, path, {"content_sha256": SHA})
        assert r.status_code == 403 and "read-only" in r.json()["error"], path
    assert store.changed == [] and "READ_ONLY = true" in ana.get("/memories").text


# ── Other origins, other people, other tabs ─────────────────────────────────

@pytest.mark.parametrize("headers", [{"origin": "https://evil.example"}, {"origin": "null"}, {"x-bpm-page": "x"}, {"x-bpm-page": ""}])
def test_a_change_needs_the_origin_and_the_value_of_the_page(two, headers):
    store, _, ana, _ = two
    r = ana.send("DELETE", f"/api/memories/{_uuid(10)}", None, **headers)
    assert r.status_code in (403, 409) and store.changed == []


def test_a_change_without_these_headers_is_refused(two):
    store, _, ana, _ = two
    for headers in ({}, {"origin": HOST}, {"x-bpm-page": ana.page}):
        for path in (f"/api/memories/{_uuid(10)}/share", "/logout/everywhere", "/api/rights", "/api/search"):
            assert ana.http.post(path, json={}, headers=headers).status_code in (403, 409), (path, headers)
    assert store.changed == [] and ana.get("/api/memories").status_code == 200


def test_a_page_of_the_one_who_was_here_before_is_told(two):
    _, _, ana, _ = two
    old = ana.page
    ana.sign_in(BEN)
    r = ana.get("/api/memories", **{"x-bpm-page": old})
    assert r.status_code == 409 and r.json() == {"error": "Another person signed in here. Reload.", "other_person": True}
    assert BENS in ana.get("/api/memories", **{"x-bpm-page": ana.page}).text


def test_a_person_and_the_password_are_never_signed_in_together(two):
    _, main, ana, _ = two
    ana.http.cookies.set("session", main.create_session_token("admin"))
    assert SECRET in ana.get("/api/memories").text  # the person counts
    r = ana.sign_in(ANA)
    assert any(c.startswith("session=") and "max-age=0" in c.lower() for c in r.headers.get_list("set-cookie"))
    main.verify_password = lambda p: True
    r = ana.http.post("/login", data={"username": "admin", "password": "x"})
    assert any(c.startswith("bpm_person=") and "max-age=0" in c.lower() for c in r.headers.get_list("set-cookie"))


def test_the_operators_password_shows_what_is_shared_and_says_so(two):
    _, main, _, _ = two
    b = Browser(main)
    b.http.cookies.set("session", main.create_session_token("admin"))
    text = b.get("/api/memories").text
    assert SHARED in text and SECRET not in text and BENS not in text
    page = b.get("/memories").text
    assert "You are signed in with the operator password." in page and "READ_ONLY = true" in page and 'href="/login"' in page
    assert 'name="key"' in b.get("/login").text
    assert b.http.delete(f"/api/memories/{_uuid(1)}").status_code == 403
    assert b.get("/api/my-sessions").status_code == 403
    assert b.get("/api/memories", **{"x-bpm-page": "somebody"}).status_code == 409


# ── The end of a session ────────────────────────────────────────────────────

def test_signing_out_ends_it_on_the_server(two):
    store, main, ana, _ = two
    cookie = ana.http.cookies["bpm_person"]
    ana.get("/logout")
    ana.http.cookies.set("bpm_person", cookie)
    store.asked.clear()
    assert ana.get("/api/memories").status_code == 401 and store.asked == []


@pytest.mark.parametrize("next_one", ["key", "password"])
def test_the_next_sign_in_of_a_browser_ends_the_one_before(two, next_one):
    """On the server, not only in this browser: a copy of the old cookie opens nothing."""
    _, main, ana, ben = two
    cookie = ana.http.cookies["bpm_person"]
    main.verify_password = lambda p: True
    r = ana.sign_in(ANA) if next_one == "key" else ana.http.post("/login", data={"username": "admin", "password": "x"})
    assert r.headers["location"] == "/"
    copy = Browser(main)
    copy.http.cookies.set("bpm_person", cookie)
    assert copy.get("/api/memories").status_code == 401 and ben.get("/api/memories").status_code == 200


def test_only_a_person_that_the_server_has_checked_is_one(two):
    store, main, ana, _ = two
    who = {"person": "ana", "principal": "ana-dashboard", "sign_in": True, "grants": ["read", "write", "verify", "forget"], "projects": ["*"]}
    for assurance in ("self-declared", None):
        store.answer = {"/person": (200, {**who, "assurance": assurance})}
        assert Browser(main).sign_in(ANA).headers["location"] == "/login?error=server"
        r = ana.get("/api/memories")
        assert r.status_code == 503 and SECRET not in r.text


def test_who_signed_out_while_the_server_was_asked_gets_no_answer(two, monkeypatch):
    _, main, ana, _ = two
    ask = main._ask_server

    async def and_signs_out(method, path, *rest, **kw):
        answer = await ask(method, path, *rest, **kw)
        main.people.end_all("ana")
        return answer
    monkeypatch.setattr(main, "_ask_server", and_signs_out)
    r = ana.get("/api/memories")
    assert r.status_code == 401 and SECRET not in r.text


def test_sign_out_everywhere_ends_this_persons_sessions_only(two):
    _, main, ana, ben = two
    phone = Browser(main)
    phone.sign_in(ANA)
    assert ana.send("POST", "/logout/everywhere").status_code == 200
    assert phone.get("/api/memories").status_code == ana.get("/api/memories").status_code == 401
    assert ben.get("/api/memories").status_code == 200
    assert not main.backend_errors.echoes_credential("x" + ANA) and main.backend_errors.echoes_credential("x" + BEN)


@pytest.mark.parametrize("after,over", [(11 * 3600, False), (12 * 3600 + 1, True)])
def test_it_ends_when_it_is_not_used(two, monkeypatch, after, over):
    _, main, ana, _ = two
    now = main.people.time.time()
    monkeypatch.setattr(main.people, "_now", lambda: now + after)
    assert (ana.get("/api/memories").status_code == 401) is over


def test_it_ends_after_seven_days_in_any_case(two, monkeypatch):
    _, main, ana, _ = two
    now = main.people.time.time()
    for h in range(6, 24 * 7, 6):
        monkeypatch.setattr(main.people, "_now", lambda: now + h * 3600)
        assert ana.get("/api/projects").status_code == 200, h
    monkeypatch.setattr(main.people, "_now", lambda: now + 24 * 7 * 3600 + 1)
    assert ana.get("/api/projects").status_code == 401


@pytest.mark.parametrize("now_is", [None, ("ana", False), ("ben", True), (None, False)])
def test_a_key_that_is_taken_away_or_given_to_another_ends_the_session(two, now_is):
    store, main, ana, _ = two
    if now_is:
        store.people[ANA] = now_is
    else:
        del store.people[ANA]
    assert ana.get("/api/memories").status_code == 401
    store.people[ANA] = ("ana", True)
    assert ana.get("/api/memories").status_code == 401, "the session is gone, not only refused"
    r = ana.get("/memories")
    assert r.status_code == 307 and r.headers["location"] == "/login"


def test_a_server_that_does_not_answer_ends_nothing_and_shows_nothing(two):
    store, _, ana, _ = two
    store.down = True
    r = ana.get("/api/memories")
    assert r.status_code == 503 and SECRET not in r.text and SHARED not in r.text
    assert ana.get("/memories").status_code == 503
    store.down = False
    assert SECRET in ana.get("/api/memories").text


def test_one_person_cannot_fill_the_table_of_sessions(load):
    main = load(FakeTeam(*records()))
    first = Browser(main)
    first.sign_in(ANA)
    ben = Browser(main)
    ben.sign_in(BEN)
    for _ in range(main.people.MAX_PER_PERSON):
        Browser(main).sign_in(ANA)
    assert len(main.people._sessions) == main.people.MAX_PER_PERSON + 1
    assert first.get("/api/memories").status_code == 401 and ben.get("/api/memories").status_code == 200


# ── The front door's header and the read token ──────────────────────────────

def test_the_front_doors_header_only_opens_the_sign_in_page(load, monkeypatch):
    store = FakeTeam(*records())
    main = load(store)
    monkeypatch.setattr(main, "TRUSTED_HEADER", "x-front-door")
    monkeypatch.setattr(main, "get_trusted_header_user", lambda request: "admin" if request.headers.get("x-front-door") == "admin" else None)
    b = Browser(main)
    door = {"x-front-door": "admin"}
    assert b.get("/memories", **door).headers["location"] == "/login"
    assert b.get("/api/memories", **door).status_code == 401
    assert 'name="key"' in b.get("/login", **door).text and 'name="password"' not in b.get("/login", **door).text
    assert b.sign_in(ANA).status_code == 403 and b.get("/login").status_code == 403  # not through the front door
    r = b.http.post("/login/key", data={"key": ANA}, headers={**LOCAL, **door})
    assert r.headers["location"] == "/"
    assert SECRET in b.get("/api/memories", **door).text
    assert b.get("/api/memories").status_code == 401  # both are needed


def test_the_read_token_stays_nobody_in_particular(load, tmp_path):
    f = tmp_path / "t"
    f.write_text("r" * 40)
    f.chmod(0o600)
    store = FakeTeam(*records())
    ana = Browser(load(store, DASHBOARD_READ_TOKEN_FILE=str(f)))
    ana.sign_in(ANA)
    r = ana.get("/api/recent", authorization="Bearer " + "r" * 40)
    assert r.status_code == 200 and SHARED in r.text and SECRET not in r.text


# ── The pages ───────────────────────────────────────────────────────────────

PAGES = [p for p in READS if not p.startswith("/api")]


def test_no_page_runs_a_script_that_the_policy_does_not_name(two):
    _, _, ana, _ = two
    seen = set()
    for path in [*PAGES, "/login"]:
        r = ana.get(path) if path != "/login" else Browser(ana.main).get(path)
        policy = {d.split()[0]: d.split()[1:] for d in r.headers["content-security-policy"].split(";") if d.strip()}
        nonce = [v for v in policy["script-src"] if v.startswith("'nonce-")][0][7:-1]
        assert policy["script-src"] == ["'self'", f"'nonce-{nonce}'"] and nonce not in seen
        seen.add(nonce)
        assert policy["default-src"] == policy["connect-src"] == policy["form-action"] == policy["frame-ancestors"] == ["'self'"]
        assert policy["object-src"] == policy["base-uri"] == ["'none'"]
        for tag in re.findall(r"<script\b[^>]*>", r.text, re.IGNORECASE):
            assert "src=" in tag or f'nonce="{nonce}"' in tag, (path, tag)
        assert not re.search(r"""<[^>]+\son[a-z]+\s*=\s*["']""", r.text), path
        assert r.headers["cache-control"] == "no-store", path
    assert ana.get("/api/memories").headers["cache-control"] == "no-store"
    assert "no-store" not in ana.get("/static/vendor/chart-4.4.7.umd.js").headers.get("cache-control", "")


def test_the_pages_say_who_is_signed_in(two):
    _, _, ana, _ = two
    text = re.sub(r"\s+", " ", ana.get("/memories").text)
    assert "Signed in as ana" in text and "Sign out everywhere" in text and "READ_ONLY = false" in text
    note = text[text.index('id="team-note"'):][:900]
    assert "your own" in note and "shared" in note and "not encrypted" in note and "whoever runs the server" in note
    assert ANA not in text


def test_a_name_with_markup_stays_text(load):
    store = FakeTeam(*records())
    store.people[ANA] = ('<img src=x>"', True)
    b = Browser(load(store))
    b.sign_in(ANA)
    assert "<img src=x>" not in b.get("/memories").text


def test_the_log_has_no_key(two, caplog):
    store, _, ana, _ = two
    Browser(ana.main).sign_in("wrong" * 9)
    store.down = True
    ana.get("/api/memories")
    for key in (ANA, BEN, "wrong" * 9, json.dumps(ana.http.cookies["bpm_person"])[1:-1]):
        assert key not in caplog.text


# ── A tab that was made for somebody else ───────────────────────────────────

TAB = r"""
const { readFileSync } = require('node:fs'), vm = require('node:vm');
const [file, what] = process.argv.slice(1), sent = [], heard = [], ready = [];
const el = () => ({ style: {}, kids: ['private text'], setAttribute() {}, addEventListener() {}, appendChild(k) { this.kids.push(k); }, replaceChildren(...k) { this.kids = k; } });
const links = Object.fromEntries(['logout', 'logout-everywhere'].map(id => [id, { addEventListener(_, f) { this.click = f; } }]));
const body = el(), answer = { status: what.startsWith('signed-out') ? 401 : 409, clone: () => ({ json: async () => ({ error: 'Another person', other_person: true }) }) };
class BroadcastChannel { postMessage(m) { sent.push(m); } addEventListener(_, f) { heard.push(f); } }
const box = { Headers, Object, BroadcastChannel, PAGE: 'page-of-ana', BASE: '', location: {}, confirm: () => true, alert() {},
  document: { body, createElement: el, createTextNode: t => t, addEventListener(_, f) { ready.push(f); }, getElementById: id => links[id] } };
box.window = box; box.fetch = async () => answer;
vm.runInNewContext(readFileSync(file, 'utf8'), box);
(async () => {
  ready.forEach(f => f());
  if (what === 'same') heard.forEach(f => f({ data: 'page-of-ana' }));
  else if (what === 'other-tab') heard.forEach(f => f({ data: 'page-of-ben' }));
  else if (what === 'signs-out-there') heard.forEach(f => f({ data: 'signed out' }));
  else if (what === 'signs-out-here') links.logout.click();
  else if (what === 'signs-out-everywhere') { answer.status = 200; answer.ok = true; links['logout-everywhere'].click(); }
  else await box.fetch('/api/memories');
  await new Promise(r => setTimeout(r, 20));
  if (what === 'signed-out-then-other') heard.forEach(f => f({ data: 'page-of-ben' }));
  console.log(JSON.stringify({ kept: body.kids.includes('private text'), bar: body.kids.some(k => k.kids), sent }));
})();
"""


@pytest.mark.parametrize("what,kept,bar", [("answer", False, True), ("other-tab", False, True), ("same", True, False), ("signed-out", True, True), ("signed-out-then-other", False, True), ("signs-out-there", False, True),
                                           ("signs-out-here", True, False), ("signs-out-everywhere", True, False)])
def test_a_tab_made_for_somebody_else_is_emptied(what, kept, bar):
    """With an answer of 409, and without any request when a page of another sign-in opens in the same browser, or somebody
    signs out in another tab. An answer of 401 alone keeps the page, so that a text being typed is not lost."""
    script = pathlib.Path(__file__).parent.parent / "app/static/team.js"
    out = json.loads(subprocess.run(["node", "-e", TAB, str(script), what], capture_output=True, text=True, check=True, timeout=30).stdout)
    assert out == {"kept": kept, "bar": bar, "sent": ["page-of-ana"] + (["signed out"] if what in ("signs-out-here", "signs-out-everywhere") else [])}
