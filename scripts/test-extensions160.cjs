// Windows only. Test an official cefclient or ChroMinimum with a fresh data directory.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const http = require('node:http');
const {spawn, execFile, execFileSync} = require('node:child_process');
const runFile = require('node:util').promisify(execFile);
const {setTimeout: delay} = require('node:timers/promises');
const {observeChild, waitForTestPort, waitForExit} = require('./diagnose-media.cjs');

const [exe, out, packages] = process.argv.slice(2, 5).map(x => path.resolve(x));
const stock = path.basename(exe).toLowerCase() === 'cefclient.exe';
const signed = process.argv.slice(6).includes('--signed');
const checkLocalProtection = process.argv.slice(6).includes('--check-local-protection');
const controlTM = process.argv.slice(6).includes('--manage-control');
const manage = process.argv.slice(6).includes('--manage') || controlTM;
const storeUpgrades = ['webstore-update','webstore-auto','webstore-selected','webstore-rights'];
const storeChecks = ['webstore-current','webstore-fixture',...storeUpgrades];
const signedModes = ['signed-reject','signed-pair','signed-mv3','signed-manage','webstore-install','webstore-tm',...storeChecks];
const localModes = [...signedModes,'tm-install-update','tm-install-crx','tm-install-folder','install-reject','install-both'];
const toolbarModes = ['ubo-toolbar','ubo-toolbar-control','ubo-toolbar-demo','ubo-toolbar-startup','ubo-toolbar-menu','ubo-toolbar-empty','ubo-toolbar-cost','ubo-toolbar-install-crx','ubo-toolbar-install-folder'];
assert(exe && out && packages, 'Usage: node scripts/test-extensions160.cjs <exe> <new-dir> <packages> [support-control|matrix|tm|ubo|ubo-control|ubo-off|ubo-other-profile|ubo-demo|'+[...localModes,...toolbarModes].join('|')+'] [--ru] [--inspect] [--measure [--measure-minute]] [--wait-cache] [--extended] [--trace] [--access] [--navigation] [--diagnostic-csp] [--check-shell] [--late] [--lab] [--disable-extensions] [--signed] [--check-trust] [--cycle-trust=1..48] [--check-recovery] [--interrupt-access] [--interrupt-menu] [--interrupt-contains] [--interrupt-event] [--write-fault=hosts|menu|menu-reload|menu-next|menu-both|site|grant|add-site|both|persistent|disable|api-disable|api-enable|toggle|private|install|update|update-close|scripts|store] [--check-background-crash [--check-open-page [--check-worker [--check-extra-workers]] [--check-peer-page [--check-peer-window]] [--check-disable-after-crash]]] [--cycle-access=odd-seconds] [--measure-commit] [--migrate-from=<alpha.18 exe> [--migrate-current [--legacy-damage=empty|missing|stalled]]] [--check-integrity|--check-missing-hashes|--check-missing-background|--check-altered-background] [--interrupt-update=files|registered [--lost-update-file=background|metadata|missing]] [--manage|--manage-control] [--check-tm-popup] [--check-script-return] [--interrupt-script-access [--confirm-script-write [--script-storage=after|direct|wait|tabs|tabs-wait]]] [--direct-grant [--script-load=4|8|12|16|20|24]] [--check-extensions-link] [--check-extensions-panel] [--check-position] [--test-ui-scale=125|150|200] [--center-browser] [--check-extension-tabs [--check-local-protection [--check-covered-warning]]|--check-extension-windows|--window-control]');
assert(process.argv.slice(6).filter(f=>['--check-extension-tabs','--check-extension-windows','--window-control'].includes(f)).length<=1);
if (['ubo-toolbar-startup','ubo-toolbar-empty','ubo-toolbar-cost'].includes(process.argv[5])) assert(process.argv.slice(6).includes('--measure'),'Specify --measure');
const uboFaults = ['hosts','menu','menu-reload','menu-next','menu-both','site','grant','add-site','both','persistent','disable','api-disable','api-enable','toggle',
  'private','install','update','update-close'].map(name=>'--write-fault='+name);
const updateLoss = process.argv.slice(6).filter(f=>f.startsWith('--lost-update-file='));
if (updateLoss.length) {
  assert(updateLoss.length===1 && /^--lost-update-file=(background|metadata|missing)$/.test(updateLoss[0]) &&
    process.argv.slice(6).includes('--interrupt-update=registered') &&
    process.argv.slice(6).every(f=>[...updateLoss,'--interrupt-update=registered','--signed','--ru','--check-shell'].includes(f)),
    'Test one missing update file only after an interrupted, registered signed update');
}
const damageFlags = [...updateLoss,'--check-integrity','--check-missing-hashes','--check-missing-background','--check-altered-background'];
for (const flag of process.argv.slice(6)) {
  assert((['--write-fault=scripts','--write-fault=store'].includes(flag) && !stock && process.argv[5]==='webstore-tm') ||
    (/^--cycle-trust=[1-9][0-9]?$/.test(flag) && signed && !stock && process.argv[5]==='ubo-toolbar-install-crx') ||
    (/^--cycle-access=[1-9][0-9]{0,2}$/.test(flag) && signed && !stock && process.argv[5]==='ubo-toolbar-install-crx') ||
    (uboFaults.includes(flag) && signed && !stock && process.argv[5]==='ubo-toolbar-install-crx') ||
    (['--check-trust','--check-recovery','--interrupt-access','--interrupt-menu','--interrupt-contains','--interrupt-event','--check-background-crash','--measure-commit',...damageFlags,'--interrupt-update=files','--interrupt-update=registered'].includes(flag) && signed && !stock &&
      process.argv[5]==='ubo-toolbar-install-crx') ||
    (flag.startsWith('--migrate-from=') && !stock && storeUpgrades.includes(process.argv[5])) ||
    ((flag.startsWith('--migrate-from=') || flag==='--migrate-current') && signed && !stock && process.argv[5]==='ubo-toolbar-install-crx') ||
    (/^--legacy-damage=(empty|missing|stalled)$/.test(flag) && process.argv.slice(6).includes('--migrate-current')) ||
    (flag==='--check-extra-workers' && process.argv.slice(6).includes('--check-worker')) ||
    (flag==='--check-peer-window' && process.argv.slice(6).includes('--check-peer-page')) ||
    (['--check-worker','--check-disable-after-crash','--check-peer-page'].includes(flag) && process.argv.slice(6).includes('--check-open-page')) ||
    (flag==='--check-open-page' && process.argv.slice(6).includes('--check-background-crash')) ||
    (flag==='--check-covered-warning' && checkLocalProtection) ||
    (['--check-extensions-link','--check-extensions-panel'].includes(flag) && process.argv[5]==='signed-mv3') ||
    (['--extended','--trace','--access','--wait-cache','--navigation'].includes(flag) && process.argv[5]==='ubo') ||
    (flag==='--late' && ['ubo-toolbar','ubo-toolbar-control'].includes(process.argv[5])) ||
    (flag==='--diagnostic-csp' && process.argv[5]==='ubo' && process.argv.slice(6).includes('--extended')) ||
    (flag==='--inspect' && ['ubo-demo','ubo-toolbar-demo'].includes(process.argv[5])) ||
    (flag==='--check-shell' && ['ubo','ubo-demo',...toolbarModes].includes(process.argv[5])) ||
    (flag==='--ru' && ['ubo','ubo-control','ubo-off','ubo-other-profile',...localModes,...toolbarModes].includes(process.argv[5])) ||
    (/^--test-ui-scale=(125|150|200)$/.test(flag) && process.argv.slice(6).includes('--check-position')) ||
    (flag==='--center-browser' && process.argv[5]==='ubo-toolbar-install-crx' &&
      signed && process.argv.slice(6).includes('--check-position')) ||
    (flag==='--check-position' && (signed || signedModes.includes(process.argv[5]))) ||
    (['--check-extension-tabs','--check-extension-windows','--window-control'].includes(flag) && signed && process.argv[5]==='ubo-toolbar-install-crx') ||
    (flag==='--check-local-protection' && process.argv.slice(6).includes('--check-extension-tabs')) ||
    (flag==='--check-integrity' && signed && !stock && process.argv[5]==='tm-install-update') ||
    (/^--script-load=(4|8|12|16|20|24)$/.test(flag) && !stock && process.argv[5]==='webstore-tm') ||
    ((flag==='--confirm-script-write' || /^--script-storage=(after|direct|wait|tabs|tabs-wait)$/.test(flag)) && !stock && process.argv[5]==='webstore-tm' &&
      ['--interrupt-script-access','--check-script-return'].every(f=>process.argv.slice(6).includes(f))) ||
    (['--direct-grant','--interrupt-script-access'].includes(flag) && !stock && process.argv[5]==='webstore-tm') ||
    (flag==='--check-script-return' && !stock && (process.argv[5]==='webstore-tm' ||
      (signed && process.argv[5]==='tm-install-update'))) ||
    (flag==='--check-tm-popup' && signed && manage && process.argv[5]==='tm-install-crx') ||
    (flag==='--manage-control' && signed && process.argv[5]==='tm-install-crx') ||
    (flag==='--manage' && !controlTM && signed && ['tm-install-crx','ubo-toolbar-install-crx'].includes(process.argv[5])) ||
    (flag==='--signed' && /^(?:(?:tm|ubo-toolbar)-install-(?:crx|folder)|tm-install-update)$/.test(process.argv[5])) ||
    (flag==='--lab' && ['matrix','tm'].includes(process.argv[5])) ||
    (flag==='--disable-extensions' && process.argv[5]==='ubo-toolbar-cost') ||
    (flag==='--measure-minute' && signed && !stock && process.argv.slice(6).includes('--measure') &&
      ['ubo-toolbar-install-crx','tm-install-update'].includes(process.argv[5])) ||
    (flag==='--measure' && signed && ['ubo-toolbar-install-crx','tm-install-update'].includes(process.argv[5])) ||
    (flag==='--measure' && ['ubo','ubo-control','ubo-off','ubo-toolbar-startup','ubo-toolbar-empty','ubo-toolbar-cost'].includes(process.argv[5])), 'Unsupported option '+flag);
}
assert(process.argv.slice(6).filter(f=>damageFlags.includes(f)).length<=1,
  'Specify only one damage case');
