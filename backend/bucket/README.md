# Bucket backend (GCS or S3 with DuckDB)

Run Backprop on nothing but an object-store prefix. Training jobs write
immutable Parquet segments directly to `gs://` or `s3://`. Each viewer runs
`backprop serve gs://…/prefix`, which mirrors the prefix into a local DuckDB
database and serves the usual dashboard on a loopback port. There is no server
to deploy and no database to operate, and many writers and viewers can share one
prefix.

The public Python APIs, event schema, retry journal, and dashboard are shared with
the [Foundry](../foundry/README.md), [local SQLite](../local/README.md), and
[Google Cloud](../gcp/README.md) backends.

## How it runs

```mermaid
flowchart LR
    Train["Training process + SDK journal"] -- "create-only Parquet segments" --> Bucket["GCS / S3 prefix"]
    Bucket -- "list + download" --> Mirror["backprop serve: DuckDB mirror + object cache"]
    Mirror <--> Browser["Browser dashboard (loopback)"]
    Mirror -- "stop requests, artifact claims" --> Bucket
```

Every SDK flush writes one Parquet segment per run. A segment's key contains the
writer's UTC time and the SHA-256 of its records, so a retried batch writes the
same key, and the create-only write has no effect. Readers remove duplicate event
IDs. If two segments hold different content for the same event ID, the first
copy that a reader ingests wins, and the reader reports the conflict on stderr.

The viewer refreshes on a background thread (every 15 s by default). Active runs
list only the keys after a short lookback. Every run gets a full listing every
five minutes, which catches slow uploads and clock skew. New segments get
gap-free, permanent stream offsets in the mirror, so the dashboard's offset-based
live reads and history snapshots behave as they do on the local backend.

Stop requests go to their own prefix per training process
(`control/…/instance=<id>/`). A training process lists only that small prefix every
15 seconds, so stop delivery does not depend on any clock.

| Object | Responsibility |
| --- | --- |
| `_backprop/installation.json` | The installation ID, which namespaces journal acknowledgements. |
| `events/project=<p>/run_id=<r>/<time>-<sha256>.parquet` | Run events. |
| `events/project=<p>/run_id=<r>/<day>~v1-<revision>-<sha256>.pack` | Immutable Parquet pack with original file names and row indexes. |
| `events/project=<p>/run_id=<r>/<day>~packs.json` | Daily manifest with exact source coverage. |
| `control/project=<p>/run_id=<r>/instance=<i>/<time>-<sha256>.parquet` | Stop requests for one training process. |
| `runs/<run_id>/` | Mission Control canvas, heartbeat, and versioned knob commands and receipts in `control/`. |
| `projects/<project>/canvases/<canvas_id>.json` | Saved project canvas. |
| `files/blobs/<sha256>/<name>` | Content-addressed media and artifact bytes. |
| `files/artifact-resolutions/<key>.json` | First-writer-wins incremental artifact claims. |
| `~/.cache/backprop/bucket/<hash>/` | Each machine's object cache and the viewer's `mirror.duckdb`. |

## Installation and connection

For automatic compaction install this checkout with `python -m pip install
'.[bucket]'` or `python -m pip install '.[bucket,aws]'`. The pinned release
below predates compaction.

```bash
python -m pip install 'backprop-foundry[bucket] @ git+https://github.com/tginart/backprop.git@v0.1.11'        # GCS
python -m pip install 'backprop-foundry[bucket,aws] @ git+https://github.com/tginart/backprop.git@v0.1.11'    # S3
```

Training jobs select the backend with environment variables or a connection file:

```bash
export BACKPROP_BACKEND=bucket
export BACKPROP_BUCKET_URI=gs://your-bucket/backprop
```

```json
{"backend": "bucket", "uri": "gs://your-bucket/backprop"}
```

View the data with:

```bash
backprop serve gs://your-bucket/backprop
```

