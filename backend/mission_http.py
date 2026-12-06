"""
Purpose: Adapt Mission Control operations to the loopback dashboard API.
Input: A validated same-origin request and the selected storage backend.
Output: JSON state, command results, or a version conflict with current state.
"""
from __future__ import annotations

import json
import re
from urllib.parse import unquote

from .http_store import HttpStore
from .mission import Conflict, Mission, encode
from .mission_webhook import DeliveryError


HISTORY_SQL = """
SELECT timestamp, payload FROM events
WHERE project=? AND entity=? AND run_id=? AND event_type='history'
ORDER BY timestamp DESC, event_id DESC LIMIT 128
"""


def handle(handler, path: str, query: dict) -> None:
    """Purpose: Route a scoped request through the shared control state machine.
    Input: The same-origin HTTP handler, path, and parsed query parameters.
    Output: A JSON response with the operation result or current conflict state.
    """
    match = re.fullmatch(r"/api/runs/([^/]+)/(mission-control|canvas|live-state|knobs/(?:register|poll|ack|commit|retry))", path)
    if not match or set(query) - {"project", "entity", "canvas_id"}:
        raise ValueError("Invalid Mission Control endpoint")
    scope = {"project": query["project"][0], "entity": query.get("entity", [""])[0],
             "run_id": unquote(match[1], errors="strict")}
    database = handler.server.database
    def publish(events: list[dict]) -> None:
        database.publish([HttpStore.event_to_record(event) for event in events])
    mission = Mission(handler.server.mission_objects, publish,
                      allowlist=handler.server.webhook_allowlist,
                      secret_env=handler.server.webhook_secret_env, **scope)
    action = match[2]
    canvas_id = query.get("canvas_id", [None])[0]
    if handler.command == "GET" and action == "mission-control":
        state = mission.state(canvas_id)
        rows = database.mission_history(scope["project"], scope["entity"], scope["run_id"])
        state["history"] = []
        for stamp, raw in reversed(rows):
            payload = json.loads(raw)
            row = {k: payload[k] for k in ("step", "metrics", "_writer") if k in payload}
            state["history"].append({**row, "timestamp": stamp})
        handler._json(state)
        return
    if handler.command == "GET" and action == "knobs/poll":
        handler._json(mission.poll())
        return
    if handler.command != "POST":
        raise ValueError("Unsupported Mission Control operation")
    data = handler._json_body()
    try:
        actions = {"canvas": lambda: mission.canvas(data, canvas_id),
                   "live-state": lambda: mission.live(data),
                   "knobs/register": lambda: mission.register(data),
                   "knobs/ack": lambda: mission.ack(data),
                   "knobs/commit": lambda: mission.commit(data),
                   "knobs/retry": lambda: mission.retry(data)}
        handler._json(actions[action]())
    except Conflict as error:
        handler._send(encode({"message": str(error), "state": mission.state()}),
                      content_type="application/json", status=409)
    except DeliveryError as error:
        handler._error(error.status, "WebhookDeliveryError", str(error))