const storageProbes = process.argv.slice(6).filter(f=>f.startsWith('--script-storage='));
assert(storageProbes.length<=1 && (!storageProbes.length || process.argv.includes('--confirm-script-write')),
  'A single storage probe requires --confirm-script-write');
const scriptLoads = process.argv.slice(6).filter(f=>f.startsWith('--script-load='));
if (scriptLoads.length) {
  const flags = process.argv.slice(6);
  assert(scriptLoads.length===1 && flags.includes('--direct-grant') &&
    flags.every(f=>[...scriptLoads,'--direct-grant','--check-position'].includes(f)),
    'Use a single isolated script workload with --direct-grant');
}
const trustCycles = process.argv.slice(6).filter(f=>f.startsWith('--cycle-trust='));
if (trustCycles.length) {
  assert(trustCycles.length===1 && Number(trustCycles[0].split('=')[1])<=48 &&
    process.argv.slice(6).every(f=>[...trustCycles,'--signed','--manage','--ru','--check-shell','--check-trust'].includes(f)),
    'Use a single separate site trust series with at most 48 cycles');
}
const cycleFlags = process.argv.slice(6).filter(f=>f.startsWith('--cycle-access='));
if (cycleFlags.length) {
  const count = Number(cycleFlags[0].split('=')[1]);
  assert(count%2===1 && count<=481 && cycleFlags.length===1 &&
    process.argv.slice(6).every(f=>[...cycleFlags,'--signed','--ru','--check-shell'].includes(f)),
    'Use a single odd number of access changes per process from 1 to 481');
}
const writeFaults = process.argv.slice(6).filter(f=>f.startsWith('--write-fault='));
if (writeFaults.length) assert(writeFaults.length===1 && process.argv.slice(6).every(f=>
  [...writeFaults,'--signed','--ru','--check-shell','--direct-grant','--check-position'].includes(f)),
  'Specify a single isolated write failure');
const interruption = process.argv.slice(6).filter(s=>s.startsWith('--interrupt-update='));
assert(interruption.length<=1,'Specify only one update boundary');
const migrate = process.argv.slice(6).filter(s=>s.startsWith('--migrate-from='));
assert(migrate.length<=1);
const previousExe = migrate.length && path.resolve(migrate[0].slice('--migrate-from='.length));
if (storeUpgrades.includes(process.argv[5])) assert(previousExe,'Specify --migrate-from=<fixture launcher> for the initial store package');
const migrateCurrent = process.argv.slice(6).includes('--migrate-current');
const minute = process.argv.slice(6).includes('--measure-minute');
if (minute) assert(process.argv.slice(6).every(flag=>
  ['--signed','--measure','--measure-minute','--ru','--check-shell','--measure-commit'].includes(flag)),
  'Use --measure-minute without other probes');
if (migrateCurrent) {
  assert(process.argv.slice(6).filter(f=>f.startsWith('--legacy-damage=')).length<=1);
  assert(previousExe && !interruption.length && !process.argv.slice(6).some(f=>
    [...damageFlags,'--measure-commit'].includes(f)),
    'Use --migrate-current with --migrate-from and no other damage or update probe');
}
if (previousExe) {
  assert(previousExe!==exe && path.basename(previousExe).toLowerCase()==='chrominimum.exe');
  assert(fs.statSync(previousExe).isFile());
}
const scales = process.argv.slice(6).filter(s=>s.startsWith('--test-ui-scale='));
assert(scales.length<=1,'Specify only one UI scale');
const lab = localModes.includes(process.argv[5]) || process.argv.slice(6).includes('--lab');
const locale = ['ubo-demo','ubo-toolbar-demo'].includes(process.argv[5]) || process.argv.slice(6).includes('--ru') ? 'ru' : 'en-US';
assert(!stock || !lab, 'The lab flag requires CM');
const upgradeTM = process.argv[5]==='tm-install-update';
if (upgradeTM) assert(signed,'Specify --signed for the TM version change');
assert(stock || path.basename(exe).toLowerCase() === 'chrominimum.exe');
fs.mkdirSync(out);
const data = fs.realpathSync.native(fs.mkdtempSync(path.join(require('node:os').tmpdir(),'cm-ext160-')));
fs.writeFileSync(path.join(out,'profile-path.txt'),data+'\n');
const profile = stock ? path.join(data, 'cef') : path.join(data, 'profile-smoke');
const results = {stock, runs: []};
function log(values) {
  console.log(JSON.stringify(values));
  fs.writeFileSync(path.join(out,'results.json'), JSON.stringify(results, null, 2) + '\n');
}

class RejectedDebugPort extends Error {}

