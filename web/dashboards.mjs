/**
 * Purpose: Display a project dashboard with the current run's JSON.
 * Input: A run, its project catalog, and the authenticated media reader.
 * Output: Version controls and one isolated report frame.
 */
import {escapeHtml as e} from './model.mjs';
import {withDeadline} from './network.mjs';
import {sha256} from './sha256.mjs';

/**
 * Purpose: Resolve a temporary selection, a run pin, or the latest revision.
 * Input: The run and project registrations in publication order.
 * Output: The exact template and data references, or a reason to wait.
 * Note: A missing pin must never select different code.
 */
export function selectDashboard(run, catalog, schema, preview) {
    const files = new Map(run.files.map(file => [file.name, file]));
    const choices = [...catalog.values()];
    const dashboard = catalog.get(schema) ||
        choices.find(item => files.has(item.dataFile)) || choices[0];
    if (!dashboard) return null;
    const pin = run.dashboardPins?.get(dashboard.schema);
    const revision = preview || pin || dashboard.latest;
    const template = dashboard.revisions.get(revision)?.template;
    const file = files.get(dashboard.dataFile);
    return {dashboard, pin, revision, template, file};
}

/**
 * Purpose: Own one run's controls and the lifetime of its message channel.
 * Input: An authenticated file reader.
 * Output: A view that keeps its selection across new snapshots.
 */
export class DashboardView {
    constructor(read) {
        this.read = read;
    }

    /**
     * Purpose: Reconcile the selection after navigation or an event refresh.
     * Input: The live view element, current run, and its project catalog.
     * Output: Updated controls and a pending or visible report.
     */
    update(root, run, catalog = new Map()) {
        this.run = run;
        this.catalog = catalog;
        if (this.root !== root) {
            this.destroy();
            this.root = root;
            root.innerHTML = '<header></header><p role="status"></p>' +
                '<div class="dashboard-stage"></div>';
            this.header = root.querySelector('header');
            this.status = root.querySelector('[role=status]');
            this.stage = root.querySelector('.dashboard-stage');
            this.header.onchange = event => this._select(event.target);
        }
        const choice = selectDashboard(run, catalog, this.schema, this.preview);
        if (!choice) {
            this.destroy();
            this.header.innerHTML = '';
            const pin = run.dashboardPins?.entries().next().value;
            this._notice(pin ? `Waiting for ${pin[0]} revision ${pin[1]}.` :
                'No dashboards registered. Upload a template with api.register_dashboard().');
            return;
        }
        const {dashboard, revision, template, file} = choice;
        this.header.innerHTML = controls(catalog, choice, this.preview);
        const key = JSON.stringify([run.key, dashboard.schema, revision]);
        if (this.key !== key) {
            this.destroy();
            this.key = key;
        }
        if (!template || !file) {
            this.destroy();
            if (!template) {
                this._notice('Revision ' + revision + ' is unavailable. Retrying on refresh.',
                    {failed: true});
                return;
            }
            this._notice('Waiting for ' + dashboard.dataFile + ' from this run.');
            return;
        }
        // An async renderer can still change its DOM after a request abort.
        // Finish that call first, then apply only the newest snapshot.
        if (this.rendering) {
            this.queued = this.pending !== file.sha256;
            return;
        }
        if (this.pending && this.pending === file.sha256) return;
        this.request?.abort();
        if (this.frame && this.snapshot === file.sha256) {
            this._notice('');
            return;
        }
        this._load(template, file);
    }

    destroy() {
        this.request?.abort();
        this.request = this.key = this.pending = null;
        this.rendering = this.queued = false;
        this._disconnect();
    }

    _disconnect() {
        this.port?.close();
        this.frame?.remove();
        this.port = this.frame = this.snapshot = null;
    }

    _select(select) {
        if (select.name === 'dashboard') {
            this.schema = select.value;
            this.preview = '';
        } else {
            this.preview = select.value;
            this.schema = this.header.querySelector('[name=dashboard]').value;
        }
        this.update(this.root, this.run, this.catalog);
    }

    _notice(message, {failed = false} = {}) {
        this.status.textContent = message;
        this.status.className = failed ? 'notice error' : 'dashboard-status';
        this.status.hidden = !message;
    }

