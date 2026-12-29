"""
Purpose: Register one project template and publish two compatible reports.
Input: A Backprop SDK connection from the local environment.
Output: Two runs with interactive dashboards and a pin on the first run.
"""
import json
from pathlib import Path
from tempfile import TemporaryDirectory

import backprop


PROJECT = "dashboard-demo"
SCHEMA = "rounds@v1"


def main() -> None:
    """
    Purpose: Demonstrate separate template registration and run data publication.
    Input: A self-contained HTML file and synthetic metrics.
    Output: A reusable dashboard revision and two run files.
    """
    revision = backprop.Api().register_dashboard(
        project=PROJECT,
        schema=SCHEMA,
        html_path=Path(__file__).with_name("report_ui.html"),
        data_file="report_data.json",
    )
    for name, rate, count in [("Baseline", 0.1, 12), ("Experiment", 0.2, 8)]:
        with backprop.init(project=PROJECT, name=name) as run:
            if name == "Baseline":
                run.pin_dashboard(SCHEMA, revision=revision)
            publish_report(run, rate=rate, count=count)


def publish_report(run: backprop.Run, *, rate: float, count: int) -> None:
    """
    Purpose: Publish a complete JSON snapshot after each synthetic round.
    Input: A live run and its decay rate.
    Output: Successive versions of the same logical run file.
    """
    rounds = []
    with TemporaryDirectory() as directory:
        path = Path(directory) / "report_data.json"
        for i in range(1, count + 1):
            loss = (1 - rate) ** i
            metrics = {"Loss": loss, "Score": 1 - loss}
            if run.name == "Experiment":
                metrics["Improvement"] = rate * (1 - rate) ** (i - 1)
            rounds.append({"round": i, "metrics": metrics})
            report = {"meta": {"name": run.name}, "rounds": rounds}
            path.write_text(json.dumps(report), encoding="utf-8")
            run.save(path, base_path=directory, policy="now")


if __name__ == "__main__":
    main()
