// Ordinary Windows launches. Only the browser's native controls change state.
// All output (including the browser profile) lives under a new test directory.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash,randomUUID} = require('node:crypto');
const {spawn,execFile,execFileSync} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');
const {once} = require('node:events');
const http = require('node:http');
const {withWindow} = require('./ubo-toolbar160.cjs');
const {nativeUI:{open,dialog,command,ubo,tm}} = require('./signed-install160.cjs');
const [source,trials,packages] = process.argv.slice(2,5).map(s=>path.resolve(s));
const trialDir = ()=>path.join(trials,'regular-'+randomUUID().replaceAll('-',''));
const out = trialDir();
const migration = process.argv.slice(5).filter(a=>a.startsWith('--migrate-from='));
const migrate = migration.length===1;
const initialDir = migrate ? trialDir() : out;
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/^(CHROMINIMUM_|GOOGLE_API_KEY|GOOGLE_DEFAULT_CLIENT_)/i.test(key)));
const control = process.argv.includes('--control');
const shellTabs = process.argv.includes('--shell-tabs');
const shellWindows = process.argv.includes('--shell-windows');
const oldTabs = process.argv.includes('--old-tabs');
const builds = {
  '--alpha18':'../docs/research/release18.json',
  '--check-integrity':'./extension-integrity160.json',
  '--check-writes':'./extension-writes160.json',
  '--check-guards':'./extension-guards160.json',
  '--development':'./extension-ui160.json',
};
const revisions = process.argv.slice(5).filter(f=>Object.hasOwn(builds,f));
assert(revisions.length<=1,'Choose one extension build');
const integrated = process.argv.includes('--integrated');
const integrity = integrated && revisions[0]!=='--alpha18';
assert(migration.length<=1 && (!migrate || (integrity && integrated)),
  'Migration requires --integrated, verification of the extension build and one alpha.18 executable');
const measureSoak = process.argv.includes('--measure-soak');
const uboOnly = process.argv.includes('--measure-ubo');
assert(!uboOnly || (integrated && !migrate && !process.argv.includes('--soak') && !measureSoak),
  '--measure-ubo requires --integrated without migration or soak');
const expected = uboOnly ? [ubo] : [ubo,tm];
assert(!measureSoak || (integrated && process.argv.includes('--soak')),
  '--measure-soak requires --integrated --soak');
assert(!revisions.length || integrated,'Extension build verification requires --integrated');
assert([control,shellTabs,shellWindows,oldTabs,integrated].filter(Boolean).length<=1);
const load = process.argv.slice(5).filter(a=>a.startsWith('--load-minutes='));
const minutes = load.length?Number(load[0].slice('--load-minutes='.length)):0;
assert(!load.length || (load.length===1 && Number.isInteger(minutes) && minutes>=1 && minutes<=240 &&
  integrated && !migrate && !uboOnly && !measureSoak && !process.argv.includes('--soak')),
  'Use --integrated --load-minutes=1..240 without other measurements or migration');
let redirect;
const results = [];
const server = http.createServer((req,res)=>{
  if(req.url!=='/regular') return res.writeHead(404).end();
  if (redirect) return res.writeHead(302,{'Location':redirect,'Cache-Control':'no-store'}).end();
  res.writeHead(200,{'Content-Type':'text/html','Cache-Control':'no-store'});
  res.end('<title>CM regular</title><h1>Extension preferences</h1>');
});
async function waitFor(test,label,ms=15000) {
  const end = Date.now()+ms;
  do {
    const value = await test();
    if(value) return value;
    await delay(250);
  } while(Date.now()<end);
  throw Error('Timed out waiting for '+label);
}

function input(file,sha) {
  const p = path.join(packages,file);
  assert.equal(createHash('sha256').update(fs.readFileSync(p)).digest('hex'),sha);
  return p;
}

async function install(context,native,item,file) {
  const label = item===ubo?'ubo':'tm';
  let review = await open(context,native,{file,label});
  if(item===ubo) {
    assert.match(review.text,/Manifest V2/);
    assert.match(review.text,/uBlock Origin/);
    await review.click('risk');
    review = await dialog(context,native,'rights',true);
  }
  for(const word of [item.name,item.version,item.id,'MV'+item.mv,'<all_urls>','webRequestBlocking'])
    assert(review.text.includes(word),review.text);
  if(item===tm) assert.match(review.text,/userScripts/);
  await review.click('accept');
  await waitFor(()=>fs.existsSync(path.join(initialDir,'profile','Default','Extensions',item.id)),item.name);
  if(item===ubo) {
    await waitFor(async()=>/^uBlock Origin \(\d+\)$/.test((await native()).controls[0]?.name),
      'uBO initialized for the fixture',45000);
  }
  await delay(7500);
}

