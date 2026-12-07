"""Purpose: Exercise ATIF logging through the public SDK and offline replay.
Input: Synthetic multi-turn documents and a local memory sink.
Output: Assertions on validation, incremental writes, and original bytes.
"""
import json
from pathlib import Path
import tempfile
import unittest

import backprop
from backprop.trajectories import validate_document
from backprop.transport import read_journal


class TrajectoryTests(unittest.TestCase):
    def test_import_matches_live_after_offline_sync_and_retry(self):
        agent = {"name": "counter", "version": "1", "extra": {"build": 5}}
        header = {"schema_version": "ATIF-v1.8", "extra": {"experiment": "inventory"}}
        result = {"source_call_id": "east", "content": "", "extra": {"cache": True}}
        step = {"step_id": 1, "source": "agent", "message": "One\ntwo",
                "tool_calls": [{"tool_call_id": "east", "function_name": "lookup",
                                "arguments": {"day": 2}, "extra": {"retry": 0}}],
                "reasoning_content": "Use the snapshot.", "metrics": {"cached_tokens": 0}}
        doc = {**header, "agent": agent, "steps": [{**step, "observation": {
            "results": [result]}}], "final_metrics": {"total_steps": 1}}
        original = (json.dumps(doc, indent=3) + "\n").encode()
        with tempfile.TemporaryDirectory() as root:
            path = Path(root, "source.json")
            path.write_bytes(original)
            with backprop.init(project="atif-test", dir=root, mode="offline",
                               settings=backprop.Settings(console="off", disable_git=True,
                                                          x_disable_stats=True)) as run:
                bad_path = Path(root, "trajectory.json")
                bad_path.write_text(json.dumps({**doc, "extra": {"score": float("nan")}}))
                with self.assertRaisesRegex(ValueError, "trajectory.extra.score"):
                    run.log_artifact(bad_path)
                run.log_trajectory(path)
                bundle = backprop.Artifact("transcripts", type="trajectory")
                bundle.add_file(path, name="first/trajectory.json")
                path.write_text(json.dumps({**doc, "steps": [
                    *doc["steps"], {"step_id": 2, "source": "user", "message": "Next"},
                ]}))
                bundle.add_file(path, name="second/trajectory.json")
                run.log_artifact(bundle)
                path.write_bytes(b"changed")
                live = run.start_trajectory(agent=agent, header=header, rollout_id="live")
                live.append_step(step)
                with self.assertRaisesRegex(ValueError, "source_call_id"):
                    live.append_observation(1, {"source_call_id": "missing", "content": ""})
                pending = read_journal(run.sync_dir)[-1]["payload"]
                self.assertEqual(pending["kind"], "step")
                self.assertNotIn("message", pending)
                live.append_observation(1, result)
                delta = read_journal(run.sync_dir)[-1]["payload"]
                file = Path(run.sync_dir, delta["file"]["_backprop_local_file"])
                self.assertEqual(json.loads(file.read_bytes()), result)
                live.finish(final_metrics=doc["final_metrics"])
                live.finish()
                with self.assertRaisesRegex(ValueError, "finished"):
                    live.append_step(step | {"step_id": 2})
                with self.assertRaisesRegex(ValueError, "rollout_id"):
                    run.start_trajectory(agent=agent, rollout_id="live")
            sink = backprop.MemorySink()
            backprop.sync(run.sync_dir, sink=sink)
            events = list(sink.events)
            backprop.sync(run.sync_dir, sink=sink)
            self.assertEqual(sink.events, events)
            parts = [e["payload"] for e in events if e["type"] == "trajectory"]
            self.assertEqual([p["kind"] for p in parts],
                             ["start", "step", "observation", "finish"])
            self.assertEqual(json.loads(sink.download_file(parts[-1]["file"])), doc)
            self.assertEqual(parts[-1]["step_count"], 1)
            artifact = next(e["payload"] for e in events if e["type"] == "artifact")
            self.assertEqual(sink.download_file(artifact["files"][0]), original)
            self.assertEqual(artifact["files"][0]["trajectory_step_count"], 1)
            bundle = next(e["payload"] for e in events if e["type"] == "artifact"
                          and e["payload"]["name"] == "transcripts")
            self.assertEqual({f["name"]: f["trajectory_step_count"] for f in bundle["files"]},
                             {"first/trajectory.json": 1, "second/trajectory.json": 2})

    def test_malformed_fields_report_their_location(self):
        header = {"schema_version": "ATIF-v1.8", "agent": {"name": "demo", "version": "1"}}
        step = {"step_id": 1, "source": "agent", "message": ""}
        for patch, expected in [
            ({"schema_version": "ATIF-v9"}, "schema_version"),
            ({"steps": [step | {"step_id": 3}]}, "step_id"),
            ({"steps": [step | {"tool_calls": [{"tool_call_id": "x"}]}]}, "function_name"),
            ({"steps": [step | {"observation": {"results": [{}]}}]}, "results"),
            ({"steps": [step | {"message": [{"type": "audio", "source": {}}]}]}, "message"),
            ({"subagent_trajectories": [{**header, "steps": [step]}]}, "trajectory_id"),
        ]:
            with self.subTest(patch=patch), self.assertRaisesRegex(ValueError, expected):
                validate_document({**header, "steps": [step], **patch})
