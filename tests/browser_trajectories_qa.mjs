/**
 * Purpose: Verify the trajectory workflow against a real local SDK and browser.
 * Input: An installed Backprop, Playwright, and the interactive inventory example.
 * Output: Browser assertions and a screenshot of the lower-reward rollout.
 */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp, mkdir, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const directory = await mkdtemp(join(tmpdir(), 'backprop-trajectory-'));
const screenshot = process.env.TRAJECTORY_SCREENSHOT || join(root, 'test-results/trajectories.png');
const children = [];
let browser, page;

function launch(args) {
    const child = spawn(process.env.BACKPROP_PYTHON || 'python3', ['-u', ...args],
        {cwd: directory, env: {...process.env, PYTHONPATH: join(root, 'sdk')}});
    children.push(child);
    child.stderr.pipe(process.stderr);
    return {child, lines: createInterface({input: child.stdout})[Symbol.asyncIterator]()};
}

async function waitForLine(lines, prefix) {
    let timer;
    const marker = async () => {
        for (;;) {
            const {value, done} = await lines.next();
            if (done) throw Error(`Process exited before "${prefix}"`);
            if (value.startsWith(prefix)) return value.slice(prefix.length);
        }
    };
    try {
        return await Promise.race([marker(), new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error(`Timed out waiting for "${prefix}"`)), 45000);
        })]);
    } finally { clearTimeout(timer); }
}

