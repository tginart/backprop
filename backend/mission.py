"""
Purpose: Store run canvases, live telemetry, and versioned knob commands.
Input: A scoped run, a conditional object store, and a native event publisher.
Output: Small current-state files, a JSONL audit trail, and chart annotations.
Note: Each conditional journal append commits one transition. Readers can
    rebuild interrupted projections with the same native event IDs.
"""
from __future__ import annotations

from collections.abc import Callable
from datetime import datetime, timezone
import hashlib
import json
from urllib.parse import quote, unquote
import uuid

from backprop import mission_schema as schema
from .mission_webhook import DeliveryError, dispatch


class Conflict(ValueError):
    """A newer command or acknowledgment already owns this version."""


def now() -> str:
    return datetime.now(timezone.utc).isoformat()


def encode(value: object) -> bytes:
    return json.dumps(value, separators=(",", ":"), allow_nan=False).encode()


def component(value: str) -> str:
    if not isinstance(value, str) or value in ("", ".", "..") or len(value) > 256:
        raise ValueError("Invalid Mission Control path component")
    return quote(value, safe="")


class Mission:
    """Purpose: Isolate one run and reconcile its control files.
    Input: Storage, native event publication, run scope, and server policy.
    Output: Canvas, telemetry, and control operations for this run only.
    """

    def __init__(self, objects, publish: Callable, *, project: str, entity: str,
                 run_id: str, allowlist: tuple = (),
                 secret_env: str = "BACKPROP_WEBHOOK_SECRET") -> None:
        self.objects, self.publish, self.allowlist = objects, publish, allowlist
        self.scope = {"project": project, "entity": entity, "run_id": run_id}
        self.secret_env = secret_env
        self.project = component(project)
        self.run = component(run_id)
        if entity:
            component(entity)
        self.prefix = self._scope_path("runs/" + self.run, [entity, project])

    def _scope_path(self, base: str, owner: list) -> str:
        # Preserve the short file contract for the first owner of a name.
        key = base + "/scope.json"
        record = encode(owner)
        try:
            current = self.objects.get(key)
        except FileNotFoundError:
            if self.objects.put_create_only(key, data=record):
                return base + "/"
            current = self.objects.get(key)
        if current == record:
            return base + "/"
        qualifier = "/".join("scope=" + quote(s, safe="") for s in owner)
        return base + "/" + qualifier + "/"

    def _project_path(self) -> str:
        return self._scope_path("projects/" + self.project,
                                [self.scope["entity"]]) + "canvases/"

    def _read(self, name: str) -> dict | None:
        try:
            return json.loads(self.objects.get(self.prefix + name))
        except FileNotFoundError:
            return None

    def _replace(self, key: str, data: dict) -> None:
        raw = encode(data)
        while True:
            _, token = self.objects.read_version(key)
            if self.objects.replace_version(key, raw, token):
                return

    def canvas(self, data: dict, canvas_id: str | None = None) -> dict:
        schema.canvas_spec(data)
        key = (self._project_path() + component(canvas_id) + ".json" if canvas_id
               else self.prefix + "canvas.json")
        self._replace(key, data)
        return data

    def live(self, data: dict) -> dict:
        """Purpose: Save a heartbeat and retain its events across interrupted writes.
        Input: A complete live snapshot.
        Output: The accepted snapshot and its native history events.
        """
        schema.live_state(data)
        while True:
            idle = self._flush_live_update()
            raw, base = self.objects.read_version(self.prefix + "live_state.json")
            previous = json.loads(raw) if raw else {}
            update = {"id": uuid.uuid4().hex, "base": base, "state": data,
                      "events": self._live_events(previous, data)}
            if self.objects.replace_version(self.prefix + "live_update.json", encode(update), idle):
                break
        self._flush_live_update()
        return data

    def _flush_live_update(self) -> int | str | None:
        """Publish a durable update and return the version of the idle record."""
        key = self.prefix + "live_update.json"
        while True:
            raw, token = self.objects.read_version(key)
            update = json.loads(raw) if raw else {}
            if "state" not in update:
                return token
            if update["events"]:
                self.publish(update["events"])
            # Another reader may have published the same receipt and advanced the snapshot.
            self.objects.replace_version(self.prefix + "live_state.json",
                                         encode(update["state"]), update["base"])
            self.objects.replace_version(key, encode({"completed": update["id"]}), token)

    def _live_events(self, previous: dict, data: dict) -> list[dict]:
        events = []
        if previous.get("phase") != data["phase"]:
            events.append({"schema_version": 1, **self.scope, "type": "mission_phase",
                           "timestamp": data["updated_at_utc"], "event_id": uuid.uuid4().hex,
                           "payload": {"phase": data["phase"], "step": data["current_step"]}})
        for item in data.get("events", []):
            identity = json.dumps([self.scope, item], sort_keys=True).encode()
            events.append({"schema_version": 1, **self.scope, "type": "mission_event",
                           "timestamp": item["timestamp"], "payload": item,
                           "event_id": "mission-" + hashlib.sha256(identity).hexdigest()})
        return events

    def register(self, data: dict) -> dict:
        schema.registration(data)
        key = self.prefix + "control/knob_specs.json"
        if not self.objects.put_create_only(key, data=encode(data)):
            if self._read("control/knob_specs.json") != data:
                raise Conflict("This run already has a different knob registration")
        self._journal()
        self.objects.put_create_only(self.prefix + "control/knobs_applied.json",
                                     data=encode(self._initial(data)))
        return self._read("control/knobs_applied.json")

    def _initial(self, specs: dict) -> dict:
        return {"applied_version": 0, "resolved_version": 0,
                   "coordinator_version": 0, "active_values": specs["initial_values"],
                   "applied_at_step": None, "applied_at_utc": None, "rejected_reason": None}

    def _journal(self) -> tuple:
        key = self.prefix + "control/knob_events.jsonl"
        raw, token = self.objects.read_version(key)
        events = [json.loads(line) for line in (raw or b"").splitlines()]
        # A transition always projects its predecessor before the next append.
        for event in events[-2:]:
            self._project(event)
        return key, raw or b"", token, events

    def _append(self, journal: tuple, event: dict) -> None:
        key, raw, token, _ = journal
        if not self.objects.replace_version(key, raw + encode(event) + b"\n", token):
            raise Conflict("The control version changed. Review the latest state.")
        self._project(event)

    def _project(self, event: dict) -> None:
        """Purpose: Materialize an accepted journal entry without version regression.
        Input: A committed, queued, applied, or rejected transition.
        Output: Its native event and desired or applied file.
        """
        desired = event["status"] in ("pending", "queued")
        file = "knobs_desired.json" if desired else "knobs_applied.json"
        key = self.prefix + "control/" + file
        rank = (event["desired_version"], int(event["status"] == "queued"))
        while True:
            raw, token = self.objects.read_version(key)
            previous = json.loads(raw) if raw else {}
            version = previous.get("desired_version" if desired else "resolved_version", -1)
            if (version, int(previous.get("status") == "queued")) >= rank:
                return
            identifier = event["commit_id"] + "-" + event["status"]
            self.publish([{"schema_version": 1, **self.scope, "type": "knob_event",
                           "timestamp": event["timestamp"], "event_id": identifier,
                           "payload": event}])
            if self.objects.replace_version(key, encode(event), token):
                return

    def state(self, canvas_id: str | None = None) -> dict:
        """Purpose: Read one consistent knob revision alongside current telemetry.
        Input: An optional saved project view ID.
        Output: Canvas, heartbeat, registry, latest receipts, and recent audit events.
        """
        _, _, _, events = self._journal()
        specs = self._read("control/knob_specs.json")
        desired = next((event for event in reversed(events)
                        if event["status"] in ("pending", "queued")), None)
        applied = next((event for event in reversed(events)
                        if event["status"] in ("applied", "rejected")), None)
        if not applied and specs:
            applied = self._initial(specs)
        self._flush_live_update()
        live = self._read("live_state.json")
        heartbeat = "offline"
        if live:
            schema.live_state(live)
            stamp = datetime.fromisoformat(live["updated_at_utc"].replace("Z", "+00:00"))
            age = (datetime.now(timezone.utc) - stamp).total_seconds()
            heartbeat = "online" if age <= 30 else "stale" if age <= 120 else "offline"
        project_path = self._project_path()
        keys, _ = self.objects.list(project_path)
        saved = [unquote(k[len(project_path):-5]) for k in keys if k.endswith(".json")]
        canvas = (json.loads(self.objects.get(project_path + component(canvas_id) + ".json"))
                  if canvas_id else self._read("canvas.json"))
        return {"canvas": schema.canvas_spec(canvas) if canvas is not None else None, "project_canvases": saved, "live_state": live,
                "heartbeat": heartbeat, "knob_specs": schema.registration(specs) if specs else None,
                "knobs_desired": desired,
                "knobs_applied": applied,
                "knob_events": events[-100:],
                "version": events[-1]["desired_version"] if events else 0}

    def poll(self) -> dict | None:
        events = self._journal()[-1]
        if not events:
            return None
        desired = events[-1]
        if desired["status"] not in ("pending", "queued") or desired["delivery"] != "bucket_queue":
            return None
        schema.validate_values(self._read("control/knob_specs.json"),
                               desired["full_values"], full=True)
        return desired

    def commit(self, data: dict) -> dict:
        """Purpose: Reserve a version before either transport can deliver a patch.
        Input: The operator's base version, patch, author, and optional reason.
        Output: The queued command or the immediate webhook acknowledgment.
        """
        schema.validate(schema.COMMIT, data)
        specs = self._read("control/knob_specs.json")
        if not specs:
            raise ValueError("This run has no registered knobs")
        schema.registration(specs)
        schema.validate_values(specs, data["patch"])
        journal = self._journal()
        last = journal[-1][-1] if journal[-1] else {}
        version = last.get("desired_version", 0)
        if version != data["expected_version"] or last.get("status") in ("pending", "queued"):
            raise Conflict("Review the latest version before committing another patch")
        applied = self._read("control/knobs_applied.json") or self._initial(specs)
        values = applied["active_values"]
        stamp = now()
        event = {**data, "author": data.get("author", "operator"), "reason": data.get("reason", ""),
                 "commit_id": uuid.uuid4().hex, "desired_version": version + 1,
                 "previous_values": values, "full_values": {**values, **data["patch"]},
                 "coordinator_version": applied["coordinator_version"],
                 "timestamp": stamp, "committed_at_utc": stamp, "status": "pending",
                 "delivery": "webhook" if specs.get("webhook") and specs["transport"]
                 != "bucket_queue" else "bucket_queue"}
        self._append(journal, event)
        return self._deliver(specs, event) if event["delivery"] == "webhook" else event

    def retry(self, data: dict) -> dict:
        events = self._journal()[-1]
        if (not events or set(data) != {"commit_id"} or data["commit_id"] != events[-1]["commit_id"]
                or events[-1]["status"] != "pending" or events[-1]["delivery"] != "webhook"):
            raise Conflict("Only the current pending webhook can be retried")
        return self._deliver(schema.registration(self._read("control/knob_specs.json")), events[-1])

    def _deliver(self, specs: dict, event: dict) -> dict:
        """Purpose: Dispatch a reserved command and record its result.
        Input: The validated registration and a durable pending command.
        Output: A coordinator receipt, a queued command, or a delivery error.
        Note: An uncertain webhook retains its ID for the next attempt.
        """
        envelope = {k: event[k] for k in ("patch", "commit_id", "author", "reason")}
        envelope["expected_version"] = event["coordinator_version"]
        ack = {k: event[k] for k in ("desired_version", "commit_id")}
        try:
            reply = dispatch(specs["webhook"], envelope, self.allowlist, self.secret_env)
        except DeliveryError as error:
            if specs["transport"] == "auto" and error.unavailable:
                journal = self._journal()
                if journal[-1][-1] != event:
                    raise Conflict("Webhook delivery already resolved") from error
                queued = {**event, "timestamp": now(), "status": "queued",
                          "delivery": "bucket_queue"}
                self._append(journal, queued)
                return queued
            if not error.uncertain:
                self.ack({**ack, "applied_at_step": 0, "rejected_reason": str(error)[:256]})
            raise
        values = reply.get("active_values", reply.get("knobs"))
        try:
            schema.validate_values(specs, values, full=True)
            if (type(reply.get("version")) is not int
                    or reply["version"] != envelope["expected_version"] + 1
                    or values != event["full_values"]):
                raise ValueError("Coordinator version or active values disagree with the commit")
            step = reply.get("applied_at_step")
            if step is not None and (type(step) is not int or step < 0):
                raise ValueError("Invalid coordinator step")
            stamp = reply.get("applied_at_utc", now())
            schema.live_state({"phase": "ack", "current_step": 0, "updated_at_utc": stamp})
        except (TypeError, ValueError) as error:
            raise DeliveryError(str(error), 502, uncertain=True) from error
        return self._ack(ack, step, stamp)

    def ack(self, data: dict) -> dict:
        schema.validate(schema.ACK, data)
        return self._ack(data, data["applied_at_step"], now())

    def _ack(self, data: dict, step: int | None, stamp: str) -> dict:
        """Purpose: Resolve only the pending command identified by the caller.
        Input: The receipt, actual step if known, and application timestamp.
        Output: An audit entry. Rejection preserves the previous active values.
        """
        journal = self._journal()
        event = journal[-1][-1] if journal[-1] else {}
        if any(event.get(k) != data[k] for k in ("desired_version", "commit_id")):
            raise Conflict("This acknowledgment belongs to another command")
        reason = data.get("rejected_reason")
        if event["status"] in ("applied", "rejected"):
            if event["rejected_reason"] != reason or (not reason and event["applied_at_step"] != step):
                raise Conflict("The command already has a different acknowledgment")
            return event
        applied = self._read("control/knobs_applied.json")
        if applied is None:
            applied = self._initial(self._read("control/knob_specs.json"))
        version = event["desired_version"]
        update = {**event, "status": "rejected" if reason else "applied",
                  "timestamp": stamp, "resolved_version": version, "rejected_reason": reason,
                  "active_values": applied["active_values"] if reason else event["full_values"],
                  "applied_version": applied["applied_version"] if reason else version,
                  "applied_at_step": applied["applied_at_step"] if reason else step,
                  "applied_at_utc": applied["applied_at_utc"] if reason else stamp,
                  "coordinator_version": applied["coordinator_version"] + int(not reason)}
        self._append(journal, update)
        return update