async function waitFor(f, what, timeout = 5500) {
  const until = Date.now() + timeout;
  let last;
  do {
    try {
      const r = await f();
      if (r) return r;
    } catch (e) {
      if (e instanceof RejectedDebugPort) throw e;
      last = e;
    }
    await delay(100);
  } while (Date.now() < until);
  throw Error('Timeout: ' + what + (last ? ' ' + last.message : ''));
}
async function connect(t) {
  const socket = new WebSocket(t.webSocketDebuggerUrl);
  const pending = new Map();
  const observers = new Set();
  let seq = 0;
  await new Promise((resolve,reject) => {
    socket.onopen = resolve;
    socket.onerror = () => reject(Error('Failed to connect to target'));
  });
  socket.onmessage = ({data}) => {
    const {id,result,error,method,params} = JSON.parse(data);
    if (method) for (const fn of observers) fn(method,params);
    if (pending.has(id)) pending.get(id)(result,error);
  };
  socket.onclose = () => {
    for (const done of pending.values()) done(undefined, {message:'Target closed'});
  };
  function call(method, params = {}, timeout = 5000) {
    return new Promise((resolve,reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        const api = method==='Runtime.evaluate' &&
          params.expression?.match(/^chrome\.(?:management|developerPrivate)\.\w+/)?.[0];
        reject(Error('Timeout: ' + method + (api?' ('+api+')':'')));
      }, timeout);
      pending.set(id,(result,error) => {
        clearTimeout(timer);
        pending.delete(id);
        if (error) reject(Error(error.message));
        else resolve(result);
      });
      socket.send(JSON.stringify({id,method,params}));
    });
  }
  async function evaluate(expression, timeout) {
    const {result,exceptionDetails} = await call('Runtime.evaluate',
      {expression, awaitPromise:true, returnByValue:true, userGesture:true}, timeout);
    if (exceptionDetails) throw Error(exceptionDetails.exception?.description || exceptionDetails.text);
    return result.value;
  }
  function observe(callback) {
    observers.add(callback);
    return () => observers.delete(callback);
  }
  return {call, evaluate, observe, targetId:t.id, close: () => socket.close()};
}
async function sampleStartup(pid) {
  // Start the local reader late enough to stay out of the normal launch
  // path but independently of the test page. Its clock uses the browser
  // process creation time, not the JS timer or the HTTP report.
  await delay(3000);
  const {stdout} = await runFile('python',['-B',path.join(__dirname,'sample-ubo160.py'),
    ...(minute?['--minute']:[]),String(pid)],{encoding:'utf8',windowsHide:true,timeout:minute?75000:15000});
  const data = JSON.parse(stdout);
  if (!minute) return {...data,method:'scheduled'};
  assert.deepEqual(data.map(s=>s.targetSeconds),[4,15,30,60]);
  for (const s of data) {
    assert(s.processes>0 && s.seconds>=s.targetSeconds-0.05 && s.seconds<=s.targetSeconds+0.25);
    for (const key of ['privateBytes','processes']) {
      assert.equal(Object.values(s.byType).reduce((n,x)=>n+x[key],0),s[key]);
    }
  }
  return {...data[0],method:'minute',later:data.slice(1)};
}
async function run(origin, step, options = {}) {
  // A store visit is explicit. Check subsequent launches separately so
  // installation traffic cannot hide an unsolicited fetch on restart.
  const storeRestart = results.runs.length>0 && ['webstore-tm','webstore-install'].includes(mode);
  if (storeRestart || (upgradeTM && process.argv.slice(6).includes('--check-integrity'))) {
    options.network = require('./extension-integrity160.cjs').network;
  }
  const record = {};
  results.runs.push(record);
  const portFile = path.join(profile, 'DevToolsActivePort');
  if (fs.existsSync(portFile)) fs.renameSync(portFile, portFile + '.previous-' + results.runs.length);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(CHROMINIMUM_|GOOGLE_API_KEY|GOOGLE_DEFAULT_CLIENT_)/i.test(key)));
  env.CHROMINIMUM_DATA_DIR = data;
  if (lab) {
    env.CHROMINIMUM_MV2_LAB_ROOT = data;
    record.optIn = true;
  }
  if (options.beforeLaunch) options.beforeLaunch(env,record);
  const smokeLog = path.join(data,'smoke.log');
  const offset = fs.existsSync(smokeLog) ? fs.statSync(smokeLog).size : 0;
  const args = options.preview ? ['--smoke-test']
    : options.startup ? ['--smoke-test','--test-startup-marks']
    : stock ? ['--use-views', '--cache-path=' + profile, '--remote-debugging-port=0',
    '--remote-debugging-address=127.0.0.1','--disable-default-apps', '--lang=en-US']
    : ['--smoke-test','--test-cdp','--test-menu','--test-tabs'];
  if (!stock) {
    if (mode==='support-control' || mode==='ubo-toolbar-cost') {
      env.CHROMINIMUM_MV2_LAB_ROOT = data;
      record.disabled = options.disabled || process.argv.slice(6).includes('--disable-extensions');
      if (record.disabled) args.push('--test-disable-extensions');
    }
    record.locale = locale;
    args.push('--test-cef-locale='+locale,...scales);
    if (checkLocalProtection) args.push('--test-local-protection-port='+new URL(origin).port);
  }
  // CM extends the smoke window to ten minutes with --test-menu. This
  // does not enable DevTools, which has a separate switch.
  const inspect = options.preview && process.argv.slice(6).includes('--inspect');
  if (inspect) args.push('--test-menu');
  // Keep the same startup markers. Only extend the smoke close deadline.
  if (minute && options.startup) args.push('--test-extensions-inspect');
  args.push('--url=' + (options.preview || origin + (options.startup || '/')));
  if (options.network && !options.preview) args.push('--test-net-log');
  const binary = previousExe && results.runs.length<=(migrateCurrent?2:1) ? previousExe : exe;
  if (previousExe) record.legacy = binary===previousExe;
  const launched = performance.now();
  const child = spawn(binary,args,{cwd:out,env,stdio:'ignore'});
  const state = observeChild(child);
  let list;
  const sockets = [];
  try {
    if (options.startup) {
      await step({record,pid:child.pid});
      return;
    }
    if (options.preview) {
      record.preview = true;
      record.previewSeconds = inspect ? 600 : 30;
      log({previewSeconds:record.previewSeconds});
      return;
    }
    const port = await waitForTestPort(child,state,portFile,45000);
    list = async () => {
      try {
        return await (await fetch('http://127.0.0.1:' + port + '/json/list',
          {signal:AbortSignal.timeout(2000)})).json();
      } catch (e) {
        if (e.cause?.message === 'bad port') {
          throw new RejectedDebugPort('Node rejected the assigned CDP port. Repeat in a new test directory.');
        }
        throw e;
      }
    };
    async function target(match, title) {
      const info = await waitFor(async () => (await list()).find(match), title);
      const socket = await connect(info);
      sockets.push(socket);
      return socket;
    }
    const page = await target(t => t.type === 'page' && t.url === origin + '/', 'loopback');
    record.version = (await page.call('Browser.getVersion')).product;
    assert.match(record.version, /\/160\.0\.8195\.19$/);
    if (options.integrityProbe) {
      assert(signed && mode==='ubo-toolbar-install-crx' && process.argv.slice(6)
        .some(f=>[...damageFlags,'--migrate-current'].includes(f)));
      // Also record an unexpected successful load as evidence of a failure.
      await waitFor(()=>fs.existsSync(smokeLog) && fs.readFileSync(smokeLog).subarray(offset)
        .toString('utf8').includes('main_frame_loaded;'), 'initial navigation finished',35000);
      record.initialPage = await page.evaluate(`({
        title: document.title, warning: document.querySelector('[data-cm-ubo]')?.dataset.cmUbo,
        text: document.body?.innerText.slice(0,500)
      })`);
      record.initialPage.observedMs = Math.round(performance.now()-launched);
      log(record.initialPage);
    } else {
      try {
        await waitFor(()=>page.evaluate('document.title === "Local extensions test" && document.readyState === "complete"'), 'loopback ready',35000);
      } catch (error) {
        if (upgradeTM && process.argv.slice(6).includes('--check-integrity')) {
          const frame = await page.call('Page.getFrameTree',{},3000).catch(()=>null);
          record.startFailure = {
            originLoaded:frame?.frameTree.frame.url===origin+'/',
            errorPage:!!frame?.frameTree.frame.unreachableUrl,
            state:await page.evaluate('document.readyState',3000).catch(()=>null),
            targets:(await list().catch(()=>[])).map(t=>t.type),
          };
          log(record.startFailure);
          await page.call('Page.captureScreenshot',{},3000)
            .then(x=>fs.writeFileSync(path.join(out,'load-failed.png'),Buffer.from(x.data,'base64')))
            .catch(()=>{});
        }
        throw error;
      }
    }
    const go = async (url,finalUrl=url) => {
      await page.call('Page.navigate', {url},30000);
      await waitFor(() => page.evaluate('location.href === ' + JSON.stringify(finalUrl) +
        ' && document.readyState === "complete"'),finalUrl,30000);
    };
    const webui = async () => {
      await go('chrome://extensions/');
      await waitFor(() => page.evaluate('!!document.querySelector("extensions-manager") && !!chrome.developerPrivate'), 'WebUI');
    };
    if (scales.length) {
      record.deviceScale = await page.evaluate('devicePixelRatio');
      assert.equal(record.deviceScale,Number(scales[0].split('=')[1])/100,'CEF device scale');
    }
    const api = code => page.evaluate('chrome.developerPrivate.' + code);
    const items = () => page.evaluate('(async()=> (await chrome.developerPrivate.getExtensionsInfo({})).map(' +
      'x=>({id:x.id,name:x.name,version:x.version,state:x.state,location:x.location,' +
      'warnings:x.installWarnings,userScripts:x.userScriptsAccess})))()');
    async function install(folder) {
      const entry = {folder:path.basename(folder)};
      (record.install ||= []).push(entry);
      const before = await items();
      await api('updateProfileConfiguration({inDeveloperMode:true})');
      await waitFor(() => page.evaluate('chrome.developerPrivate.getProfileConfiguration().then(x=>x.inDeveloperMode)'), 'developer mode');
      await page.evaluate('void(window.loadResult=chrome.developerPrivate.loadUnpacked(' +
        '{failQuietly:true,populateError:true}).then(r=>r?.error||"ok",e=>e.message))');
      try {
        execFileSync('python',['-B',path.join(__dirname,'extension-folder.py'),
          String(child.pid),folder],{timeout:16000,windowsHide:true,stdio:'inherit'});
      } catch (e) {
        entry.dialog = e.status;
        entry.result = await page.evaluate('Promise.race([window.loadResult,new Promise(r=>setTimeout(()=>r("pending"),300))])');
        throw e;
      }
      entry.result = await page.evaluate('window.loadResult',45000);
      entry.item = (await items()).find(x => !before.some(b => b.id === x.id));
      log(entry);
      return entry.item;
    }
    // Never accept an external process ID or profile for fault injection.
    const interrupt = () => {
      const storeRevoke = mode==='webstore-tm' && options.interrupt==='--interrupt-script-access' &&
        results.runs.length===2 && Number.isFinite(record.revokeScriptMs);
      assert(!stock && !state.finished && !record.interrupted);
      const lockedScript = options.writeFault==='scripts' && mode==='webstore-tm' &&
        results.runs.length===2 && record.writeFault?.unchanged;
      assert(storeRevoke || lockedScript || (signed && mode==='ubo-toolbar-install-crx'));
      assert(child.kill('SIGKILL'));
      record.interrupted = true;
    };
    const ctx = {record,page,go,webui,api,items,install,list,target,origin,pid:child.pid,exe:binary};
    if (options.writeFault) {
      assert(process.argv.slice(6).includes('--write-fault='+options.writeFault));
      ctx.stopDuringWrite = ()=>{
        assert(record.writeFault?.unchanged && record.writeFault.kind===options.writeFault);
        interrupt();
      };
    }
    if (options.interruptUpdate) {
      assert.equal(interruption[0],'--interrupt-update='+options.interruptUpdate);
      ctx.interruptUpdate = interrupt;
    }
    if (options.interruptMenu) {
      assert(['menu','contains','event'].includes(options.interruptMenu));
      assert(process.argv.slice(6).includes('--interrupt-'+options.interruptMenu));
      ctx.interruptMenu = interrupt;
    }
    await step(ctx);
    if (options.interruptUpdate || options.interruptMenu) {
      assert(record.interrupted,'Missed extension interruption');
    }
    if (options.interrupt) {
      assert(['--check-recovery','--interrupt-access','--interrupt-script-access'].includes(options.interrupt) &&
        process.argv.slice(6).includes(options.interrupt));
      interrupt();
    }
  } catch (error) {
    record.failure = error.message;
    if (error instanceof RejectedDebugPort && !state.finished) {
      // The OS can assign a port forbidden by both Fetch and WebSocket
      // (observed on 1719). No CDP session is possible. Close only this
      // child through its own window, keep the failure and never reuse it.
      list = undefined;
      record.rejectedDebugPort = true;
    }
    throw error;
  } finally {
    // Without DevTools, close only our own verified child through its window.
    if (!state.finished && (record.rejectedDebugPort || (minute && options.startup))) {
      execFileSync('pwsh',['-NoProfile','-NonInteractive','-Command',`
        $ErrorActionPreference='Stop'
        $test = Get-CimInstance Win32_Process -Filter "ProcessId=$env:CM_CHILD"
        if ($test.ParentProcessId -ne $env:CM_RUNNER -or $test.ExecutablePath -ne $env:CM_EXE -or
            -not $test.CommandLine.Contains("--url=$env:CM_START")) { throw 'Wrong test process' }
        $p = Get-Process -Id $test.ProcessId
        for ($i=0; $i -lt 50 -and !$p.HasExited; $i++) {
          $p.Refresh()
          if ($p.MainWindowHandle -ne 0 -and $p.CloseMainWindow()) { exit 0 }
          Start-Sleep -Milliseconds 100
        }
        if (!$p.HasExited) { throw 'No window for this child' }
      `],{env:{...env,CM_CHILD:String(child.pid),CM_RUNNER:String(process.pid),CM_EXE:binary,
        CM_START:origin+(options.startup || '/')},windowsHide:true,timeout:10000});
    }
    if (list && !state.finished && !record.interrupted) {
      for (const t of await list().catch(()=>[])) {
        if (t.type !== 'page') continue;
        try {
          const s = await connect(t);
          await s.call('Page.close',{},1500).catch(()=>{});
          s.close();
        } catch { /* Another page may have closed the window. */ }
      }
    }
    for (const socket of sockets) socket.close();
    try {
      record.exit = await waitForExit(state,inspect ? 625000 : 45000);
    } catch (error) {
      if (record.failure) throw Error(record.failure+'; cleanup: '+error.message);
      throw error;
    }
    // CM appends to a single log when the test profile is reused.
    const smoke = stock ? '' : fs.readFileSync(smokeLog).subarray(offset).toString('utf8');
    record.shutdown = stock ? record.exit === 0 : smoke.includes('shutdown_complete');
    if (checkLocalProtection) {
      record.protectionBlocks = (smoke.match(/local_protection_blocked/g) || []).length;
      assert(!smoke.includes('local_protection_fetch'),'Unexpected list update without consent');
    }
    if ('disabled' in record) {
      const marks = Array.from(smoke.matchAll(/extensions_switch=(enabled|disabled)/g),m=>m[1]);
      assert.deepEqual(marks,[record.disabled?'disabled':'enabled'],'Chromium switch');
    }
    if (options.preview) {
      record.loaded = smoke.includes('main_frame_loaded; status=200');
      assert(record.loaded && !fs.existsSync(portFile));
    }
    if (options.startup) {
      const marks = {};
      for (const m of smoke.matchAll(/startup; stage=(\w+); t_us=(\d+)/g)) {
        marks[m[1]] ??= Number(m[2]);
      }
      record.windowMs = (marks.window_shown - marks.core_process_created)/1000;
      record.firstLoadMs = (marks.main_frame_loaded - marks.core_process_created)/1000;
      assert(record.windowMs > 0 && record.firstLoadMs > 0 && !fs.existsSync(portFile));
    }
    log({exit:record.exit, shutdown:record.shutdown});
    if (record.interrupted) {
      record.signal = state.signal;
      assert(!record.shutdown && state.signal === 'SIGKILL','Expected an interrupted test process');
    } else {
      assert(record.shutdown && record.exit === 0);
    }
    if (options.afterExit) options.afterExit(record);
    // A killed process cannot flush a complete JSON log.
    if (options.network && !options.preview && !record.interrupted) {
      const file = path.join(data,'netlog.json');
      record.network = options.network(JSON.parse(fs.readFileSync(file,'utf8')));
      fs.copyFileSync(file,path.join(data,'netlog-'+results.runs.length+'.json'),fs.constants.COPYFILE_EXCL);
      log(record.network);
      if (signed && options.network===require('./extension-integrity160.cjs').network) {
        assert.equal(record.network.signatureFetches,0,'Unexpected store signature request for a local CRX');
      }
      if (storeRestart) {
        assert.equal(record.network.packageUpdates,0,'Unrequested store update on restart');
        assert.equal(record.network.unknownUpdates,0,'Cannot identify a store update on restart');
      }
    }
  }
}
const hits = [];
const mode = process.argv[5] || 'matrix';
const probe = 'JSON.parse(document.documentElement.dataset.probe || "null")';
const workerFor = (ctx,id) => ctx.target(t => t.type === 'service_worker' &&
  t.url === 'chrome-extension://' + id + '/background.js', 'service worker');
