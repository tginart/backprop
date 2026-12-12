"""
Purpose: Check bucket compaction against the original segment reader.
Input: Synthetic event streams, concurrent viewers and injected failures.
Output: Assertions for exact replay, live updates, publication and safe cleanup.
"""
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr
import io
import json
import threading
import time
from unittest.mock import patch

from test_bucket_backend import BucketTestCase, EPOCH_S, FakeGcsClient, moment, record
from backprop_backend.bucket import compaction
from backprop_backend.bucket.compaction import RETENTION_S, compact_bucket
from backprop_backend.bucket.mirror import SWEEP_INTERVAL_S
from backprop_backend.bucket.objects import FileObjects, GcsObjects
from backprop_backend.bucket.packs import MANIFEST_SUFFIX, decode_manifest
from backprop_backend.bucket.segments import write_records
from backprop_backend.bucket.server import running_bucket_server
from backprop_backend.bucket.store import BucketStore


NOW_S = int(EPOCH_S) + 7200


class CompactionTests(BucketTestCase):
    """
    Purpose: Compare independent cold and warm mirrors with the source history.
    Input: A private bucket and separate disk caches.
    Output: Assertions about events, manifests, failures and object requests.
    """

    def setUp(self) -> None:
        super().setUp()
        self.writer = self.mirror(name="writer", clock=lambda: NOW_S)
        self.stop = threading.Event()

    def write(self, second: int, *rows: dict) -> str:
        written = write_records(self.objects, list(rows), now=moment(EPOCH_S + second))
        self.writer.ingest_written(written)
        return written[0][0]

    def compact(self, *, now_s: int = NOW_S, cleanup: bool = False) -> int:
        return compact_bucket(self.writer._cache, now_s=now_s, stop=self.stop,
                              cleanup=cleanup)

    def keys(self, suffix: str) -> list[str]:
        return [key for key in self.objects.list("events/")[0] if key.endswith(suffix)]

    def test_gcs_create_append_cleanup_and_cold_read(self) -> None:
        try:
            import google.api_core.exceptions
        except ImportError:
            self.skipTest("GCS adapter requires google-cloud-storage")
        client = FakeGcsClient()
        self.objects = GcsObjects("test", "root", client=client)
        self.writer = self.mirror(name="cloud")
        self.write(0, record("first"))
        self.write(1, record("second"))
        self.assertEqual(self.compact(), 1)
        self.write(2, record("third"))
        self.write(3, record("fourth"))
        self.assertEqual(self.compact(), 1)
        self.assertEqual(self.compact(cleanup=True, now_s=NOW_S + RETENTION_S), 0)
        self.assertEqual(self.keys(".parquet"), [])
        self.assertEqual(len(self.keys(".pack")), 2)
        reader = self.mirror(name="independent")
        self.assertEqual(reader.refresh(), 4)
        self.assertEqual(reader.read_records(start=0, limit=10),
                         self.writer.read_records(start=0, limit=10))

    def test_uncached_catchup_and_concurrent_late_revisions(self) -> None:
        clock = [NOW_S]
        reader = self.mirror(clock=lambda: clock[0])
        self.write(1, record("first"))
        self.write(4, record("last"))
        self.assertEqual(self.compact(), 1)
        self.assertEqual(reader.refresh(), 2)
        for i in (2, 3):
            write_records(self.objects, [record(str(i))], now=moment(EPOCH_S + i))
        self.assertEqual(self.compact(), 1)
        self.compact(cleanup=True, now_s=NOW_S + RETENTION_S)
        clock[0] += SWEEP_INTERVAL_S
        self.assertEqual(reader.refresh(), 2)
        clock[0] += SWEEP_INTERVAL_S
        with patch.object(self.objects, "get", wraps=self.objects.get) as get:
            self.assertEqual(reader.refresh(), 0)
            get.assert_not_called()
        self.assertEqual(reader.end_offset(), 4)

    def test_cold_replay_interleaves_late_files_and_retains_conflicts(self) -> None:
        self.write(1, record("a"), record("same"))
        self.write(3, record("shared", step=3), record("c"), record("same"))
        self.write(5, record("d"), record("d", step=5))
        with patch.object(self.objects, "get", wraps=self.objects.get) as get:
            self.assertEqual(self.compact(), 1)
            self.assertTrue(all(c.args[0].endswith(MANIFEST_SUFFIX)
                                for c in get.call_args_list))
        self.write(2, record("shared", step=2), record("late"))
        self.write(7201, record("live"))
        # A pre-upgrade client reads only original segments.
        old = self.mirror(name="old")
        with patch("backprop_backend.bucket.mirror.read_packs", return_value={}):
            self.assertEqual(old.refresh(), 7)
        modern = self.mirror()
        with patch.object(self.objects, "get", wraps=self.objects.get) as get:
            self.assertEqual(modern.refresh(), 7)
            self.assertEqual(get.call_count, 4)  # Manifest, pack, late and live.
        self.assertEqual(modern.read_records(start=0, limit=20),
                         old.read_records(start=0, limit=20))
        self.assertEqual(modern.conflict_count(), old.conflict_count())
        self.assertEqual(modern.conflict_count(), 2)
        self.assertEqual(modern._seen, old._seen)
        self.assertEqual(self.compact(), 0)

    def test_partial_cache_restart_resume_and_scoped_sdk_reads(self) -> None:
        self.write(0, record("a", run_id="0001"))
        viewer = self.mirror(persistent=True)
        self.assertEqual(viewer.refresh(), 1)
        viewer.close()
        self.write(1, record("b", run_id="0001"))
        self.write(2, record("c", run_id="0001"))
        self.assertEqual(self.compact(), 1)
        clock = [NOW_S]
        viewer = self.mirror(persistent=True, clock=lambda: clock[0])
        self.assertEqual(viewer.refresh(), 2)
        self.assertEqual(viewer.read_records(start=0, limit=10),
                         self.writer.read_records(start=0, limit=10))
        self.write(10, record("d", run_id="0001"))
        self.write(11, record("e", run_id="0001"))
        self.assertEqual(self.compact(), 1)
        self.assertEqual(self.compact(cleanup=True, now_s=NOW_S + RETENTION_S), 0)
        self.assertFalse(self.keys(".parquet"))
        self.write(7201, record("resumed", run_id="0001"))
        store = BucketStore({"backend": "bucket", "uri": self.uri})
        actual = store.query_archive(project="project", run_id="0001")
        self.addCleanup(store._mirror.close)
        self.assertEqual(actual, self.writer.select_records())
        self.assertEqual(viewer.refresh(), 1)
        clock[0] += SWEEP_INTERVAL_S
        self.assertEqual(viewer.refresh(), 2)
        self.assertEqual(viewer.select_records(), actual)
        viewer.close()
        reopened = self.mirror(persistent=True)
        with patch.object(self.objects, "get", wraps=self.objects.get) as get:
            self.assertEqual(reopened.refresh(), 0)
            self.assertFalse(any(c.args[0].endswith((".pack", ".parquet"))
                                 for c in get.call_args_list))

    def test_lost_upload_and_manifest_race_leave_readable_sources(self) -> None:
        self.write(0, record("a"))
        self.write(1, record("b"))
        with patch.object(self.objects, "replace_version", side_effect=OSError("crash")):
            with redirect_stderr(io.StringIO()) as log:
                self.assertEqual(self.compact(), 0)
            self.assertIn("crash", log.getvalue())
        self.assertEqual(len(self.keys(".pack")), 1)
        self.assertFalse(self.keys(MANIFEST_SUFFIX))
        self.assertEqual(self.mirror().refresh(), 2)
        self.write(2, record("c"))
        barrier = threading.Barrier(2)
        replace = self.objects.replace_version

        def race(*args) -> bool:
            barrier.wait(timeout=10)
            return replace(*args)

        with patch.object(self.objects, "replace_version", side_effect=race):
            with ThreadPoolExecutor(2) as pool:
                results = [pool.submit(self.compact) for _ in range(2)]
                self.assertEqual(sorted(f.result() for f in results), [0, 1])
        self.assertEqual(len(self.keys(".pack")), 2)
        self.assertEqual(self.compact(cleanup=True), 0)
        self.assertEqual(len(self.keys(".pack")), 1)
        self.assertEqual(len(self.keys(".parquet")), 3)
        self.assertEqual(self.mirror(name="fresh").refresh(), 3)

    def test_delete_requires_live_pack_pinned_sources_and_grace_period(self) -> None:
        source = self.write(0, record("a"))
        self.write(1, record("b"))
        self.assertEqual(self.compact(), 1)
        self.compact(cleanup=True, now_s=NOW_S + RETENTION_S - 1)
        self.compact(now_s=NOW_S + RETENTION_S)
        self.assertEqual(len(self.keys(".parquet")), 2)
        pack, = self.keys(".pack")
        data = self.objects.get(pack)
        self.objects._path(pack).write_bytes(b"broken")
        with redirect_stderr(io.StringIO()) as log:
            self.compact(cleanup=True, now_s=NOW_S + RETENTION_S)
            self.assertEqual(self.mirror().refresh(), 2)
        self.assertIn("Invalid remote pack", log.getvalue())
        self.assertEqual(len(self.keys(".parquet")), 2)
        self.objects._path(pack).write_bytes(data)
        delete = self.objects.delete_version

        def replace_before_delete(key, version) -> bool:
            if key == source:
                self.objects._path(key).write_bytes(b"new version")
            return delete(key, version)

        with patch.object(self.objects, "delete_version", side_effect=replace_before_delete):
            self.compact(cleanup=True, now_s=NOW_S + RETENTION_S)
        self.assertEqual(self.keys(".parquet"), [source])
        self.assertEqual(self.objects.get(source), b"new version")
        self.assertEqual(self.mirror(name="rebuilt").refresh(), 2)

    def test_fail_closed_on_missing_history_and_retry_after_repair(self) -> None:
        self.write(0, record("a"))
        self.write(1, record("b"))
        self.assertEqual(self.compact(), 1)
        self.compact(cleanup=True, now_s=NOW_S + RETENTION_S)
        key, = self.keys(MANIFEST_SUFFIX)
        manifest = self.objects.get(key)
        bad = json.loads(manifest)
        bad["packs"][0][1].pop()
        self.objects._path(key).write_bytes(json.dumps(bad).encode())
        reader = self.mirror()
        with self.assertRaises(ValueError):
            reader.refresh()
        self.assertFalse(reader.history_ready)
        self.objects._path(key).write_bytes(manifest)
        pack, = self.keys(".pack")
        data = self.objects.get(pack)
        self.objects._path(pack).write_bytes(b"corruption")
        with self.assertRaises(FileNotFoundError), redirect_stderr(io.StringIO()):
            reader.refresh()
        self.assertFalse(reader.history_ready)
        self.assertEqual(reader.end_offset(), 0)
        self.objects._path(pack).write_bytes(data)
        reader._cache.store(pack, b"bad cached copy")
        self.assertEqual(reader.refresh(), 2)
        self.assertTrue(reader.history_ready)

    def test_bounded_packs_and_interrupted_mirror_transaction(self) -> None:
        for i in range(8):
            self.write(i, record(str(i)))
        self.write(7201, record("live"))
        with patch.object(compaction, "MAX_FILES", 3):
            self.assertEqual(self.compact(), 3)
        key, = self.keys(MANIFEST_SUFFIX)
        packs = decode_manifest(key, self.objects.get(key))
        self.assertEqual([len(p.sources) for p in packs], [3, 3, 2])
        mirror = self.mirror()
        commit = mirror._commit_staged

        def interrupt(loaded, invalid) -> int:
            if mirror.end_offset() == 3:
                raise OSError("interrupted")
            return commit(loaded, invalid)

        with patch.object(mirror, "_commit_staged", side_effect=interrupt):
            with self.assertRaises(OSError):
                mirror.refresh()
        self.assertEqual(mirror.end_offset(), 3)
        self.assertFalse(mirror.history_ready)
        self.assertEqual(mirror.refresh(), 6)
        self.assertEqual(mirror.read_records(start=0, limit=20),
                         self.writer.read_records(start=0, limit=20))

    def test_decoded_limit_and_digest_failure_keep_sources(self) -> None:
        keys = [self.write(i, record(str(i), payload={"x": "a" * 1024}))
                for i in range(4)]
        with patch.object(compaction, "MAX_RECORD_BYTES_PER_PACK", 3000):
            with redirect_stderr(io.StringIO()):
                self.assertEqual(self.compact(), 2)
        self.write(5, record("e"))
        bad = self.write(6, record("f"))
        self.writer._cache.store(bad, self.objects.get(keys[0]))
        with redirect_stderr(io.StringIO()) as log:
            self.assertEqual(self.compact(), 0)
        self.assertIn("digest mismatch", log.getvalue())
        self.assertEqual(self.mirror().refresh(), 6)

    def test_cancel_before_publication_and_preserve_inflight_proposals(self) -> None:
        self.write(0, record("a"))
        self.write(1, record("b"))
        self.assertEqual(self.compact(), 1)
        self.write(2, record("c"))
        self.write(3, record("d"))
        put = self.objects.put_create_only

        def cancel(key, *, data) -> bool:
            self.stop.set()
            return put(key, data=data)

        with patch.object(self.objects, "put_create_only", side_effect=cancel):
            self.assertEqual(self.compact(), 0)
        self.stop.clear()
        self.assertEqual(len(self.keys(".pack")), 2)
        self.assertEqual(self.mirror().refresh(), 4)
        self.assertEqual(self.compact(cleanup=True), 1)
        self.assertEqual(len(self.keys(".pack")), 2)

    def test_startup_worker_does_not_block_live_refresh(self) -> None:
        yesterday = int(time.time() - EPOCH_S - 86400)
        self.write(yesterday, record("a"))
        self.write(yesterday + 1, record("b"))
        started, release, published = (threading.Event() for _ in range(3))
        replace = FileObjects.replace_version

        def pause(store, *args) -> bool:
            started.set()
            if not release.wait(10):
                raise TimeoutError("publication blocked")
            result = replace(store, *args)
            published.set()
            return result

        with patch.object(FileObjects, "replace_version", pause):
            with running_bucket_server(self.uri, refresh_s=0.05) as server:
                try:
                    self.assertTrue(started.wait(5))
                    write_records(self.objects, [record("live")], now=moment(time.time()))
                    deadline = time.monotonic() + 5
                    while server.database.end_offset() < 3 and time.monotonic() < deadline:
                        time.sleep(0.02)
                    self.assertEqual(server.database.end_offset(), 3)
                finally:
                    release.set()
                self.assertTrue(published.wait(5))
        self.assertEqual(self.mirror().refresh(), 3)

    def test_worker_retries_and_stops(self) -> None:
        repeated = threading.Event()

        def run(*args, **kwargs) -> int:
            if job.call_count == 1:
                raise OSError("transient")
            repeated.set()
            return 0

        self.assertEqual(compaction.INTERVAL_S, 3600)
        with patch.object(compaction, "INTERVAL_S", 0.02), \
                patch.object(compaction, "compact_bucket", side_effect=run) as job, \
                redirect_stderr(io.StringIO()) as log:
            with compaction.running_compactor(self.writer._cache, cleanup=False):
                self.assertTrue(repeated.wait(5))
            self.assertIn("transient", log.getvalue())
            self.assertTrue(job.call_args.kwargs["stop"].is_set())
