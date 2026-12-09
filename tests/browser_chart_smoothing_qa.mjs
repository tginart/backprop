/** Real application -> synthetic Foundry transport -> live metric controls.
 * Checks compact disclosures, slider capture/focus, raw overlays, panel isolation, zoom, expanded
 * copies, reload persistence and responsive layout under the release CSP.
 * Main caller: node tests/browser_chart_smoothing_qa.mjs with Playwright installed.
 */
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {join,extname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {workflowFoundryRecords,workflowFoundryCsv} from './fixtures/workflow-reference.mjs';

const root=fileURLToPath(new URL('../',import.meta.url));
const {chromium}=await import(process.env.PLAYWRIGHT_MODULE || 'playwright');
const host='https://foundry-test.invalid';
const config={host,client_id:'synthetic-client',stream_dataset_rid:'ri.foundry.main.dataset.smoothing-events',media_dataset_rid:'ri.foundry.main.dataset.smoothing-media'};
const events=[];
const add=(type,payload)=>events.push({schema_version:1,event_id:`smoothing-${events.length}`,run_id:'synthetic-run',project:'smoothing-demo',entity:'demo-user',type,timestamp:new Date(Date.UTC(2026,9,7,12,0,events.length)).toISOString(),payload});
add('run_start',{name:'Synthetic smoothing demo',config:{seed:1},tags:['synthetic-demo']});
for(let step=0;step<=100;step++)add('history',{step,metrics:{'train/loss':2+Math.exp(-step/30)+(step%2?.6:-.6),'train/accuracy':.5+step/250}});
add('run_finish',{state:'finished'});
const original=JSON.stringify(events), records=workflowFoundryRecords(events);
const policy=spawnSync(process.env.PYTHON || 'python3',['-B','-c','import sys;sys.path.insert(0,sys.argv[1]);from deploy import apply_content_security_policy;sys.stdout.buffer.write(apply_content_security_policy(sys.stdin.buffer.read(),{"host":sys.argv[2]}))',join(root,'deploy'),host],{input:await readFile(join(root,'web/index.html')),encoding:'utf8'});
assert.equal(policy.status,0,policy.stderr);
const server=createServer(async(req,res)=>{
  try{
    const path=new URL(req.url,'http://localhost').pathname;
    const body=path==='/config.json'?JSON.stringify(config):path==='/'?policy.stdout:await readFile(join(root,'web',path));
    res.setHeader('Content-Type',path==='/'?'text/html':({'.mjs':'text/javascript','.js':'text/javascript','.css':'text/css','.svg':'image/svg+xml','.json':'application/json'}[extname(path)]||'text/plain'));
    res.end(body);
  }catch{res.writeHead(404);res.end();}
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
let browser;
try{
  browser=await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_EXECUTABLE});
  const page=await browser.newPage({viewport:{width:1440,height:900}}),errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>sessionStorage.setItem('backprop.oauth.session',JSON.stringify({accessToken:'synthetic-test-only',expiresAt:Date.now()+3600000})));
  await page.route(`${host}/**`,async route=>{
    const url=new URL(route.request().url());
    if(url.pathname.endsWith('/execute'))return route.fulfill({json:{queryId:'smoothing-fixture',type:'succeeded'}});
    if(url.pathname.endsWith('/getResults'))return route.fulfill({body:workflowFoundryCsv(records),contentType:'text/csv'});
    if(url.pathname.endsWith('/getEndOffsets'))return route.fulfill({json:{'0':String(events.length)}});
    if(url.pathname.endsWith('/getRecords')){
      const start=Number(url.searchParams.get('startOffset')||0),limit=Number(url.searchParams.get('limit')||100);
      return route.fulfill({json:records.slice(start,start+limit).map((record,i)=>({offset:String(start+i),value:record}))});
    }
    return route.fulfill({status:404});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?project=smoothing-demo`);
  const card=page.locator('#app [data-metric="train/loss"]'), other=page.locator('#app [data-metric="train/accuracy"]');
  const slider=card.locator('[data-panel-smoothing]'), line=card.locator('.chart-line');
  await slider.waitFor({state:'attached'});
  const disclosure = card.locator('.chart-smoothing--compact');
  const summary = disclosure.locator('summary');
  assert.equal(await disclosure.evaluate(node=>node.open),false);
  assert.equal(await slider.isVisible(),false,'compact smoothing starts collapsed');
  const plotHeight = await card.locator('.chart-plot').evaluate(node=>node.clientHeight);
  const closedToggle = await summary.boundingBox();
  await summary.focus();await summary.press('Enter');
  await slider.waitFor();
  await disclosure.evaluate(node=>Promise.all(node.getAnimations().map(animation=>animation.finished)));
  const openToggle = await summary.boundingBox();
  assert(Math.abs(openToggle.x-closedToggle.x)<1,'the disclosure toggle stays under the pointer during expansion');
  assert.equal(await other.locator('.chart-smoothing--compact').evaluate(node=>node.open),false,'disclosures are independent');
  assert.equal(await card.locator('.chart-plot').evaluate(node=>node.clientHeight),plotHeight,'horizontal expansion keeps the plot height');
  const before=await line.getAttribute('d'), otherBefore=await other.locator('.chart-line').getAttribute('d');
  assert.equal(await card.locator('.chart-raw-line').count(),0);
  await slider.focus();
  await slider.evaluate(node=>{window.originalSlider=node;node.value='.75';node.dispatchEvent(new Event('input',{bubbles:true}));});
  assert.notEqual(await line.getAttribute('d'),before,'input redraws before change/release');
  assert(await slider.evaluate(node=>node===window.originalSlider && node===document.activeElement),'slider keeps focus and DOM identity');
  assert.equal(await card.locator('output').textContent(),'0.75');
  assert.equal(await card.locator('.chart-raw-line').count(),1);
  assert.equal(await other.locator('.chart-line').getAttribute('d'),otherBefore,'another metric is unaffected');
  await slider.dispatchEvent('change');
  const saved=await page.evaluate(()=>JSON.parse(localStorage.getItem('backprop.exploration.v1')));
  assert.equal(new Map(saved.panelSettings).get(JSON.stringify(['demo-user/smoothing-demo','train/loss'])).smoothing,.75);
  const smoothed = await line.getAttribute('d');
  const valueBounds = await disclosure.locator('output').boundingBox();
  const valueCenter = {x:valueBounds.x+valueBounds.width/2,y:valueBounds.y+valueBounds.height/2};
  await page.mouse.click(valueCenter.x,valueCenter.y);
  assert.equal(await disclosure.evaluate(node=>node.open),false);
  await slider.waitFor({state:'hidden'});
  assert.equal(await disclosure.locator('output').textContent(),'0.75');
  assert.equal(await line.getAttribute('d'),smoothed,'collapse retains the smoothing value');
  await page.mouse.click(valueCenter.x,valueCenter.y);
  assert.equal(await disclosure.evaluate(node=>node.open),true,'the displayed value also opens the disclosure');
  await summary.press('Space');
  await slider.waitFor({state:'hidden'});
  await summary.press('Enter');
  await slider.waitFor();

  // Native dragging updates mid-gesture without replacing the captured control.
  const bounds=await slider.boundingBox(), x=fraction=>bounds.x+7+fraction*(bounds.width-14), y=bounds.y+bounds.height/2;
  await page.mouse.move(x(.75),y);await page.mouse.down();await page.mouse.move(x(.35),y,{steps:5});
  assert.notEqual(await card.locator('output').textContent(),'0.75');
  assert(await slider.evaluate(node=>node===window.originalSlider));
  await page.mouse.up();

  // Zoom still uses the unsnapped pointer coordinates and survives smoothing.
  const position=async fraction=>card.locator('.chart-svg').evaluate((svg,fraction)=>{
    const rect=svg.querySelector('clipPath rect'),point=new DOMPoint(Number(rect.getAttribute('x'))+Number(rect.getAttribute('width'))*fraction,100).matrixTransform(svg.getScreenCTM());
    return {x:point.x,y:point.y};
  },fraction);
  const start=await position(.2),end=await position(.8);
  await page.mouse.move(start.x,start.y);await page.mouse.down();await page.mouse.move(end.x,end.y);await page.mouse.up();
  assert.equal(await card.locator('[data-reset-chart]').count(),1);
  await slider.evaluate(node=>{node.value='.85';node.dispatchEvent(new Event('input',{bubbles:true}));node.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.equal(await card.locator('[data-reset-chart]').count(),1);

  await card.locator('[data-expand]').click();
  const expanded=page.locator('#chart-dialog [data-metric="train/loss"]');
  assert.equal(await expanded.locator('[data-panel-smoothing]').isVisible(),true,'expanded smoothing is always visible');
  assert.equal(await expanded.locator('.chart-smoothing summary').count(),0);
  assert((await expanded.locator('[data-panel-smoothing]').boundingBox()).width > (await slider.boundingBox()).width,'expanded smoothing has a larger slider');
  assert.equal(await expanded.locator('[data-panel-smoothing]').inputValue(),'0.85');
  await page.evaluate(() => {
    window.previousMain = document.querySelector('#app .main');
    window.dispatchEvent(new PopStateEvent('popstate'));
  });
  await page.waitForFunction(() =>
    document.querySelector('#app .main') !== window.previousMain);
  assert.equal(await disclosure.evaluate(node=>node.open),true,'refresh preserves the disclosure state');
  for (const viewport of [
    {width:1440,height:900}, {width:2560,height:1440},
    {width:1440,height:500}, {width:390,height:844}, {width:844,height:390},
  ]) {
    await expanded.locator('.chart-svg').focus();
    await page.setViewportSize(viewport);
    await _assertExpandedLayout(page, viewport);
    assert(await expanded.locator('.chart-svg').evaluate(svg =>
      svg === document.activeElement), 'resize retains keyboard focus');
    const hover = await expanded.locator('.chart-svg').evaluate(svg => {
      const rect = svg.querySelector('clipPath rect');
      const point = new DOMPoint(
        rect.x.baseVal.value + rect.width.baseVal.value / 4,
        rect.y.baseVal.value + rect.height.baseVal.value / 2,
      ).matrixTransform(svg.getScreenCTM());
      return {x:point.x,y:point.y};
    });
    await page.mouse.move(hover.x, hover.y);
    const crosshair = await expanded.locator('.crosshair').boundingBox();
    assert(Math.abs(crosshair.x - hover.x) < 1, 'hover follows the resized plot');
    assert.equal(await expanded.locator('.tooltip-title').textContent(), 'Step 35');
    await page.keyboard.press('Home');
    const firstPoint = await expanded.locator('.tooltip-title').textContent();
    await page.keyboard.press('ArrowRight');
    assert.notEqual(await expanded.locator('.tooltip-title').textContent(), firstPoint,
      'keyboard inspection works after resize');
    await page.mouse.move(1, 1);
    if (viewport.width === 1440 && viewport.height === 900) {
      await page.screenshot({path:'/tmp/backprop-expanded-desktop.png'});
    }
    if (viewport.width === 390) {
      await page.screenshot({path:'/tmp/backprop-expanded-mobile.png'});
    }
  }
  await page.setViewportSize({width:1440,height:900});
  await _assertExpandedLayout(page, {width:1440,height:900});
  const expandedSvg = expanded.locator('.chart-svg');
  const drag = await expandedSvg.evaluate(svg => {
    const rect = svg.querySelector('clipPath rect');
    return [.19, .81].map(fraction => {
      const point = new DOMPoint(
        rect.x.baseVal.value + rect.width.baseVal.value * fraction,
        rect.y.baseVal.value + rect.height.baseVal.value / 2,
      ).matrixTransform(svg.getScreenCTM());
      return {x:point.x,y:point.y};
    });
  });
  await page.mouse.move(drag[0].x,drag[0].y);await page.mouse.down();
  await page.mouse.move(drag[1].x,drag[1].y);await page.mouse.up();
  await expandedSvg.focus();await page.keyboard.press('Home');
  assert.equal(await expanded.locator('.tooltip-title').textContent(),'Step 32');
  await page.keyboard.press('End');
  assert.equal(await expanded.locator('.tooltip-title').textContent(),'Step 68');
  await page.keyboard.press('0');
  await expandedSvg.focus();await page.keyboard.press('Home');
  assert.equal(await expanded.locator('.tooltip-title').textContent(),'Step 0');
  await page.mouse.move(1, 1);

  await expanded.locator('[data-panel-smoothing]').evaluate(node=>{node.value='.65';node.dispatchEvent(new Event('input',{bubbles:true}));node.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.equal(await slider.inputValue(),'0.65','compact and expanded copies agree');
  await page.getByRole('button',{name:'Close expanded chart',exact:true}).click();
  await card.locator('[data-expand]').click();
  await _assertExpandedLayout(page, {width:1440,height:900});
  assert.equal(await expanded.locator('[data-panel-smoothing]').inputValue(),'0.65');
  await page.getByRole('button',{name:'Close expanded chart',exact:true}).click();
  await page.reload();await slider.waitFor({state:'attached'});
  assert.equal(await slider.inputValue(),'0.65');assert.equal(await card.locator('.chart-raw-line').count(),1);
  assert.equal(await slider.isVisible(),false,'reload keeps compact controls collapsed');
  await summary.click();
  await slider.focus();await page.keyboard.press('ArrowRight');assert.equal(await slider.inputValue(),'0.66');

  await slider.fill('0.98');
  await slider.press('ArrowRight');
  assert.equal(await card.locator('output').textContent(),'0.99');
  const at99 = await line.getAttribute('d');
  await slider.press('ArrowRight');
  assert.equal(await card.locator('output').textContent(),'0.999');
  assert.equal(await slider.getAttribute('aria-valuetext'),'0.999');
  assert.notEqual(await line.getAttribute('d'),at99,'the final level increases smoothing');
  const highSaved = await page.evaluate(()=>JSON.parse(localStorage.getItem('backprop.exploration.v1')));
  assert.equal(new Map(highSaved.panelSettings).get(JSON.stringify(['demo-user/smoothing-demo','train/loss'])).smoothing,.999);
  await page.reload();await slider.waitFor({state:'attached'});
  assert.equal(await slider.inputValue(),'1');
  assert.equal(await card.locator('output').textContent(),'0.999');
  await card.locator('[data-expand]').click();
  assert.equal(await expanded.locator('output').textContent(),'0.999');
  await expanded.locator('[data-panel-smoothing]').press('ArrowLeft');
  assert.equal(await card.locator('output').textContent(),'0.99');
  assert.equal(await expanded.locator('output').textContent(),'0.99');
  await page.getByRole('button',{name:'Close expanded chart',exact:true}).click();
  assert.equal(await slider.isVisible(),false,'expanded changes do not open the compact disclosure');
  await summary.click();
  await slider.press('ArrowRight');

  for (const width of [701,740,800,1101,390]) {
    await page.setViewportSize({width,height:900});
    await card.scrollIntoViewIfNeeded();
    await disclosure.evaluate(node=>Promise.all(node.getAnimations().map(animation=>animation.finished)));
    const track = await slider.boundingBox(), label = await slider.locator('..').boundingBox();
    assert(track.width>=45 && track.x>=label.x && track.x+track.width<=label.x+label.width+.5,'the whole slider remains visible in narrow panels');
    const hitTrack = await slider.evaluate(node=>{
      const bounds=node.getBoundingClientRect();
      return document.elementFromPoint(bounds.x+bounds.width/2,bounds.y+bounds.height/2)===node;
    });
    assert(hitTrack,'the visible track receives pointer input');
    await page.mouse.click(track.x+track.width/2,track.y+track.height/2);
    assert(Number(await slider.inputValue())>0 && Number(await slider.inputValue())<1,'pointer input changes smoothing');
  }
  await slider.press('End');
  await page.setViewportSize({width:390,height:844});
  await slider.scrollIntoViewIfNeeded();
  const mobile=await slider.boundingBox(),panel=await card.boundingBox();
  assert(mobile.x>=panel.x && mobile.x+mobile.width<=panel.x+panel.width,'mobile slider fits its panel');
  assert(await card.locator('.chart-plot').evaluate(node=>node.clientHeight>=95),'mobile chart keeps room for data');
  await card.screenshot({path:'/tmp/backprop-smoothing-accordion-open.png'});
  const mobilePlotHeight = await card.locator('.chart-plot').evaluate(node=>node.clientHeight);
  await summary.click();
  await slider.waitFor({state:'hidden'});
  assert.equal(await card.locator('.chart-plot').evaluate(node=>node.clientHeight),mobilePlotHeight);
  await card.screenshot({path:'/tmp/backprop-smoothing-accordion-closed.png'});
  await page.screenshot({path:'/tmp/backprop-smoothing-mobile.png',fullPage:true});
  await page.setViewportSize({width:1440,height:900});
  await page.screenshot({path:'/tmp/backprop-smoothing-desktop.png',fullPage:true});
  await slider.evaluate(node=>{node.value='0';node.dispatchEvent(new Event('input',{bubbles:true}));node.dispatchEvent(new Event('change',{bubbles:true}));});
  assert.equal(await card.locator('.chart-raw-line').count(),0);assert.equal(await line.getAttribute('d'),before);
  assert.equal(JSON.stringify(events),original);assert.deepEqual(errors,[]);
  console.log('PASS: compact accordion, full expanded slider, live updates, pointer capture, keyboard, raw data, isolation, zoom, persistence and mobile layout; no browser errors');
}finally{
  await browser?.close();await new Promise(resolve=>server.close(resolve));
}

/**
 * Purpose: Check that the data fills the expanded plot after a viewport change.
 * Input: The browser page and its viewport size.
 * Output: An assertion fails if the plot has unused space or distorted labels.
 */
async function _assertExpandedLayout(page, viewport) {
    await page.waitForFunction(() => {
        const svg = document.querySelector('#chart-dialog .chart-svg');
        return svg.viewBox.baseVal.width === svg.clientWidth &&
            svg.viewBox.baseVal.height === svg.clientHeight;
    }, null, {timeout:5000});
    const geometry = await page.locator('#chart-dialog').evaluate(dialog => {
        const svg = dialog.querySelector('.chart-svg');
        const rect = svg.querySelector('clipPath rect');
        const transform = svg.getScreenCTM();
        const bounds = dialog.getBoundingClientRect();
        return {
            x:bounds.x, y:bounds.y, right:bounds.right, bottom:bounds.bottom,
            width:svg.clientWidth, height:svg.clientHeight,
            dataWidth:rect.width.baseVal.value * transform.a,
            dataHeight:rect.height.baseVal.value * transform.d,
            labelSize:parseFloat(getComputedStyle(svg.querySelector('.axis text')).fontSize) * transform.a,
            overflow:dialog.scrollWidth > dialog.clientWidth,
        };
    });
    assert(geometry.x >= 0 && geometry.y >= 0);
    assert(geometry.right <= viewport.width && geometry.bottom <= viewport.height);
    assert(!geometry.overflow, 'expanded chart fits the viewport width');
    assert(geometry.dataWidth >= geometry.width - 110, 'data fills the plot width');
    assert(geometry.dataHeight >= geometry.height - 80, 'data fills the plot height');
    assert(geometry.dataHeight >= 100, 'short windows keep a useful plot height');
    assert(geometry.labelSize >= 11 && geometry.labelSize <= 14, 'labels keep a readable size');
}
