"""
Purpose: Measure cold and warm bucket refreshes at a 2 GB DuckDB memory limit.
Input: A segment count and a scratch directory on local disk.
Output: One JSON report with compressed input bytes, event counts, and elapsed times.
"""
from __future__ import annotations

import argparse
import base64
from contextlib import closing
from datetime import datetime, timezone
import json
from pathlib import Path
import random
import tempfile
from time import perf_counter

import backprop  # Initialize the SDK before its backend modules.
import duckdb
from backprop_backend.bucket.cache import ObjectCache
from backprop_backend.bucket.mirror import BucketMirror
from backprop_backend.bucket.objects import FileObjects
from backprop_backend.bucket.segments import run_prefix, time_key


ROWS_PER_SEGMENT = 256
SAMPLE_BYTES = 3072


def benchmark(directory: Path, segments: int) -> dict:
    """
    Purpose: Time a full rebuild, a restart, and one new segment in a recent run.
    Input: A private temporary directory and the number of initial segments.
    Output: Elapsed seconds for each operation, with the verified workload size.
    """
    bucket = directory / "bucket"
    objects = FileObjects(bucket)
    cache = ObjectCache(objects, directory / "cache")
    fixture_time = datetime.now(timezone.utc)
    stamp = time_key(fixture_time)
    with duckdb.connect(config={"threads": "2"}) as generator:
        size_bytes = sum(_write_segment(generator, bucket, i, stamp, run=i % 128)
                         for i in range(segments))

        def open_mirror() -> BucketMirror:
            # Keep the synthetic run active even if the rebuild takes hours.
            mirror = BucketMirror(objects, cache, bucket_id="benchmark",
                                  database_path=cache.directory / "mirror.duckdb",
                                  memory_limit="2GB", temp_directory=directory / "spill",
                                  clock=fixture_time.timestamp)
            mirror._db.execute("SET threads = 2")
            return mirror

        expected = segments * ROWS_PER_SEGMENT
        start = perf_counter()
        with closing(open_mirror()) as mirror:
            added = mirror.refresh()
            cold_s = perf_counter() - start
            assert added == expected

        start = perf_counter()
        with closing(open_mirror()) as mirror:
            added = mirror.refresh()
            warm_s = perf_counter() - start
            assert added == 0 and mirror.end_offset() == expected
            _write_segment(generator, bucket, segments, stamp, run=0)
            start = perf_counter()
            added = mirror.refresh()
            incremental_s = perf_counter() - start
            assert added == ROWS_PER_SEGMENT and mirror.end_offset() == expected + added

    return {"memory_limit": "2GB", "duckdb_threads": 2, "segments": segments,
            "events": expected, "parquet_bytes": size_bytes, "cold_s": round(cold_s, 3),
            "warm_restart_s": round(warm_s, 3), "incremental_s": round(incremental_s, 3)}


def _write_segment(db: duckdb.DuckDBPyConnection, bucket: Path, index: int,
                   stamp: str, *, run: int) -> int:
    """
    Purpose: Write a segment with distinct IDs and a 4 KiB JSON sample per event.
    Input: The fixture database, bucket, segment index, timestamp, and run number.
    Output: The size of the compressed Parquet file in bytes.
    """
    project, run_id = f"p{run % 16:02d}", f"r{run // 16:02d}"
    path = bucket / run_prefix("events", project, run_id) / f"{stamp}-{index:08d}.parquet"
    path.parent.mkdir(parents=True, exist_ok=True)
    rng = random.Random(index)
    samples = base64.b64encode(rng.randbytes(SAMPLE_BYTES * ROWS_PER_SEGMENT)).decode()
    start = index * ROWS_PER_SEGMENT
    records = db.sql("""
        SELECT 1 AS schema_version, md5(n::VARCHAR) AS event_id, $run AS run_id,
               $project AS project, 'team' AS entity, 'history' AS event_type,
               '2026-01-01T00:00:00Z' AS timestamp,
               to_json(struct_pack(step := n, metrics := struct_pack(loss := n * 0.1),
                   sample := substr($samples, 1 + (n - $start) * 4096, 4096))) AS payload
        FROM range($start, $stop) AS events(n)
    """, params={"run": run_id, "project": project, "samples": samples,
                 "start": start, "stop": start + ROWS_PER_SEGMENT})
    records.write_parquet(str(path), compression="zstd")
    return path.stat().st_size


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--segments", type=int, default=4096,
                        help="Number of initial Parquet files (256 events per file).")
    parser.add_argument("--scratch-dir", type=Path, default=None,
                        help="Parent for temporary files (default: system temp directory).")
    args = parser.parse_args()
    if args.segments < 1:
        parser.error("--segments must be positive")
    with tempfile.TemporaryDirectory(dir=args.scratch_dir) as scratch:
        print(json.dumps(benchmark(Path(scratch), args.segments), indent=2))
