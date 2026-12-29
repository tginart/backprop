/**
 * Purpose: Test dashboard registration, isolation and refresh in Chromium.
 * Input: The local Backprop server and a temporary two-run project.
 * Output: Assertions against the public SDK and the actual run page.
 */
import assert from 'node:assert/strict';
import {spawn, execFileSync} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const {chromium} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const ROOT = fileURLToPath(new URL('../', import.meta.url));
const PYTHON = process.env.PYTHON || 'python3';
const DIR = await mkdtemp(join(tmpdir(), 'backprop-dashboards-'));
const ENV = {...process.env, PYTHONPATH: join(ROOT, 'sdk'), BACKPROP_DIR: DIR,
    BACKPROP_CONFIG: join(DIR, 'data', 'connection.json')};

function sdk(code) {
    return execFileSync(PYTHON, ['-B', '-c', 'import backprop\n' + code],
        {cwd: DIR, env: ENV, encoding: 'utf8'}).trim();
}

async function publish(json) {
    await writeFile(join(DIR, 'report.json'), json);
    sdk("backprop.Api().run('team/demo/a').upload_file('report.json')");
}

/**
 * Purpose: Verify the entire flow without a cloud connection.
 * Input: A fresh browser and the loopback address.
 * Output: Assertion failures for stale or misdirected data and sandbox regressions.
 */
async function check(page, origin) {
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(10000);
    await page.addInitScript(() => {
        const interval = window.setInterval;
        window.setInterval = (fn, ms, ...args) => {
            if (ms === 30000) {
                window.poll = fn;
                return 0;
            }
            return interval(fn, ms, ...args);
        };
    });
    for (const name of ['old', 'new']) {
        await writeFile(join(DIR, name + '.html'), `<!doctype html><script>
            async function renderReport(data) {
                if (data.wait) {
                    document.body.dataset.wait = 'true';
                    await new Promise(resolve => window.resumeReport = resolve);
                    document.body.dataset.wait = 'false';
                }
                const title = document.createElement('h1');
                title.textContent = '${name} ' + data.round;
                return title;
            }
        </script>`);
    }
    const [old, latest] = sdk(`
from pathlib import Path
api = backprop.Api()
def register(name):
    return api.register_dashboard(project="team/demo", schema="score@v1",
        data_file="report.json", html_path=name + ".html")
first = register("old")
api.register_dashboard(project="team/demo", schema="other@v1",
    data_file="other.json", html_path="old.html")
for key, value in [("a", 1), ("b", 5)]:
    with backprop.init(project="demo", entity="team", id=key,
            settings={"silent": True, "disable_git": True, "console": "off"}) as run:
        if key == "a":
            run.pin_dashboard("score@v1", revision=first)
        else:
            html = "<p>Ordinary HTML</p><script>document.body.replaceChildren()</script>"
            run.log({"notes": backprop.Html(html, inject=False)})
        Path("report.json").write_text('{"round": %d}' % value)
        run.save("report.json", policy="now")
print(first, register("new"))
`).split(/\s+/).slice(-2);
    const url = origin + '?project=team%2Fdemo&view=run&tab=dashboards&run=';
    await page.goto(url + 'a');
    const frame = page.frameLocator('iframe[title="Run dashboard"]');
    const report = text => frame.getByRole('heading', {name: text, exact: true}).waitFor();
    const picker = page.locator('.dashboard-view select[name=revision]');
    const poll = () => page.evaluate(() => window.poll());
    await report('old 1');
    assert.match(await picker.locator('option:checked').textContent(), /Pinned/);
    assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts');
    const access = await frame.locator('body').evaluate(async () => {
        let parentBlocked = false;
        try { void parent.document; } catch (error) {
            parentBlocked = error.name === 'SecurityError';
        }
        const blocked = await fetch('/config.json').then(() => false, () => true);
        const scriptBlocked = await new Promise(resolve => {
            const script = document.createElement('script');
            script.onload = () => resolve(false);
            script.onerror = () => resolve(true);
            script.src = '/sha256.mjs';
            script.type = 'module';
            document.head.append(script);
        });
        window.retained = true;
        return [window.origin, parentBlocked, blocked, scriptBlocked];
    });
    assert.deepEqual(access, ['null', true, true, true]);
    await publish('{"round": 2}');
    await poll();
    await report('old 2');
    assert(await frame.locator('body').evaluate(() => window.retained));
    await picker.selectOption(latest);
    await report('new 2');
    await publish('{');
    await poll();
    await page.getByText(/Showing stale data/).waitFor();
    await report('new 2');
    await publish('{"round": 3}');
    await poll();
    await report('new 3');
    assert.equal(await picker.inputValue(), latest);
    // Revert to the previous digest while an async renderer still owns the DOM.
    await publish('{"round": 4, "wait": true}');
    await poll();
    const waiting = frame.locator('body[data-wait=true]');
    await waiting.waitFor();
    await publish('{"round": 3}');
    await poll();
    await waiting.evaluate(() => window.resumeReport());
    await frame.locator('body[data-wait=false]').waitFor();
    await report('new 3');
    await page.reload();
    await report('old 3');
    await switchDuringRead(page, poll);
    await report('new 5');
    await picker.selectOption(old);
    await report('old 5');
    const schema = page.locator('select[name=dashboard]');
    await schema.selectOption('other@v1');
    await page.getByText('Waiting for other.json from this run.').waitFor();
    assert.equal(await page.locator('iframe').count(), 0);
    await schema.selectOption('score@v1');
    await report('new 5');
    await page.locator('[data-run-tab=overview]').click();
    assert.equal(await page.locator('iframe').count(), 0);
    await page.locator('[data-run-tab=charts]').click();
    await page.frameLocator('.html-frame').getByText('Ordinary HTML').waitFor();
    assert.equal(await page.locator('.html-frame').getAttribute('sandbox'), '');
    await checkExample(page, origin);
    assert.deepEqual(errors, []);
}

