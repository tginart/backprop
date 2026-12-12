"""
Purpose: Verify Mission Control at the SDK, storage, and HTTP boundaries.
Input: Isolated local and bucket installations and a loopback coordinator.
Output: Assertions about schemas, current state, receipts, and version races.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import json
from pathlib import Path
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch
from urllib import error, request

import backprop
from backprop import mission_schema as schema
from backprop_backend.bucket.objects import FileObjects
from backprop_backend.local.server import running_server
from backprop_backend.local.store import LocalStore
from backprop_backend.mission import Mission
from backprop_backend.mission_webhook import DeliveryError, _destination, parse_allowlist


SPECS = [{"name": "batch", "kind": "int", "min": 1, "max": 8},
         {"name": "rate", "kind": "float", "min": 0.05, "max": 1, "step": 0.05},
         {"name": "debug", "kind": "bool"},
         {"name": "mode", "kind": "enum", "choices": ["fast", "exact"]}]
VALUES = {"batch": 1, "rate": 0.25, "debug": False, "mode": "fast"}
REG = {"schema_version": 1, "transport": "bucket_queue", "specs": SPECS,
       "initial_values": VALUES}
CANVAS = {"schema_version": 1, "title": "Training", "layout": {"columns": 4, "row_height_px": 64},
          "widgets": [{"id": "loss", "title": "Loss", "type": "timeseries", "keys": ["loss"],
                       "grid": {"x": 0, "y": 0, "w": 4, "h": 3}}]}
PATCH = {"expected_version": 0, "patch": {"batch": 3}, "reason": "more capacity"}


class SchemaTests(unittest.TestCase):
    def test_invalid_documents(self) -> None:
        invalid = [
            (schema.registration, {**REG, "schema_version": True}),
            (schema.registration, {**REG, "webhook": {"url": "http://host", "secret": "no"}}),
            (schema.registration, {**REG, "webhook": {"url": "http://user@host"}}),
            (schema.registration, {**REG, "specs": [*SPECS, SPECS[0]]}),
            (schema.registration, {**REG, "initial_values": {"batch": 2}}),
            (schema.registration, {**REG, "specs": [{**SPECS[0], "min": 12}]}),
            (schema.canvas_spec, {**CANVAS, "widgets": CANVAS["widgets"] * 2}),
            (schema.canvas_spec, {**CANVAS, "widgets": [{**CANVAS["widgets"][0], "keys": []}]}),
            (schema.canvas_spec, {**CANVAS, "layout": {"columns": 1, "row_height_px": 60}}),
            (schema.live_state, {"phase": "train", "current_step": -1, "updated_at_utc": "x"}),
            (schema.live_state, {"phase": "train", "current_step": 1, "updated_at_utc": "2020-01-01"}),
        ]
        for validate, document in invalid:
            with self.subTest(document=document), self.assertRaises(ValueError):
                validate(document)
        for field, value in [("batch", True), ("rate", 0.11), ("batch", 1.5),
                             ("mode", "typo"), ("debug", 1), ("batch", 9), ("typo", 0)]:
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                schema.validate_values(REG, {field: value})
        schema.validate_values(REG, {"rate": 0.15})

    def test_integer_knobs_round_trip_through_browser_numbers(self) -> None:
        specs = {"specs": [{"name": "seed", "kind": "int"}]}
        limit = 2**53 - 1
        for sign in (-1, 1):
            schema.validate_values(specs, {"seed": sign * limit})
            with self.assertRaises(ValueError):
                schema.validate_values(specs, {"seed": sign * (limit + 1)})
        for bound in ("min", "max", "step"):
            spec = {**specs["specs"][0], bound: limit + 1}
            with self.subTest(bound=bound), self.assertRaises(ValueError):
                schema.registration({**REG, "specs": [spec], "initial_values": {"seed": 0}})

    def test_allowlist_checks_all_answers_without_connecting(self) -> None:
        for host in ("127.0.0.1", "169.254.169.254", "::ffff:169.254.169.254"):
            rules = () if host == "127.0.0.1" else parse_allowlist([host])
            with self.subTest(host=host), self.assertRaises(DeliveryError):
                _destination(host, 80, rules)
        answers = [(None, None, None, None, (ip, 80)) for ip in ("127.0.0.1", "169.254.1.2")]
        with patch("socket.getaddrinfo", return_value=answers), self.assertRaises(DeliveryError):
            _destination("trainer.local", 80, parse_allowlist(["trainer.local"]))

    def test_journal_repairs_interrupted_projection_and_scopes_duplicate_ids(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            objects = FileObjects(Path(root))
            native = {}
            def publish(events: list[dict]) -> None:
                for event in events:
                    self.assertEqual(native.setdefault(event["event_id"], event), event)
            mission = Mission(objects, publish, project="p", entity="e", run_id="r")
            mission.register(REG)
            with patch.object(mission, "publish", side_effect=OSError("interrupted")):
                with self.assertRaises(OSError):
                    mission.commit(PATCH)
            pending = mission.poll()
            self.assertEqual(pending["patch"], PATCH["patch"])
            self.assertEqual(len(native), 1)
            ack = {"commit_id": pending["commit_id"], "desired_version": 1, "applied_at_step": 8}
            with patch.object(mission, "publish", side_effect=OSError("interrupted")):
                with self.assertRaises(OSError):
                    mission.ack(ack)
            self.assertIsNone(mission.poll())
            self.assertEqual(mission.state()["knobs_applied"]["applied_at_step"], 8)
            self.assertEqual(len(native), 2)
            other = Mission(objects, publish, project="other", entity="e", run_id="r")
            self.assertIsNone(other.poll())
            mission.canvas(CANVAS, "saved")
            self.assertEqual(mission.state("saved")["canvas"], CANVAS)
            self.assertEqual(other.state()["project_canvases"], [])

    def test_next_heartbeat_replays_interrupted_phase_with_original_identity(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            native = {}
            attempts = []
            def publish(events: list[dict]) -> None:
                for event in events:
                    attempts.append(event["event_id"])
                    self.assertEqual(native.setdefault(event["event_id"], event), event)
                if len(attempts) == 1:
                    raise OSError("lost publication response")
            mission = Mission(FileObjects(Path(root)), publish, project="p", entity="e", run_id="r")
            live = {"phase": "warmup", "current_step": 0, "updated_at_utc": "2026-01-01T00:00:00Z"}
            with self.assertRaises(OSError):
                mission.live(live)
            mission.live({**live, "phase": "train", "current_step": 1})
            self.assertEqual(attempts[:2], [attempts[0], attempts[0]])
            self.assertEqual([event["payload"]["phase"] for event in native.values()], ["warmup", "train"])
            self.assertEqual(mission.state()["live_state"]["phase"], "train")


class CloudObjectTests(unittest.TestCase):
    """Verify cloud precondition parameters without cloud credentials."""

    def test_s3_cas_uses_etag_from_the_same_read(self) -> None:
        try:
            import boto3
            from botocore.stub import Stubber
        except ImportError:
            self.skipTest("S3 contract requires boto3")
        from backprop_backend.bucket.objects import S3Objects
        client = boto3.client("s3", region_name="us-east-1",
                              aws_access_key_id="test", aws_secret_access_key="test")
        store = S3Objects("test", "prefix", client=client)
        key = {"Bucket": "test", "Key": "prefix/run"}
        with Stubber(client) as stub:
            stub.add_client_error("get_object", "NoSuchKey", http_status_code=404,
                                  expected_params=key)
            self.assertEqual(store.read_version("run"), (None, None))
            stub.add_response("put_object", {}, {**key, "Body": b"v0", "IfNoneMatch": "*"})
            self.assertTrue(store.replace_version("run", b"v0", None))
            stub.add_response("get_object", {"Body": io.BytesIO(b"v0"), "ETag": '"tag"'}, key)
            raw, version = store.read_version("run")
            self.assertEqual(raw, b"v0")
            options = {**key, "Body": b"v1", "IfMatch": '"tag"'}
            stub.add_response("put_object", {}, options)
            self.assertTrue(store.replace_version("run", b"v1", version))
            stub.add_client_error("put_object", "PreconditionFailed", http_status_code=412,
                                  expected_params=options)
            self.assertFalse(store.replace_version("run", b"v1", version))
            delete = {**key, "IfMatch": '"tag"'}
            stub.add_response("delete_object", {}, delete)
            self.assertTrue(store.delete_version("run", version))
            stub.add_client_error("delete_object", "PreconditionFailed",
                                  http_status_code=412, expected_params=delete)
            self.assertFalse(store.delete_version("run", version))
            stub.assert_no_pending_responses()

    def test_gcs_cas_pins_download_and_upload_to_generations(self) -> None:
        try:
            from google.api_core.exceptions import PreconditionFailed
        except ImportError:
            self.skipTest("GCS contract requires google-cloud-storage")
        from backprop_backend.bucket.objects import GcsObjects
        client = Mock()
        bucket = client.bucket.return_value
        store = GcsObjects("test", "prefix", client=client)
        blob = bucket.get_blob.return_value
        blob.generation = 12
        blob.download_as_bytes.return_value = b"v0"
        self.assertEqual(store.read_version("run"), (b"v0", 12))
        self.assertEqual(blob.download_as_bytes.call_args.kwargs["if_generation_match"], 12)
        upload = bucket.blob.return_value.upload_from_string
        self.assertTrue(store.replace_version("run", b"v1", 12))
        self.assertEqual(upload.call_args.kwargs["if_generation_match"], 12)
        upload.side_effect = PreconditionFailed("concurrent create")
        self.assertFalse(store.replace_version("run", b"v0", None))
        self.assertEqual(upload.call_args.kwargs["if_generation_match"], 0)
        delete = bucket.blob.return_value.delete
        self.assertTrue(store.delete_version("run", 12))
        self.assertEqual(delete.call_args.kwargs["if_generation_match"], 12)
        delete.side_effect = PreconditionFailed("newer version")
        self.assertFalse(store.delete_version("run", 12))


class ApiTests(unittest.TestCase):
    def setUp(self) -> None:
        self.stack = ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory()))
        self.server = self.stack.enter_context(running_server(self.root / "data",
                                               webhook_allowlist=["127.0.0.1/32"]))

    def call(self, action: str, data: dict | None = None, *, server=None,
             query: str = "") -> tuple[int, dict]:
        uri = (server or self.server).origin + "/api/runs/run/" + action + "?project=p&entity=e" + query
        req = request.Request(uri, data=json.dumps(data).encode() if data is not None else None,
                              headers={"Content-Type": "application/json"})
        try:
            with request.urlopen(req, timeout=10) as response:
                return response.status, json.load(response)
        except error.HTTPError as response:
            with response:
                return response.code, json.load(response)

    def run_sdk(self, store):
        settings = backprop.Settings(console="off", x_disable_stats=True)
        return backprop.init(project="p", entity="e", id="run", dir=str(self.root),
                             settings=settings, _sink=store, reinit="create_new")

    def test_local_sdk_commit_poll_ack_and_history(self) -> None:
        store = LocalStore(self.server.connection)
        with self.run_sdk(store) as run:
            run.define_canvas(CANVAS)
            run.define_canvas(CANVAS, canvas_id="team")
            run.update_live_state({"phase": "eval", "current_step": 7, "workers": [1, 2]})
            warning = {"timestamp": "2026-01-01T00:00:00Z", "message": "capacity low",
                       "kind": "warning"}
            for _ in range(2):
                run.update_live_state({"phase": "eval", "workers": [1, 2], "events": [warning]})
            run.log({"loss": 0.3}, step=7, commit=True)
            run.flush()
            active = run.register_knobs(SPECS, VALUES)
            self.assertIsNone(run.poll_knobs())
            for data in [{"patch": {"batch": 2}}, {**PATCH, "patch": {"debug": 0}},
                         {**PATCH, "extra": 1}, {**PATCH, "expected_version": False}]:
                self.assertEqual(self.call("knobs/commit", data)[0], 400)
            self.assertEqual(self.call("knobs/commit", PATCH)[0], 200)
            status, conflict = self.call("knobs/commit", PATCH)
            self.assertEqual((status, conflict["state"]["version"]), (409, 1))
            update = run.poll_knobs()
            active.update(update.full_values)
            ack = run.ack_knobs(update, applied_at_step=8)
            self.assertEqual(run.ack_knobs(update, applied_at_step=8), ack)
            self.assertIsNone(run.poll_knobs())
            self.assertEqual(run.register_knobs(SPECS, VALUES), active)
            status, state = self.call("mission-control", query="&canvas_id=team")
            self.assertEqual(status, 200)
            self.assertEqual((state["canvas"], state["heartbeat"]), (CANVAS, "online"))
            self.assertEqual(state["history"][-1]["metrics"]["loss"], 0.3)
            self.assertEqual(state["live_state"]["workers"], [1, 2])
            self.assertEqual([a["status"] for a in state["knob_events"]], ["pending", "applied"])
            self.assertEqual(state["knob_events"][-1]["applied_at_step"], 8)
            self.assertEqual(self.call("knobs/commit", {**PATCH, "expected_version": 1})[0], 200)
            def reject(values: dict) -> None:
                raise ValueError("device unavailable")
            with self.assertRaisesRegex(ValueError, "device unavailable"):
                run.poll_knobs(reject)
            applied = self.call("mission-control")[1]["knobs_applied"]
            self.assertEqual((applied["applied_version"], applied["resolved_version"]), (1, 2))
            self.assertEqual((applied["active_values"], applied["rejected_reason"]),
                             (active, "device unavailable"))
        history = store.read_events("p", "run", "e")
        self.assertEqual(sum(v["type"] == "knob_event" for v in history), 4)
        self.assertEqual([v["payload"] for v in history if v["type"] == "mission_event"], [warning])

    def test_bucket_trainers_and_independent_viewers(self) -> None:
        try:
            import duckdb  # noqa: F401
        except ImportError:
            self.skipTest("Bucket integration requires DuckDB")
        from backprop_backend.bucket.server import running_bucket_server
        from backprop_backend.bucket.store import BucketStore
        uri = (self.root / "bucket").as_uri()
        store = BucketStore({"backend": "bucket", "uri": uri, "cache_dir": str(self.root / "sdk")})
        viewers = [self.stack.enter_context(running_bucket_server(
            uri, cache_dir=self.root / str(i))) for i in range(2)]
        with self.run_sdk(store) as run:
            values = run.register_knobs(SPECS, VALUES)
            with ThreadPoolExecutor(2) as pool:
                results = list(pool.map(lambda viewer: self.call("knobs/commit", PATCH, server=viewer), viewers))
            self.assertEqual(sorted(code for code, _ in results), [200, 409])
            run.poll_knobs(values.update, applied_at_step=41)
            self.assertEqual(values["batch"], 3)
            applied = self.call("mission-control", server=viewers[1])[1]["knobs_applied"]
            self.assertEqual(applied["applied_at_step"], 41)
            control = self.root / "bucket/runs/run/control"
            journal = [json.loads(row) for row in (control / "knob_events.jsonl").read_text().splitlines()]
            self.assertEqual([e["status"] for e in journal], ["pending", "applied"])
            self.assertEqual(json.loads((control / "knobs_applied.json").read_text()), journal[-1])

    def test_heartbeat(self) -> None:
        self.assertEqual(self.call("mission-control")[1]["heartbeat"], "offline")
        for age, status in [(10, "online"), (50, "stale"), (130, "offline")]:
            stamp = (datetime.now(timezone.utc) - timedelta(seconds=age)).isoformat()
            code, _ = self.call("live-state", {"updated_at_utc": stamp, "phase": "p", "current_step": 2})
            self.assertEqual(code, 200)
            self.assertEqual(self.call("mission-control")[1]["heartbeat"], status)

    def coordinator(self, mode: str = "ok") -> tuple[dict, list]:
        calls = []
        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args) -> None:
                pass

            def do_POST(self) -> None:
                raw = self.rfile.read(int(self.headers["Content-Length"]))
                body = json.loads(raw)
                calls.append((raw, dict(self.headers), body))
                if mode == "slow":
                    time.sleep(0.15)
                code = 422 if mode == "reject" else 504 if mode == "gateway" and len(calls) == 1 else 200
                result = {"version": body["expected_version"] + 1,
                          "active_values": {**VALUES, **body["patch"]}, "applied_at_step": 11}
                self.send_response(code)
                self.end_headers()
                try:
                    self.wfile.write(json.dumps(result if code == 200 else "capacity exceeded").encode())
                except (ConnectionResetError, BrokenPipeError):
                    pass
        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.stack.callback(thread.join)
        self.stack.callback(server.server_close)
        self.stack.callback(server.shutdown)
        self.stack.enter_context(patch.dict("os.environ", {"BACKPROP_WEBHOOK_SECRET": "test-signing-key"}))
        return {"url": f"http://127.0.0.1:{server.server_port}/knobs",
                "timeout_s": 0.04 if mode == "slow" else 2}, calls

    def test_signed_webhook(self) -> None:
        webhook, calls = self.coordinator()
        self.call("knobs/register", {**REG, "transport": "webhook", "webhook": webhook})
        status, ack = self.call("knobs/commit", PATCH)
        self.assertEqual((status, ack["applied_at_step"], ack["active_values"]["batch"]), (200, 11, 3))
        raw, headers, command = calls[0]
        signed = headers["X-Backprop-Timestamp"].encode() + b"." + raw
        expected = hmac.new(b"test-signing-key", signed, hashlib.sha256).hexdigest()
        self.assertEqual(headers["X-Backprop-Signature"], "sha256=" + expected)
        self.assertEqual(command["commit_id"], ack["commit_id"])
        self.assertNotIn("test-signing-key", json.dumps(self.call("mission-control")[1]))

    def test_run_cannot_select_an_unapproved_secret_variable(self) -> None:
        webhook, calls = self.coordinator()
        self.call("knobs/register", {**REG, "transport": "webhook",
                  "webhook": {**webhook, "secret_env_var": "OTHER_KEY"}})
        self.assertEqual(self.call("knobs/commit", PATCH)[0], 403)
        self.assertEqual(calls, [])

    def test_webhook_rejection(self) -> None:
        webhook, _ = self.coordinator("reject")
        self.call("knobs/register", {**REG, "transport": "webhook", "webhook": webhook})
        status, problem = self.call("knobs/commit", PATCH)
        self.assertEqual(status, 422)
        self.assertIn("capacity exceeded", problem["message"])
        self.assertEqual(self.call("mission-control")[1]["knobs_applied"]["status"], "rejected")

    def test_gateway_error_retries_the_original_webhook(self) -> None:
        webhook, calls = self.coordinator("gateway")
        self.call("knobs/register", {**REG, "transport": "webhook", "webhook": webhook})
        self.assertEqual(self.call("knobs/commit", PATCH)[0], 504)
        pending = self.call("mission-control")[1]["knobs_desired"]
        status, result = self.call("knobs/retry", {"commit_id": pending["commit_id"]})
        self.assertEqual((status, result["status"]), (200, "applied"))
        self.assertEqual(calls[0][2], calls[1][2])

    def test_auto_queues_original_command_after_gateway_error(self) -> None:
        webhook, calls = self.coordinator("gateway")
        self.call("knobs/register", {**REG, "transport": "auto", "webhook": webhook})
        self.assertEqual(self.call("knobs/commit", PATCH)[0], 200)
        self.assertEqual(self.call("knobs/poll")[1]["commit_id"], calls[0][2]["commit_id"])

    def test_auto_timeout_falls_back_with_same_identity(self) -> None:
        webhook, calls = self.coordinator("slow")
        self.call("knobs/register", {**REG, "transport": "auto", "webhook": webhook})
        status, queued = self.call("knobs/commit", PATCH)
        self.assertEqual((status, queued["status"], queued["delivery"]), (200, "queued", "bucket_queue"))
        self.assertEqual(self.call("knobs/poll")[1]["commit_id"], calls[0][2]["commit_id"])

    def test_explicit_webhook_timeout_remains_retryable(self) -> None:
        webhook, calls = self.coordinator("slow")
        self.call("knobs/register", {**REG, "transport": "webhook", "webhook": webhook})
        self.assertEqual(self.call("knobs/commit", PATCH)[0], 504)
        self.assertIsNone(self.call("knobs/poll")[1])
        identifier = calls[0][2]["commit_id"]
        self.assertEqual(self.call("knobs/retry", {"commit_id": identifier})[0], 504)
        self.assertEqual([e[2]["commit_id"] for e in calls], [identifier, identifier])

    def test_auto_uses_queue_when_host_is_disallowed(self) -> None:
        webhook, calls = self.coordinator()
        self.server.webhook_allowlist = ()
        self.call("knobs/register", {**REG, "transport": "auto", "webhook": webhook})
        status, result = self.call("knobs/commit", PATCH)
        self.assertEqual((status, result["delivery"]), (200, "bucket_queue"))
        self.assertEqual(calls, [])

    def test_default_deny_before_dispatch(self) -> None:
        webhook, calls = self.coordinator()
        self.server.webhook_allowlist = ()
        self.call("knobs/register", {**REG, "transport": "webhook", "webhook": webhook})
        self.assertEqual(self.call("knobs/commit", PATCH)[0], 403)
        self.assertEqual(calls, [])