The first writer or viewer creates `_backprop/installation.json`. The connection
can pin `bucket_id` to refuse a different installation at the same URI.

## Authentication and access

Backprop holds no credentials. GCS uses Application Default Credentials
(`gcloud auth application-default login`, a service account, or workload identity).
S3 uses the standard boto3 credential chain. Basic event publication and
history reads use these roles on the bucket or prefix:

- GCS: `roles/storage.objectCreator` and `roles/storage.objectViewer`.
- S3: `s3:PutObject`, `s3:GetObject` and `s3:ListBucket`.

See the [bucket setup guide](../../docs/bucket-backend.md) for additional
permissions for compaction, optional cleanup and Mission Control.

## Operations

- `backprop serve URI --cache-dir DIR --refresh-s SECONDS` changes the mirror
  location and the refresh interval. Only one `serve` process can open a cache
  directory at a time.
- `backprop import URI JOURNALS…` imports offline journals into the bucket.
- The cache directory can be deleted at any time. The next start rebuilds it
  from the bucket.

### Automatic compaction

`backprop serve` starts a separate worker after the initial mirror refresh.
The worker runs immediately and hourly while the server runs. It groups
uncovered event files by run and UTC day, excluding the current hour and
future timestamps. It reuses the cache and fetches missing files. Control
requests, artifacts and Mission Control keys stay outside the worker's scope.

Each pack has at most 1,024 sources, 8 MiB of compressed input and output,
and 16 MiB of canonical records. The worker uses one DuckDB thread, a 256 MB
DuckDB memory limit and a private spill directory. These bounds apply to the
pack job. The run list, daily metadata, individual object downloads and the
mirror's permanent history still consume additional resources.

1. Copy the original fields, source names and row numbers into Parquet.
   Recompute each source's canonical SHA-256 in row order. Reject mismatches.
2. Upload immutable packs, then append their exact coverage in one conditional
   manifest update. GCS checks the generation, S3 checks the ETag and local
   stores lock the directory and compare the previous digest. A failed upload
   or lost race leaves the previous revision readable. The next pass retries.
3. On a full scan, merge the manifest's source names with the raw file list.
   Replay unseen keys in their original order, even if late uploads split a
   pack. The mirror commits source identities, offsets and conflicts together.
   Incremental polls still pick up new raw files. A bad pack checksum triggers
   a retry from originals. An unreadable manifest or missing history fails the
   refresh so the viewer cannot mark an incomplete cold scan ready.
4. Retain originals by default. **Upgrade all readers before enabling
   `--cleanup-compacted`.** After seven days the worker checks a fresh remote
   pack and the exact source versions against their record digests. It deletes
   only matching versions, with provider preconditions. It can also remove an
   unreferenced proposal once another pack permanently owns that revision.
   Committed packs and manifests must remain available.

Run `PYTHONPATH=sdk python tools/benchmark_compaction.py --segments 720`
to compare two independent cold caches on a one-hour synthetic run. The
benchmark counts object requests and checks every record and offset. It
measures local filesystem performance. Network latency depends on deployment.

### Hosted startup

A cold refresh downloads and stages at most 16 segments per transaction. Each
commit records events, conflicts, and segment keys together. The mirror drops
the staging table after each batch. DuckDB checkpoints the database file at a
128 MiB write-ahead log threshold. This spreads the cost of saving indexes over
several commits. A retry resumes from committed segments. Reusing the cache volume
preserves this progress across pod replacement. An ephemeral volume requires a
fresh backfill. Individual segment size and the growing event indexes still
affect memory use.

To time the rebuild locally at 2 GB, run
`PYTHONPATH=sdk python tools/benchmark_bucket.py --segments 4096` from the
source checkout. The benchmark generates 256 events per segment on local disk
and reports the cold rebuild, warm restart, and next incremental refresh. Allow
about 12 GB of temporary space for the default fixture.

