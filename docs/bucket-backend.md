# Bucket backend

Use a GCS or S3 prefix as a shared Backprop installation. Training jobs write
directly to the bucket; each person who wants the dashboard runs a local viewer.
See the [bucket backend README](../backend/bucket/README.md) for the architecture.

## 1. Install

The pinned release below predates automatic compaction. To use compaction,
install this checkout with `python -m pip install '.[bucket]'` or
`python -m pip install '.[bucket,aws]'`.

```bash
python -m pip install 'backprop-foundry[bucket] @ git+https://github.com/tginart/backprop.git@v0.1.11'        # GCS
python -m pip install 'backprop-foundry[bucket,aws] @ git+https://github.com/tginart/backprop.git@v0.1.11'    # S3
```

## 2. Grant access

For event and artifact logging, grant access to create and read immutable objects.
For example, a GCS trainer can use the following roles.

```bash
gcloud storage buckets add-iam-policy-binding gs://your-bucket \
    --member=serviceAccount:trainer@project.iam.gserviceaccount.com \
    --role=roles/storage.objectCreator
gcloud storage buckets add-iam-policy-binding gs://your-bucket \
    --member=serviceAccount:trainer@project.iam.gserviceaccount.com \
    --role=roles/storage.objectViewer
```

On a workstation, `gcloud auth application-default login` provides credentials.
Mission Control also replaces objects under `runs/` and `projects/`. For GCS,
give the participating trainer and dashboard identities permission to create,
get, list and delete objects under those prefixes. The delete permission allows
a conditional write to replace the previous generation.

For S3, grant `s3:GetObject` and `s3:PutObject` on the installation's objects
and `s3:ListBucket` on the bucket for the installation prefix. Bucket policies
must permit conditional writes to the Mission Control objects.
[Mission Control storage and transports](../README.md#mission-control)

## 3. Log from training jobs

```bash
export BACKPROP_BACKEND=bucket
export BACKPROP_BUCKET_URI=gs://your-bucket/backprop
python train.py
```

`BACKPROP_CONFIG` can instead point at a file that contains
`{"backend": "bucket", "uri": "gs://your-bucket/backprop"}`. The SDK journal,
retries, offline mode, `backprop sync`, artifacts, resume, and cooperative stops
work as on the other backends.

## 4. View

```bash
backprop serve gs://your-bucket/backprop
```

The viewer caches event history in `~/.cache/backprop/bucket/<hash>/`.
It downloads each committed pack and any original segments outside the packs.
A warm restart reuses previously committed events. The first viewer after
downtime still has to download any backlog of small files.

| Option | Default | Use |
| --- | --- | --- |
| `--refresh-s` | 15 | Seconds between bucket refreshes. |
| `--cache-dir` | `~/.cache/backprop/bucket/<hash>` | Mirror and object cache location. One `serve` per directory. |
| `--port` | 8765 | Loopback dashboard port. |
| `--cleanup-compacted` | off | Remove verified sources after seven days. Upgrade every reader first. |

## Automatic compaction

After the initial refresh, the server packs small event files from completed
UTC hours in the background. It repeats hourly and catches up on restart.
The SDK still flushes every five seconds. Live refresh does not wait for
compaction. Without a server, writers continue as usual.

Allow the viewer to create packs and conditionally replace the daily
`~packs.json` manifests under `events/`. GCS needs delete permission on those
manifest keys for replacement. S3 needs conditional PutObject support.
A viewer without write access can still read history. Check stderr if
compaction cannot publish.

**Keep cleanup off while any viewer or SDK that reads history uses the old
format.** By default, original segments stay available to those clients.
Once all readers support packs and the rollback window has closed, run one
viewer with `--cleanup-compacted` and grant delete access under `events/`.
The viewer verifies remote packs and source records before it deletes the
specific source versions. This requires GCS generation checks or S3 conditional
deletes. Preserve manifests and committed packs in bucket lifecycle policies.
Disabling cleanup stops future deletions. It cannot restore deleted files.

## Costs and limits

- Each SDK flush (every 5 s while a run logs) writes one object per run. An
  idle run writes one per 30 s heartbeat.
- Each viewer refresh makes about 1 + projects + active runs list calls, plus a
  full listing of every run every five minutes.
- A cold scan adds one manifest GET per compacted run-day and a GET per pack.
  The hourly worker lists the event tree. Until cleanup, the bucket also
  retains the original objects and their listing costs.
- The Mission Control tests check S3 conditional requests against the SDK contract.
  Cloud deployment tests require a separate bucket.
