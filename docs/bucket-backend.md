# Bucket backend

Use a GCS or S3 prefix as a shared Backprop installation. Training jobs write
directly to the bucket; each person who wants the dashboard runs a local viewer.
See the [bucket backend README](../backend/bucket/README.md) for the architecture.

## 1. Install

```bash
python -m pip install 'backprop-foundry[bucket] @ git+https://github.com/tginart/backprop.git@v0.1.10'        # GCS
python -m pip install 'backprop-foundry[bucket,aws] @ git+https://github.com/tginart/backprop.git@v0.1.10'    # S3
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

The first start downloads every segment into
`~/.cache/backprop/bucket/<hash>/`. Later starts download only new objects.

| Option | Default | Use |
| --- | --- | --- |
| `--refresh-s` | 15 | Seconds between bucket refreshes. |
| `--cache-dir` | `~/.cache/backprop/bucket/<hash>` | Mirror and object cache location. One `serve` per directory. |
| `--port` | 8765 | Loopback dashboard port. |

## Costs and limits

- Each SDK flush (every 5 s while a run logs) writes one object per run. An
  idle run writes one per 30 s heartbeat.
- Each viewer refresh makes about 1 + projects + active runs list calls, plus a
  full listing of every run every five minutes.
- Objects are never deleted. Compaction of small segments is future work.
- The Mission Control tests check S3 conditional requests against the SDK contract.
  Cloud deployment tests require a separate bucket.
