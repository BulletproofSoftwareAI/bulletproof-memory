"""What a delete leaves out of a memory's text because the program wrote it: the dashboard has the same fields and
values as the server. Both are compared with one record (packages/mcp-server/tests/fixtures/program-values.json,
packages/mcp-server/tests/program-text.test.ts)."""
import json
import pathlib

from app import main

RECORD = json.loads((pathlib.Path(__file__).parents[2] / "mcp-server/tests/fixtures/program-values.json").read_text())


def test_the_lists_are_the_ones_on_record():
    assert sorted(main._PROGRAM_FIELDS) == RECORD["program_fields"]
    assert sorted(main._ID_FIELDS) == RECORD["id_fields"]
    assert sorted(main._TIME_FIELDS) == RECORD["time_fields"]
    assert {path: sorted(texts) for path, texts in main._PROGRAM_TEXTS.items()} == RECORD["program_texts"]


def test_a_value_is_the_programs_only_in_its_field_and_only_whole():
    key, when = "7c9e6679-7425-40de-944b-e07fc1f90ae7", "2026-12-22T21:00:00.123456+00:00"
    assert [main._is_program_value(*x) for x in [("superseded_by", key), ("last_used", when), ("verification_history.date", when), ("transfer_reason", "3 recalls in 40h"), ("tags", "consolidated")]] == [True] * 5
    assert [main._is_program_value(*x) for x in [("notes", key), ("superseded_by", f"see {key}"), ("notes", when), ("last_used", "at noon"), ("transfer_reason", "3 recalls in 40h, he said"), ("domain", "consolidated"), ("steps.rev", key)]] == [False] * 7
    assert main._strings_in({"guard": {"policy": {"name": "a text"}}, "steps": [{"guard": "a text of somebody", "cold_status": "soft_deleted"}]}) == ["a text of somebody", "soft_deleted"]
