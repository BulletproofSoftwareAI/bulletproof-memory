"""Which part of a text made of several belongs to which memory: the server's cases (packages/mcp-server/tests/
fixtures/sections.json, section-splits.test.ts), read by the dashboard."""
import hashlib
import json
import pathlib

import pytest

from test_edit_and_copies import env  # noqa: F401

CASES = json.loads((pathlib.Path(__file__).parents[2] / "mcp-server/tests/fixtures/sections.json").read_text())["cases"]
LINE = "\n\n---\n\n"


def _said(x) -> str:
    return x if isinstance(x, str) else x[0] * x[1]


def _sha(text) -> str:
    return "sha256:" + hashlib.sha256(text.encode()).hexdigest()


def _id(i) -> str:
    return f"00000000-0000-4000-8000-{i + 1:012d}"


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_a_part_is_taken_out_of_a_text_made_of_several(env, case):  # noqa: F811
    main = env["main"]
    fmt = next(f for f in main._SECTION_FORMATS if f[0] == case["format"])
    parts = [_said(x) for x in case.get("parts", [])]
    ids = [_id(i) for i in range(case.get("ids", len(parts)))]
    payload = {fmt[0]: True, fmt[1]: ids, "content": "".join(_said(x) for x in case["content"]) if "content" in case else main._build_sectioned(fmt, parts)}
    if case.get("digests") != "none":
        payload["section_sha256"] = [_sha(x) for x in case.get("digests", parts)]
    for i in case.get("drop", range(len(parts))):
        plan = main._plan_derived(payload, ids[i], set(), None)
        if case.get("kept") is False:
            assert plan["kind"] == "delete" and plan["inseparable"] is True
            continue
        assert plan["kind"] == "rewrite", plan
        assert plan["content"] == main._build_sectioned(fmt, parts[:i] + parts[i + 1:])
        assert [r[:2] for r in plan["removed"]] == [(ids[i], parts[i])]
        assert plan["payload"][fmt[1]] == ids[:i] + ids[i + 1:]


def test_1100_sources_without_digests(env):  # noqa: F811
    main, parts = env["main"], [f"note {i}" for i in range(1100)]
    payload = {"is_merged": True, "source_ids": [_id(i) for i in range(1100)], "content": LINE.join(parts)}
    plan = main._plan_derived(payload, _id(1), set(), None)
    assert plan["kind"] == "rewrite" and plan["content"] == LINE.join(parts[:1] + parts[2:])
    plan = main._plan_derived({**payload, "content": LINE.join(["a", *parts])}, _id(1), set(), None)
    assert plan["kind"] == "delete" and plan["inseparable"] is True


@pytest.mark.parametrize("n", [2, 10, 50])
def test_the_largest_memories_full_of_separator_lines(env, n):  # noqa: F811
    main, parts = env["main"], [LINE * (20_000 // len(LINE))] * n
    payload = {"is_merged": True, "source_ids": [_id(i) for i in range(n)], "content": LINE.join(parts), "section_sha256": [_sha(x) for x in parts]}
    plan = main._plan_derived(payload, _id(1), set(), None)
    assert plan["kind"] == "rewrite" and plan["content"] == LINE.join(parts[1:])
