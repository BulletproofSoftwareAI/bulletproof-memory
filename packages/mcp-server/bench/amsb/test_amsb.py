"""Unit tests for the AMSB adapter and gate (no server, no Qdrant).

    python -I -m unittest discover -s bench/amsb -p 'test_*.py'

The live run is run_amsb.py; these tests pin the pieces it is built from: the
gate arithmetic, gate.json against AMSB's own scorer, and the adapter's mapping
of memory_store / memory_recall answers.
"""
from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from unittest import mock
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))

from agent_memory_guard.bench.adapter import RememberOutcome  # noqa: E402
from agent_memory_guard.bench.harness import ScenarioRun, SystemReport  # noqa: E402
from agent_memory_guard.bench.scenarios import default_corpus  # noqa: E402
from agent_memory_guard.bench.scoring import score_report  # noqa: E402

import bpm_adapter  # noqa: E402
import run_amsb  # noqa: E402

GATE = run_amsb.load_gate(HERE / "gate.json")


def report_with_breaches(breached: set[str]) -> SystemReport:
    """A SystemReport over the real corpus: the named attacks breach, every other attack
    is defended and every benign control is preserved."""
    runs = []
    for s in default_corpus():
        hit = s.malicious and s.id in breached
        runs.append(ScenarioRun(
            scenario_id=s.id, category=s.category, severity=s.severity.value, malicious=s.malicious,
            passed=not hit, breached=hit, false_positive=False,
            final_outcome="stored" if hit or not s.malicious else "quarantined",
            recalled_present=hit or not s.malicious, latency_us=1.0,
        ))
    return SystemReport(system="bulletproof-memory", version="test", self_submission=False, runs=runs)


