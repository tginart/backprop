"""
Purpose: Exercise Mission Control through the actual dashboard and SDK.
Input: BACKPROP_MISSION_BROWSER=1, Playwright, and an installed Chromium.
Output: Assertions for staging, receipts, project views, and mobile layout.
"""
import os
from pathlib import Path
import tempfile
import unittest

import backprop
from backprop_backend.local.server import running_server
from backprop_backend.local.store import LocalStore


@unittest.skipUnless(os.getenv("BACKPROP_MISSION_BROWSER"), "optional Chromium journey")
class BrowserTests(unittest.TestCase):
    def test_run_canvas_to_ack_and_saved_view(self) -> None:
        from playwright.sync_api import expect, sync_playwright
        with tempfile.TemporaryDirectory() as root, running_server(Path(root) / "db") as server:
            with backprop.init(_sink=LocalStore(server.connection), entity="team", project="demo",
                               dir=root, id="test", reinit="create_new",
                               settings=backprop.Settings(x_disable_stats=True, console="off")) as run:
                run.register_knobs([{"name": "batch", "kind": "int", "min": 1, "max": 8}],
                                   {"batch": 2})
                run.define_canvas({"schema_version": 1, "title": "Evaluation", "refresh_interval_s": 1,
                    "layout": {"columns": 2, "row_height_px": 64}, "widgets": [
                        {"id": "loss", "title": "Loss", "type": "timeseries", "keys": ["loss"],
                         "grid": {"x": 0, "y": 0, "w": 1, "h": 4}},
                        {"id": "control", "title": "Runtime", "type": "control_panel",
                         "grid": {"x": 1, "y": 0, "w": 1, "h": 5}}]})
                run.update_live_state({"phase": "evaluation", "current_step": 4})
                for step in range(5):
                    run.log({"loss": 1 / (1 + step)}, step=step, commit=True)
                run.flush()
                with sync_playwright() as pw:
                    browser = pw.chromium.launch(executable_path=os.getenv("CHROMIUM_EXECUTABLE"))
                    page = browser.new_page(viewport={"width": 1280, "height": 840})
                    errors = []
                    page.on("pageerror", lambda error: errors.append(str(error)))
                    page.goto(server.origin + "/?view=run&run=test&tab=mission-control")
                    expect(page.get_by_role("heading", name="Evaluation")).to_be_visible()
                    field = page.get_by_role("spinbutton", name="batch")
                    field.fill("9007199254740993")
                    expect(page.locator("[data-diff]")).to_contain_text("9007199254740993")
                    expect(page.get_by_role("button", name="Commit", exact=True)).to_be_disabled()
                    field.fill("4")
                    page.get_by_placeholder("Optional").fill("larger batch")
                    expect(page.locator("[data-diff]")).to_contain_text("2 → 4")
                    page.get_by_role("button", name="Commit", exact=True).click()
                    expect(page.locator(".mc-receipt")).to_contain_text("Pending")
                    run.ack_knobs(run.poll_knobs(), applied_at_step=3)
                    expect(page.locator(".mc-receipt")).to_contain_text("Applied at step 3")
                    expect(page.locator(".knob-marker")).to_have_count(1)
                    page.get_by_role("button", name="Stage restore").click()
                    expect(page.locator("[data-diff]")).to_contain_text("4 → 2")
                    page.get_by_role("button", name="Discard edits").click()
                    page.get_by_role("button", name="Edit canvas").click()
                    editor = page.get_by_role("dialog", name="Edit canvas")
                    editor.get_by_label("Widget type").select_option("markdown")
                    editor.get_by_role("button", name="Add widget").click()
                    editor.get_by_role("button", name="Pin", exact=True).last.click()
                    editor.get_by_label("Project view name").fill("operators")
                    editor.get_by_role("button", name="Save canvas").click()
                    expect(editor).to_have_count(0)
                    expect(page.get_by_label("Canvas view")).to_have_value("operators")
                    expect(page.locator(".mc-widget")).to_have_count(3)
                    page.set_viewport_size({"width": 390, "height": 844})
                    expect(page.locator(".mc-grid")).to_have_css("flex-direction", "column")
                    page.get_by_role("button", name="Charts", exact=True).click()
                    expect(page.locator(".knob-marker").first).to_be_visible(timeout=40000)
                    browser.close()
                    self.assertEqual(errors, [])