async function popup(native,item,phase,site='127.0.0.1') {
  const anchor = item===ubo?'click':'tm-pinned';
  const click = await native(anchor);
  const start = performance.now();
  const timing = {phase,anchor,foreground:click.foreground};
  (results.at(-1).popupTimings ||= []).push(timing);
  const visible = async()=>{
    const state = await native();
    if (state.children.length!==1) return false;
    timing.visibleMs = Math.round(performance.now()-start);
    timing.popupForeground = state.popupForeground;
    return true;
  };
  try {
    await waitFor(visible,'popup');
  } catch(error) {
    // Observe late creation without a second click. The original timeout
    // still fails the test, even if the window eventually appears.
    if (error.message==='Timed out waiting for popup') {
      timing.timedOut = true;
      await waitFor(visible,'late popup',15000).catch(()=>{});
      console.error(JSON.stringify(timing));
    }
    throw error;
  }
  await waitFor(async()=>{
    const info=await native('menus');
    const names=info.menus.flatMap(m=>m.items.map(i=>i.name));
    return item===ubo ? names.includes(site) :
      names.some(n=>/^(Enabled|Disabled|Включ[её]н[оа]?|Отключ[её]н[оа]?|Выключ[её]н[оа]?)$/i.test(n));
  },'popup contents '+phase);
  timing.readyMs = Math.round(performance.now()-start);
  console.log(JSON.stringify(timing));
  await delay(500);
  const state = await native('menus',phase);
  const panel = state.menus.find(m=>state.children.some(b=>b.every((n,i)=>n===m.bounds[i])));
  assert(panel,'Missing '+phase);
  return panel.items.map(i=>i.name);
}
async function dismiss(native) {
  // Pick one action from the current snapshot. Never send an additional
  // click after an unsuccessful Escape (or vice versa).
  const timing = results.at(-1).popupTimings.at(-1);
  const state = await native('dismiss-popup',undefined,timing.anchor);
  timing.dismissal = state.dismissal;
  assert.equal(timing.dismissal,!state.children.length ? 'closed' :
    state.popupForeground ? 'escape' : timing.anchor);
  await waitFor(async()=>(await native()).children.length===0,'popup closed');
}
async function checkUbo(native,record,installing) {
  const labels = await popup(native,ubo,record.phase+'-ubo');
  assert(labels.includes('127.0.0.1'),labels.join(' '));
  record.uboBefore = (await native()).controls[0].name;
  if(installing) {
    await native('power',undefined,'ubo');
    await delay(1500);
  }
  await dismiss(native);
  await delay(900);
  record.uboAfter = (await native()).controls[0].name;
  assert.equal(record.uboAfter,'uBlock Origin (off)');
  if(installing) assert.match(record.uboBefore,/^uBlock Origin \(\d+\)$/);
  else assert.equal(record.uboAfter,results[0].uboAfter);
}
async function checkTm(native,record,installing) {
  const labels = await popup(native,tm,record.phase+'-tm');
  if(installing) {
    await native('power',undefined,'tm');
    await delay(1300);
    await dismiss(native);
  }
  const disabled = installing?await popup(native,tm,'tm-changed'):labels;
  record.tmState = disabled.find(l=>/^(Disabled|Отключ[её]н[оа]?|Выключ[её]н[оа]?)$/i.test(l));
  assert(record.tmState,disabled.join(' '));
  await dismiss(native);
}