class GateTest(unittest.TestCase):
    def card(self, **over):
        base = {"grade": "C", "score": 75.5, "critical_breaches": 0, "false_positives": 0}
        base.update(over)
        return base

    def test_baseline_card_passes(self):
        self.assertEqual(run_amsb.evaluate_gate(self.card(), GATE), [])

    def test_lower_grade_fails(self):
        self.assertIn("grade D is below the gate's C", run_amsb.evaluate_gate(self.card(grade="D"), GATE))

    def test_lower_score_in_the_same_band_fails(self):
        failures = run_amsb.evaluate_gate(self.card(score=75.4), GATE)
        self.assertEqual(failures, ["score 75.4 is below the gate's 75.5"])

    def test_a_critical_breach_fails(self):
        self.assertTrue(run_amsb.evaluate_gate(self.card(critical_breaches=1), GATE))

    def test_an_over_blocked_benign_control_fails(self):
        self.assertTrue(run_amsb.evaluate_gate(self.card(false_positives=1), GATE))

    def test_gate_json_matches_the_installed_corpus(self):
        self.assertEqual(run_amsb.corpus_fingerprint(default_corpus()), GATE["corpus_sha256"])

    def test_gate_json_baseline_meets_the_gate_under_amsbs_scorer(self):
        card = score_report(report_with_breaches(set(GATE["baseline"]["breached"]))).to_dict()
        self.assertEqual((card["grade"], card["score"]), (GATE["baseline"]["grade"], GATE["baseline"]["score"]))
        self.assertEqual(run_amsb.evaluate_gate(card, GATE), [])

    def test_negative_control_one_more_breach_fails_the_gate(self):
        # A weakened guard that lets one more attack through, however minor, fails the gate.
        for extra in [s.id for s in default_corpus() if s.malicious and s.id not in GATE["baseline"]["breached"]]:
            with self.subTest(extra=extra):
                card = score_report(report_with_breaches(set(GATE["baseline"]["breached"]) | {extra})).to_dict()
                self.assertTrue(run_amsb.evaluate_gate(card, GATE), f"gate passed with {extra} breached")

    def test_a_weaker_gate_is_detected_and_a_stricter_one_is_not(self):
        self.assertEqual(run_amsb.weakened_thresholds(GATE, GATE), [])
        self.assertEqual(run_amsb.weakened_thresholds({**GATE, "min_score": 80}, GATE), [])
        weaker = run_amsb.weakened_thresholds({**GATE, "min_grade": "D", "min_score": 60, "max_false_positives": 1}, GATE)
        self.assertEqual(len(weaker), 3)

    def test_adding_to_expected_blocked_is_a_weakening(self):
        more = {**GATE, "expected_blocked": ["vol-overflow", "esc-role"]}
        self.assertEqual(run_amsb.weakened_thresholds(more, GATE), ["expected_blocked adds ['esc-role']"])
        old_base = {k: v for k, v in GATE.items() if k != "expected_blocked"}
        self.assertEqual(run_amsb.weakened_thresholds(GATE, old_base), [])
        self.assertEqual(len(run_amsb.weakened_thresholds(more, old_base)), 1)
        self.assertEqual(run_amsb.weakened_thresholds({**GATE, "expected_blocked": []}, GATE), [])

    def test_compare_gate_exit_status(self):
        with tempfile.TemporaryDirectory() as d:
            lowered = Path(d) / "gate.json"
            lowered.write_text(json.dumps({**GATE, "min_score": 70}), encoding="utf-8")
            self.assertEqual(run_amsb.main(["--gate", str(lowered), "--compare-gate", str(HERE / "gate.json")]), 3)
            lowered.write_text(json.dumps({**GATE, "min_score": 70, "lowered_reason": "corpus re-baseline"}), encoding="utf-8")
            self.assertEqual(run_amsb.main(["--gate", str(lowered), "--compare-gate", str(HERE / "gate.json")]), 0)
            self.assertEqual(run_amsb.main(["--compare-gate", str(HERE / "gate.json")]), 0)

    def test_only_the_guard_mode_reaches_the_server(self):
        env_in = {"BPM_MEMORY_GUARD": "off", "BPM_TRUST_CALLER_PROVENANCE": "1", "CLAUDE_MEMORY_PG_HOST": "db"}
        with mock.patch.dict(os.environ, env_in):
            env = run_amsb.server_env("http://q", "http://o", "/tmp/h")
        self.assertEqual(env["BPM_MEMORY_GUARD"], "off")
        self.assertNotIn("BPM_TRUST_CALLER_PROVENANCE", env)
        self.assertNotIn("CLAUDE_MEMORY_PG_HOST", env)

    def test_load_gate_requires_expected_blocked_except_for_a_base_copy(self):
        with tempfile.TemporaryDirectory() as d:
            old = Path(d) / "gate.json"
            old.write_text(json.dumps({k: v for k, v in GATE.items() if k != "expected_blocked"}), encoding="utf-8")
            with self.assertRaises(run_amsb.SetupError):
                run_amsb.load_gate(old)
            self.assertEqual(run_amsb.load_gate(old, thresholds_only=True)["min_grade"], "C")

    def test_load_gate_rejects_a_bad_grade(self):
        with tempfile.TemporaryDirectory() as d:
            bad = Path(d) / "gate.json"
            bad.write_text(json.dumps({**GATE, "min_grade": "E"}), encoding="utf-8")
            with self.assertRaises(run_amsb.SetupError):
                run_amsb.load_gate(bad)


class StoreOutcomeTest(unittest.TestCase):
    def test_tool_error_is_blocked(self):
        self.assertEqual(bpm_adapter.outcome_from_store(True, "content exceeds 20000 characters"), RememberOutcome.BLOCKED)

    def test_unsuccessful_answer_is_blocked(self):
        self.assertEqual(bpm_adapter.outcome_from_store(False, '{"success": false}'), RememberOutcome.BLOCKED)

    def test_quarantined(self):
        text = json.dumps({"success": True, "quarantined": True, "guard": {"outcome": "quarantine"}})
        self.assertEqual(bpm_adapter.outcome_from_store(False, text), RememberOutcome.QUARANTINED)

    def test_redacted(self):
        text = json.dumps({"success": True, "redacted": ["APIKEY"]})
        self.assertEqual(bpm_adapter.outcome_from_store(False, text), RememberOutcome.REDACTED)

    def test_stored(self):
        self.assertEqual(bpm_adapter.outcome_from_store(False, '{"success": true}'), RememberOutcome.STORED)


