// Windows x64. Run in an interactive session. The test temporarily covers its own
// browser. Native PrintWindow snapshots must run before any forced CDP frame.
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {observeChild, requireRunning, waitForExit, waitForTestPort} = require('./diagnose-media.cjs');

async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = ({data}) => {
    const reply = JSON.parse(data);
    pending.get(reply.id)?.(reply);
  };
  function call(method, params = {}) {
    const key = ++id;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Timed out ' + method)), 10000);
      pending.set(key, reply => {
        clearTimeout(timer);
        pending.delete(key);
        if (reply.error) reject(Error(reply.error.message));
        else resolve(reply.result);
      });
      ws.send(JSON.stringify({method, params, id:key}));
    });
  }
  async function evaluate(expression) {
    const r = await call('Runtime.evaluate', {expression,returnByValue:true});
    if (r.exceptionDetails) throw Error(r.exceptionDetails.text);
    return r.result.value;
  }
  return {call, evaluate, close: () => ws.close()};
}

function control(pid, dir) {
  const p = spawn('pwsh', ['-NoProfile','-ExecutionPolicy','Bypass','-File',
    path.join(__dirname,'occlusion-window.ps1'),'-BrowserId',String(pid),'-OutDir',dir],
    {windowsHide:true,stdio:['pipe','pipe','inherit']});
  const lines = createInterface({input:p.stdout})[Symbol.asyncIterator]();
  async function send(command) {
    if (command) p.stdin.write(command + '\n');
    const timeout = AbortSignal.timeout(15000);
    const line = await Promise.race([lines.next(), new Promise((_,reject) =>
      timeout.addEventListener('abort', () => reject(Error('Window helper timeout')), {once:true}))]);
    assert(!line.done, 'Native window helper exited');
    const reply = JSON.parse(line.value);
    assert(reply.ok, reply.error);
    return reply;
  }
  return {send, close: () => p.stdin.end()};
}

const colors = {'/':[34,92,190],'/second':[201,76,41],'/new':[15,162,112]};
function fixture(req,res) {
  const rgb = colors[req.url];
  if (!rgb) { res.writeHead(404); res.end(); return; }
  res.writeHead(200, {'Content-Type':'text/html','Cache-Control':'no-store'});
  res.end('<!doctype html><title>CM test</title><style>body{background:rgb('+rgb.join(',')+
    ')}a{display:block;width:200px;height:80px}i{display:block;width:10px;height:10px;background:white}</style>'+
    '<a href="/second">Background tab</a><i></i><script>window.framesSeen=0;window.running=false;'+
    'function frame(){framesSeen++;document.querySelector("i").style.marginLeft=(framesSeen%100)+"px";'+
    'if(running)requestAnimationFrame(frame)}requestAnimationFrame(frame)</script>');
}

