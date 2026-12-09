"""Purpose: Record Harbor ATIF rollouts in the run journal.
Input: An immutable artifact or individual ATIF steps and observations.
Output: Small run events with references to immutable transcript bytes.
"""
from __future__ import annotations

from datetime import datetime
from functools import lru_cache
import json
from math import isfinite
from pathlib import Path
from typing import TYPE_CHECKING
from uuid import uuid4

from jsonschema import Draft202012Validator
from pydantic import BaseModel, ConfigDict, Field

from backprop_backend.assets import asset_path

from .artifacts import Artifact

if TYPE_CHECKING:
    from .run import Run


class RolloutMetadata(BaseModel):
    """Purpose: Validate the run-local rollout index.
    Input: Optional training coordinates and reward.
    Output: Strict JSON fields for dashboard queries.
    """

    model_config = ConfigDict(strict=True, extra="forbid", allow_inf_nan=False)
    rollout_id: str = Field(default_factory=lambda: uuid4().hex, min_length=1)
    batch_id: str | None = None
    prompt_group_id: str | None = None
    sample_index: int | None = None
    training_step: int | None = None
    reward: float | None = None


def import_trajectory(run: Run, path: str | Path, metadata: dict) -> Artifact:
    """Purpose: Publish the original bytes as a regular trajectory artifact.
    Input: A run, JSON file, and rollout metadata.
    Output: The queued artifact. Its immutable snapshot supplies the viewer.
    """
    from .artifact_logging import log_artifact

    index = RolloutMetadata(**metadata)
    artifact = Artifact(f"trajectory-{uuid4().hex}", type="trajectory",
                        metadata={"trajectory": index.model_dump(exclude_none=True)})
    artifact.add_file(path, name="trajectory.json")
    with run._lock:
        _check_identity(run, index.rollout_id)
        # The name is a fresh UUID, so it needs no remote collection lookup.
        result = log_artifact(run, artifact, unique_name=True)
        run._rollout_ids.add(index.rollout_id)
        return result


class Trajectory:
    """Purpose: Append immutable parts to one run-owned rollout.
    Input: A run, ATIF header, and training coordinates.
    Output: A live rollout and, at finish, a complete ATIF file.
    Note: The handle retains file references and call IDs between writes.
    """

    def __init__(self, run: Run, header: dict, metadata: dict):
        index = RolloutMetadata(**metadata)
        self.rollout_id = index.rollout_id
        self._run = run
        self._closed = False
        self._steps: list[dict] = []
        self._results: list[tuple[int, dict]] = []
        self._calls: list[tuple[str, set[str]]] = []
        if "steps" in header:
            raise ValueError("steps must be recorded with append_step")
        header = {"schema_version": "ATIF-v1.8", **header}
        validate_document({**header, "steps": []}, live=True)
        with run._lock:
            _check_identity(run, self.rollout_id)
            self._header = self._write("start", header,
                                       metadata=index.model_dump(exclude_none=True))
            run._rollout_ids.add(self.rollout_id)

    def append_step(self, step: dict) -> int:
        """Purpose: Publish one step, including any calls that await results.
        Input: An ATIF step. The handle can assign the next step_id.
        Output: The durable, one-based step number.
        """
        with self._run._lock:
            number = len(self._steps) + 1
            if not isinstance(step, dict):
                raise ValueError(f"step {number} must be a JSON object")
            step = {"step_id": number, **step}
            calls = _validate_step(step, number)
            file = self._write("step", step, step_id=number)
            self._steps.append(file)
            self._calls.append((step["source"], calls))
            return number

    def append_observation(self, step_id: int, result: dict) -> None:
        """Purpose: Attach one result to an earlier agent or system step.
        Input: The recorded step number and an ATIF observation result.
        Output: A durable delta. Results keep their arrival order.
        """
        with self._run._lock:
            if type(step_id) is not int or not 1 <= step_id <= len(self._steps):
                raise ValueError(f"Unknown step_id {step_id!r}")
            source, calls = self._calls[step_id - 1]
            if source == "user":
                raise ValueError(f"step {step_id}: user steps cannot have observation")
            _validate_result(result, calls, f"step {step_id}.observation.results")
            file = self._write("observation", result, step_id=step_id,
                               result_index=len(self._results))
            self._results.append((step_id, file))

    def finish(self, *, reward: float | None = None,
               final_metrics: dict | None = None) -> None:
        """Purpose: Assemble one complete, downloadable ATIF file.
        Input: Optional final reward and ATIF summary metrics.
        Output: A finish event after the complete file is durable.
        """
        with self._run._lock:
            if self._closed:
                return
            doc = self._read(self._header)
            doc["steps"] = [self._read(file) for file in self._steps]
            for step_id, file in self._results:
                step = doc["steps"][step_id - 1]
                if step.get("observation") is None:
                    step["observation"] = {"results": []}
                step["observation"]["results"].append(self._read(file))
            if final_metrics is not None:
                doc["final_metrics"] = final_metrics
            validate_document(doc)
            fields = {}
            if reward is not None:
                fields["reward"] = RolloutMetadata(reward=reward).reward
            self._write("finish", doc, step_count=len(doc["steps"]), **fields)
            self._closed = True

    def _read(self, file: dict) -> dict:
        path = self._run._journal.directory / file["_backprop_local_file"]
        return json.loads(path.read_bytes())

    def _write(self, kind: str, data: dict, **fields) -> dict:
        if self._closed:
            raise ValueError("Trajectory has finished")
        self._run._check()
        try:
            content = json.dumps(data, separators=(",", ":"), allow_nan=False).encode()
        except (ValueError, TypeError) as error:
            _check_finite_numbers(data, f"{kind} {fields.get('step_id', '')}".strip())
            raise ValueError(f"Invalid ATIF {kind}: {error}") from error
        file = self._run._journal.stage_file(None, data=content, name="trajectory.json")
        self._run._emit("trajectory", {"rollout_id": self.rollout_id, "kind": kind,
                                       "file": file, **fields})
        return file