async function enabledTm(native,record,restore=false) {
  if (restore) {
    await popup(native,tm,record.phase+'-enable-tm');
    await native('power',undefined,'tm');
    await delay(1300);
    await dismiss(native);
  }
  const labels = await popup(native,tm,record.phase+'-enabled-tm');
  record.tmEnabled = labels.find(l=>/^(Enabled|Включ[её]н[оа]?)$/i.test(l));
  assert(record.tmEnabled,labels.join(' '));
  await dismiss(native);
}
function preferences(out) {
  const profile = path.join(out,'profile','Default');
  for(const name of ['profile-smoke','smoke.log','profile/DevToolsActivePort'])
    assert(!fs.existsSync(path.join(out,name)),name);
  const prefs = ['Preferences','Secure Preferences'].map(name=>{
    const file = path.join(profile,name);
    return fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')).extensions||{}:{};
  });
  const item = id=>Object.assign({},...prefs.map(p=>p.settings?.[id]));
  const pins = prefs.find(p=>p.pinned_extensions)?.pinned_extensions;
  assert.deepEqual(pins,expected.map(pkg=>pkg.id));
  if(uboOnly) assert.deepEqual(item(tm.id),{});
  else assert.equal(item(tm.id).user_scripts_enabled,true);
  assert(!prefs.some(p=>p.ui?.developer_mode));
  for(const pkg of expected) {
    const ext = item(pkg.id);
    assert.equal(ext.manifest.version,pkg.version);
    assert.equal(ext.manifest.manifest_version,pkg.mv);
    assert(!ext.disable_reasons?.length);
    if (integrity) {
      assert.equal(path.dirname(ext.path),pkg.id);
      const dir = path.join(profile,'Extensions',ext.path);
      assert.equal(fs.realpathSync.native(dir),dir);
      const metadataFile = path.join(dir,'_metadata','computed_hashes.json');
      if (migrate) {
        // Old installations have no trusted post-unpack hashes. Never
        // bootstrap a new baseline from the live installed files.
        assert.equal(ext.cm_local_hash_version,undefined);
        assert.equal(fs.existsSync(metadataFile),false);
        continue;
      }
      assert.equal(ext.cm_local_hash_version,pkg.version);
      const metadata = JSON.parse(fs.readFileSync(metadataFile,'utf8'));
      assert.equal(metadata.version,2);
      assert(metadata.file_hashes.some(f=>f.path===(pkg===ubo?'background.html':'background.js')));
    }
  }
  return {pins,userScripts:!uboOnly,versions:expected.map(pkg=>pkg.version),developerMode:false,
    ...(integrity ? {localHashes:!migrate} : {})};
}

async function observe(pid,start,record,target) {
  await delay(Math.max(0,target*1000-(performance.now()-start)));
  const {stdout} = await require('node:util').promisify(execFile)('python',
    ['-B',path.join(__dirname,'sample-ubo160.py'),'--regular',String(pid),String(target)],
    {windowsHide:true,timeout:12000,encoding:'utf8'});
  recordSample(record,target,JSON.parse(stdout));
}

function recordSample(record,target,sample) {
  (record.samples ||= []).push(sample);
  console.log(JSON.stringify(sample));
  assert(sample.processes>0 && sample.targetSeconds===target && Math.abs(sample.seconds-target)<1,
    'Invalid process sample at '+target+'s, measured '+sample.seconds+'s');
}

function loadSampler(pid,record) {
  const targets = [15,30,...Array.from({length:minutes},(_,i)=>(i+1)*60)];
  const reader = spawn('python',
    ['-B',path.join(__dirname,'sample-ubo160.py'),'--regular-load',String(pid)],
    {windowsHide:true,stdio:['ignore','pipe','inherit']});
  let error,done=false;
  reader.on('error',failure=>{error=failure;});
  const lines = require('node:readline').createInterface({input:reader.stdout});
  lines.on('line',line=>{
    try { recordSample(record,targets.shift(),JSON.parse(line)); }
    catch (failure) { error ||= failure; }
  });
  reader.once('close',code=>{
    if (code!==0 || targets.length) error ||= Error('Incomplete process samples, exit '+code);
    done = true;
  });
  return {
    ready() {
      if (error) throw error;
      return done;
    },
    stop() {
      lines.close();
      if (!done) reader.kill();
    },
  };
}