/**
 * Purpose: Keep the old request open until the viewer selects a new run.
 * Input: The first run and a manual poll.
 * Output: A canceled request and a report for the second run.
 */
async function switchDuringRead(page, poll) {
    await page.evaluate(() => {
        const original = window.fetch;
        window.fetch = async (url, options) => {
            const response = await original(url, options);
            if (decodeURIComponent(url).includes('/report.json/')) {
                window.fetch = original;
                window.reportSignal = options.signal;
                await new Promise(resolve => window.releaseReport = resolve);
            }
            return response;
        };
    });
    await publish('{"round": 6}');
    await poll();
    await page.waitForFunction(() => window.reportSignal);
    await page.locator('.heading-actions [data-run="team/demo/b"]').click();
    assert(await page.evaluate(() => {
        window.releaseReport();
        return window.reportSignal.aborted;
    }));
}

/**
 * Purpose: Verify the documented example with the shipped template.
 * Input: A local server and a clean project.
 * Output: A rendered chart whose controls select different data.
 */
async function checkExample(page, origin) {
    execFileSync(PYTHON, [join(ROOT, 'examples/dashboard.py')], {cwd: DIR, env: ENV});
    const run = sdk(`
runs = backprop.Api().runs("dashboard-demo")
print(next(run.id for run in runs if run.name == "Baseline"))
`);
    const url = new URL(origin);
    url.search = new URLSearchParams({
        view: 'run', tab: 'dashboards', project: 'dashboard-demo', run,
    });
    await page.goto(url.href);
    const frame = page.frameLocator('iframe[title="Run dashboard"]');
    await frame.getByText('Round 12').waitFor();
    await frame.getByRole('heading', {name: 'Baseline'}).waitFor();
    assert.deepEqual(await frame.locator('option').allTextContents(), ['Loss', 'Score']);
    const loss = await frame.locator('output').textContent();
    await frame.locator('select').selectOption('Score');
    assert.notEqual(await frame.locator('output').textContent(), loss);
    assert.equal(await frame.locator('svg circle').count(), 12);
    const box = await page.locator('iframe').boundingBox();
    const footer = await page.locator('.detail-freshness').boundingBox();
    assert(box.y + box.height <= footer.y, 'Footer overlaps the chart');
    assert(box.y + box.height <= page.viewportSize().height);
    if (process.env.DASHBOARD_SCREENSHOT) {
        await page.screenshot({path: process.env.DASHBOARD_SCREENSHOT});
    }
    await page.locator('.heading-actions [data-run]:enabled').click();
    await frame.getByRole('heading', {name: 'Experiment'}).waitFor();
    await frame.getByText('Round 8').waitFor();
    await frame.locator('select').selectOption('Improvement');
    assert.equal(await frame.locator('svg circle').count(), 8);
}

const server = spawn(PYTHON, ['-u', '-m', 'backprop', 'serve', 'data', '--port', '0'],
    {cwd: DIR, env: ENV, stdio: ['ignore', 'pipe', 'inherit']});
let browser;
try {
    const lines = createInterface({input: server.stdout});
    const timer = setTimeout(() => server.kill(), 30000);
    let origin;
    for await (const line of lines) {
        if (line.startsWith('Backprop dashboard: ')) {
            origin = line.slice('Backprop dashboard: '.length);
            break;
        }
    }
    clearTimeout(timer);
    assert(origin, 'Local server did not start');
    browser = await chromium.launch({executablePath: process.env.CHROMIUM_EXECUTABLE});
    await check(await browser.newPage(), origin);
    console.log('Dashboard SDK, pins, sandbox and live refresh passed');
} finally {
    await browser?.close();
    server.kill();
    await rm(DIR, {recursive: true, force: true});
}
