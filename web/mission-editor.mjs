/**
 * Purpose: Edit a declarative canvas and save its JSON to a run or project.
 * Input: The current canvas, project view name, and a storage callback.
 * Output: A validated saved canvas, or an inline validation error.
 */
import {escapeHtml as e} from './model.mjs';

const bindings = {
    stat_card: {source: 'live', value_path: 'current_step'},
    progress_bar: {source: 'live', value_path: 'value', target_path: 'target'},
    timeseries: {source: 'metrics', keys: ['loss']},
    node_grid: {source: 'live', items_path: 'workers'},
    table: {source: 'tables', items_path: 'results'},
    event_log: {}, control_panel: {}, markdown: {text: ''},
};

export function editCanvas(canvas, viewId, save) {
    const dialog = document.createElement('dialog');
    dialog.className = 'mc-editor';
    dialog.setAttribute('aria-label', 'Edit canvas');
    dialog.innerHTML = '<header><h2>Edit canvas</h2><button class="btn" data-close>Close</button></header>' +
        '<label>Title <input data-title></label><div class="mc-tools"><label>Widget type <select data-type>' +
        Object.keys(bindings).map(t => '<option>' + t + '</option>').join('') +
        '</select></label><button class="btn" data-add>Add widget</button></div><div data-list></div>' +
        '<label>Canvas JSON<textarea data-json spellcheck="false" rows="12"></textarea></label>' +
        '<label>Project view name <input data-view placeholder="Leave empty to save to this run"></label>' +
        '<p role="alert"></p><footer><button class="btn primary" data-save>Save canvas</button></footer>';
    document.body.append(dialog);
    const find = selector => dialog.querySelector(selector);
    const json = find('[data-json]'), title = find('[data-title]'), error = find('[role=alert]');
    find('[data-view]').value = viewId;
    function show(spec) {
        json.value = JSON.stringify(spec, null, 2);
        title.value = spec.title;
        find('[data-list]').innerHTML = spec.widgets.map((w, i) =>
            '<div class="mc-tools" data-index="' + i + '"><strong>' + e(w.title) + '</strong>' +
            '<button class="btn" data-move="-1" aria-label="Move up">↑</button>' +
            '<button class="btn" data-move="1" aria-label="Move down">↓</button>' +
            '<button class="btn" data-pin>' + (w.pinned ? 'Unpin' : 'Pin') + '</button>' +
            '<button class="btn" data-remove>Remove</button></div>').join('');
    }
    show(canvas);
    function read() {
        const spec = JSON.parse(json.value);
        if (!Array.isArray(spec.widgets)) throw new Error('Canvas requires a widgets array');
        return spec;
    }
    json.onchange = () => {
        try { show(read()); error.textContent = ''; } catch (problem) { error.textContent = problem.message; }
    };
    title.onchange = () => {
        try { show({...read(), title: title.value}); } catch (problem) { error.textContent = problem.message; }
    };
    dialog.onclick = async event => {
        const button = event.target.closest('button');
        if (!button) return;
        if (button.hasAttribute('data-close')) return dialog.close();
        try {
            error.textContent = '';
            const spec = read();
            if (button.hasAttribute('data-save')) {
                button.disabled = true;
                await save(spec, find('[data-view]').value.trim());
                dialog.close();
                return;
            }
            const widgets = spec.widgets;
            if (button.hasAttribute('data-add')) {
                const type = find('[data-type]').value;
                const y = widgets.reduce((max, w) => Math.max(max, w.grid.y + w.grid.h), 0);
                widgets.push({id: type + '-' + crypto.randomUUID().slice(0, 8), type,
                    title: type.replaceAll('_', ' '), ...bindings[type],
                    grid: {x: 0, y, w: spec.layout.columns, h: 3}});
            } else {
                const index = Number(button.closest('[data-index]').dataset.index);
                const widget = widgets[index];
                if (button.hasAttribute('data-remove')) widgets.splice(index, 1);
                else if (button.hasAttribute('data-pin')) widget.pinned = !widget.pinned;
                else {
                    const next = index + Number(button.dataset.move);
                    if (next < 0 || next >= widgets.length) return;
                    widgets.splice(index, 1);
                    widgets.splice(next, 0, widget);
                }
                widgets.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));
                pack(widgets, spec.layout.columns);
            }
            show(spec);
        } catch (problem) {
            error.textContent = problem.message;
        } finally { button.disabled = false; }
    };
    dialog.addEventListener('close', () => dialog.remove(), {once: true});
    dialog.showModal();
    return dialog;
}

function pack(widgets, columns) {
    let x = 0, y = 0, height = 0;
    for (const {grid} of widgets) {
        if (x + grid.w > columns) { x = 0; y += height; height = 0; }
        grid.x = x;
        grid.y = y;
        x += grid.w;
        height = Math.max(height, grid.h);
    }
}
