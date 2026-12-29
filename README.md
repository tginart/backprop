# Backprop

Backprop brings W&B-style experiment tracking to Palantir Foundry, local SQLite, Google Cloud, or a shared GCS/S3 bucket.

It provides a familiar Python API for experiment logging, distributed training,
artifacts and experiment inspection. Backprop runs on four different backend
platforms. GCP, Palantir Foundry, Local SQLite, and a GCS/S3 bucket.

All four backends use the same Python APIs and dashboard. The [backend
READMEs](#how-it-runs) explain each platform's architecture, authentication, and operations.

![Backprop workspace comparing training and validation
metrics](assets/images/workspace.png)

Compare runs and follow their metrics in the workspace.

<details>
<summary>Explore the runs table and a single experiment</summary>

**Runs table.** Browse experiments and compare their latest results.

![Backprop runs table with experiment states and summary
metrics](assets/images/runs.png)

**Run details.** Inspect an experiment's charts, configuration, logs, files and
artifacts from one view.

![Backprop single-run view with automatically generated metric
charts](assets/images/run-details.png)

</details>

## Local backend

Install Backprop 0.1.12 in your training environment:

```bash
python -m pip install 'backprop-foundry @ git+https://github.com/tginart/backprop.git@v0.1.12'
```

For a complete demo from this release's source checkout, run
`python examples/local_smoke.py`.

The smoke demo opens the local dashboard, records live metrics, a table and a
Plotly chart, and verifies an artifact download. The dashboard stays up afterward;
press Ctrl-C to stop it. Run it again to see the saved runs and add a new one.

To host your own experiments:

```bash
backprop serve ./backprop-data
```

Open [the dashboard](http://127.0.0.1:8765). In another terminal, set
`BACKPROP_CONFIG` to the absolute path of `backprop-data/connection.json` and run
your existing training code. Local mode requires no token or browser sign-in.
The installed CLI includes the dashboard assets and needs no source checkout.

See [local setup, journal import, and backup/restore](docs/local-backend.md) and
[backend verification](docs/backend-verification.md).

### Run dashboards

Register a self-contained HTML template with `Api.register_dashboard()` before
training. Each job saves its own JSON file. The run's **Dashboards** tab calls
`renderReport(data)` as the file changes. Preview earlier template revisions or
pin a revision per run with `run.pin_dashboard()`. See the
[SDK guide](docs/python-api-support.md#dashboards) and
[interactive example](examples/README.md#try-run-dashboards).

### Mission Control

Open a run in `backprop serve` and select **Mission Control**. The
[trainer example](examples/README.md#try-live-knobs) publishes a four-widget
canvas and three live knobs. The trainer can connect to the local server or
access a shared bucket directly. Use **Edit canvas** to change bindings and grid
positions, add, reorder or pin widgets, and save a run canvas or a named project
view. Widget paths address nested JSON with dots. Timeseries keys use the names
from `run.log`. Markdown accepts headings, bold text, inline code and HTTP(S) links.

`run.define_canvas(spec)` writes `runs/<run_id>/canvas.json`. Pass
`canvas_id="overview"` for `projects/<project>/canvases/overview.json`.
`run.update_live_state(state)` replaces `live_state.json` with a UTC timestamp,
a phase and a step. Publish every 5–15 seconds. The heartbeat turns stale after
30 seconds and offline after 120. Supply an optional `events` array with
UTC `timestamp`, `message`, and optional `kind` to retain warnings and
rebalances in run history. A companion `live_update.json` lets the next
heartbeat or dashboard read finish an interrupted publication with the original
event IDs. Identical entries replay once. The same run ID in another entity or project
gets a separate scoped prefix. The [v1 schemas](sdk/backprop/mission_schema.py)
define the widget fields, knob types, and request limits.

The trainer decides what each knob changes and when to apply it. See the
[Python SDK reference](docs/python-api-support.md#mission-control) for both
polling styles and the [dashboard guide](docs/interface.md#mission-control)
for the operator workflow. The default `bucket_queue` transport needs no
incoming trainer connection.
The operator stages changes against the displayed version and commits them.
One command can be pending at a time. At a safe point, call
`run.poll_knobs(apply, applied_at_step=step)`. The callback receives all desired
values and must assign them atomically. A callback exception records a rejection.
For manual application, call `update = run.poll_knobs()`, apply
`update.full_values`, then `run.ack_knobs(update, applied_at_step=step)`.
Use `rejected_reason=...` to reject. Use one coordinator per run and make
application idempotent by commit ID across restarts. Registering the same specs
on resume returns the last active values.

For webhooks, register `transport="webhook"` and
`webhook={"url": "https://coordinator.example/knobs", "timeout_s": 5}`.
Set `BACKPROP_WEBHOOK_SECRET` on the server and coordinator, then start
`backprop serve DATA --webhook-allowlist coordinator.example`. The allowlist
accepts exact hostnames or CIDRs. Use `--webhook-secret-env VAR` to select
a different server-side key variable, and register the same `secret_env_var`. The server checks resolved addresses, pins the
connection to a checked IP, and refuses redirects. The coordinator must verify
`X-Backprop-Signature` as `sha256=<hex HMAC-SHA256(secret, timestamp + "." + raw_body)>`.
Read the Unix timestamp from `X-Backprop-Timestamp`, check its freshness, and
deduplicate `commit_id`. Return HTTP 200 with
`version`, `active_values`, and preferably `applied_at_step` and `applied_at_utc`.
The expected coordinator version counts successful applications. The operator
version counts commits, including rejections. A timeout, HTTP 408/429, or
server error leaves an explicit webhook pending for retry with its original
commit ID. With `transport="auto"`, the server queues the same command if the
coordinator is unreachable, returns one of those errors, or fails the allowlist
check. Both consumers must share
deduplication when a response can be lost.

The per-run `control/` directory holds `knob_specs.json`, `knobs_desired.json`,
`knobs_applied.json`, and `knob_events.jsonl`. Grant conditional replacement
access on the mutable Mission Control objects to participating identities.
The JSONL journal serializes competing viewers with a file lock, GCS generation,
or S3 ETag precondition. Each commit and acknowledgment also enters Backprop
history. Applied receipts supply chart markers. For HTTP clients, use
`GET /api/runs/<id>/mission-control?project=<project>&entity=<entity>` and
`POST /api/runs/<id>/knobs/commit` with the same scope and a JSON body containing
`expected_version`, `patch`, and optional `author` and `reason`. A stale commit
returns HTTP 409 with current state.

## Quick Start

Requires Python 3.10 or newer. Install Backprop 0.1.12 in the environment that runs your
training code:

```bash
python -m pip install 'backprop-foundry @ git+https://github.com/tginart/backprop.git@v0.1.12'
```

The Python package contains the SDK. Deploying the browser app requires a source
checkout:

```bash
git clone --branch v0.1.12 https://github.com/tginart/backprop.git
cd backprop
```

Follow the [setup guide](docs/foundry-setup.md) to deploy Backprop in your Foundry
enrollment. Download the connection file from the app's setup page or use the generated
`backend/state.json`:

```bash
export BACKPROP_CONFIG=/path/to/backprop-config.json
```

Supply a Foundry token through `FOUNDRY_TOKEN` or `BACKPROP_TOKEN`, or call
`backprop.login()` to save one locally. The package name is `backprop-foundry`; the
Python import is `backprop`.

```python
import backprop as wandb

with wandb.init(project="my-experiment", config={"lr": 1e-4}) as run:
    run.define_metric("tokens", hidden=True)
    run.define_metric("train/*", step_metric="tokens")

    for step in range(100):
        run.log({"tokens": step * 1024, "train/loss": 1 / (step + 1)})

    run.log({"examples": wandb.Table(
        columns=["input", "prediction"], data=[["hello", "world"]]
    )})
    run.summary["result"] = "complete"
    print(run.url)
```

Open the printed URL to inspect the run. Charts are created automatically from logged
metrics; tables, media and artifacts appear alongside them.

Offline logging needs no Foundry account:

```python
import backprop

with backprop.init(project="demo", mode="offline") as run:
    run.log({"loss": 0.5})
```

For runnable comparisons, artifact pipelines, shared writers and training telemetry, see
the [examples guide](examples/README.md).

To keep existing `import wandb` statements, run your training program through the
compatibility launcher:

```bash
python -m backprop run -- training.py [arguments]
python -m backprop run -- -m your_training_module [arguments]
```

The launcher redirects W&B imports within that Python process. Setting the official
SDK's `WANDB_BASE_URL` to Backprop will not work: compatibility is at the Python API
level.

Frameworks and media formats use **optional dependency groups**, called extras. The base
install stays small; an extra installs the libraries needed for a particular capability.
From a source checkout, for example:

```bash
python -m pip install '.[media,plots]'
```

| Extra | What it adds |
| --- | --- |
| `media` | NumPy and Pillow for image/array inputs. |
| `video` | Array-to-video encoding and its supporting libraries. |
| `plots` | Plotly, Matplotlib and statistical plotting dependencies. |
| `dataframes` | pandas, Polars and Arrow for dataframe inputs and exports. |

Extras such as `torch`, `tensorboard` and `lightning` add their respective framework
integrations. Packages are never installed automatically when a feature is used. See
[`pyproject.toml`](pyproject.toml) for all groups and the [authentication
guide](docs/python-api-support.md#authentication) for credential settings. Each
framework has its own Python requirements. Legacy fastai 1 has known dependency security
limits; see [dependency security](docs/dependency-security.md).

## How it runs

Every backend uses the same event model, durable SDK journal, replay rules, and
browser views. The SDK uploads every five seconds by default; the browser refreshes
every 30 seconds. The selected adapter determines hosting, storage, and authentication.

| Backend | Application and storage | Architecture and operations |
| --- | --- | --- |
| Foundry | Hosted static website, streaming dataset with archive, and file dataset. Clients use Foundry APIs directly. | [Foundry README](backend/foundry/README.md) |
| Local SQLite | Loopback HTTP server, SQLite events and metadata, and a local artifact directory. | [Local SQLite README](backend/local/README.md) |
| Google Cloud | Cloud Run dashboard/API, transactional Firestore events and metadata, and GCS artifacts. | [Google Cloud README](backend/gcp/README.md) |
| Bucket | Training jobs write Parquet segments to GCS or S3; each viewer runs a loopback dashboard over a DuckDB mirror. | [Bucket README](backend/bucket/README.md) |

Each backend README includes its own flow diagram, connection instructions,
authentication model, operational boundaries, and code map. Start with the
[Foundry setup](docs/foundry-setup.md), [local setup](docs/local-backend.md),
[Google Cloud deployment](docs/gcp-setup.md), or [bucket setup](docs/bucket-backend.md) guide for the complete operator workflow.

Select a connection file with `BACKPROP_CONFIG`. Configuration and summary edits,
artifact metadata, and cooperative stop requests remain events on every backend.
Media and artifact snapshots keep immutable bytes in the selected backend's file
storage. External artifact references retain their bytes at the original provider.

## W&B Python SDK Compatibility

Backprop targets **`wandb==0.30.0`** for experiment logging, distributed logging,
artifacts and experiment inspection.

| Area | Supported APIs and behavior |
| --- | --- |
| Lifecycle and metrics | `init`, `log`, `finish`, `Config`, configuration and summary updates, `define_metric`, resume, offline logging, custom axes and summary aggregates. |
| Tables, media and charts | `Table`, `data_types.PartitionedTable`, `JoinedTable`, `EvalTable`, `Image`, `Audio`, `Video`, `Html`, `Histogram`, `Graph`, `Plotly`, `wandb.plot` helpers and locally registered custom charts. |
| Files, artifacts and models | `save`, `restore`, `Artifact`, `log_artifact`, `use_artifact`, `log_model`, `use_model`, immutable snapshots, editable metadata, tags and aliases. |
| Distributed logging and telemetry | `init(mode="shared")`, `run.upsert_artifact`, `run.finish_artifact`, `watch`, `unwatch`, PyTorch parameters/gradients/observed graphs and optional system metrics. |
| Inspection and edits | `Api`, public `Run` history/file/artifact reads, project/run creation, configuration and summary edits, and cooperative stopping. |
| Integrations | TensorBoard, Keras, Lightning Fabric, XGBoost, LightGBM, CatBoost, sklearn, fastai 1, SB3 and Gym/Gymnasium capture. |

The [API support guide](docs/python-api-support.md) describes supported APIs and
options. See [compatibility and migration](docs/compatibility.md) to adapt existing
code.

### Not supported

- **Experiment orchestration:** `sweep`, `agent`, `controller`, sweep inspection,
  Launch, jobs and run queues.
- **Hosted services and administration:** automations, alerts, Model Registry
  links, W&B identity/account administration, and deletion/retention APIs.
- **Specialized formats and other integrations:** `Object3D`, `box3d`, `Molecule`,
  `data_types.Bokeh`, `data_types.WBTraceTree` and framework adapters outside the
  selection above.
- **Separate products and service machinery:** Reports, Weave, Workspaces,
  W&B-hosted chart-specification IDs, and W&B server/background-service protocols.

The [support guide](docs/python-api-support.md#not-supported) lists the exact names.
Unsupported APIs and feature options raise `NotImplementedError`, also catchable as
`backprop.UnsupportedError`. Supported no-ops such as `mode="disabled"` retain their
documented behavior.

### Foundry differences

Foundry provides credentials, permissions, URLs and storage placement. `storage_region`
is unsupported. Artifact versions are content-based rather than sequential W&B version
numbers, and sampled history can differ from W&B.

Edits and shared-writer contributions become visible as events arrive; they do not
promise immediate cross-client consistency. Shared runs have a designated primary and
preserve each writer's local steps.

Multi-device GPU capture and some Plotly configurations are experimental. TensorBoard
imports do not support in-place event-file rewrites. See the [API support
guide](docs/python-api-support.md) for runtime requirements and limitations.

## Architectural Overview

The repository separates the SDK (`sdk/backprop/`), dashboard (`web/`), and backend
adapters (`backend/foundry/`, `backend/local/`, `backend/gcp/`, and `backend/bucket/`). One connection configuration
selects the backend. Both clients read the same event schema to reconstruct runs,
histories and artifact relationships. Browser authentication adapters live in
`web/backends/`; shared Python connection and HTTP code lives under `backend/`.

| Component | Code | Responsibility |
| --- | --- | --- |
| Python entry points | [`__init__.py`](sdk/backprop/__init__.py), [`compatibility.py`](sdk/backprop/compatibility.py) | Run lifecycle, module-level helpers and the `wandb` import aliases used by the launcher. |
| Logging and persistence | [`run.py`](sdk/backprop/run.py), [`transport.py`](sdk/backprop/transport.py), [`connection.py`](backend/connection.py) | A run records changes in a durable journal; the selected adapter publishes acknowledged batches and files. |
| Values and adapters | [`media.py`](sdk/backprop/media.py), [`integration`](sdk/backprop/integration/__init__.py) | Tables, media, artifacts, plotting, training hooks and optional framework callbacks. These use the same run and journal rather than separate upload paths. |
| Experiment inspection | [`apis/public/api.py`](sdk/backprop/apis/public/api.py), [`replay.py`](sdk/backprop/apis/public/replay.py) | `Api` queries, returned run/file/artifact objects, event replay and public edits. |
| Browser app | [`web/app.mjs`](web/app.mjs), [`api.js`](web/api.js), [`model.mjs`](web/model.mjs) | Navigation and views, authenticated reads, and reconstruction of the run model. Chart, table and media viewers live in separate modules. |
| Backend adapters | [`foundry/store.py`](backend/foundry/store.py), [`local/server.py`](backend/local/server.py), [`gcp/database.py`](backend/gcp/database.py), [`bucket/mirror.py`](backend/bucket/mirror.py) | Foundry integration, local SQLite storage, transactional Firestore events with GCS artifacts, or Parquet segments in a bucket with a DuckDB mirror. |
| Installation tools | [`backend/provision.py`](backend/provision.py), [`deploy/deploy.py`](deploy/deploy.py), [`deploy/gcp_deploy.py`](deploy/gcp_deploy.py) | Provision and publish Foundry resources or deploy isolated Google Cloud resources. Local installations use the installed `backprop serve` CLI. |

The [documentation index](docs/README.md) links the installation, migration and
interface guides. See [contributing](CONTRIBUTING.md) for local development and test
commands.

## Support and security

See [release notes](RELEASE_NOTES.md) for compatibility and limitations, [dependency
security](docs/dependency-security.md) for known dependency risks, and the [security
policy](SECURITY.md) to report a vulnerability.

Use [project issues](https://github.com/tginart/backprop/issues) for questions and bug
reports. Keep tokens, local deployment settings and private experiment data out of
reports and commits.

## License

Backprop is licensed under [Apache-2.0](LICENSE). See [NOTICE](NOTICE) and [third-party
notices](THIRD_PARTY_NOTICES.md) for bundled components and attribution.
