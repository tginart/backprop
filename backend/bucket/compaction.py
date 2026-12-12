"""
Purpose: Replace many small bucket reads with a few immutable Parquet packs.
Input: An event tree and the local cache of a dashboard server.
Output: Verified packs and conditional updates to daily manifests.
Note: The worker has its own DuckDB connection. It never holds a mirror lock.
"""
from __future__ import annotations

from collections.abc import Iterator
from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
from itertools import groupby
import json
from pathlib import Path
import sys
import tempfile
import threading
import time

from backprop_backend.records import FIELDS
from .cache import ObjectCache
from .objects import dependency
from .packs import (
    MANIFEST_SUFFIX, MAX_FILES, MAX_PACK_BYTES, PACK, SEGMENT, Pack,
    decode_manifest, encode_manifest,
)
from .segments import COLUMNS, _sql_path, run_prefix, time_key


INTERVAL_S = 3600
RETENTION_S = 7 * 86400
MAX_RECORD_BYTES_PER_PACK = 16 * 1024 * 1024
SOURCE_SQL = (
    f"SELECT parse_filename(filename) AS source, file_row_number AS row_index, {FIELDS} "
    "FROM read_parquet(?, filename=true, file_row_number=true, hive_partitioning=false)"
)
PACK_SQL = (
    f"SELECT source, row_index, {FIELDS} FROM read_parquet(?, hive_partitioning=false)"
)


@contextmanager
def running_compactor(cache: ObjectCache, *, cleanup: bool) -> Iterator[None]:
    """
    Purpose: Catch up at server start and then repeat once per hour.
    Input: The server cache and the operator's source cleanup choice.
    Output: A worker that stops with the server. Failures leave reads available.
    """
    stop = threading.Event()

    def loop() -> None:
        while not stop.is_set():
            start = time.monotonic()
            try:
                compact_bucket(cache, now_s=int(time.time()), stop=stop, cleanup=cleanup)
            except Exception as error:
                print(f"Backprop compaction failed: {error}", file=sys.stderr, flush=True)
            stop.wait(max(0, INTERVAL_S - (time.monotonic() - start)))

    worker = threading.Thread(target=loop, name="backprop-bucket-compact", daemon=True)
    worker.start()
    try:
        yield
    finally:
        stop.set()
        worker.join()


def compact_bucket(cache: ObjectCache, *, now_s: int, stop: threading.Event,
                   cleanup: bool = False) -> int:
    """
    Purpose: Pack complete UTC hours. Exclude control, artifact and live data.
    Input: The local cache, time, stop event and optional cleanup permission.
    Output: The number of new packs in successful manifest updates.
    Method:
        1. List one run at a time. Group its objects by UTC date.
        2. Reuse the local files. Fetch any absent source on demand.
        3. Publish each day's new packs together. Retry failed days next hour.
    """
    objects = cache.objects
    cutoff = time_key(datetime.fromtimestamp(now_s - now_s % INTERVAL_S, timezone.utc))
    count = 0
    duckdb = dependency("duckdb", "bucket")
    with tempfile.TemporaryDirectory(prefix="backprop-pack-") as scratch:
        config = {"threads": 1, "memory_limit": "256MB", "temp_directory": scratch}
        with duckdb.connect(config=config) as db:
            for directory in _runs(objects, stop):
                keys, _ = objects.list(directory)
                for day, group in groupby(keys, lambda k: k[len(directory):][:8]):
                    if stop.is_set():
                        return count
                    if not day.isdigit() or len(day) != 8:
                        continue
                    try:
                        count += _compact_day(
                            db, cache, directory + day, list(group), directory + cutoff,
                            Path(scratch), now_s, stop, cleanup=cleanup)
                    except Exception as error:
                        print(f"Backprop compaction failed for {directory}{day}: {error}",
                              file=sys.stderr, flush=True)
    return count


def _runs(objects, stop: threading.Event) -> Iterator[str]:
    for project in objects.list("events/", delimiter="/")[1]:
        if not project.startswith("events/project="):
            continue
        if stop.is_set():
            return
        for directory in objects.list(project, delimiter="/")[1]:
            if stop.is_set():
                return
            if directory.startswith(project + "run_id="):
                yield directory


def _compact_day(db, cache: ObjectCache, prefix: str, keys: list[str], cutoff: str,
                 scratch: Path, now_s: int, stop: threading.Event, *,
                 cleanup: bool) -> int:
    """
    Purpose: Publish an append-only manifest with one compare-and-swap.
    Input: A run and day prefix, its objects, the cutoff and worker resources.
    Output: The number of new packs. A lost race leaves the winner intact.
    Note: A later sweep can reclaim a lost proposal once its revision is taken.
    """
    objects = cache.objects
    key = prefix + MANIFEST_SUFFIX
    keys = [k for k in keys if "/" not in k[len(prefix):]]
    packs = []
    version = None
    if key in keys:
        data, version = objects.read_version(key)
        packs = decode_manifest(key, data)
    covered = {source for pack in packs for source in pack.sources}
    candidates = [k for k in keys if k < cutoff and k not in covered
                  and SEGMENT.fullmatch(k.rsplit("/", 1)[1])]
    additions = []
    for group in _groups(cache, candidates, stop):
        if stop.is_set():
            return 0
        for sources, data in _build(db, cache, group, scratch, stop):
            if stop.is_set():
                return 0
            revision = len(packs) + len(additions) + 1
            digest = hashlib.sha256(data).hexdigest()
            name = f"{prefix}~v1-{revision}-{digest}.pack"
            if not objects.put_create_only(name, data=data) and objects.get(name) != data:
                raise ValueError(f"Damaged pack already exists: {name}")
            additions.append(Pack(name, tuple(sources), now_s))
    if additions:
        if stop.is_set() or not objects.replace_version(
                key, encode_manifest(packs + additions), version):
            return 0
    if cleanup and packs:
        _collect(db, objects, packs, set(keys), scratch, now_s, stop)
    return len(additions)


