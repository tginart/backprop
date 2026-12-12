"""
Purpose: Compare cold dashboard reads before and after bucket compaction.
Input: A count of five-second, one-event flushes for one run.
Output: Local latency, object requests and a check of every record and offset.
"""
from __future__ import annotations

import argparse
from collections import Counter
from contextlib import closing
from datetime import datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import tempfile
import threading
from time import perf_counter
from unittest.mock import patch

import backprop  # Initialize the SDK before its backend modules.
from backprop_backend.bucket.cache import ObjectCache
from backprop_backend.bucket.compaction import compact_bucket
from backprop_backend.bucket.mirror import BucketMirror
from backprop_backend.bucket.objects import FileObjects
from backprop_backend.bucket.segments import write_records


def benchmark(directory: Path, segments: int) -> dict:
    """
    Purpose: Time equivalent refreshes with separate, empty disk caches.
    Input: A scratch directory and the number of source segments.
    Output: Timings and counts. The comparison includes manifest GETs.
    """
    objects = FileObjects(directory / "bucket")
    start = datetime(2026, 1, 1, tzinfo=timezone.utc)
    for i in range(segments):
        moment = start + timedelta(seconds=5 * i)
        record = {"schema_version": 1, "event_id": f"event-{i}", "run_id": "demo",
                  "project": "benchmark", "entity": "team", "event_type": "history",
                  "timestamp": moment.isoformat(), "payload": json.dumps({"step": i})}
        write_records(objects, [record], now=moment)
    cache = ObjectCache(objects, directory / "before")
    before, expected = _cold(cache, segments)
    t0 = perf_counter()
    packs = compact_bucket(cache, now_s=int(start.timestamp()) + 5 * segments + 3600,
                           stop=threading.Event())
    elapsed = perf_counter() - t0
    after, actual = _cold(ObjectCache(objects, directory / "after"), segments)
    assert expected == actual and packs > 0
    return {"segments": segments, "packs": packs, "compaction_s": round(elapsed, 3),
            "before": before, "after": after, "records_and_offsets_match": True}


def _cold(cache: ObjectCache, segments: int) -> tuple[dict, str]:
    """
    Purpose: Count calls to the object interface during a full rebuild.
    Input: An empty local cache and expected event count.
    Output: The measurements and a digest of all stream pages.
    """
    objects = cache.objects
    digest = hashlib.sha256()
    with patch.object(objects, "get", wraps=objects.get) as get, \
            patch.object(objects, "list", wraps=objects.list) as listing:
        start = perf_counter()
        with closing(BucketMirror(objects, cache, bucket_id="benchmark",
                                  database_path=cache.directory / "mirror.duckdb",
                                  memory_limit="2GB")) as mirror:
            added = mirror.refresh()
            elapsed = perf_counter() - start
            assert added == segments
            for offset in range(0, segments, 256):
                page = mirror.read_records(start=offset, limit=256)
                digest.update(json.dumps(page, sort_keys=True).encode())
        counts = Counter(Path(call.args[0]).suffix for call in get.call_args_list)
        return {"cold_s": round(elapsed, 3), "list": listing.call_count,
                "get": get.call_count, "get_by_type": dict(counts)}, digest.hexdigest()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--segments", type=int, default=720,
                        help="Number of five-second flushes (default: one hour).")
    args = parser.parse_args()
    if args.segments < 2:
        parser.error("--segments must be at least two")
    with tempfile.TemporaryDirectory() as scratch:
        print(json.dumps(benchmark(Path(scratch), args.segments), indent=2))
