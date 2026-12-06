"""Purpose: Add a large catalog to the disposable browser-test run.
Input: A local data directory with an imported trajectory from the inventory example.
Output: Independent rollout manifests with the same verified transcript bytes.
"""
import json
import sys
from pathlib import Path

from backprop_backend.local.database import LocalDatabase


def populate(directory: Path, count: int) -> None:
    """Purpose: Populate a project with ordinary collections and many rollouts.
    Input: The local inventory example database and the number of extra rollouts.
    Output: Committed event records for the browser scale test.
    """
    db = LocalDatabase(directory)
    with db.connect() as connection:
        row = connection.execute(
            "SELECT canonical FROM events WHERE event_type='artifact' LIMIT 1"
        ).fetchone()
    record = json.loads(row[0])
    manifest = json.loads(record["payload"])
    assert manifest["artifact_type"] == "trajectory"
    events = []
    for i in range(count):
        name = f"sample-{i:05}"
        metadata = {
            "rollout_id": name, "batch_id": f"audit-{i // 500 + 1:02}",
            "prompt_group_id": "stock", "sample_index": i % 500,
            "training_step": 240 + i // 500, "reward": 1,
        }
        payload = {**manifest, "name": f"trajectory-{i:032x}", "artifact_id": name,
                   "metadata": {"trajectory": metadata}}
        if i == count - 1:
            payload["files"] = [{k: v for k, v in file.items()
                                 if k != "trajectory_step_count"} for file in manifest["files"]]
        events.append({**record, "event_id": name, "payload": json.dumps(payload)})
    for i in range(13):
        name = f"task-summary-{i:02}"
        payload = {**manifest, "name": name, "artifact_id": name, "artifact_type": "report",
                   "description": "Inventory evaluation results", "metadata": {}, "files": []}
        events.append({**record, "event_id": name, "payload": json.dumps(payload)})
    db.publish(events)


if __name__ == "__main__":
    populate(Path(sys.argv[1]), int(sys.argv[2]))
    print("Catalog ready.", flush=True)