try {
    const server = launch(['-m', 'backprop', 'serve', join(directory, 'data'), '--port', '0']);
    const origin = await waitForLine(server.lines, 'Backprop dashboard: ');
    const example = launch([join(root, 'examples/agent_trajectories.py'), '--mode', 'online',
        '--config', join(directory, 'data/connection.json'), '--pause', '--output', directory]);
    const run = await waitForLine(example.lines, 'Run ID: ');
    await waitForLine(example.lines, 'Step 3 pending.');
    browser = await chromium.launch({headless: true, executablePath: process.env.CHROMIUM_EXECUTABLE});
    page = await browser.newPage({viewport: {width: 1280, height: 840}, deviceScaleFactor: 2});
    const errors = [], media = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('request', req => { if (req.url().includes('/content?')) media.push(req.url()); });
    const url = new URL(origin);
    url.search = new URLSearchParams({view: 'run', project: 'backprop/backprop-examples', run, tab: 'trajectories'});
    await page.goto(url.href);
    const low = page.getByRole('link', {name: 'stale-snapshot', exact: true});
    await low.waitFor();
    const lengths = page.getByRole('spinbutton', {name:'Min steps'});
    await page.getByRole('spinbutton', {name:'Training step'}).fill('24');
    await page.getByText(/No matching trajectories/).waitFor();
    await page.getByRole('spinbutton', {name:'Training step'}).fill('240');
    await lengths.fill('4');
    assert.deepEqual(await page.locator('[data-select-rollout]').allTextContents(), ['current-snapshot']);
    await lengths.fill('');
    await page.getByRole('combobox', {name:'Sort by'}).selectOption('steps-high');
    assert.deepEqual(await page.locator('[data-select-rollout]').allTextContents(), ['current-snapshot', 'stale-snapshot']);
    await page.getByRole('spinbutton', {name:'Max steps'}).fill('3');
    assert.equal(media.length, 0, 'Browsing fetched a transcript body');
    await low.click();
    const east = page.locator('[data-view-key="east"]');
    await east.getByText('Awaiting output', {exact: true}).waitFor();
    assert.equal(await east.locator('.traj-output').count(), 0);
    const agentStep = page.locator('[data-atif-step="3"]');
    assert(await agentStep.evaluate(step =>
        Boolean(step.querySelector('[data-view-key="reasoning"]').compareDocumentPosition(
            step.querySelector('.traj-message')) & Node.DOCUMENT_POSITION_FOLLOWING)));
    assert.equal(await agentStep.locator('[data-view-key="reasoning"] pre').textContent(), '');
    await agentStep.getByText('Reasoning', {exact:true}).click();
    await agentStep.getByText('Both warehouse counts must come from the same daily snapshot.').waitFor();
    await agentStep.getByText('Reasoning', {exact:true}).click();
    const input = east.getByText('Input', {exact: true});
    const output = east.locator('.traj-output > summary');
    const results = east.locator('.traj-results');
    await input.focus();
    await page.keyboard.press('Enter');
    assert.match(await east.innerText(), /2026-04-17/);
    assert.equal(await results.isVisible(), false);
    const scroll = page.locator('.traj-scroll');
    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
    example.child.stdin.write('\n');
    await waitForLine(example.lines, 'Step 6 pending.');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.locator('[data-atif-step="6"]').waitFor({state: 'attached'});
    assert(await scroll.evaluate(n => Math.abs(n.scrollHeight - n.clientHeight - n.scrollTop) < 5));
    assert.equal(await results.locator('pre').count(), 0);
    await output.click();
    await results.getByText(/east-0051/).waitFor();
    assert.match(await east.innerText(), /"units": 51/);
    assert.match(await east.innerText(), /"warehouse": "east"/);
    await input.click();
    assert.equal(await east.locator('.traj-input > code').isVisible(), false);
    assert(await results.isVisible());
    await input.click();
    await scroll.evaluate(node => {
        const turn = node.querySelector('[data-atif-step="2"]').closest('.traj-turn');
        node.scrollTop += turn.getBoundingClientRect().top - node.getBoundingClientRect().top;
    });
    await page.getByRole('button', {name: /Jump to latest/}).waitFor();
    await verifyCallLayout(east);
    await mkdir(dirname(screenshot), {recursive: true});
    await page.locator('.traj-layout').screenshot({path: screenshot});
    await east.screenshot({path: join(dirname(screenshot), 'trajectory-tool-rows.png')});
    await output.focus();
    await page.keyboard.press('Space');
    await page.keyboard.press('Space');
    const position = await scroll.evaluate(node => node.scrollTop);
    assert(position > 0);
    const outputPosition = await results.evaluate(node => {
        node.scrollTop = node.scrollHeight;
        return node.scrollTop;
    });
    assert(outputPosition > 0);
    example.child.stdin.write('\n');
    await waitForLine(example.lines, 'Results: ');
    // Trigger the dashboard poll through its normal timer, keeping the reader focused.
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.getByRole('button', {name: 'Download ATIF'}).waitFor();
    await page.locator('[data-atif-step="7"]').waitFor({state: 'attached'});
    assert.equal(await scroll.evaluate(node => node.scrollTop), position);
    assert(await output.evaluate(node => node === document.activeElement && node.parentElement.open));
    assert(await input.evaluate(node => node.parentElement.open));
    assert.equal(await results.evaluate(node => node.scrollTop), outputPosition);
    await page.getByRole('button', {name: /Jump to latest/}).click();
    assert(await scroll.evaluate(n => Math.abs(n.scrollHeight - n.clientHeight - n.scrollTop) < 5));
    await page.locator('[data-step-link="3"]').click();
    assert.equal(new URL(page.url()).searchParams.get('step'), '3');
    await page.reload();
    await page.waitForFunction(() => document.activeElement?.dataset.stepLink === '3');
    const download = page.waitForEvent('download');
    await page.getByRole('button', {name: 'Download ATIF'}).click();
    const doc = JSON.parse(await readFile(await (await download).path(), 'utf8'));
    assert.equal(doc.schema_version, 'ATIF-v1.8');
    assert.equal(doc.steps.length, 7);
    assert.equal(doc.steps[2].observation.results[0].source_call_id, 'west');
    await page.getByLabel('Show tools').uncheck();
    assert.equal(await east.isVisible(), false);
    await page.getByLabel('Show tools').check();
    await page.getByRole('button', {name:'Back to trajectories'}).click();
    assert.equal(await page.getByLabel('Max steps').inputValue(), '3');
    await page.getByRole('button', {name:'Reset', exact:true}).click();
    await page.getByRole('link', {name:'current-snapshot', exact:true}).click();
    await page.getByText('The two warehouses held 84 units.').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('step'), null);
    await page.getByRole('button', {name:'Back to trajectories'}).click();
    await page.getByRole('button', {name: 'Artifacts', exact: true}).last().click();
    await page.getByRole('button', {name: 'Open trajectory'}).click();
    await page.getByText('The two warehouses held 84 units.').waitFor();
    await page.setViewportSize({width: 390, height: 844});
    await page.reload();
    await page.getByText('The two warehouses held 84 units.').waitFor();
    const readerBox = await page.locator('.trajectory-page').boundingBox();
    assert.deepEqual(readerBox, {x:0, y:0, width:390, height:844});
    assert.equal(await page.locator('.traj-browser,.sidebar,.run-tabs').count(), 0);
    await input.click();
    await output.click();
    await verifyCallLayout(east);
    assert(await results.evaluate(n => n.scrollHeight > n.clientHeight && n.scrollWidth === n.clientWidth));
    await output.click();
    assert(await east.locator('.traj-input > code').isVisible());
    assert.equal(await results.isVisible(), false);
    const fixture = launch([join(root, 'tests/fixtures/trajectory_catalog.py'), join(directory, 'data'), '3000']);
    await waitForLine(fixture.lines, 'Catalog ready.');
    await verifyLargeCatalog(page, url, media);
    await verifyLongRecording(page);
    assert.deepEqual(errors, []);
    console.log('PASS: live trajectory workflow and bounded project and run browsing with 3,001 imported rollouts');
} catch (error) {
    if (page) console.error(await page.locator('body').innerText());
    throw error;
} finally {
    await browser?.close();
    for (const child of children) child.kill();
    await rm(directory, {recursive: true, force: true});
}

