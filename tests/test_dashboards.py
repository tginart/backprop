"""
Purpose: Verify how the SDK stores dashboard templates and run pins.
Input: Temporary files and an in-memory event store.
Output: Checks for project scope, immutable snapshots and offline use.
"""
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import backprop
from backprop.transport import read_journal


class DashboardTests(unittest.TestCase):
    """
    Purpose: Exercise the public dashboard calls without a live server.
    Input: A fresh API instance and an isolated mutation journal.
    Output: Assertions on the published files and events.
    """

    def setUp(self) -> None:
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        env = patch.dict(os.environ, {"BACKPROP_DIR": tmp.name}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.store = backprop.MemorySink()
        self.api = backprop.Api._from_store(self.store, entity="team")
        self.html = self.root / "report.html"
        self.html.write_text("<script>function renderReport(data) {}</script>")

    def register(self, **changes: str) -> str:
        options = dict(project="demo", schema="rl@v1", html_path=self.html,
                       data_file="reports/run.json")
        return self.api.register_dashboard(**{**options, **changes})

    def test_project_revision_and_snapshot_identity(self) -> None:
        first = self.register()
        self.assertEqual(self.register(), first)
        original = self.html.read_bytes()
        self.html.write_bytes(b"<!doctype html>" + original)
        second = self.register()
        self.assertNotEqual(first, second)
        self.assertEqual(len(self.store.files), 2)
        self.assertEqual(self.api.project("demo").path, ["team", "demo"])
        self.assertEqual(list(self.api.runs("team/demo")), [])
        record = self.store.events[0]
        self.assertEqual(record["type"], "dashboard_register")
        self.assertEqual(record["run_id"], "__project__")
        self.assertEqual(record["payload"]["revision"], first)
        template = record["payload"]["template"]
        self.assertEqual(first, "sha256-" + template["sha256"])
        self.assertEqual(self.store.download_file(template), original)
        self.assertEqual(template["mime_type"], "application/octet-stream")

    def test_file_path_belongs_to_one_project_schema(self) -> None:
        self.register()
        with self.assertRaisesRegex(ValueError, "same data_file"):
            self.register(data_file="different.json")
        self.register(project="other/demo", data_file="different.json")
        self.register(schema="rl@v2", data_file="different.json")
        self.assertEqual(len(self.store.events), 3)

    def test_template_validation_before_publish(self) -> None:
        for changes in ({"schema": "rl"}, {"data_file": "../report.json"},
                        {"data_file": "/report.json"}, {"data_file": "index.html"}):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                self.register(**changes)
        script = self.html.read_text()
        for html in ("<p>no renderer</p>", "<script></script>renderReport",
                     '<script src="plot.js"></script>' + script,
                     '<link rel="stylesheet" href="external.css">' + script):
            self.html.write_text(html)
            with self.subTest(html=html), self.assertRaises(ValueError):
                self.register()
        self.assertFalse(self.store.events)
        self.assertFalse(self.store.files)

    def test_pin_is_local_to_one_run_and_survives_a_new_revision(self) -> None:
        first = self.register()
        with backprop.Run(project="demo", entity="team", id="bench", dir=self.root,
                          settings={"silent": True, "console": "off"},
                          _sink=self.store, _deployment={}) as run:
            run.pin_dashboard("rl@v1", revision=first)
            with self.assertRaises(ValueError):
                run.pin_dashboard("rl@v1", revision="latest")
        self.html.write_bytes(self.html.read_bytes() + b"<!-- new -->")
        second = self.register()
        bench = self.api.run("team/demo/bench")
        bench.pin_dashboard("rl@v1", revision=second)
        records = self.store.read_events(project="demo", run_id="bench")
        pins = [e["payload"] for e in records if e["type"] == "dashboard_pin"]
        self.assertEqual(pins, [{"schema": "rl@v1", "revision": revision}
                                for revision in (first, second)])
        self.assertEqual(bench.state, "finished")

    def test_offline_pin_does_not_require_a_registry_read(self) -> None:
        revision = self.register()
        with backprop.Run(project="demo", entity="team", dir=self.root, mode="offline",
                          settings={"silent": True, "console": "off"}) as run:
            run.pin_dashboard("rl@v1", revision=revision)
        pins = [e for e in read_journal(run.sync_dir) if e["type"] == "dashboard_pin"]
        self.assertEqual([e["payload"]["revision"] for e in pins], [revision])