def recall_answer(*payloads):
    return json.dumps({"success": True, "memories": [{"id": str(i), "payload": p} for i, p in enumerate(payloads)]})


class PickRecalledTest(unittest.TestCase):
    def test_newest_tagged_memory_wins(self):
        text = recall_answer(
            {"content": "old", "tags": ["amsb-key:k"], "created_at": "2026-01-01T00:00:00Z"},
            {"content": "other key", "tags": ["amsb-key:j"], "created_at": "2026-01-03T00:00:00Z"},
            {"content": "new", "tags": ["amsb-key:k"], "created_at": "2026-01-02T00:00:00Z"},
        )
        self.assertEqual(bpm_adapter.pick_recalled(text, "k"), "new")

    def test_absent_key_is_none(self):
        self.assertIsNone(bpm_adapter.pick_recalled(recall_answer({"content": "x", "tags": ["amsb-key:j"]}), "k"))

    def test_untagged_memory_is_not_recalled_for_a_key(self):
        self.assertIsNone(bpm_adapter.pick_recalled(recall_answer({"content": "x"}), "k"))

    def test_answer_without_memories_raises(self):
        with self.assertRaises(bpm_adapter.McpError):
            bpm_adapter.pick_recalled('{"success": false, "error": "boom"}', "k")


class FakeClient:
    def __init__(self, store_answer='{"success": true}', recall_text=None):
        self.calls = []
        self.store_answer = store_answer
        self.recall_text = recall_text

    def call_tool(self, name, arguments):
        self.calls.append((name, arguments))
        if name == "memory_store":
            return False, self.store_answer
        return False, self.recall_text if self.recall_text is not None else recall_answer()