const allow = (ctx,id,yes) => ctx.api('updateExtensionConfiguration(' +
  JSON.stringify({extensionId:id,userScriptsAccess:yes}) + ')');
const isAllowed = worker => worker.evaluate(
  '(async()=>{try{await chrome.userScripts.getScripts();return true}catch(e){return false}})()');
async function check(ctx, name, expected) {
  const {page,go,origin,record} = ctx;
  const start = hits.length;
  await go(origin + '/check/' + name);
  const fetches = await page.evaluate('Promise.all(["allowed","blocked"].map(' +
    'p=>fetch("/"+p).then(r=>r.status,e=>e.name)))');
  if (expected) await waitFor(() => page.evaluate(probe), 'content script');
  await delay(200);
  const row = {name,fetches,requests:hits.slice(start),content:await page.evaluate(probe),
    user:await page.evaluate('document.documentElement.dataset.user || null')};
  (record.pages ||= []).push(row);
  log(row);
  assert.deepEqual([...row.requests].sort(), expected ? ['/allowed'] : ['/allowed','/blocked']);
  assert.deepEqual(fetches,expected ? [200,'TypeError'] : [200,200]);
  assert.equal(row.user, ['enabled','restart'].includes(name) ? 'ran' : null);
  if (!expected) return assert.equal(row.content,null);
  const {content} = row;
  assert.equal(content.id,expected);
  assert.equal(content.name,name);
  assert.equal(content.visits,name==='resumed'?2:['first','enabled','restart','revoked'].indexOf(name)+1);
  assert(content.tab && content.window && content.css === 'mv3' && content.background === 'worker');
  assert.equal(content.network,'declarativeNetRequest');
  return row;
}
async function inspectWorker(ctx, worker) {
  const {page,record} = ctx;
  await page.call('Page.bringToFront');
  record.apis = await worker.evaluate('(async()=>({' +
    'permissions:(await chrome.permissions.getAll()).permissions,' +
    'windows:(await chrome.windows.getAll()).map(w=>[w.type,w.focused]),' +
    'normalTabs:(await chrome.tabs.query({windowType:"normal"})).length,' +
    'tabs:(await chrome.tabs.query({})).length}))()');
  record.apis.popup = await worker.evaluate('chrome.action.openPopup().then(()=>"opened",e=>e.message)');
  log(record.apis);
  assert(!record.apis.permissions.includes('webRequestBlocking'));
}
async function matrix(origin) {
  const {mv2,mv3} = require('./extension-fixtures.cjs')(data);
  const ubo = path.join(data,'ubo');
  fs.cpSync(path.join(packages,'ubo'),ubo,{recursive:true});
  let id;
  await run(origin,async ctx => {
    const {record,page,webui,install} = ctx;
    await check(ctx,'baseline',null);
    await webui();
    await install(mv2);
    await install(ubo);
    for (const entry of record.install) {
      assert.equal(entry.item,undefined,'MV2 state changed, test separately from MV3');
      assert.match(entry.result,/unsupported manifest version/i);
    }
    const item = await install(mv3);
    assert.equal(item?.state,'ENABLED');
    id = item.id;
    const worker = await workerFor(ctx,id);
    record.userBefore = await isAllowed(worker);
    await allow(ctx,id,true);
    record.userAfter = await isAllowed(worker);
    if (!record.userAfter) {
      await page.evaluate('void chrome.developerPrivate.reload("' + id + '")');
      await delay(800);
    }
    await check(ctx,'first',id);
    const active = await workerFor(ctx,id);
    await inspectWorker(ctx,active);
    record.userEnabled = await isAllowed(active);
    assert.equal(record.userBefore,false);
    assert.equal(record.userEnabled,true);
    {
      const registration = {id:'cm',matches:['http://127.0.0.1/check/*'],
        js:[{code:'document.documentElement.dataset.user="ran"'}]};
      await active.evaluate('chrome.userScripts.register([' + JSON.stringify(registration) + '])');
    }
    record.inserted = await active.evaluate('(async()=>{' +
      'const t=(await chrome.tabs.query({active:true})).find(t=>t.url?.startsWith("http://127.0.0.1:"));' +
      'return (await chrome.scripting.executeScript({target:{tabId:t.id},func:()=>location.pathname}))[0].result;})()');
    assert.equal(record.inserted,'/check/first');
    await check(ctx,'enabled',id);
  });
  await run(origin, async ctx => {
    const {record,webui,page,items} = ctx;
    await check(ctx,'restart',id);
    const active = await workerFor(ctx,id);
    record.options = await active.evaluate('chrome.runtime.openOptionsPage().then(()=>"opened",e=>e.message)');
    if (record.options === 'opened') {
      const opt = await ctx.target(t=>t.url==='chrome-extension://' + id + '/options.html','options');
      record.optionView = await waitFor(()=>opt.evaluate(probe),'options marker');
      assert.deepEqual(record.optionView,{mv:3,id,view:'options'});
      record.optionWindows = await active.evaluate('chrome.windows.getAll().then(ws=>ws.map(w=>w.type))');
      await opt.call('Page.close').catch(()=>{});
    }
    record.newTab = await active.evaluate('(async()=>{' +
      'const t=(await chrome.tabs.query({active:true})).find(t=>t.url?.startsWith("http://127.0.0.1:"));' +
      'const n=await chrome.tabs.create({active:false,url:' + JSON.stringify(origin + '/extra') + '});' +
      'const win=await chrome.windows.get(n.windowId);await chrome.tabs.remove(n.id);' +
      'return {sameWindow:n.windowId===t.windowId,type:win.type};})()');
    await webui();
    await allow(ctx,id,false);
    await check(ctx,'revoked',id);
    await webui();
    record.beforeDisable = (await items()).find(x=>x.id===id);
    await page.evaluate('chrome.management.setEnabled("' + id + '",false)');
    record.afterDisable = (await items()).find(x=>x.id===id);
    assert.equal(record.afterDisable.state,'DISABLED');
    await check(ctx,'disabled',null);
  });
}
// Keep the original fire-and-forget stress case. Its DOM marker means
// "ran", not "storage finished". The additional fixture waits for the
// userscript API to acknowledge the write and checks the value it returns.
const confirmScriptWrite = process.argv.slice(6).includes('--confirm-script-write') ||
  writeFaults.includes('--write-fault=scripts') || scriptLoads.length===1;
