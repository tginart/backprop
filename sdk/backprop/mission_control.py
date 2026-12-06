"""
Purpose: Expose the Mission Control file contract to a training coordinator.
Input: A local HTTP or direct bucket run, telemetry, and trainer callbacks.
Output: Stored canvas and knob specifications, commands, and acknowledgments.
"""
from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from urllib.parse import quote, urlencode

from .errors import UsageError
from .run_calls import run_method


@dataclass(frozen=True)
class KnobUpdate:
    """A versioned command. Use full_values to assign the desired trainer state."""

    desired_version: int
    commit_id: str
    patch: dict
    full_values: dict


class MissionControl:
    """Purpose: Add declarative dashboards and safe-point controls to a Run.
    Input: The owning run supplies its identity, store, and current step.
    Output: The same JSON contract over local HTTP or shared bucket objects.
    """

    @run_method
    def define_canvas(self, spec: dict, *, canvas_id: str | None = None) -> None:
        """Save a run canvas, or a project view when canvas_id is supplied."""
        self._mission_call("canvas", spec, canvas_id=canvas_id)

    @run_method
    def update_live_state(self, state: dict) -> None:
        """Replace telemetry. The SDK supplies the UTC time and current step."""
        data = {"phase": "running", "current_step": self.step, **state,
                "updated_at_utc": datetime.now(timezone.utc).isoformat()}
        self._mission_call("live-state", data)

    @run_method
    def register_knobs(self, specs: list[dict], initial_values: dict, *,
                       transport: str = "bucket_queue", webhook: dict | None = None) -> dict:
        """Register an immutable schema. Return active values for trainer resume."""
        data = {"schema_version": 1, "specs": specs, "initial_values": initial_values,
                "transport": transport}
        if webhook is not None:
            data["webhook"] = webhook
        return self._mission_call("knobs/register", data)["active_values"]

    @run_method
    def poll_knobs(self, apply: Callable[[dict], None] | None = None, *,
                   applied_at_step: int | None = None) -> KnobUpdate | None:
        """Purpose: Fetch the pending command at a trainer safe point.
        Input: An optional callback that assigns all values atomically.
        Output: The update, or None. Without a callback, call ack_knobs after use.
        Note: A callback error rejects the command and propagates to the caller.
        """
        data = self._mission_call("knobs/poll")
        if data is None:
            return None
        update = KnobUpdate(desired_version=data["desired_version"], commit_id=data["commit_id"],
                            patch=data["patch"], full_values=data["full_values"])
        if apply is not None:
            try:
                apply(update.full_values.copy())
            except Exception as error:
                self.ack_knobs(update, applied_at_step=applied_at_step,
                               rejected_reason=(str(error) or type(error).__name__)[:256])
                raise
            self.ack_knobs(update, applied_at_step=applied_at_step)
        return update

    @run_method
    def ack_knobs(self, update: KnobUpdate, *, applied_at_step: int | None = None,
                  rejected_reason: str | None = None) -> dict:
        """Record application at the actual training step, or reject with a reason."""
        data = {"desired_version": update.desired_version, "commit_id": update.commit_id,
                "applied_at_step": self.step if applied_at_step is None else applied_at_step}
        if rejected_reason is not None:
            data["rejected_reason"] = rejected_reason
        return self._mission_call("knobs/ack", data)

    def _mission_call(self, operation: str, data: dict | None = None, *,
                      canvas_id: str | None = None) -> dict | None:
        """Route the file contract through the run's configured backend."""
        from backprop_backend.bucket.store import BucketStore
        from backprop_backend.local.store import LocalStore
        scope = {"project": self.project, "entity": self.entity or ""}
        if isinstance(self._sink, LocalStore):
            path = f"/api/runs/{quote(self.id, safe='')}/{operation}"
            if canvas_id is not None:
                scope["canvas_id"] = canvas_id
            return self._sink.request(path + "?" + urlencode(scope),
                                      "GET" if data is None else "POST", data)
        if isinstance(self._sink, BucketStore):
            from backprop_backend.mission import Mission
            mission = Mission(self._sink._objects, self._sink.publish, run_id=self.id, **scope)
            if operation == "canvas":
                return mission.canvas(data, canvas_id)
            if operation == "knobs/poll":
                return mission.poll()
            methods = {"live-state": mission.live, "knobs/ack": mission.ack,
                       "knobs/register": mission.register}
            return methods[operation](data)
        raise UsageError("Mission Control requires a local serve connection or a bucket run")