    /**
     * Purpose: Keep a valid report visible while a new file loads.
     * Input: Immutable template and JSON file references from the same run.
     * Output: A new snapshot, or a visible error with a retry on the next poll.
     */
    async _load(template, file) {
        this.pending = file.sha256;
        this.request = new AbortController();
        const {signal} = this.request;
        if (!this.frame) this._notice('Loading dashboard…');
        try {
            const [html, json] = await Promise.all([
                this.port ? undefined : readText(this.read, template, signal),
                readText(this.read, file, signal),
            ]);
            if (signal.aborted) return;
            const data = JSON.parse(json);
            await withDeadline(async deadline => {
                if (!this.port) await this._connect(deadline);
                deadline.throwIfAborted();
                this.rendering = true;
                await this._render({html, data, id: file.sha256});
            }, {signal});
            if (signal.aborted) return;
            this.snapshot = file.sha256;
            this._notice('');
        } catch (error) {
            if (signal.aborted) return;
            if (!this.snapshot || (this.rendering && error.name === 'TimeoutError')) {
                this._disconnect();
            }
            const prefix = this.snapshot ? 'Showing stale data. ' : '';
            this._notice(prefix + 'Could not update dashboard. ' + error.message,
                {failed: true});
        } finally {
            if (this.request?.signal === signal) {
                this.pending = null;
                this.rendering = false;
                if (this.queued) {
                    this.queued = false;
                    this.update(this.root, this.run, this.catalog);
                }
            }
        }
    }

    /**
     * Purpose: Open a private channel before any template or data transfer.
     * Input: The current request signal.
     * Output: A port to the packaged frame, with no access to app credentials.
     */
    _connect(signal) {
        this.frame?.remove();
        const frame = document.createElement('iframe');
        this.frame = frame;
        frame.title = 'Run dashboard';
        frame.setAttribute('sandbox', 'allow-scripts');
        frame.referrerPolicy = 'no-referrer';
        frame.src = './dashboard-frame.html';
        return new Promise(resolve => {
            frame.addEventListener('load', () => {
                const {port1, port2} = new MessageChannel();
                port1.onmessage = ({data}) => {
                    if (signal.aborted || !data?.ready) return;
                    this.port = port1;
                    resolve();
                };
                // An opaque origin needs '*'. Send only the empty port here.
                frame.contentWindow.postMessage('backprop:dashboard', '*', [port2]);
            }, {once: true, signal});
            this.stage.replaceChildren(frame);
        });
    }

    _render(message) {
        return new Promise((resolve, reject) => {
            this.port.onmessage = ({data}) => {
                if (data.id !== message.id) return;
                if (data.error) reject(new Error(data.error));
                else resolve();
            };
            this.port.postMessage(message);
        });
    }
}

/**
 * Purpose: Verify the exact bytes before the frame receives code or data.
 * Input: A media reader, a file reference, and a cancellation signal.
 * Output: UTF-8 text, or an error if the file is corrupt.
 */
async function readText(read, file, signal) {
    const response = await read(file, signal);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length !== file.size || sha256(bytes) !== file.sha256) {
        throw new Error('File integrity check failed.');
    }
    return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
}

/**
 * Purpose: Distinguish the saved default from a temporary preview.
 * Input: The dashboard catalog, resolved selection, and preview ID.
 * Output: Escaped controls with the data path and publication time.
 */
function controls(catalog, {dashboard, revision, pin, file}, preview) {
    const schemas = [...catalog.keys()].map(schema =>
        `<option ${schema === dashboard.schema ? 'selected' : ''}>${e(schema)}</option>`
    );
    const label = id => id.slice(7, 19);
    const versions = [...dashboard.revisions].reverse().map(([id, entry]) => {
        const date = new Date(entry.timestamp).toLocaleString();
        return `<option value="${e(id)}" ${id === preview ? 'selected' : ''}>
            ${e(label(id))} · ${e(date)}${id === dashboard.latest ? ' · Latest' : ''}
        </option>`;
    });
    const current = pin ? 'Pinned' : 'Latest';
    const updated = file ? new Date(file.timestamp).toLocaleTimeString() : '';
    return `<label>Dashboard<select name="dashboard">${schemas.join('')}</select></label>
        <label>Revision<select name="revision" title="${e(revision)}">
            <option value="">${current} · ${e(label(pin || dashboard.latest))}</option>
            ${versions.join('')}
        </select></label>
        <div class="dashboard-source"><code>${e(dashboard.dataFile)}</code>
            ${updated ? `<span>Updated ${e(updated)}</span>` : ''}</div>`;
}
