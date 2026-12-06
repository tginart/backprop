"""Publish a four-widget canvas and apply three knobs in a synthetic trainer."""
import time
import backprop

with backprop.init(project="mission-demo") as run:
    specs = [{"name": "batch", "kind": "int", "min": 1, "max": 32},
             {"name": "rate", "kind": "float", "min": 0.01, "max": 1},
             {"name": "decay", "kind": "bool"}]
    knobs = run.register_knobs(specs, {"batch": 4, "rate": 0.1, "decay": True})
    widgets = [("progress_bar", "Steps", {"value_path": "current_step",
                                          "target_path": "target", "subtitle_path": "phase"}),
               ("timeseries", "Loss", {"keys": ["loss"]}),
               ("event_log", "Run events", {}), ("control_panel", "Runtime knobs", {})]
    run.define_canvas({"schema_version": 1, "title": "Training", "refresh_interval_s": 5,
                       "layout": {"columns": 2, "row_height_px": 72},
                       "widgets": [{"id": kind, "type": kind, "title": title, **fields,
                                    "grid": {"x": i % 2, "y": i // 2 * 4, "w": 1, "h": 4}}
                                   for i, (kind, title, fields) in enumerate(widgets)]})
    loss = 1.0
    for step in range(100):
        run.poll_knobs(knobs.update, applied_at_step=step)
        loss *= 1 - knobs["rate"] / knobs["batch"] if knobs["decay"] else 1
        run.update_live_state({"phase": "training", "current_step": step, "target": 100})
        run.log({"loss": loss}, step=step, commit=True)
        time.sleep(5)