/** Verify a long recording with large tool arguments, missing results and repeated visits. */
async function verifyLongRecording(page) {
    const report = await page.evaluate(async () => {
        const {createTrajectoryViewer} = await import('./trajectory-view.mjs');
        const args = Object.fromEntries(Array.from({length:100}, (_, i) => [`field-${i}`, i]));
        const steps = Array.from({length:200}, (_, i) => ({
            step_id:i+1, source:'agent', message:'Check stock',
            tool_calls:[{tool_call_id:'lookup', function_name:'lookup', arguments:args}],
            observation:{results:i === 0 ? [] : [{source_call_id:'lookup', content:JSON.stringify(args)}]},
        }));
        const doc = {schema_version:'ATIF-v1.8', agent:{name:'inventory', version:'1'}, steps};
        const file = {name:'trajectory.json', path:'blobs/test', rolloutId:'long'};
        const run = {key:'test/run', id:'run', artifacts:[{name:'long', files:[file]}]};
        let reads = 0;
        const viewer = createTrajectoryViewer({read:async () => { reads++; return doc; }, registerDownload:() => 1});
        const root = document.createElement('main');
        document.body.append(root);
        async function open(id) {
            root.innerHTML = viewer.render(run, id);
            await viewer.hydrate(root);
        }
        try {
            await open('long');
            const scroll = root.querySelector('.traj-scroll');
            const missing = scroll.querySelector('[data-atif-step="1"] .traj-status').textContent;
            const collapsedTokens = scroll.querySelectorAll('.traj-key').length;
            const button = scroll.querySelector('.traj-output summary');
            button.click();
            const openTokens = root.querySelectorAll('.traj-output .traj-key').length;
            await open('long');
            const retained = button === root.querySelector('.traj-output summary');
            await open();
            await open('long');
            return {missing, collapsedTokens, openTokens, retained, reads};
        } finally { root.remove(); }
    });
    assert.deepEqual(report, {missing:'No output recorded', collapsedTokens:0, openTokens:100, retained:true, reads:1});
}

