"""
Purpose: Define the version 1 Mission Control file and request formats.
Input: JSON documents from a run, operator, or coordinator.
Output: Validated documents, or an error that identifies the invalid field.
"""
from __future__ import annotations

from datetime import datetime, timedelta
from fractions import Fraction
import json
from urllib.parse import urlsplit

from jsonschema import Draft202012Validator, validators


MAX_SAFE_INTEGER = 2**53 - 1
STRICT_VALIDATOR = validators.extend(
    Draft202012Validator, type_checker=Draft202012Validator.TYPE_CHECKER.redefine(
        "integer", lambda checker, value: type(value) is int))


def _object(fields: dict, required: str = "") -> dict:
    return {"type": "object", "properties": fields, "required": required.split(),
            "additionalProperties": False}


def _array(items: dict, limit: int) -> dict:
    return {"type": "array", "items": items, "maxItems": limit}


TEXT = {"type": "string", "maxLength": 4096}
NAME = {"type": "string", "minLength": 1, "maxLength": 256}
ID = {"type": "string", "pattern": "^[A-Za-z0-9_-]{1,80}$"}
UINT = {"type": "integer", "minimum": 0, "maximum": 9007199254740991}
POSITIVE = {"type": "integer", "minimum": 1, "maximum": 256}
NAMES = {**_array(NAME, 128), "minItems": 1, "uniqueItems": True}
GRID = _object({"x": UINT, "y": {**UINT, "maximum": 10000}, "w": POSITIVE,
                "h": POSITIVE}, "x y w h")
COMMON = {"id": ID, "grid": GRID, "title": NAME, "pinned": {"type": "boolean"}}
WIDGET_FIELDS = {
    "stat_card": ({"source": {"enum": ["live", "metrics"]}, "value_path": NAME,
                   "delta_path": NAME, "sparkline_path": NAME}, "value_path"),
    "progress_bar": ({"source": {"const": "live"}, "value_path": NAME,
                      "target_path": NAME, "subtitle_path": NAME}, "value_path target_path"),
    "timeseries": ({"source": {"const": "metrics"}, "keys": NAMES,
                    "show_knob_annotations": {"type": "boolean"}}, "keys"),
    "node_grid": ({"source": {"enum": ["live", "tables"]}, "items_path": NAME,
                   "columns": NAMES}, "items_path"),
    "event_log": ({"source": {"enum": ["events", "live"]}, "items_path": NAME}, ""),
    "control_panel": ({}, ""),
    "markdown": ({"text": {**TEXT, "maxLength": 32000}}, "text"),
}
WIDGET_FIELDS["table"] = WIDGET_FIELDS["node_grid"]
CANVAS = _object({
    "schema_version": {"const": 1}, "title": NAME,
    "refresh_interval_s": {"type": "number", "minimum": 1, "maximum": 3600},
    "layout": _object({"columns": {**POSITIVE, "maximum": 24},
                       "row_height_px": {**POSITIVE, "minimum": 16}}, "columns row_height_px"),
    "widgets": _array({"oneOf": [_object(
        {**COMMON, "type": {"const": kind}, **fields}, "id type grid title " + required
    ) for kind, (fields, required) in WIDGET_FIELDS.items()]}, 128),
}, "schema_version title layout widgets")
KNOB = _object({
    "name": NAME, "kind": {"enum": ["int", "float", "bool", "enum"]},
    "min": {"type": "number"}, "max": {"type": "number"},
    "step": {"type": "number", "exclusiveMinimum": 0}, "choices": NAMES,
    "group": NAME, "unit": NAME, "description": TEXT,
}, "name kind")
WEBHOOK = _object({
    "url": NAME, "secret_env_var": {"type": "string", "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,127}$"},
    "timeout_s": {"type": "number", "exclusiveMinimum": 0, "maximum": 30},
}, "url")
REGISTRATION = _object({
    "schema_version": {"const": 1}, "transport": {"enum": ["webhook", "bucket_queue", "auto"]},
    "webhook": WEBHOOK, "specs": {**_array(KNOB, 128), "minItems": 1},
    "initial_values": {"type": "object"},
}, "schema_version transport specs initial_values")
COMMIT = _object({"expected_version": UINT, "patch": {"type": "object", "minProperties": 1},
                  "author": NAME, "reason": TEXT}, "expected_version patch")
LIVE = {"type": "object", "properties": {"updated_at_utc": NAME, "phase": NAME,
        "current_step": UINT, "events": _array(_object({
            "timestamp": NAME, "message": TEXT, "kind": NAME, "id": NAME,
        }, "timestamp message"), 128)}, "required": ["updated_at_utc", "phase", "current_step"]}
