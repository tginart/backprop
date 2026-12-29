# Release notes

## 0.1.13

Each run now has a **Dashboards** tab. Register a self-contained HTML template
once per project with `Api.register_dashboard()`. When a job or collector
updates the run's JSON file, Backprop calls `renderReport(data)` with the new
snapshot. If the file fails to load or parse, the last good report stays
visible with a warning. [PR 27](https://github.com/tginart/backprop/pull/27)

Runs follow the latest compatible template by default. Use `run.pin_dashboard()`
to keep a specific revision for one run. You can preview an older revision
with current data without changing the pin.

Registered templates run JavaScript automatically in a sandbox. Give write
access only to people you trust to publish code. Ordinary logged HTML still
has scripts disabled. [Upgrade guide](docs/updates.md#update-the-sdk) ·
[SDK guide](docs/python-api-support.md#dashboards) ·
[Runnable example](examples/README.md#try-run-dashboards)

## 0.1.12

For GCS and S3 buckets, `backprop serve` now combines small event files from
completed UTC hours into verified Parquet packs in the background. In a local
benchmark with 720 files, a cold refresh needed just two object reads instead
of 720. All records and stream offsets matched. The SDK still flushes every
five seconds. [PR 25](https://github.com/tginart/backprop/pull/25)

Backprop keeps the original files by default. **Upgrade every viewer and SDK
that reads history before you enable `--cleanup-compacted`.** This option
deletes verified originals after seven days.
[Bucket permissions and cleanup](docs/bucket-backend.md#automatic-compaction)

## 0.1.11

Bucket backfills now download and commit up to 16 Parquet segments at a time.
An interrupted refresh resumes from the last committed batch. At a 2 GB DuckDB
memory limit, a local stress test rebuilt 13.12 GB of Parquet in 151 seconds
and reopened the cache in 0.55 seconds with zero segment downloads.
[PR 23](https://github.com/tginart/backprop/pull/23)

Hosted services can start the initial refresh in the background and use
`history_ready` to gate requests that need complete history. The mirror still
retains the full event history on disk. [Hosted startup](backend/bucket/README.md#hosted-startup)

## 0.1.10

Bucket-backed artifact logging avoids repeated project-wide event scans during
trajectory imports and ordinary artifact publication. Collection snapshots account
for resumed runs and collection edits, and refresh after offline handoffs,
including failed handoffs. [PR 21](https://github.com/tginart/backprop/pull/21)

Scalar charts keep smoothing in a collapsible footer control. Expanded charts show
a larger slider near the top. Linear 0.01 steps reach 0.99, followed by a final
0.999 level. Value clicks and narrow-panel tracks work throughout the responsive
layout. [PR 20](https://github.com/tginart/backprop/pull/20)

Bucket collection snapshots last until an offline artifact transfer or a new run.
Unrelated collection changes by other writers can remain cached during that time.
Other backends retain fresh collection reads. The public Python API and event
formats remain unchanged.

## 0.1.9

Mission Control panes show horizontal scrollbars by default and preserve both
horizontal and vertical scroll positions as live data refreshes.
[PR 18](https://github.com/tginart/backprop/pull/18)

Empty Workspace and Runs pages now use the same page padding as other empty
project pages. Populated workbenches keep their existing layout.
[PR 17](https://github.com/tginart/backprop/pull/17)

## 0.1.8

In a run’s **Trajectories** tab, filter by training step or transcript length
and sort by the number of steps. In **Projects → Artifacts → Trajectories**,
filter across runs by producing run, batch, prompt group, training step, or
transcript length.

Long live transcripts show the first eight steps while the rest load. The viewer
shows reasoning above each agent reply and formats tool inputs and outputs when
you expand them. Completed calls without a recorded result show **No output
recorded**. [Trajectory viewer](docs/interface.md#inspect-a-trajectory) ·
[PR 15](https://github.com/tginart/backprop/pull/15)

## 0.1.7

Local and bucket dashboards now include **Mission Control**. Trainers can
publish a custom canvas and live state, and expose typed knobs that operators
can change during a run. The dashboard records when the trainer applies or
rejects a change. [Dashboard guide](docs/interface.md#mission-control) ·
[Python SDK](docs/python-api-support.md#mission-control) ·
[Runnable example](examples/README.md#try-live-knobs)

## 0.1.6

The run's **Trajectories** tab now searches all rollouts and shows 25 per page.
Filter by status, batch, and prompt group. Sort by reward, rollout name, time
logged, sample index, or training step. Only opening a rollout loads its transcript.

Select a row to read the transcript full-screen. **Back to trajectories** restores
your filters, sort order, results page, scroll position, and keyboard focus.
Shared links still open the selected rollout or step directly.
[Trajectory viewer](docs/interface.md#inspect-a-trajectory) · [PR 11](https://github.com/tginart/backprop/pull/11)

## 0.1.5

Large runs now have a searchable **Trajectories** tab. Open a rollout to read
its transcript, or narrow the picker to siblings in the same batch and prompt
group. The picker shows up to eight results at a time.

Project **Artifacts** opens on ordinary collections. Imported trajectories have
their own searchable filter with ten collections per page. The run’s **Artifacts**
tab has a single shortcut to its imported trajectories. Existing links to
trajectory files and versions still work.
[Trajectory viewer](docs/interface.md#inspect-a-trajectory) · [PR 10](https://github.com/tginart/backprop/pull/10)

## 0.1.4

Backprop now records and displays ATIF v1.8 agent trajectories. This release
also adds a shared object-storage backend for training runs.

- Import a completed trajectory with `run.log_trajectory`, or record a live
  rollout with `run.start_trajectory`. Append steps and observations as they
  arrive and export the finished ATIF document.
- Compare sibling rollouts by reward in the **Trajectories** tab. Select
  **Input** beside a function name to inspect its arguments. Expand **Output**
  on the row below to read long results. The viewer matches results by call ID
  and keeps your place as live steps arrive.
  [Trajectory viewer](docs/interface.md#inspect-a-trajectory) · [PR 9](https://github.com/tginart/backprop/pull/9)
- Write immutable Parquet segments to a bucket from training jobs. Run
  `backprop serve` with the bucket URI to browse runs through a local DuckDB
  mirror. The bucket backend supports GCS and includes an S3 adapter that has
  not been tested against a live service.
  [Bucket setup](docs/bucket-backend.md) · [PR 8](https://github.com/tginart/backprop/pull/8)

## 0.1.3

Run Backprop on Google Cloud with Cloud Run, Firestore, and GCS, alongside the
existing Foundry and local SQLite backends
([#7](https://github.com/tginart/backprop/pull/7)).

- Store events, partition cursors, file references, and atomic artifact claims in
  Firestore. Store artifact bytes in GCS. Metrics batches do not transfer a SQLite
  database or scan the complete event history.
- Preserve duplicate/conflict handling, offline replay, durable restart behavior,
  metrics, tables, Plotly, artifacts, and cooperative stop through the shared SDK
  and dashboard contracts.
- Use refreshable Google Application Default Credentials for the SDK and Google
  browser sign-in with an installation allowlist. Configure the project, region,
  resources, and OAuth Web client explicitly.
- Deploy dedicated Cloud Run, Firestore, GCS, service-account, and image-repository
  resources. Record ownership for scoped cleanup. Cloud Run scales to zero by
  default; public dashboard assets bypass the four-operation API budget.
- Bound cloud history deadlines and native history memory. Refresh credentials in
  dedicated stop readers and limit live JSON pages to 4 MiB, with exact cursor
  traversal across shorter pages.
- Add platform-specific architecture diagrams, setup, authentication, and operations
  guides for all three backends. Cover native Firestore behavior with emulator
  contracts and the existing shared SDK and browser acceptance scenarios.

Existing public Python APIs and event formats remain compatible. Google Cloud
requires the documented enabled APIs and IAM permissions; the deployment script
lists these prerequisites without enabling APIs. Browser sign-in requires a
one-time OAuth Web client setup. See [Google Cloud setup](docs/gcp-setup.md) and
[backend architecture](README.md#how-it-runs).

## 0.1.2

Run Backprop locally with SQLite and the packaged dashboard, or keep your existing
Foundry connection ([#5](https://github.com/tginart/backprop/pull/5)).

- Add `backprop serve DIRECTORY` for a loopback dashboard and storage API.
- Select local or Foundry through one connection file. Local mode needs no token or OAuth.
- Import existing SDK journals with a separate local ingestion cursor. Preserve source
  records and Foundry acknowledgements, deduplicate retries, and retain stream offsets.
- Preserve imported linked-media choices through source edits, deletion, server restart,
  lost responses, and concurrent imports. Keep artifact integrity and atomic claims.
- Support metrics, history, resume, tables, Plotly, artifacts, preferences, and cooperative
  stop controls through the existing SDK and browser interfaces.
- Package dashboard assets in wheels and source distributions. Document local startup,
  SSH forwarding, journal import, backup/restore, and verification.
- Retain Foundry support and improve bounded archive/live reads, gzip retries, and login
  deadlines. Completed local artifact rounds no longer suppress later identical rounds.

Existing training code, public SDK APIs, and event formats remain compatible. Local mode
requires an explicit local connection and a filesystem with reliable locks and fsync.
Use SSH forwarding for remote access; the local server has no multi-user authentication.

## 0.1.1

Browser workspace improvements from three merged pull requests:

- Preserve scroll, filters, chart controls and expanded views across Foundry refreshes
  ([#1](https://github.com/tginart/backprop/pull/1)).
- Add live scalar-chart smoothing, raw-data overlays and magnetic point inspection
  ([#2](https://github.com/tginart/backprop/pull/2)).
- Make expanded charts fill the available viewport and retain focus across redraws
  ([#3](https://github.com/tginart/backprop/pull/3)).

The Python API and event format remain unchanged from 0.1.0.

## 0.1.0

Initial public release of Backprop: experiment tracking on Palantir Foundry with a
W&B-compatible Python API and a browser workspace.

- Run lifecycle, metrics, configuration, summaries and offline logging.
- Tables, media, artifacts, shared writers and selected framework integrations.
- Run comparison, charts, files and artifact inspection in the browser.
- Foundry resource setup and static website ZIP deployment.
- Bounded browser/OAuth requests, SQL polling and cancellation deadlines.
- Apache-2.0 licensing, integration provenance and third-party notices.

### Compatibility and limits

Backprop targets the experiment-tracking APIs of W&B 0.30.0. See [API
support](docs/python-api-support.md) and [compatibility](docs/compatibility.md) for
supported APIs and Foundry differences.

Use the documented website ZIP installation path; Marketplace/AIP distribution is not
supported. Configure Foundry permissions and external-provider IAM for your
installation. Multi-device GPU capture, legacy Windows console hosts and some Plotly
configurations are experimental.

Legacy fastai 1 has unresolved dependency advisories. See [dependency
security](docs/dependency-security.md) for details and renderer limits.

Foundry website versions are deployment identifiers and can differ from the SDK version.
Use a new, unused website version when deploying, and follow the [updates and rollback
guide](docs/updates.md).