/** Verify the adjacent input toggle and the full-width output at either viewport size. */
async function verifyCallLayout(tool) {
    const [name, toggle, header, output] = await Promise.all([
        tool.locator('.traj-call-heading > code').boundingBox(),
        tool.locator('.traj-input summary').boundingBox(),
        tool.locator('.traj-tool-name').boundingBox(),
        tool.locator('.traj-output').boundingBox(),
    ]);
    assert(toggle.x >= name.x + name.width && toggle.x < name.x + name.width + 20);
    assert(toggle.y <= name.y + name.height && name.y <= toggle.y + toggle.height);
    assert(Math.abs(output.width - header.width) < 1 && Math.abs(output.x - header.x) < 1);
    assert(output.y > header.y + header.height);
    assert(await tool.locator('.traj-output > summary .traj-status').isVisible());
}

/** Purpose: Verify bounded navigation from a project catalog to one transcript.
 * Input: The local dashboard, the inventory run URL, and captured file requests.
 * Output: Browser checks for paging, search, old links, and raw file access.
 */
async function verifyLargeCatalog(page, url, media) {
    await page.setViewportSize({width: 1280, height: 840});
    const projectUrl = new URL(url);
    projectUrl.searchParams.set('view', 'artifacts');
    projectUrl.searchParams.delete('run');
    projectUrl.searchParams.delete('tab');
    const reads = media.length;
    await page.goto(projectUrl.href);
    const rows = page.locator('[data-artifact-collection]');
    const scope = page.getByRole('button', {name: 'Trajectories 3,001'});
    await scope.waitFor();
    assert.equal(await rows.count(), 10);
    assert.equal(await rows.filter({hasText:'trajectory-'}).count(), 0);
    await page.getByRole('button', {name:'Next collections'}).click();
    assert.equal(await rows.count(), 3);
    await page.getByRole('button', {name:'Previous collections'}).click();
    await scope.click();
    assert.equal(await rows.count(), 10);
    await page.getByRole('button', {name:'Next collections'}).click();
    await page.getByLabel('Producing run').fill('Inventory');
    await page.getByLabel('Batch', {exact:true}).fill('audit-06');
    await page.getByLabel('Prompt group').fill('stock');
    await page.getByLabel('Training step').fill('245');
    await page.getByLabel('Min steps').fill('7');
    await page.getByLabel('Max steps').fill('7');
    assert.match(await page.getByRole('navigation', {name:'Collection pages'}).innerText(), /1–10 of 499/);
    await rows.first().click();
    const chosen = await rows.first().innerText();
    await page.reload();
    await page.locator('[data-artifact-collection][aria-current]').waitFor();
    assert.equal(await page.locator('[data-artifact-collection][aria-current]').innerText(), chosen);
    assert.equal(await page.getByLabel('Min steps').inputValue(), '7');
    await page.getByLabel('Training step').fill('24');
    await page.getByRole('heading', {name:'No matching trajectories'}).waitFor();
    assert.equal(await rows.count(), 0);
    await page.getByRole('button', {name:'Clear filters'}).click();
    assert.equal(await rows.count(), 10);
    assert.equal(media.length, reads, 'Project filters fetched transcript bodies');
    await page.getByRole('searchbox', {name:'Search trajectories'}).fill('sample-02999');
    assert.equal(await rows.count(), 1);
    await rows.click();
    const fileLink = page.url();
    await page.getByRole('button', {name:'Open trajectory', exact:true}).click();
    await page.getByText('The two warehouses held 84 units.').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('rollout'), 'sample-02999');
    assert.equal(media.length, reads + 1);
    const back = page.getByRole('button', {name:'Back to trajectories'});
    // A reader entered from Artifacts must also work without a preceding list entry.
    await back.click();
    const search = page.getByRole('searchbox', {name:'Search trajectories'});
    const matches = page.locator('[data-select-rollout]');
    await search.waitFor();
    assert.equal(await matches.count(), 25);
    await search.fill('sample-02999');
    await page.getByLabel('Min steps').fill('7');
    await page.getByText(/No matching trajectories/).waitFor();
    await page.getByRole('button', {name:'Load step counts'}).click();
    await matches.first().waitFor();
    assert.equal(await matches.first().innerText(), 'sample-02999');
    assert.equal(await page.getByRole('button', {name:'Load step counts'}).count(), 0);
    await page.getByRole('button', {name:'Reset', exact:true}).click();
    const listReads = media.length;
    await page.getByLabel('Batch', {exact:true}).selectOption('audit-06');
    await page.getByLabel('Prompt group', {exact:true}).selectOption('stock');
    await page.getByLabel('Status', {exact:true}).selectOption('finished');
    await page.getByLabel('Sort by', {exact:true}).selectOption('sample');
    await search.fill('sample-02');
    await page.getByRole('button', {name:'Next trajectories'}).click();
    assert.equal(await matches.first().innerText(), 'sample-02525');
    assert.equal(media.length, listReads);
    await page.setViewportSize({width:1280, height:960});
    const link = page.getByRole('link', {name:'sample-02542', exact:true});
    await link.scrollIntoViewIfNeeded();
    await page.locator('.run-page').evaluate(n => { n.scrollTop = 0; });
    await link.hover();
    const pager = await page.locator('.traj-pagination').boundingBox();
    assert(pager.y + pager.height <= page.viewportSize().height);
    await page.screenshot({path:join(dirname(screenshot), 'trajectory-browser.png')});
    const scroller = page.locator('.traj-table-scroll');
    const offset = await scroller.evaluate(n=>n.scrollTop);
    assert(offset > 0);
    await link.click();
    await page.getByText('The two warehouses held 84 units.').waitFor();
    assert.equal(new URL(page.url()).searchParams.get('rollout'), 'sample-02542');
    assert.equal(await page.locator('.traj-browser,.sidebar,.run-tabs').count(), 0);
    const east = page.locator('[data-view-key="east"]');
    await east.getByText('Input', {exact:true}).click();
    await east.locator('.traj-output > summary').click();
    await page.locator('.traj-scroll').evaluate(reader => {
        const turn = reader.querySelector('[data-atif-step="2"]').closest('.traj-turn');
        reader.scrollTop += turn.getBoundingClientRect().top - reader.getBoundingClientRect().top;
    });
    await page.screenshot({path:join(dirname(screenshot), 'trajectory-reader.png')});
    await page.reload();
    await back.click();
    await link.waitFor();
    assert.equal(await search.inputValue(), 'sample-02');
    assert.equal(await page.getByLabel('Batch', {exact:true}).inputValue(), 'audit-06');
    assert.equal(await page.getByLabel('Sort by', {exact:true}).inputValue(), 'sample');
    assert.equal(await scroller.evaluate(n=>n.scrollTop), offset);
    assert(await link.evaluate(n=>n === document.activeElement));
    await page.goForward();
    await back.waitFor();
    await page.goBack();
    await link.waitFor();
    assert.equal(await matches.first().innerText(), 'sample-02525');
    await search.fill('no-such-rollout');
    await page.getByText(/No matching trajectories/).waitFor();
    await page.getByRole('button', {name:'Reset', exact:true}).click();
    assert.equal(await matches.count(), 25);
    await page.getByRole('button', {name:'Artifacts', exact:true}).last().click();
    const shortcut = page.locator('.trajectory-shortcut');
    assert.match(await shortcut.innerText(), /3,001 imported/);
    assert.equal(await page.locator('.artifact-card').filter({hasText:'trajectory-'}).count(), 0);
    await shortcut.getByRole('button', {name:'Browse trajectories'}).click();
    await page.getByRole('searchbox', {name:'Search trajectories'}).waitFor();
    await page.goto(fileLink);
    await scope.waitFor();
    assert.equal(await rows.count(), 10);
    assert.match(await page.locator('[data-artifact-collection][aria-current]').innerText(), /sample-02999/);
    await page.setViewportSize({width: 390, height: 844});
    assert(await page.locator('.artifact-list').evaluate(node => node.clientHeight <= innerHeight * 0.56));
    await page.getByRole('tab', {name:'Files', exact:true}).click();
    await page.getByRole('button', {name:'Download', exact:true}).waitFor();
}