ACK = _object({"desired_version": UINT, "commit_id": NAME, "applied_at_step": UINT,
               "rejected_reason": NAME}, "desired_version commit_id applied_at_step")


def validate(schema: dict, data: dict) -> dict:
    """Purpose: Check the JSON type, byte limit, and field constraints.
    Input: A schema and a JSON object.
    Output: The original object if all checks pass.
    """
    raw = json.dumps(data, allow_nan=False, ensure_ascii=False, separators=(",", ":"))
    if len(raw.encode()) > 256_000:
        raise ValueError("Mission Control document exceeds 256 KB")
    error = next(STRICT_VALIDATOR(schema).iter_errors(data), None)
    if error:
        raise ValueError(f"{error.json_path}: {error.validator} constraint failed")
    if schema is CANVAS or schema is REGISTRATION:
        if type(data["schema_version"]) is not int:
            raise ValueError("schema_version must be an integer")
    return data


def canvas_spec(data: dict) -> dict:
    validate(CANVAS, data)
    widgets = data["widgets"]
    if len({w["id"] for w in widgets}) != len(widgets):
        raise ValueError("Widget IDs must be unique")
    for widget in widgets:
        grid = widget["grid"]
        if grid["x"] + grid["w"] > data["layout"]["columns"]:
            raise ValueError(f"Widget {widget['id']} exceeds the canvas width")
    return data


def live_state(data: dict) -> dict:
    validate(LIVE, data)
    timestamps = [data["updated_at_utc"], *(e["timestamp"] for e in data.get("events", []))]
    for timestamp in timestamps:
        stamp = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
        if stamp.utcoffset() != timedelta(0):
            raise ValueError("Mission Control timestamps require UTC")
    return data


def registration(data: dict) -> dict:
    """Purpose: Check knob types, bounds, defaults, and transport metadata.
    Input: A registration document.
    Output: The validated registration.
    """
    validate(REGISTRATION, data)
    if data["transport"] == "webhook" and "webhook" not in data:
        raise ValueError("Webhook transport requires webhook.url")
    if "webhook" in data:
        url = urlsplit(data["webhook"]["url"])
        if (url.scheme not in ("https", "http") or not url.hostname or url.username
                is not None or url.password is not None or url.fragment or url.port == 0):
            raise ValueError("Invalid webhook URL")
    names = set()
    for spec in data["specs"]:
        name, kind = spec["name"], spec["kind"]
        if name in names or name in {"__proto__", "constructor", "prototype"}:
            raise ValueError(f"Invalid or duplicate knob name: {name}")
        names.add(name)
        numeric = kind in ("int", "float")
        if ("choices" in spec) != (kind == "enum"):
            raise ValueError(f"{name}: only enum knobs require choices")
        for field in {"min", "max", "step"}.intersection(spec):
            if not numeric or kind == "int" and not _is_safe_integer(spec[field]):
                raise ValueError(f"{name}: invalid {field} for {kind}")
        if "min" in spec and "max" in spec and spec["min"] > spec["max"]:
            raise ValueError(f"{name}: min exceeds max")
    validate_values(data, data["initial_values"], full=True)
    return data


def validate_values(specs: dict, values: dict, *, full: bool = False) -> None:
    """Purpose: Enforce the declared type, range, and increment for each knob.
    Input: The registration and a partial or complete set of values.
    Output: A validation error for the first invalid knob.
    """
    by_name = {spec["name"]: spec for spec in specs["specs"]}
    if not isinstance(values, dict) or (full and values.keys() != by_name.keys()):
        raise ValueError("Expected all registered knob values")
    for name, value in values.items():
        if name not in by_name:
            raise ValueError(f"Unknown knob: {name}")
        spec = by_name[name]
        kind = spec["kind"]
        if kind == "bool" and type(value) is bool:
            continue
        if kind == "enum" and value in spec["choices"]:
            continue
        if (kind == "int" and _is_safe_integer(value) or
                kind == "float" and type(value) in (int, float)):
            if spec.get("min", value) <= value <= spec.get("max", value):
                if "step" not in spec:
                    continue
                offset = Fraction(str(value)) - Fraction(str(spec.get("min", 0)))
                if offset % Fraction(str(spec["step"])) == 0:
                    continue
        raise ValueError(f"Value outside the registered {kind} specification for {name}")


def _is_safe_integer(value: object) -> bool:
    return type(value) is int and abs(value) <= MAX_SAFE_INTEGER