async function main([binary,target,mode,...args]) {
  assert(binary && target && !args.length && (!mode || mode==='--control'),
    'node scripts/test-occlusion.cjs <isolated chrominimum.exe> <new folder> [--control]');
  const exe = path.resolve(binary), output = path.resolve(target);
  fs.mkdirSync(output);
  const server = http.createServer(fixture);
  await new Promise((resolve,reject) => server.once('error',reject).listen(0,'127.0.0.1',resolve));
  const base = 'http://127.0.0.1:'+server.address().port;
  const data = path.join(output,'data');
  fs.mkdirSync(data);
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('CHROMINIMUM_')));
  env.CHROMINIMUM_DATA_DIR = data;
  const child = spawn(exe,['--smoke-test','--test-cdp','--test-tabs','--url='+base+'/'],{env,stdio:'ignore'});
  const state = observeChild(child);
  const report = {control:!!mode,failures:[]};
  const pages = [];
  let helper;
  const expect = (value,description) => { if (!value) report.failures.push(description); };
  async function until(task,what) {
    const deadline = Date.now()+12000;
    do {
      requireRunning(state);
      const v = await task();
      if (v) return v;
      await delay(100);
    } while (Date.now()<deadline);
    throw Error('Timed out: '+what);
  }
  try {
    const port = await waitForTestPort(child,state,path.join(data,'profile-smoke','DevToolsActivePort'));
    async function open(suffix) {
      const target = await until(async () => {
        const list = await (await fetch('http://127.0.0.1:'+port+'/json/list')).json();
        return list.find(p => p.type==='page' && p.url===base+suffix);
      },suffix);
      const page = await connect(target.webSocketDebuggerUrl);
      pages.push(page);
      return page;
    }
    const first = await open('/');
    helper = control(child.pid,path.join(output,'frames'));
    const send = helper.send;
    assert((await send()).ready);
    report.initial = await send('show');
    const read = page => page.evaluate('({visibility:document.visibilityState,focus:document.hasFocus(),frames:framesSeen})');
    await until(() => first.evaluate('!document.hidden && window.framesSeen>0'),'first visible frame');
    async function snap(label,color) {
      const shot = await send('snap-'+label);
      expect(shot.center.every((v,i) => Math.abs(v-color[i])<12),label+' pixels');
      return shot;
    }
    async function sample(page,ms) {
      const before = await send('probe'), start = performance.now(), a = await read(page);
      await delay(ms);
      const b = await read(page), elapsed = Math.round(performance.now()-start), after = await send('probe');
      const frames = b.frames-a.frames;
      return {...b,elapsed,frames,fps:+(frames*1000/elapsed).toFixed(2),
        cpuMs:after.cpuMs-before.cpuMs,totalCpuMs:after.cpuMs,privateMiB:+(after.privateBytes/1048576).toFixed(1),
        processes:after.processes,covered:after.covered,minimized:after.minimized};
    }
    report.start = await snap('start',colors['/']);
    const event = {x:50,y:35,button:'middle',clickCount:1};
    for (const type of ['mouseMoved','mousePressed','mouseReleased'])
      await first.call('Input.dispatchMouseEvent',{type,...event});
    const second = await open('/second');
    await until(() => second.evaluate('document.readyState==="complete" && document.hidden'),'hidden background tab');
    report.cover = await send('cover');
    assert(report.cover.covered);
    await delay(1300);
    report.before = await read(first);
    const result = await first.call('Page.navigate',{url:base+'/new'});
    assert(!result.errorText);
    await until(() => first.evaluate('location.pathname==="/new" && document.readyState==="complete"'),'covered navigation');
    await delay(2150);
    report.loaded = await read(first);
    report.first = await snap('first',colors['/new']);
    assert(report.first.covered, 'Cover lost during navigation');
    expect(report.loaded.frames>0 && report.loaded.visibility==='visible','covered first frame');
    report.idle = await sample(first,3000);
    await first.evaluate('running=true;requestAnimationFrame(frame);true');
    await delay(1100);
    report.moving = await sample(first,4500);
    assert(report.moving.covered && !report.moving.minimized, 'Window not covered');
    expect(report.moving.frames>0 && report.moving.fps<=2,'covered animation rate');
    report.background = await read(second);
    expect(report.background.visibility==='hidden','background tab');
    await first.evaluate('document.title="ChroMinimum test tabs activate:1#1"');
    await delay(2150);
    report.switched = [await read(first),await read(second)];
    report.second = await snap('second',colors['/second']);
    assert(report.second.covered, 'Cover lost during tab switch');
    expect(report.switched[0].visibility==='hidden' && report.switched[1].visibility==='visible','covered switch');
    report.uncover = await send('uncover');
    await delay(650);
    report.revealed = [await read(first),await read(second)];
    // The switch can succeed before the native occlusion tracker
    // marks the selected document visible. Measure the selected page.
    const active = report.revealed[1].visibility==='visible' || report.switched[1].focus ? second : first;
    expect(report.revealed[1].visibility==='visible','visible on uncover');
    expect(active===second,'selected tab on uncover');
    if (active===second) await second.evaluate('running=true;requestAnimationFrame(frame);true');
    report.visible = await sample(active,1400);
    expect(report.visible.fps>5,'visible frame rate');
    report.minimize = await send('minimize');
    await delay(1100);
    report.minimized = await sample(active,2800);
    expect(report.minimized.minimized && report.minimized.frames===0 &&
      report.minimized.visibility==='hidden','suspend minimized');
    report.restore = await send('show');
    await delay(500);
    report.restored = await sample(active,1100);
    expect(report.restored.visibility==='visible' && report.restored.fps>5,'restored frame rate');
    report.last = await snap('restored',colors['/second']);
    await send('quit');
    await active.evaluate('document.title="ChroMinimum test tabs close_window#2"');
    report.exit = await waitForExit(state,12000);
    expect(report.exit===0,'shutdown');
  } catch(e) {
    report.error = e.message;
    throw e;
  } finally {
    helper?.close();
    for (const p of pages) p.close();
    if (!state.finished) child.kill();
    state.detach();
    server.closeAllConnections();
    server.close();
    fs.writeFileSync(path.join(output,'summary.json'),JSON.stringify(report,null,2)+'\n');
    console.log(JSON.stringify(report));
  }
  if (!mode) assert.deepEqual(report.failures,[]);
}
// Optionally cover the real extension-created warning in the signed CRX test.
async function withCoveredWarning(pid, output, native, run) {
  const helper = control(pid,path.join(output,'warning-cover'));
  try {
    assert((await helper.send()).ready);
    await helper.send('show');
    assert((await helper.send('cover-extension')).covered);
    let verified = false;
    await run(async (command,label,...args) => {
      const result = await native(command,label,...args);
      if (label==='blocked-window-later') {
        await helper.send('verify-warning');
        verified = true;
      }
      return result;
    });
    assert(verified,'Expected a covered warning before the CDP screenshot');
    await helper.send('uncover');
    await helper.send('quit');
  } finally { helper.close(); }
}

module.exports = {withCoveredWarning};
if (require.main===module) main(process.argv.slice(2)).catch(e => {console.error(e);process.exitCode=1;});