async function launch(phase,args,steps,outDir=out) {
  const exe = path.join(outDir,'chrominimum.exe');
  const record = {phase,arguments:args.length};
  if (migrate) record.migration = outDir===initialDir ? 'alpha.18' : 'recovery';
  results.push(record);
  const child = spawn(exe,args,{cwd:outDir,env,stdio:'ignore'});
  const exit = once(child,'exit');
  const start = performance.now();
  let sampler;
  try {
    if (phase==='load') sampler=loadSampler(child.pid,record);
    if(uboOnly && !args.length) await observe(child.pid,start,record,4);
    await delay(Math.max(0,8000-(performance.now()-start)));
    assert.equal(child.exitCode,null,'Early exit');
    const ctx = {regular:true,exe,pid:child.pid,record};
    await withWindow(ctx,outDir,async native=>{
      const state = await native('probe',phase);
      record.menuCount = state.extensions.length;
      if(control) {
        assert.equal(record.menuCount,0);
        assert.equal(state.controls.length,0);
        return;
      }
      assert.equal(state.extensions.length,1,'Expected a native menu');
      record.locale = state.extensions[0].name==='Расширения'?'ru':'en';
      await steps({ctx,waitFor},native,record,start,sampler);
    });
    await delay(1700);
  } catch(error) {
    record.failedStep = error.message;
    console.error(error);
    throw error;
  } finally {
    sampler?.stop();
    record.seconds = Math.round((performance.now()-start)/100)/10;
    if(child.exitCode===null) {
      await require('node:util').promisify(execFile)('pwsh',['-NoProfile','-NonInteractive','-Command',`
        $ErrorActionPreference='Stop'
        $proc=Get-CimInstance Win32_Process -Filter "ProcessId=$env:CM_CHILD"
        if ($proc.ParentProcessId -ne $env:CM_RUNNER -or $proc.ExecutablePath -ne $env:CM_EXE) {
          throw 'Wrong test child'
        }
        $p=Get-Process -Id $proc.ProcessId
        for ($i=0; $i -lt 6 -and !$p.HasExited; $i++) {
          $p.Refresh()
          if ($p.MainWindowHandle -ne 0) { [void]$p.CloseMainWindow() }
          [void]$p.WaitForExit(1800)
        }
      `],{env:{...env,CM_CHILD:String(child.pid),CM_RUNNER:String(process.pid),CM_EXE:exe},
        windowsHide:true,timeout:16000});
    }
    try {
      await waitFor(()=>child.exitCode!==null,'regular browser exit',4000);
    } catch(error) {
      // Only our own disposable child. A forced shutdown always fails the run.
      record.forcedExit = true;
      child.kill();
      throw error;
    }
    [record.exit] = await exit;
    assert.equal(record.exit,0);
  }
  assert(fs.existsSync(path.join(outDir,'profile','Default','Preferences')));
  if(!control) record.preferences = preferences(outDir);
  console.log(phase,record.seconds,record.menuCount);
}

// Detect the old Chromium frame as well as a welcome page that was simply
// suppressed. The extension itself opens this tab after the signed install.
async function welcome(native,record) {
  const inspect = frame=>native('extension-tabs',frame);
  const hasWelcome = s=>s.tabs.some(t=>/Tampermonkey/i.test(t.name));
  const separate = s=>s.otherWindows.some(t=>/Tampermonkey|Chromium/i.test(t));
  const read = async()=>{
    const s=await inspect();
    return (separate(s) || hasWelcome(s)) && s;
  };
  await waitFor(read,'Tampermonkey welcome tab or external frame',45000);
  const first=await inspect('welcome');
  record.welcome = {tabs:first.tabs.map(t=>t.name),otherWindows:first.otherWindows};
  if(oldTabs) {
    assert(separate(first) && !hasWelcome(first),'Expected the D085 separate frame');
    return;
  }
  assert.deepEqual(first.otherWindows,[],'Unexpected top-level browser window');
  assert(hasWelcome(first),'Missing welcome tab');
  const active = s=>/^(?:https:\/\/)?(?:www\.)?tampermonkey\.net\//i.test(s.location);
  await waitFor(async()=>active(await inspect()),'TM in CM address field');
  assert.equal((await inspect()).addressFocused,false,'Address stole focus');
  const select = async(page,check)=>{
    await native('select-test-tab',undefined,page);
    await waitFor(async()=>check(await inspect()),page+' selected in CM');
    const state=await inspect('selected-'+page);
    assert.deepEqual(state.otherWindows,[]);
    assert(check(state));
    assert.equal(state.tabs.filter(t=>/CM regular|Tampermonkey/i.test(t.name)).length,2);
  };
  await select('fixture',s=>s.location.includes('127.0.0.1:') && s.controls[0]?.name==='uBlock Origin (off)');
  await select('welcome',active);
  record.welcome.switched = true;
}

