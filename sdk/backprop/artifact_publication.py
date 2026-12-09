"""Purpose: Reject artifact collection-type conflicts before publication.
Input: An artifact, a run, and the namespace selection policy.
Output: A ValueError if a visible collection has another type.
Note: Bucket runs retain one namespace snapshot and add local publications.
    This preflight check does not provide a transaction between writers.
"""
from __future__ import annotations

from typing import TYPE_CHECKING

from .apis.public import Api

if TYPE_CHECKING:
    from .artifacts import Artifact
    from .run import Run


def validate_collection_type(
    artifact: Artifact, run: Run, *, preserve_owner: bool = True,
) -> None:
    """Purpose: Check the owner or destination collection before publication.
    Input: An artifact, a run, and whether to retain the logged owner namespace.
    Output: A ValueError if the collection has another type.
    Note: A queued artifact retains its source namespace for input handoff.
    """
    entity = artifact.entity if preserve_owner and artifact._logged else run.entity
    project = artifact.project if preserve_owner and artifact._logged else run.project
    with run._lock:
        collections = _collection_types(run, entity=entity, project=project)
        conflicts = sorted(collections.get(artifact._name, set()) - {artifact.type})
    if conflicts:
        raise ValueError(f"Artifact {artifact.name} already exists with type '{conflicts[0]}'; "
                         f"cannot create another with type '{artifact.type}'")


def _collection_types(
    run: Run, *, entity: str, project: str,
) -> dict[str, set[str]]:
    """Purpose: Reuse a bucket namespace snapshot between input transfers.
    Input: A run with its lock held, and the namespace to check.
    Output: All known types for each collection, including queued local outputs.
    Note: Other backends retain a fresh remote read for each check.
    """
    scope = (entity, project)
    is_bucket = getattr(run._sink, "config", {}).get("backend") == "bucket"
    if is_bucket and scope in run._artifact_collection_types:
        return run._artifact_collection_types[scope]
    if is_bucket:
        from .artifact_updates import artifact_views
        from .transport import read_journal

        remote = run._sink.read_events(entity=entity, project=project)
        local = read_journal(run.sync_dir, sink=run._sink)
        # Project collection edits over both sources. Prefer local file references.
        visible = {event["event_id"]: event for event in [*remote, *local]
                   if (event.get("entity", ""), event["project"]) == scope}
        records = artifact_views(visible.values())
    else:
        api = Api._from_store(run._sink, entity=entity, project=project, config=run._deployment)
        records = api._artifact_events(entity, project)
    collections: dict[str, set[str]] = {}
    for event in records:
        payload = event["payload"]
        collections.setdefault(payload["name"], set()).add(payload["artifact_type"])
    if is_bucket:
        run._artifact_collection_types[scope] = collections
        run._artifact_collection_members[scope] = {
            event["payload"]["artifact_id"] for event in records
        }
    return collections