def validate_file(path: Path, *, name: str | None = None) -> int:
    """Purpose: Validate the immutable transcript and count its top-level steps.
    Input: The snapshot path and the file name in the artifact.
    Output: The step count. Invalid documents raise a file-specific error.
    """
    try:
        doc = json.loads(path.read_bytes())
        _check_finite_numbers(doc, "trajectory")
        validate_document(doc)
    except ValueError as error:
        if name is None:
            raise
        raise ValueError(f"{name}: {error}") from error
    return len(doc["steps"])


def validate_document(doc: dict, *, live: bool = False) -> None:
    """Purpose: Validate a complete document without coercion or field removal.
    Input: ATIF JSON. A live header can have an empty steps array.
    Output: A field-specific ValueError for malformed documents.
    """
    _validate(doc, "document", "trajectory")
    if not live and not doc["steps"]:
        raise ValueError("steps must contain at least one step")
    for number, step in enumerate(doc["steps"], 1):
        _validate_step(step, number, check_schema=False)
    ids = set()
    for index, child in enumerate(doc.get("subagent_trajectories") or []):
        identity = child.get("trajectory_id")
        if not identity or identity in ids:
            raise ValueError(f"subagent_trajectories[{index}].trajectory_id must be unique and present")
        ids.add(identity)
        try:
            validate_document(child)
        except ValueError as error:
            raise ValueError(f"subagent_trajectories[{index}]: {error}") from error


def _check_identity(run: Run, rollout_id: str) -> None:
    if rollout_id in run._rollout_ids:
        raise ValueError(f"rollout_id {rollout_id!r} already exists in this run")


@lru_cache(maxsize=None)
def _validator(name: str) -> Draft202012Validator:
    schema = json.loads(asset_path("atif-schema.json").read_bytes())
    return Draft202012Validator({**schema, "$ref": f"#/$defs/{name}"})


def _validate(value: object, name: str, path: str) -> None:
    error = next(_validator(name).iter_errors(value), None)
    if error is not None:
        # Nullable object rules use anyOf. Report the failing field of the object.
        while error.context:
            error = error.context[0]
        raise ValueError(f"{path}{error.json_path[1:]}: {error.message}")


def _validate_step(step: dict, number: int, *, check_schema: bool = True) -> set[str]:
    path = f"step {number}"
    if check_schema:
        _validate(step, "step", path)
    if step["step_id"] != number or type(step["step_id"]) is not int:
        raise ValueError(f"{path}.step_id must be {number}")
    if step["source"] != "agent":
        for key in ("model_name", "reasoning_effort", "reasoning_content",
                    "tool_calls", "metrics"):
            if step.get(key) is not None:
                raise ValueError(f"{path}.{key} requires an agent step")
    if step.get("timestamp") is not None:
        try:
            datetime.fromisoformat(step["timestamp"].replace("Z", "+00:00"))
        except ValueError as error:
            raise ValueError(f"{path}.timestamp must be ISO 8601") from error
    if step["source"] == "agent" and step.get("llm_call_count") == 0:
        for key in ("metrics", "reasoning_content"):
            if step.get(key) is not None:
                raise ValueError(f"{path}.{key} requires an LLM call")
    if step["source"] == "user" and step.get("observation") is not None:
        raise ValueError(f"{path}.observation requires an agent or system step")
    calls = [call["tool_call_id"] for call in step.get("tool_calls") or []]
    ids = set(calls)
    if len(ids) != len(calls):
        raise ValueError(f"{path}.tool_calls contains a duplicate tool_call_id")
    for index, result in enumerate((step.get("observation") or {}).get("results", [])):
        _validate_result(result, ids, f"{path}.observation.results[{index}]")
    return ids


def _validate_result(result: dict, ids: set[str], path: str) -> None:
    _validate(result, "result", path)
    key = result.get("source_call_id")
    if key is not None and key not in ids:
        raise ValueError(f"{path}.source_call_id {key!r} has no call on this step")
    refs = result.get("subagent_trajectory_ref") or []
    if result.get("content") is None and not refs:
        raise ValueError(f"{path} requires content or subagent_trajectory_ref")
    for index, ref in enumerate(refs):
        if not (ref.get("trajectory_id") or ref.get("trajectory_path")):
            raise ValueError(f"{path}.subagent_trajectory_ref[{index}] requires trajectory_id or trajectory_path")


def _check_finite_numbers(value: object, path: str) -> None:
    """Reject non-finite numbers at their JSON path, including inside extra."""
    if isinstance(value, float) and not isfinite(value):
        raise ValueError(f"{path} must be a finite JSON number")
    if isinstance(value, dict):
        for key, item in value.items():
            _check_finite_numbers(item, f"{path}.{key}")
    elif isinstance(value, list):
        for index, item in enumerate(value):
            _check_finite_numbers(item, f"{path}[{index}]")
