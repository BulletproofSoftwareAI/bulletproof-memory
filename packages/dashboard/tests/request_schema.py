"""Checks a request against what the memory server accepts (person_requests.schema.json, written by
packages/mcp-server/tests/person-request-schema.test.ts from the server's own schemas).

Knows the words that file uses, and no others: an unknown one is an error, never a pass.
"""
import json
import pathlib
import re

SCHEMAS = json.loads((pathlib.Path(__file__).parent / "person_requests.schema.json").read_text())
TYPES = {"object": dict, "array": list, "string": str, "boolean": bool, "integer": int, "number": (int, float)}
SKIPPED = {"$schema", "format"}  # a format comes with its pattern


def fits(schema, v):
    """Whether the value fits the schema."""
    for word, rule in sorted(schema.items(), key=lambda w: w[0] != "type"):  # the other words expect the type
        if word == "type":
            ok = isinstance(v, TYPES[rule]) and (rule == "boolean" or not isinstance(v, bool))
        elif word in ("anyOf", "oneOf"):
            n = sum(fits(s, v) for s in rule)
            ok = n == 1 if word == "oneOf" else n > 0
        elif word == "const":
            ok = v == rule
        elif word == "enum":
            ok = v in rule
        elif word == "required":
            ok = all(k in v for k in rule)
        elif word == "properties":
            ok = all(fits(s, v[k]) for k, s in rule.items() if k in v)
        elif word == "propertyNames":
            ok = all(fits(rule, k) for k in v)
        elif word == "additionalProperties":
            extra = [v[k] for k in v if k not in schema.get("properties", {})]
            ok = not extra if rule is False else all(fits(rule, x) for x in extra)
        elif word == "items":
            ok = all(fits(rule, x) for x in v)
        elif word in ("minLength", "minItems"):
            ok = len(v) >= rule
        elif word in ("maxLength", "maxItems"):
            ok = len(v) <= rule
        elif word == "minimum":
            ok = v >= rule
        elif word == "maximum":
            ok = v <= rule
        elif word == "pattern":
            ok = re.search(rule, v, re.ASCII) is not None
        elif word in SKIPPED:
            continue
        else:
            raise AssertionError(f"request_schema.py does not know {word!r}")
        if not ok:
            return False
    return True


def accepted(path, body):
    """Whether the memory server's route takes this body."""
    return fits(SCHEMAS[path], json.loads(json.dumps(body)))