For a hosted service, validate the installation descriptor and bucket list
access, then open the mirror on a writable disk volume. The following example
keeps a 2 GB DuckDB limit and puts spill files on the same volume.

```python
mirror = BucketMirror(
    objects, ObjectCache(objects, cache_dir), bucket_id=bucket_id,
    database_path=cache_dir / "mirror.duckdb",
    memory_limit="2GB", temp_directory=cache_dir / "spill",
)
mirror.start_refresher(refresh_s)
```

The startup hook can return as soon as it starts the worker. Serve readiness
at that point. While `mirror.history_ready` is false, return HTTP 503 with
`Retry-After` for requests that depend on complete history, including writes
that check for conflicting IDs. The worker logs failures and retries. Call
`mirror.close()` on shutdown. Size the spill volume and check peak process RSS
under concurrent reads before increasing the DuckDB limit.

### Proposed bounded cache

1. **Discover projects.** At startup, list project prefixes with a delimiter.
   List run prefixes when the user opens a project. Fetch its segments on the
   first history request. Share one in-flight fill per scope across callers.
   Keep writes durable in the bucket before acknowledging them.
2. **Bound disk and memory.** Key each local DuckDB file by installation and
   project. Pin it during fills and reads. Reserve disk for the database, WAL,
   downloads, blobs, and spill before admitting work. Close and evict the
   least-recently-used idle caches until the reservation fits. Limit concurrent
   open databases and divide a process-wide memory budget among them, with
   headroom for indexes and HTTP workers. If one project exceeds the budget,
   load run or time-window shards. Queue fills when all eligible space is pinned.
3. **Scope archive and live reads together.** Let the dashboard select a project
   from the prefix catalog. Pass it to `loadArchive` and the live subscription.
   Page by `(timestamp, event_id)` within a fixed snapshot. Replace
   `query_page`'s full CSV buffer with a cursor that yields bounded chunks to
   HTTP. Parse each response incrementally and release its cursor on disconnect.
   Cap the displayed time range and use server-side metric downsampling for long
   charts. Namespace cursors by project and cache generation. After eviction,
   require a fresh snapshot before resuming live reads. Route older clients to
   the existing global offset API during migration.

Roll out scoped reads first, compare them with the current mirror, then enable
eviction. Exercise project switches, interrupted fills, concurrent
readers, late segments, and a project larger than the cache. Measure startup
segment GETs (target zero), first-page latency, peak RSS, and total cache bytes.

## Limits

- Dashboard freshness is about the SDK flush interval (5 s) + `--refresh-s`
  + the dashboard's 30 s poll.
- Each SDK flush writes one small object per run, and an idle run writes one
  per heartbeat (30 s). Packs reduce the number of cold reads.
- Each refresh makes about 1 + projects + active runs list calls. A full
  sweep lists every run every five minutes.
- Project-wide SDK reads (for example artifact lookups) list the whole project.
  Reads without a project list the whole prefix.
- The dashboard labels the source "Local". "Connect your code" exports the
  viewer's loopback connection, which writes through the viewer. Use the direct
  bucket connection for training jobs.
- S3-compatible stores that ignore
  `If-None-Match` break first-writer-wins artifact claims.

## Code layout

| File | Responsibility |
| --- | --- |
| `config.py` | URI parsing, connection validation, cache location. |
| `objects.py` | GCS, S3 and `file://` adapters with create-only writes and retry-classified errors. |
| `segments.py` | Bucket layout, installation identity, Parquet encode and decode. |
| `compaction.py` | Background worker, pack verification, publication and optional cleanup. |
| `packs.py` | Manifest validation, source coverage and verified pack downloads. |
| `cache.py` | Shared on-disk cache of immutable objects. |
| `mirror.py` | DuckDB mirror: incremental listing, dedupe, offsets, history queries. |
| `store.py` | SDK store and the per-process stop request reader. |
| `server.py` | `backprop serve` over the local dashboard HTTP handler. |
| `auth.py` | Credential-free connection selection. |
