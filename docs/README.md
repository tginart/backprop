# Backprop 0.1.13 documentation

Start with the [project overview and Quick Start](../README.md), then follow the guides
below to deploy Backprop, log experiments and explore results.

## Backend architecture

Each backend README explains its data flow, resources, authentication, and operations.

| Platform | Architecture |
| --- | --- |
| Foundry | [Hosted website, event stream/archive, and file dataset](../backend/foundry/README.md) |
| Local SQLite | [Loopback HTTP server, SQLite, and local artifact files](../backend/local/README.md) |
| Google Cloud | [Cloud Run, Firestore, GCS, and Google authentication](../backend/gcp/README.md) |
| Bucket | [Parquet segments in GCS or S3, read through a local DuckDB mirror](../backend/bucket/README.md) |

## Get started

| Guide | Use it for |
| --- | --- |
| [Local backend](local-backend.md) | Start the loopback dashboard, configure the SDK, import journals and back up data. |
| [Foundry setup](foundry-setup.md) | Create resources, configure authentication and deploy the browser app. |
| [Bucket backend](bucket-backend.md) | Log directly to a GCS or S3 prefix and view it with a local dashboard. |
| [Google Cloud setup](gcp-setup.md) | Deploy Cloud Run/Firestore/GCS resources, configure Google authentication, verify and clean up. |
| [Using Backprop](interface.md) | Compare runs, explore charts and inspect logs, files and artifacts. |
| [Dashboards](interface.md#dashboards) | View a run's live JSON report and compare template revisions. |
| [Mission Control](interface.md#mission-control) | Edit a run canvas, commit live knob changes and check the trainer's receipt. |
| [Examples](../examples/README.md) | Run training, artifact pipelines, shared writers and offline sync. |

## Python SDK

| Guide | Use it for |
| --- | --- |
| [Python API support](python-api-support.md) | Find supported Python names, arguments and behavior. |
| [Dashboards SDK](python-api-support.md#dashboards) | Register a project template, publish JSON and pin a revision per run. |
| [Mission Control SDK](python-api-support.md#mission-control) | Publish live state, register knobs and apply changes at a training step. |
| [Compatibility and migration](compatibility.md) | Adapt W&B logging code and understand Foundry differences. |
| [Distributed logging](distributed-logging.md) | Coordinate shared writers, artifact finalization and stopping. |

## Operations and security

| Guide | Use it for |
| --- | --- |
| [Backend verification](backend-verification.md) | Verify backend transports, installed packages and browser behavior. |
| [Updates and rollback](updates.md) | Update the SDK and browser app, or restore a previous version. |
| [Dependency security](dependency-security.md) | Understand renderer protections and optional dependency risks. |
| [Security policy](../SECURITY.md) | Report vulnerabilities privately and understand access boundaries. |

## Project

| Document | Use it for |
| --- | --- |
| [Release notes](../RELEASE_NOTES.md) | See what is included in 0.1.13 and its compatibility boundaries. |
| [Contributing](../CONTRIBUTING.md) | Set up development tools, run tests and submit changes. |
| [Third-party notices](../THIRD_PARTY_NOTICES.md) | Find component provenance and attribution. |
| [Apache-2.0 license](../LICENSE) | Read the project license. |
| [NOTICE](../NOTICE) | Read the project and component notices. |