def _groups(cache: ObjectCache, candidates: list[str],
            stop: threading.Event) -> Iterator[list[str]]:
    """
    Purpose: Bound both the file count and compressed input per job.
    Input: Uncovered keys in order.
    Output: Groups of at least two locally available files.
    """
    group = []
    total = 0
    for key in candidates:
        if stop.is_set():
            return
        try:
            size = cache.fetch(key).stat().st_size
        except FileNotFoundError:
            continue
        if size > MAX_PACK_BYTES:
            continue
        if len(group) == MAX_FILES or total + size > MAX_PACK_BYTES:
            if len(group) > 1:
                yield group
            group, total = [], 0
        group.append(key)
        total += size
    if len(group) > 1:
        yield group


def _build(db, cache: ObjectCache, sources: list[str], scratch: Path,
           stop: threading.Event) -> Iterator[tuple[list[str], bytes]]:
    """
    Purpose: Create a bounded pack and check its records against the source keys.
    Input: One group of local segment files and the private scratch directory.
    Output: Verified pack bytes. Split large groups and isolate invalid files.
    """
    if len(sources) < 2 or stop.is_set():
        return
    duckdb = dependency("duckdb", "bucket")
    path = scratch / "pack.parquet"
    files = [str(cache.cached_path(key)) for key in sources]
    try:
        db.execute(f"COPY ({SOURCE_SQL}) TO {_sql_path(path)} "
                   "(FORMAT parquet, COMPRESSION zstd, ROW_GROUP_SIZE 2048)", [files])
        if path.stat().st_size <= MAX_PACK_BYTES:
            _verify(db, PACK_SQL, path, sources)
            yield sources, path.read_bytes()
            return
    except (ValueError, duckdb.InvalidInputException, duckdb.BinderException,
            duckdb.ConversionException, duckdb.OutOfMemoryException) as error:
        print(f"Backprop cannot pack group at {sources[0]}: {error}",
              file=sys.stderr, flush=True)
    middle = len(sources) // 2
    yield from _build(db, cache, sources[:middle], scratch, stop)
    yield from _build(db, cache, sources[middle:], scratch, stop)


def _verify(db, sql: str, path: Path, sources: list[str] | tuple[str, ...]) -> None:
    """
    Purpose: Reproduce the writer's SHA-256 for every original segment.
    Input: A pack or an original file and the exact ordered source keys.
    Output: An exception on any missing, extra, altered or reordered record.
    Note: The writer already canonicalized the payload string before Parquet.
    """
    rows = db.execute(sql + " ORDER BY source, row_index", [str(path)])
    total = 0
    row = rows.fetchone()
    for key in sources:
        name = key.rsplit("/", 1)[1]
        digest = hashlib.sha256()
        index = 0
        while row and row[0] == name:
            if row[1] != index:
                raise ValueError(f"Invalid row index for {key}")
            if index:
                digest.update(b"\n")
            record = dict(zip(COLUMNS, row[2:]))
            prefix = run_prefix("events", record["project"], record["run_id"])
            if key != prefix + name:
                raise ValueError(f"Unexpected run for {key}")
            canonical = json.dumps(record, sort_keys=True, separators=(",", ":")).encode()
            total += len(canonical)
            if total > MAX_RECORD_BYTES_PER_PACK:
                raise ValueError("Pack exceeds the decoded size limit")
            digest.update(canonical)
            index += 1
            row = rows.fetchone()
        if not index or not name.endswith(f"-{digest.hexdigest()}.parquet"):
            raise ValueError(f"Source digest mismatch for {key}")
    if row:
        raise ValueError("Pack contains an unexpected source")


def _collect(db, objects, packs: list[Pack], listed: set[str], scratch: Path,
             now_s: int, stop: threading.Event) -> None:
    """
    Purpose: Remove verified old sources and obsolete upload proposals.
    Input: A committed manifest, the prior list, and worker resources.
    Output: Conditional deletes only. A changed version survives.
    Method:
        1. Verify a fresh remote pack and all its canonical record digests.
        2. Verify each original from a pinned read before its conditional delete.
        3. Reclaim unreferenced packs only for already committed revisions.
    """
    path = scratch / "verify.parquet"
    for pack in packs:
        if stop.is_set():
            return
        if now_s - pack.created_s < RETENTION_S or listed.isdisjoint(pack.sources):
            continue
        data = objects.get(pack.key)
        if hashlib.sha256(data).hexdigest() != pack.digest:
            raise ValueError(f"Invalid remote pack: {pack.key}")
        path.write_bytes(data)
        _verify(db, PACK_SQL, path, pack.sources)
        for key in pack.sources:
            if stop.is_set():
                return
            if key not in listed:
                continue
            data, version = objects.read_version(key)
            if data is None:
                continue
            original = scratch / key.rsplit("/", 1)[1]
            try:
                original.write_bytes(data)
                _verify(db, SOURCE_SQL, original, [key])
                objects.delete_version(key, version)
            finally:
                original.unlink(missing_ok=True)

    committed = {pack.key for pack in packs}
    for key in listed - committed:
        if stop.is_set():
            return
        match = PACK.fullmatch(key.rsplit("/", 1)[1])
        if match and int(match[1]) <= len(packs):
            data, version = objects.read_version(key)
            if data is not None and hashlib.sha256(data).hexdigest() == match[2]:
                objects.delete_version(key, version)
