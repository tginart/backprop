# Using Backprop

A project contains experiments. Its workspace is the default view of their charts, with
a runs sidebar beside the chart area. The Runs page shows the same experiments in a full
table. These are views of one project, not separate stores.

## Find runs and compare charts

- Use the project selector and the labeled navigation rail to change views.
  Rail buttons expose their names on hover and keyboard focus.
- Eyes control which runs are plotted. Table checkboxes select records for
  actions; selection and chart visibility are independent.
- Search, filters, grouping, sorting and columns use the same run analysis in
  the sidebar and full table. Regular-expression search reports invalid input.
- Charts appear automatically from logged values, grouped by key prefix.
  Sections collapse and page six panels at a time. Scalar charts use the logged
  axis definition and the first ten matching visible runs by default.
- Adjust the Smoothing slider on a scalar line plot to reveal its trend, with
  the raw data faintly behind it. Each plot remembers its strength in this browser.
- Hover to read values along a line. The crosshair gently snaps to nearby recorded
  points, which show a dot; values between them are labeled Interpolated. Arrow
  keys inspect recorded points. Legends toggle individual series. Charts support
  zoom, reset, fullscreen and exports.
- Open a run name for Charts, Overview, Logs, Files, Artifacts, Trajectories
  and Dashboards.
  Local and bucket dashboards also offer Mission Control. Returning to the
  project preserves the previous exploration state.

Run visibility, filters and other exploration preferences belong to **this browser**.
The project workspace has an automatic layout. To save a custom layout for a run
or reuse it across runs in the same project, use Mission Control.

## Dashboards

Open a run and select **Dashboards**. Choose a project template under
**Dashboard**. The tab shows the run file it expects and the time of its
last update. The **Revision** menu defaults to the run's pin or the latest
revision. Preview an earlier revision here without changing anyone's default.
Reload the page to return to the saved default.

The tab waits for the job or collector to publish its JSON file. It follows the
workspace's 30-second refresh interval, pause control and manual refresh.
If a new file fails to load or parse, the previous report stays visible with a
warning. The next refresh retries it. An unavailable pin shows an error until
the revision arrives or you choose another revision.

See [SDK setup](python-api-support.md#dashboards) and the
[two-run example](../examples/dashboard.py).

## Mission Control

Open a run in `backprop serve` and select **Mission Control**. The heartbeat
shows how recently the trainer published live state. It turns stale after
30 seconds and offline after 120. The canvas refreshes every five seconds by
default, or at the interval set by the run. Timeseries charts label each shared
writer separately so you can follow its own steps.

In a control panel, edit a knob, review the old and new values, add an optional
reason, and select **Commit**. **Pending** means the trainer has yet to confirm
the change. A receipt shows the application step or time, or the reason for a
rejection. Applied changes appear as markers on step or time charts. To restore
defaults or a previous applied version, select it, choose **Stage restore**,
review the diff, and commit. If another operator commits first, select
**Discard edits** and stage your change against the new version.

![Mission Control displaying a trainer's receipt and its marker on the loss chart](../assets/images/mission-control.png)

Choose **Edit canvas** to add, move or pin widgets and change their data paths.
Leave **Project view name** empty to save to this run, or enter a name to share
the layout across runs in the project. Select a saved layout from **Canvas view**.

## Inspect logged values

Tables, histograms, plots and media receive automatic panels. Rich outputs are stacked
by run/writer. Tables support search, sorting, pagination, column visibility, row
inspection and CSV export. The step selector reconstructs earlier snapshots, including
incremental tables. Images retain their original colors; boxes and masks appear as
independent annotation layers. Audio and video use browser playback controls.

Plotly renders locally, including supported 3D traces. Custom charts use locally
registered specifications, not arbitrary W&B-hosted IDs. Files and artifact versions
expose authenticated downloads. Artifact versions are content-based; lineage shows
relationships recorded in the current project.

## Loading, refreshing and access

The initial screen identifies the project and shows an animated loading status. The
workspace polls every 30 seconds while visible. Pausing stops workspace polling; Refresh remains
available. Failed refreshes retain the last successful data and show the error. Empty
projects offer Python connection instructions.

Foundry sign-in uses Foundry permissions. GCP sign-in uses Google identity and the
installation allowlist. The local loopback server requires no sign-in. Project/entity
names are namespaces, not separate authorization boundaries within one installation.
Logged HTML runs in a script-disabled sandbox. Registered dashboard templates
run scripts automatically in a separate sandbox. External map resources follow the
operator's origin policy; backend credentials are not sent to providers. See
[dependency security](dependency-security.md).

Run-state edits record state; they do not kill training. Stop controls require explicit
write consent and target a cooperating SDK process. An acknowledgment is not
confirmation that training finished.

## Grouping and workspace limits

Grouping aligns exact recorded X coordinates. It does not interpolate missing points or
reproduce W&B's server bucketing. Shared writer-local steps cannot be used as a grouping
axis. Missing contributors remain visible. The browser has a one-million-event workspace
limit. See the [API support guide](python-api-support.md) for format and runtime
requirements, and [dependency security](dependency-security.md) for renderer
constraints.

## Inspect a trajectory

Open a run and select **Trajectories**. Search across all rollouts by ID, name,
batch, prompt group, sample index, or training step. Use the status, batch, and
prompt group filters together to narrow the table. **Training step** selects an
exact training iteration. **Min steps** and **Max steps** filter by the number of
top-level steps in the transcript, including the steps recorded so far in a live
rollout. For example, select training step 240, set **Min steps** to 5, and sort
by **Most steps** to see the longest rollouts from that iteration first.

The table shows 25 results per page, with the lowest recorded rewards first.
Older imports can show a dash in the **Steps** column. Select **Load step counts**
to read those transcripts and include them in step-count filters.

![The Trajectories tab showing a filtered page from a run with 3,002 rollouts](../assets/images/run-trajectories.png)

Select a row to open its full-page transcript. **Back to trajectories** returns
to the same filters, sort order, page, and scroll position. You can also open a
transcript directly from a shared link or the **Open trajectory** action next to
a `trajectory.json` artifact file. On the project's **Artifacts** page, use the
**Trajectories** catalog to search by rollout ID or collection name. Combine a
producing run name or ID, batch, prompt group, exact training step, and minimum
or maximum transcript length. Text filters accept partial matches. Step ranges
use recorded counts and exclude older files whose count is unknown. A collection
appears when a single version matches all the filters. Open it to inspect that version.

![A full-page rollout with tool arguments beside the function and its expanded output below](../assets/images/trajectories.png)

Each user turn starts a section.
Select a step number to put a shareable link to that step in the address bar.
Use **Show tools** to toggle tool rows throughout the transcript. Select **Input**
beside a function name to reveal its arguments inline. Expand **Output** below
the call to read its full-width result. Long outputs scroll inside the accordion.
Both controls work independently with a click, Enter, or Space. Results follow
the recorded call ID. The viewer shows a step’s reasoning above its reply and
formats tool payloads when you expand them. A live call without a linked result
shows **Awaiting output**. If the recording ends without a linked result, it
shows **No output recorded**. An empty result is marked **(empty output)**.
Independent observations appear on their original step.

Long live rollouts show their first eight steps while the remaining parts load.
Live refresh follows new steps at the bottom. Scroll up to read an earlier
turn and use **Jump to latest** to resume following it. **Download ATIF** saves
the original imported file or the completed live rollout.