const userscript = [
  '// ==UserScript==', '// @name CM Local Test', '// @namespace http://127.0.0.1/',
  '// @version 1.0', '// @match http://127.0.0.1/check/*',
  ...(manage?['// @match http://127.0.0.2/check/*']:[]),
  ...(confirmScriptWrite ? [
    '// @grant GM.setValue', '// @grant GM.getValue', '// @run-at document-end',
    '// ==/UserScript==', '(async()=>{',
    '  const n = (await GM.getValue("runs",0))+1;',
    '  await GM.setValue("runs",n);',
    '  if (await GM.getValue("runs",0) !== n) throw Error("counter mismatch");',
    '  document.documentElement.dataset.tm = String(n);',
    '})().catch(()=>{document.documentElement.dataset.tm="write-failed"});',
  ] : [
    '// @grant GM_setValue', '// @grant GM_getValue', '// @run-at document-end',
    '// ==/UserScript==', 'const n = GM_getValue("runs",0)+1;',
    'GM_setValue("runs", n);', 'document.documentElement.dataset.tm = String(n);',
  ]),
].join('\n');

async function tampermonkey(origin) {
  let id;
  const store = mode==='webstore-tm' ? require('./webstore-install160.cjs') : null;
  const interruptScript = process.argv.slice(6).includes('--interrupt-script-access');
  const storageMode = storageProbes[0]?.split('=')[1];
  const env = ctx=>({ctx,mode,packages,data,out,waitFor,log});
  const local = mode.startsWith('tm-install-');
  const userScripts = manage && !controlTM ? require('./signed-install160.cjs').scriptMenu :
    (local || store) ? require('./local-install160.cjs').userScripts : allow;
  async function visit(ctx,path,expected,host=origin) {
    await ctx.go(host + path);
    const read = () => ctx.page.evaluate('document.documentElement.dataset.tm || null');
    if (expected) await waitFor(read,'userscript at ' + path,12000);
    else await delay(2300);
    const actual = await read();
    (ctx.record.tm ||= []).push({path,actual});
    if (!scriptLoads.length || !expected || Number(expected)%30===0 || actual!==expected) {
      log({path,actual});
    }
    assert.equal(actual,expected);
  }
  async function returnScriptGrant(ctx,expected) {
    await ctx.webui();
    await userScripts(ctx,id,true,waitFor,out);
    const start = performance.now();
    try {
      await visit(ctx,'/check/restored',expected);
      ctx.record.grantPageMs = Math.round(performance.now()-start);
      log({grantPageMs:ctx.record.grantPageMs});
    } catch (error) {
      // Diagnostics only. A later page or a manual reload must not turn a
      // missed first document into a pass. Never inspect userscript source.
      const evidence = ctx.record.grantFailure = {};
      try {
        const worker = await workerFor(ctx,id);
        evidence.scripts = await worker.evaluate(`(async()=>{
          const count=async fn=>{try{return (await fn()).length}catch{return null}};
          return {
            dynamic:await count(()=>chrome.userScripts.getScripts()),
            content:await count(()=>chrome.scripting.getRegisteredContentScripts()),
          };
        })()`);
        for (const check of ['second','afterReload']) {
          if (check==='afterReload') {
            await ctx.webui();
            await ctx.page.evaluate('void chrome.developerPrivate.reload("'+id+'")');
            await waitFor(async()=>(await ctx.items()).find(x=>x.id===id &&
              x.state==='ENABLED' && x.userScripts.isActive),'permission after reload');
            await workerFor(ctx,id);
            await delay(2000);
          }
          await ctx.go(origin+'/check/'+check);
          await delay(2500);
          evidence[check] = await ctx.page.evaluate('document.documentElement.dataset.tm || null');
        }
      } catch {
        evidence.incomplete = true;
      }
      log(evidence);
      throw error;
    }
    await ctx.webui();
    await userScripts(ctx,id,false,waitFor,out);
    await visit(ctx,'/check/disabled-again',null);
  }
  await run(origin,async ctx => {
    const {record,webui,install,go,page,target,list} = ctx;
    await visit(ctx,'/check/before',null);
    await webui();
    if (confirmScriptWrite) record.confirmScriptWrite = true;
    const copy = path.join(data,'tampermonkey');
    if (!local && !store) fs.cpSync(path.join(packages,'tampermonkey'),copy,{recursive:true});
    const item = store ? await store.install(env(ctx)) : local
      ? await require(signed?'./signed-install160.cjs':'./local-install160.cjs').install(env(ctx),'tampermonkey')
      : await install(copy);
    assert.equal(item?.version,upgradeTM?'5.4.1':'5.5.1');
    assert.equal(item?.name,'Tampermonkey');
    assert.equal(item.state,'ENABLED');
    id = item.id;
    await delay(3000);
    const status = () => page.evaluate('chrome.developerPrivate.getExtensionInfo("' + id + '").then(x=>({' +
      'state:x.state,user:x.userScriptsAccess,runtime:x.runtimeErrors.map(e=>e.message.slice(0,320)),' +
      'manifest:x.manifestErrors.map(e=>e.message.slice(0,320)),views:x.views.map(v=>v.type)}))');
    record.before = await status();
    log(record.before);
    if (local || store) {
      assert.equal(record.before.user.isActive,false);
      const worker = await workerFor(ctx,id);
      record.manifestVersion = await worker.evaluate('chrome.runtime.getManifest().manifest_version');
      assert.equal(record.manifestVersion,3);
      record.downloads = await worker.evaluate('chrome.permissions.contains({permissions:["downloads"]})');
      assert.equal(record.downloads,false,'Optional downloads permission granted during installation');
    }
    await userScripts(ctx,id,true,waitFor,out);
    const direct = process.argv.slice(6).includes('--direct-grant');
    if (!direct) await delay(1500);
    record.after = await status();
    log(record.after);
    if (!direct) {
      await page.evaluate('void chrome.developerPrivate.reload("' + id + '")');
      await delay(5500);
      record.afterReload = await status();
      log(record.afterReload);
    } else {
      record.directGrant = true;
      assert.equal(record.after.user.isActive,true);
    }
    await go(origin + '/install');
    await page.call('Page.bringToFront');
    await page.evaluate('document.querySelector("a").click()');
    await delay(3400);
    const base = 'chrome-extension://' + id + '/';
    record.views = (await list()).filter(t=>t.url.startsWith(base))
      .map(t=>[t.type,new URL(t.url).pathname]);
    log(record.views);
    const confirm = await target(t=>t.type==='page' && t.url.startsWith(base) &&
      /^\/(ask|userscript)\.html$/.test(new URL(t.url).pathname),'Tampermonkey confirmation');
    await confirm.call('Page.bringToFront');
    await waitFor(()=>confirm.evaluate('document.body.innerText.includes("CM Local Test")'),'script confirmation');
    const actualSource = await confirm.evaluate('document.body.innerText');
    assert(actualSource.includes(origin + '/cm.user.js'));
    assert((direct ? record.after : record.afterReload).user.isActive && !record.before.user.isActive);
    record.confirmation = true;
    const capture = async name => fs.writeFileSync(path.join(out,name+'.png'),
      Buffer.from((await confirm.call('Page.captureScreenshot')).data,'base64'));
    await capture('before');
    const button = await waitFor(()=>confirm.evaluate('(()=>{' +
      'const e=[...document.querySelectorAll("button,input[type=button],input[type=submit]")].reverse().find(' +
      'e=>/^(Install|Установить)$/.test((e.value||e.innerText||"").trim())&&e.offsetWidth&&!e.disabled);' +
      'if(!e)return null;const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()'),'Install button');
    record.action = await confirm.evaluate('document.elementFromPoint(' + button.x + ',' + button.y + ').tagName');
    assert(['BUTTON','INPUT'].includes(record.action));
    await confirm.call('Input.dispatchMouseEvent',{type:'mouseMoved',...button});
    await delay(300);
    for (const type of ['mousePressed','mouseReleased']) {
      try {
        await confirm.call('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...button});
      } catch (error) {
        // The Install button can close its own confirmation target before
        // DevTools replies to mouseReleased. Verify the exact target was lost.
        if (type!=='mouseReleased' || error.message!=='Target closed' || !confirm.targetId ||
            (await list()).some(t=>t.id===confirm.targetId)) throw error;
        record.closedOnRelease = true;
      }
    }
    await delay(1600);
    const closed = async () => !(await list()).some(t=>t.id===confirm.targetId ||
      t.url.startsWith(base+'ask.html'));
    record.confirmClosed = await closed();
    if (!record.confirmClosed) await capture('after');
    log(record.confirmClosed);
    await waitFor(closed,'install dialog to close',5000);
    await page.call('Page.bringToFront');
    await delay(1000);
    await visit(ctx,'/outside',null);
    await visit(ctx,'/check/first','1');
    if (process.argv.slice(6).includes('--check-tm-popup')) {
      const {withWindow,inside} = require('./ubo-toolbar160.cjs');
      await withWindow(ctx,out,async native=>{
        await page.call('Page.bringToFront');
        await delay(600);
        const worker = await workerFor(ctx,id);
        const active = ()=>worker.evaluate('chrome.tabs.query({active:true}).then(t=>t.filter(x=>x.url?.startsWith("http://127.0.0.1:")).map(x=>x.id))');
        const before = await active();
        assert.equal(before.length,1);
        const click = await native('tm-only');
        const url = base+'action.html';
        const popup = await target(t=>t.url.startsWith(url),'Tampermonkey action');
        await waitFor(()=>popup.evaluate('document.readyState==="complete" && document.body.innerText.trim().length>0'),'TM popup content');
        await delay(700);
        const state = await native('probe','tm-open');
        const [x,y,w,h] = click.tmAnchor;
        assert.equal(state.children.length,1);
        const [px,py,pw,ph] = state.children[0];
        inside(state.work,state.children[0],'TM popup');
        assert(px<x+w && px+pw>x && py>=y && py<y+3*h && ph>h,'TM panel anchored to button');
        assert.deepEqual(await active(),before);
        const script = await popup.evaluate('document.body.innerText.includes("CM Local Test")');
        record.tmPopup = {anchor:click.tmAnchor,bounds:state.children[0],work:state.work,script,active:before[0]};
        assert(script,'Popup must show the script for the active site');
        await native('escape');
        await waitFor(async()=>(await native()).children.length===0,'TM popup closed');
        assert.deepEqual(await active(),before);
      });
    }
    const dashboardUrl = base+'options.html';
    // TM can select the active dashboard tab via a location fragment.
    await page.call('Page.navigate',{url:dashboardUrl},30000);
    record.dashboardUrl = await waitFor(()=>page.evaluate('document.readyState === "complete" && '+
      'location.href.split("#")[0] === '+JSON.stringify(dashboardUrl)+' && location.href'),
      'pinned TM dashboard',30000);
    const installedTab = await waitFor(()=>page.evaluate('(()=>{' +
      'const tab=[...document.querySelectorAll("*")].reverse().find(' +
      'e=>e.offsetWidth&&e.innerText?.trim()==="Installed Userscripts");' +
      'if(!tab)return null;const r=tab.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()'),
      'Installed Userscripts tab',12000);
    for (const type of ['mousePressed','mouseReleased']) {
      await page.call('Input.dispatchMouseEvent',{type,button:'left',clickCount:1,...installedTab});
    }
    const dashboard = async () => {
      if (await page.evaluate('document.body.innerText.includes("CM Local Test")')) return 'document';
      const tree = await page.call('Accessibility.getFullAXTree');
      return tree.nodes.some(x=>x.name?.value?.includes('CM Local Test')) ? 'accessibility' : null;
    };
    record.inDashboard = await waitFor(dashboard,'dashboard',6000).catch(()=>false);
    fs.writeFileSync(path.join(out,'dashboard.png'),Buffer.from((await page.call('Page.captureScreenshot')).data,'base64'));
    log({dashboard: record.inDashboard});
  });
  if (scriptLoads.length) {
    return require('./extension-load160.cjs').exerciseScripts({
      minutes:Number(scriptLoads[0].split('=')[1]),id,origin,run,results,visit,userScripts,waitFor,out,log,
      async finish(ctx,expected) {
        await returnScriptGrant(ctx,expected);
        await store.restarted(env(ctx),results.runs[0].installed);
      },
    });
  }
  if (writeFaults.includes('--write-fault=scripts')) {
    const fault = require('./extension-writes160.cjs');
    const info = results.writeFault = {};
    await run(origin,async ctx=>{
      await visit(ctx,'/check/restart','2');
      info.attempt = await fault.deniedChange(env(ctx),{id},{userScriptsAccess:false});
    },{writeFault:'scripts'});
    assert(results.runs.at(-1).interrupted);
    await run(origin,async ctx=>{
      await ctx.webui();
      info.restart = await fault.live(ctx,id);
      log(info);
      await visit(ctx,'/check/revoked-restart',null);
      assert.equal(info.restart.scripts,false);
      await returnScriptGrant(ctx,'3');
      await store.restarted(env(ctx),results.runs[0].installed);
    });
    const a = info.attempt;
    assert(a.initial.scripts && a.before.scripts && !a.live.scripts);
    assert.match(a.reply,/Unable to save extension settings/);
    assert.equal(a.warning,'restricted');
    assert.equal(a.backup & 2,2);
    assert.equal(fault.pending(data,id),0);
    return;
  }
  if (upgradeTM) {
    await run(origin,async ctx=>{
      await require('./signed-install160.cjs').checkBeforeUpdate(ctx);
      await visit(ctx,'/check/restart','2');
      await require('./signed-install160.cjs').upgradeTM({ctx,mode,packages,data,out,waitFor,log});
      await delay(3000);
      await visit(ctx,'/check/updated','3');
    });
  }
  await run(origin,async ctx => {
    const observe = storageMode && storageMode!=='after';
    const worker = observe ? await workerFor(ctx,id) : null;
    const twoTabs = storageMode?.startsWith('tabs');
    if (twoTabs) {
      // Leave the manager ready in the first tab. In this case the user
      // can revoke the permission without waiting for a new navigation.
      await ctx.webui();
      const url = origin+'/counter-ready';
      await worker.evaluate('chrome.tabs.create({active:true,url:'+JSON.stringify(url)+'}).then(t=>t.id)');
      const page = await ctx.target(t=>t.type==='page' && t.url===url,'second loopback tab');
      const go = async dest=>{
        await page.call('Page.navigate',{url:dest});
        await waitFor(()=>page.evaluate('location.href==='+JSON.stringify(dest)+
          ' && document.readyState==="complete"'),'second test document',30000);
      };
      await visit({...ctx,page,go},'/check/restart','2');
    } else if (upgradeTM) await visit(ctx,'/check/reopened','4');
    else await visit(ctx,'/check/restart','2');
    const counterAt = performance.now();
    if (observe) {
      ctx.record.scriptStorage = await require('./extension-load160.cjs').scriptStorage(worker,storageMode==='tabs-wait'?'wait':storageMode);
      ctx.record.scriptStorage.elapsedMs = Math.round(performance.now()-counterAt);
    }
    if (manage) {
      const peer = origin.replace('127.0.0.1','127.0.0.2');
      const menu = require('./signed-install160.cjs');
      await require('./ubo-toolbar160.cjs').withWindow(ctx,out,async native=>{
        const site = key=>menu.site({ctx,waitFor},native,'tm',key,'script-'+key);
        await visit(ctx,'/check/second','3',peer);
        await site('click');
        await visit(ctx,'/check/no-peer',null,peer);
        await visit(ctx,'/check/no-ip',null);
        await site('site');
        await visit(ctx,'/check/one-site','4');
        await visit(ctx,'/check/still-no-peer',null,peer);
        await site('all');
        await visit(ctx,'/check/both','5',peer);
      });
    }
    if (twoTabs) await ctx.page.call('Page.bringToFront');
    else await ctx.webui();
    if (interruptScript) {
      assert(store && id===results.runs[0].store.id);
      const start = performance.now();
      // Stop immediately on the actual details-page API acknowledgement.
      // A screenshot or getExtensionsInfo here would hide the write race.
      await allow(ctx,id,false);
      ctx.record.revokeScriptMs = Math.round(performance.now()-start);
      ctx.record.counterToRevokeMs = Math.round(performance.now()-counterAt);
      return;
    }
    await userScripts(ctx,id,false,waitFor,out);
    const revoked = (await ctx.items()).find(x=>x.id===id);
    assert.equal(revoked.userScripts.isActive,false);
    await visit(ctx,'/check/revoked',null);
    if (signed) await require('./signed-install160.cjs').checkTampermonkey(ctx);
  },interruptScript ? {interrupt:'--interrupt-script-access'} : {});
  assert(results.runs[0].inDashboard, 'No matching script in dashboard');
  if (store) {
    await run(origin,async ctx=>{
      if (interruptScript) {
        assert(results.runs[1].interrupted && results.runs[1].signal==='SIGKILL');
        await ctx.webui();
        const item = (await ctx.items()).find(x=>x.id===id);
        assert.equal(item.state,'ENABLED');
        assert.equal(item.location,'FROM_STORE');
        results.scriptAccessAfterInterruption = item.userScripts.isActive;
        log({scriptAccessAfterInterruption:results.scriptAccessAfterInterruption});
      }
      await visit(ctx,'/check/revoked-restart',null);
      if (interruptScript) assert.equal(results.scriptAccessAfterInterruption,false);
      if (storageMode) {
        const worker = await workerFor(ctx,id);
        const after = await require('./extension-load160.cjs').scriptStorage(worker,'after');
        const before = results.runs[1].scriptStorage;
        results.scriptStorage = {mode:storageMode,before,after};
        log({scriptStorage:results.scriptStorage});
        assert.equal(after.control,before?2:null);
        if (before?.last===2) assert.equal(after.first,2,'Lost observed browser storage write');
      }
      if (process.argv.slice(6).includes('--check-script-return')) await returnScriptGrant(ctx,'3');
      await store.restarted(env(ctx),results.runs[0].installed);
    });
  }
  if (upgradeTM && process.argv.slice(6).includes('--check-script-return') &&
      !process.argv.slice(6).includes('--check-integrity')) {
    await run(origin,async ctx=>{
      await visit(ctx,'/check/revoked-restart',null);
      await returnScriptGrant(ctx,'5');
    });
  }
  if (process.argv.slice(6).includes('--check-integrity')) {
    const signedInstall = require('./signed-install160.cjs');
    const fixture = require('./extension-integrity160.cjs');
    const item = signedInstall.nativeUI.tm;
    assert.equal(id,item.id);
    assert.equal(results.runs.at(-1).shutdown,true);
    const info = results.integrity = fixture.damage(data,item,'background');
    log(info);
    for (const phase of ['detected','persisted']) {
      await run(origin,async ctx=>{
        await fixture.inspect(ctx,item,waitFor,info,phase);
        log(info[phase]);
        fixture.assertDisabled(info,phase,item);
        if (phase==='persisted') {
          await signedInstall.repair({ctx,mode,packages,data,out,waitFor,log},item);
        }
      });
    }
    const {folder,marked} = fixture.installed(data,item);
    assert(marked);
    assert.equal(fs.statSync(path.join(folder,'background.js')).size,info.bytes);
    await run(origin,async ctx=>{
      await signedInstall.checkTampermonkey(ctx);
      await visit(ctx,'/check/still-revoked',null);
      await returnScriptGrant(ctx,'5');
    });
  }
  // The worker may start from cache. Time its real startup on a locally
  // installed MV3 after the separate user-script grant has been revoked.
  if (upgradeTM && process.argv.slice(6).includes('--measure')) {
    for (let i=1;i<=5;i++) {
      const phase = 'boot-worker-'+i;
      const url = '/'+phase;
      await run(origin,async ({record,pid})=>{
        record.startup = phase;
        record.sample = await sampleStartup(pid);
      },{startup:url});
      assert.equal(results.http.filter(p=>p===url).length,1,'first MV3 document');
    }
    await run(origin,async ctx=>{
      await require('./signed-install160.cjs').checkTampermonkey(ctx);
      await visit(ctx,'/check/after-measure',null);
    });
  }
}
async function main() {
  results.mode = mode;
  if (['ubo','ubo-control','ubo-off','ubo-other-profile','ubo-demo',...toolbarModes].includes(mode)) {
    assert(!stock, 'The experimental run requires the CM smoke profile');
    return require('./ubo160.cjs')({run,waitFor,results,data,out,packages,log,mode,sampleStartup});
  }
  const server = http.createServer((req,res) => {
    (results.http ||= []).push(req.url.split("?")[0]);
    if (req.url === '/cm.user.js') {
      hits.push(req.url);
      res.writeHead(200,{'Content-Type':'application/javascript','Cache-Control':'no-store'});
      return res.end(userscript);
    }
    if (['/allowed','/blocked'].includes(req.url)) hits.push(req.url);
    res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});
    res.end('<!doctype html><title>Local extensions test</title><a href="/cm.user.js">script</a>');
  });
  await new Promise((resolve,reject) => {
    server.once('error',reject);
    server.listen(require('node:crypto').randomInt(18000,28000),'127.0.0.1',resolve);
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const peer = (manage || mode==='signed-manage') ? http.createServer(server.listeners('request')[0]) : null;
  try {
    if (peer) await new Promise((resolve,reject)=>{
      peer.once('error',reject);
      peer.listen(server.address().port,'127.0.0.2',resolve);
    });
    if (mode === 'support-control') {
      assert(!stock);
      const {mv3} = require('./extension-fixtures.cjs')(data);
      let id;
      await run(origin,async ctx=>{
        await ctx.webui();
        const item = await ctx.install(mv3);
        assert.equal(item?.state,'ENABLED');
        id = item.id;
        await check(ctx,'first',id);
      });
      await run(origin,ctx=>check(ctx,'off',null),{disabled:true});
      await run(origin,ctx=>check(ctx,'resumed',id));
    } else if (signedModes.includes(mode)) {
      const test = require('./signed-install160.cjs');
      const env = ctx=>({ctx,mode,packages,data,out,waitFor,log});
      const storeWrite = writeFaults.includes('--write-fault=store');
      if (storeChecks.includes(mode)) {
        await require('./webstore-update160.cjs')((step,options)=>run(origin,ctx=>step(env(ctx)),options),mode);
      }
      if (mode==='webstore-tm' && !storeWrite) await tampermonkey(origin);
      if (mode==='webstore-install' || storeWrite) {
        const store = require('./webstore-install160.cjs');
        let installed;
        await run(origin,async ctx=>{ installed=await store.install(env(ctx)); });
        await run(origin,ctx=>store.restarted(env(ctx),installed));
      }
      if (mode==='signed-reject') await run(origin,ctx=>test.negative(env(ctx)));
      if (mode==='signed-manage') {
        for (const phase of ['install','restore','remove','empty']) {
          await run(origin,ctx=>test.manage({...env(ctx),phase}));
        }
      }
      if (mode==='signed-pair') {
        await run(origin,ctx=>test.pair(env(ctx)));
        await run(origin,ctx=>test.pair({...env(ctx),restart:true}));
      }
      if (mode==='signed-mv3') {
        let updated;
        await run(origin,async ctx=>{updated=await test.mv3(env(ctx));});
        await run(origin,ctx=>test.restarted(env(ctx),updated));
      }
    } else if (mode === 'install-both') {
      const local = require('./local-install160.cjs');
      await run(origin,ctx=>local.combined({ctx,mode,packages,data,out,waitFor,log}));
      await run(origin,ctx=>local.pair(ctx,out));
    } else if (mode === 'install-reject') {
      await run(origin,ctx=>require('./local-install160.cjs').reject({ctx,mode,packages,data,out,waitFor,log}));
    } else if (mode === 'tm' || mode.startsWith('tm-install-')) await tampermonkey(origin);
    else if (mode === 'matrix') await matrix(origin);
    else throw Error('Unknown test');
  } finally {
    peer?.closeAllConnections();
    peer?.close();
    server.closeAllConnections();
    server.close();
  }
}
main().then(()=>{
  const overflow = results.runs.flatMap(r=>r.menuOverflow||[]);
  assert.deepEqual(overflow,[],'Native submenu extends outside work area');
}).catch(e => {
  results.error = e.message;
  log({failure:e.message});
  console.error(e);
  process.exitCode = 1;
});