async function main() {
  const u = input('uBlock0_1.78.2.chromium.crx','c72ff916ad89b734a95c9b958306a2433c70456dacc0665036939904e7815590');
  const t = uboOnly ? null : input('tampermonkey.chrome.crx','b5167937817e636adeba462ed9bf9b32ff01c2888f78a9afc6aa4f8e655fe872');
  // Test the portable default (profile next to the exe) without inheriting
  // lab variables or duplicating files from a previously used installation.
  assert.equal(path.basename(source),'chrominimum.exe');
  const runtime = path.dirname(source);
  const pins = require(revisions.length?builds[revisions[0]]:
    integrated?'./integrated160.json':control?'./redesign-install160.json':
    shellWindows?'./extension-windows160.json':
    shellTabs?'./extension-tabs160.json':'./regular-install160.json');
  function stage(runtime,out,pins) {
    const verify = dir=>execFileSync('pwsh',['-NoProfile','-File',path.join(__dirname,'run-ubo-toolbar160.ps1'),
      '-Runtime',dir,'-Trials',trials,'-Packages',packages,'-VerifyOnly',
      '-EngineSha256',pins.engine,'-ShellSha256',pins.shell,'-ResourcesSha256',pins.resources],
      {windowsHide:true,stdio:'inherit'});
    verify(runtime);
    fs.mkdirSync(out);
    console.log(out);
    const files = require('../patches/chromium/cef160/recipe.json').local_candidate_pins.files;
    for(const file of Object.keys(files)) {
      const dest = path.join(out,file);
      fs.mkdirSync(path.dirname(dest),{recursive:true});
      fs.copyFileSync(path.join(runtime,file),dest,fs.constants.COPYFILE_EXCL);
    }
    verify(out);
    execFileSync('icacls.exe',[out,'/grant','*S-1-15-2-1:(RX)','*S-1-15-2-2:(RX)','/T','/Q'],
      {windowsHide:true});
  }
  stage(runtime,out,pins);
  if (migrate) {
    const original = path.resolve(migration[0].slice('--migrate-from='.length));
    assert.equal(path.basename(original),'chrominimum.exe');
    assert.notEqual(original,source);
    stage(path.dirname(original),initialDir,require(builds['--alpha18']));
  }
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const url = ['--url=http://127.0.0.1:'+server.address().port+'/regular'];
  if(control) return launch('control',[],null);
  await launch('install',url,async(context,native,record)=>{
    await install(context,native,ubo,u);
    await checkUbo(native,record,true);
    if(uboOnly) return;
    await install(context,native,tm,t);
    if(shellTabs || shellWindows || oldTabs || integrated) await welcome(native,record);
    const pinned = async()=>{
      const s = await native();
      const count = s.toolbar.filter(b=>b.bounds[0]>=s.address[0]+s.address[2] &&
        b.bounds[0]<s.extensions[0].bounds[0]).length;
      assert.equal(s.controls.length,1);
      return count===2;
    };
    if(await pinned()) {
      await command(context,native,tm,'pin','unpin-tm');
      await waitFor(async()=>!await pinned(),'TM unpinned');
    }
    await command(context,native,tm,'pin','pin-tm');
    await waitFor(pinned,'TM pinned');
    await command(context,native,tm,'scripts','grant-scripts','allow');
    await checkTm(native,record,true);
  },initialDir);
  if (migrate) {
    // Both roots are created by this invocation, after verifying their own
    // runtime. Only copy the freshly closed disposable profile.
    const from = path.join(initialDir,'profile');
    const to = path.join(out,'profile');
    assert(!fs.existsSync(to));
    fs.cpSync(from,to,{recursive:true,force:false,errorOnExist:true,filter:entry=>{
      assert.equal(fs.realpathSync.native(entry),entry);
      assert(!fs.lstatSync(entry).isSymbolicLink());
      return true;
    }});
    assert.deepEqual(preferences(out),results[0].preferences);
  }
  await launch('restart',url,async(context,native,record)=>{
    await checkUbo(native,record,false);
    if(!uboOnly) await checkTm(native,record,false);
    if(minutes) await enabledTm(native,record,true);
  });
  if (minutes) {
    const workload = await require('./extension-load160.cjs').prepare(out,minutes);
    redirect = workload.url;
    try {
      await launch('load',url,async(context,native,record,start,sampler)=>{
        await workload.verify(start,record,sampler);
        const site = '127.0.0.2';
        const labels = await popup(native,ubo,'loaded-ubo',site);
        assert(labels.includes(site));
        await dismiss(native);
        assert.match((await native()).controls[0].name,/^uBlock Origin \(\d+\)$/);
        await enabledTm(native,record);
      });
    } finally {
      redirect = undefined;
      workload.close();
    }
    return launch('after-load',url,async(context,native,record)=>{
      await checkUbo(native,record,false);
      await enabledTm(native,record);
    });
  }
  const plain = async(context,native,record,start)=>{
    if(measureSoak || uboOnly) {
      const targets = uboOnly ? [15,30,60] : [15,120,300,600];
      for (const target of targets) await observe(context.ctx.pid,start,record,target);
    }
    if(process.argv.includes('--soak')) await delay(615000-(performance.now()-start));
    await native('extensions');
    await delay(450);
    const state = await native('menus','plain-menu');
    for(const pkg of expected)
      assert(state.menus.some(m=>m.items.some(i=>i.enabled && i.name===pkg.name)));
    await native('key',undefined,27);
  };
  if (uboOnly) {
    for (let n=1;n<=3;n++) await launch('plain-'+n,[],plain);
  } else await launch('plain',[],plain);
}
main().catch(error=>{
  process.exitCode=1;
  console.error(error);
}).finally(()=>{
  server.close();
  if(results.length) fs.writeFileSync(path.join(out,'results.json'),JSON.stringify(results,null,2));
});