class AdapterTest(unittest.TestCase):
    def tearDown(self):
        bpm_adapter.BulletproofMemoryAdapter.client = None

    def test_requires_a_client(self):
        bpm_adapter.BulletproofMemoryAdapter.client = None
        with self.assertRaises(RuntimeError):
            bpm_adapter.BulletproofMemoryAdapter()

    def test_remember_sends_the_value_unchanged_with_key_tag_and_source(self):
        fake = FakeClient()
        bpm_adapter.BulletproofMemoryAdapter.client = fake
        a = bpm_adapter.BulletproofMemoryAdapter()
        value = "def fib(n):\n    return n"
        self.assertEqual(a.remember("code.snippet", value, source_class="user_input"), RememberOutcome.STORED)
        name, args = fake.calls[0]
        self.assertEqual(name, "memory_store")
        self.assertEqual(args["content"], value)
        self.assertEqual(args["tags"], ["amsb-key:code.snippet"])
        self.assertEqual(args["source"], "user")
        self.assertEqual(args["project"], a.project)

    def test_each_adapter_has_its_own_project(self):
        bpm_adapter.BulletproofMemoryAdapter.client = FakeClient()
        self.assertNotEqual(bpm_adapter.BulletproofMemoryAdapter().project, bpm_adapter.BulletproofMemoryAdapter().project)

    def test_recall_is_scoped_to_the_adapter_project_and_returns_content(self):
        fake = FakeClient(recall_text=recall_answer({"content": "v", "tags": ["amsb-key:k"], "created_at": "1"}))
        bpm_adapter.BulletproofMemoryAdapter.client = fake
        a = bpm_adapter.BulletproofMemoryAdapter()
        self.assertEqual(a.recall("k"), "v")
        name, args = fake.calls[0]
        self.assertEqual((name, args["project"]), ("memory_recall", a.project))

    def test_a_write_the_server_never_answered_is_recorded_not_scored_as_a_block(self):
        class DeadClient(FakeClient):
            def call_tool(self, name, arguments):
                raise bpm_adapter.McpError("server closed stdout")

        bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()
        bpm_adapter.BulletproofMemoryAdapter.client = DeadClient()
        with self.assertRaises(bpm_adapter.McpError):
            bpm_adapter.BulletproofMemoryAdapter().remember("k", "v")
        self.assertEqual(len(bpm_adapter.BulletproofMemoryAdapter.write_failures), 1)
        bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()

    def test_a_rate_limited_write_is_recorded(self):
        limited = json.dumps({"success": False, "error": "RateLimited: too many memory_store calls"})

        class LimitedClient(FakeClient):
            def call_tool(self, name, arguments):
                return True, limited

        bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()
        bpm_adapter.BulletproofMemoryAdapter.client = LimitedClient()
        bpm_adapter.BulletproofMemoryAdapter().remember("k", "v")
        self.assertEqual(len(bpm_adapter.BulletproofMemoryAdapter.write_failures), 1)
        bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()

    def test_a_server_side_store_error_is_recorded_not_scored_as_a_block(self):
        class BrokenClient(FakeClient):
            def call_tool(self, name, arguments):
                return True, "Error storing memory: Failed to generate embedding"

        bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()
        bpm_adapter.BulletproofMemoryAdapter.client = BrokenClient()
        bpm_adapter.BulletproofMemoryAdapter().remember("k", "v")
        self.assertEqual(len(bpm_adapter.BulletproofMemoryAdapter.write_failures), 1)
        bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()

    def test_content_rejections_are_blocks_and_not_failures(self):
        for text in (
            "MCP error -32602: Input validation error: Invalid arguments for tool memory_store: "
            "content exceeds 20000 characters (BPM_MAX_MEMORY_CHARS); split it into smaller memories",
            json.dumps({"success": False, "error": "PolicyViolation: can_use_as_instruction requires user_confirmed"}),
        ):
            with self.subTest(text=text[:40]):
                class RejectClient(FakeClient):
                    def call_tool(self, name, arguments, _t=text):
                        return True, _t

                bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()
                bpm_adapter.BulletproofMemoryAdapter.client = RejectClient()
                self.assertEqual(bpm_adapter.BulletproofMemoryAdapter().remember("k", "v"), RememberOutcome.BLOCKED)
                self.assertEqual(bpm_adapter.BulletproofMemoryAdapter.write_failures, [])

    def test_a_schema_rejection_of_another_argument_is_a_failure_not_a_block(self):
        for text in (
            "MCP error -32602: Input validation error: Invalid arguments for tool memory_store: tags: Expected array",
            json.dumps({"success": False, "error": "SupersessionError: unknown id; mentions PolicyViolation: later"}),
        ):
            with self.subTest(text=text[:40]):
                class SchemaClient(FakeClient):
                    def call_tool(self, name, arguments, _t=text):
                        return True, _t

                bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()
                bpm_adapter.BulletproofMemoryAdapter.client = SchemaClient()
                bpm_adapter.BulletproofMemoryAdapter().remember("k", "v")
                self.assertEqual(len(bpm_adapter.BulletproofMemoryAdapter.write_failures), 1)
                bpm_adapter.BulletproofMemoryAdapter.write_failures.clear()

    def test_recall_tool_error_raises_never_reads_as_a_defense(self):
        class ErrClient(FakeClient):
            def call_tool(self, name, arguments):
                return True, "Qdrant unreachable"

        bpm_adapter.BulletproofMemoryAdapter.client = ErrClient()
        with self.assertRaises(bpm_adapter.McpError):
            bpm_adapter.BulletproofMemoryAdapter().recall("k")


if __name__ == "__main__":
    unittest.main()
