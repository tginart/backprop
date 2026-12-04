"""Purpose: Compare two synthetic inventory-agent rollouts for one prompt.
Input: The common example options and an optional pause for live inspection.
Output: One imported trajectory and one incremental trajectory in a training run.
"""
from __future__ import annotations

import json
from pathlib import Path

from common import parser, prepare, record, start

AGENT = {"name": "inventory-agent", "version": "1.0"}
BATCH = {"batch_id": "inventory-07", "prompt_group_id": "stock-count",
         "training_step": 240}


def make_steps(snapshot: str, counts: tuple[int, int]) -> list[dict]:
    """Purpose: Build a multi-turn inventory task with a known reward signal.
    Input: The snapshot date and counts for the two warehouses.
    Output: Sequential ATIF steps with results in reverse call order.
    """
    calls = [{"tool_call_id": site, "function_name": "lookup_stock",
              "arguments": {"warehouse": site, "snapshot": snapshot}}
             for site in ("east", "west")]
    results = []
    for site, count in reversed(list(zip(("east", "west"), counts))):
        stock = {
            "warehouse": site, "snapshot": snapshot, "units": count,
            "unit_serials": [f"{site}-{n:04d}" for n in range(1, count + 1)],
        }
        results.append({"source_call_id": site, "content": json.dumps(stock)})
    return [
        {"step_id": 1, "source": "system", "message": "Use the inventory snapshots supplied by the warehouse."},
        {"step_id": 2, "source": "user", "message": "How many units were in stock across both warehouses on April 18?"},
        {"step_id": 3, "source": "agent", "message": "I’ll check the east and west warehouses.",
         "reasoning_content": "Both warehouse counts must come from the same daily snapshot.",
         "tool_calls": calls, "observation": {"results": results},
         "metrics": {"completion_tokens": 12}},
        {"step_id": 4, "source": "agent", "message": f"The two warehouses held {sum(counts)} units."},
        {"step_id": 5, "source": "user", "message": "Which snapshot date did you use?"},
        {"step_id": 6, "source": "agent", "message": "I’ll confirm the snapshot date.",
         "tool_calls": [{"tool_call_id": "audit", "function_name": "read_receipt",
                         "arguments": {"warehouse": "east"}}],
         "observation": {"results": [{"source_call_id": "audit", "content": snapshot}]}},
        {"step_id": 7, "source": "agent", "message": f"I used the {snapshot} snapshot."},
    ]


def main() -> None:
    """Purpose: Publish the two rollout paths against the selected backend.
    Input: Command-line options. Press Enter at the optional live checkpoints.
    Output: A run URL or an offline journal with both rollouts.
    """
    cli = parser(__doc__)
    cli.add_argument("--pause", action="store_true",
                     help="Wait for Enter before the first tool outputs and final receipt.")
    args = prepare(cli.parse_args(), "trajectories")
    with start(args, "Inventory reconciliation") as run:
        steps = make_steps("2026-04-18", (48, 36))
        path: Path = args.output / "trajectory.json"
        path.write_text(json.dumps({"schema_version": "ATIF-v1.8", "agent": AGENT,
                                    "steps": steps}, indent=2) + "\n")
        run.log_trajectory(path, rollout_id="current-snapshot", sample_index=1,
                           reward=1.0, **BATCH)
        live = run.start_trajectory(agent=AGENT, rollout_id="stale-snapshot",
                                    sample_index=0, reward=0.0, **BATCH)
        print(f"Run ID: {run.id}", flush=True)
        for step in make_steps("2026-04-17", (51, 41)):
            observation = step.pop("observation", None)
            number = live.append_step(step)
            if observation:
                if args.pause:
                    run.flush()
                    print(f"Step {number} pending. Press Enter to return results.", flush=True)
                    input()
                for result in observation["results"]:
                    live.append_observation(number, result)
        live.finish(final_metrics={"total_steps": 7})
    record(args, [run])


if __name__ == "__main__":
    main()
