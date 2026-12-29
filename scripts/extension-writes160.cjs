'use strict';
// Windows only. Hold a read-only handle on the settings files of the runner's own
// fresh profile. The filter lists, package and preferences are never edited.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {setTimeout:delay} = require('node:timers/promises');
const {createInterface} = require('node:readline');
const {createHash} = require('node:crypto');
const {withWindow} = require('./ubo-toolbar160.cjs');

function settingsFile(data,secure=true) {
  assert.equal(path.dirname(data),fs.realpathSync.native(os.tmpdir()));
  assert(/^cm-ext160-[\w-]{6}$/.test(path.basename(data)));
  const file = path.join(data,'profile-smoke','Default',secure?'Secure Preferences':'Preferences');
  assert.equal(fs.realpathSync.native(file),file);
  const stat = fs.lstatSync(file);
  assert(stat.isFile() && stat.nlink===1);
  return file;
}
function saved(data,id) {
  const info = JSON.parse(fs.readFileSync(settingsFile(data),'utf8')).extensions?.settings?.[id];
  return info?.path ? {version:info.manifest.version,hosts:!!info.withholding_permissions,
    scripts:!!info.user_scripts_enabled,disabled:!!info.disable_reasons?.length} : null;
}
async function withReadLock(env,both,run) {
  const {data} = env;
  await env.waitFor(()=>['Secure Preferences','Preferences'].every(name=>
    fs.existsSync(path.join(data,'profile-smoke','Default',name))),
    'browser-created settings files',20000);
  const file = settingsFile(data);
  const regular = settingsFile(data,false);
  const args = ['-NoProfile','-NonInteractive','-Command',[
    "$ErrorActionPreference='Stop'",
    "$p=[IO.Path]::GetFullPath($env:CM_LOCK_PATH)",
    "$expected=Join-Path ([IO.Path]::GetTempPath()) $env:CM_LOCK_ROOT 'profile-smoke' 'Default' 'Secure Preferences'",
    "if ($env:CM_LOCK_ROOT -notmatch '^cm-ext160-[\\w-]{6}$' -or $expected -ne $p) {throw 'Unexpected profile'}",
    "$h=[IO.File]::Open($p,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)",
    "try {",
    ...(both?["$second=[IO.File]::Open((Join-Path (Split-Path $p) 'Preferences'),[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)"]:[]),
    "[Console]::WriteLine('locked'); [void][Console]::ReadLine()",
    "} finally { if ($second) { $second.Dispose() }; $h.Dispose() }",
  ].join('\n')];
  const helper = spawn('pwsh',args,{windowsHide:true,stdio:['pipe','pipe','inherit'],
    env:{...process.env,CM_LOCK_PATH:file,CM_LOCK_ROOT:path.basename(data)}});
  const ended = once(helper,'exit');
  const lines = createInterface({input:helper.stdout});
  const fingerprint = ()=>[file,...(both?[regular]:[])].map(name=>
    createHash('sha256').update(fs.readFileSync(name)).digest('hex')).join('-');
  try {
    const first = await lines[Symbol.asyncIterator]().next();
    assert.equal(first.value,'locked','Failed to lock disposable settings file');
    const start = fingerprint();
    return await run(()=>start===fingerprint() && helper.exitCode===null);
  } finally {
    lines.close();
    helper.stdin.end();
    const [code] = await ended;
    assert.equal(code,0,'Test file lock failed');
  }
}
async function deny(env,kind,item,run) {
  const {data,ctx,log} = env;
  return withReadLock(env,kind==='both' || kind==='menu-both',async unchanged=>{
    const state = ctx.record.writeFault = {kind,before:saved(data,item.id)};
    const started = performance.now();
    try {
      await run(state);
    } finally {
      state.elapsedMs = Math.round(performance.now()-started);
      state.disk = saved(data,item.id);
      state.backup = pending(data,item.id);
      state.unchanged = unchanged();
    }
    assert(state.unchanged,'Settings changed while locked');
    log(state);
    if (ctx.stopDuringWrite) ctx.stopDuringWrite();
    return state;
  });
}
async function live(ctx,id) {
  return ctx.api('getExtensionInfo("'+id+'").then(e=>({version:e.version,state:e.state,'+
    'hosts:e.permissions.runtimeHostPermissions?.hostAccess,scripts:e.userScriptsAccess?.isActive,'+
    'files:e.fileAccess.isActive,incognito:e.incognitoAccess.isActive}))');
}
function pending(data,id) {
  const map = JSON.parse(fs.readFileSync(settingsFile(data,false),'utf8')).cm_extension_denials;
  if (!map || !Object.hasOwn(map,id)) return 0;
  assert.deepEqual(Object.keys(map),[id]);
  assert(Number.isInteger(map[id]) && map[id]>0 && map[id]<=63);
  return map[id];
}
async function warning({ctx,out,waitFor},state) {
  await withWindow(ctx,out,async native=>{
    const read = view=>view.menus.map(m=>[m.title,...m.items.map(i=>i.name)].join(' '))
      .find(t=>/free disk space|свободное место/i.test(t));
    await waitFor(async()=>read(await native('menus')),'settings warning',7500);
    // UI Automation can see the buttons before the show animation finishes.
    await delay(550);
    const view = await native('menus','write-warning');
    const text = read(view);
    assert(text);
    assert.equal(view.children.length,1,'Expected one settings dialog');
    state.warning = /saved separately|сохранён отдельно/i.test(text)?'restricted':
      /permissions may return|могут вернуться/i.test(text)?'failed':'other';
    if (state.kind.startsWith('menu')) {
      const dialog = view.menus.find(m=>m.bounds.every((v,i)=>v===view.children[0][i]));
      assert(dialog);
      const labels = dialog.items.filter(i=>i.type==='ControlType.Button' && i.enabled).map(i=>i.name);
      assert(labels.some(name=>/^(Reload|Перезагрузить)$/.test(name)));
      assert(labels.some(name=>/^(Cancel|Отмена)$/.test(name)));
      if (state.kind==='menu-both') {
        await delay(1800);
        const settled = await native('menus','write-warning-settled');
        assert.equal(settled.children.length,1);
        assert.equal(read(settled),text);
      }
      const reload = state.kind==='menu-reload';
      const moved = state.kind==='menu-next';
      if (moved) {
        // The site may navigate while a modal is open. Even on the same
        // origin, the previous document cannot request another reload.
        await ctx.go(ctx.origin+'/probe?p=write-next');
        await waitFor(()=>ctx.page.evaluate('!!window.replies'),'replacement page',12000);
        await ctx.page.evaluate('window.cmWriteDocument=true');
        const current = await native('menus','write-after-navigation');
        assert(current.children.length<=1);
        state.closedOnNavigation = !current.children.length;
        if (!state.closedOnNavigation) assert(read(current));
      }
      if (!state.closedOnNavigation) {
        state.choice = (await native('confirm-install',undefined,reload||moved?'reload':'cancel')).choice;
      }
      await waitFor(async()=>(await native()).children.length===0,'single settings dialog closed');
      if (reload) {
        await waitFor(()=>ctx.page.evaluate('!window.cmWriteDocument && !!window.replies'),
          'reload after write failure',12000);
        const probe = await ctx.page.evaluate('[window.executed,window.replies]');
        assert.deepEqual(probe,[['allow','deny'],['allow','deny']]);
      }
      if (!reload) await delay(550);
      state.reloaded = !await ctx.page.evaluate('!!window.cmWriteDocument');
      assert.equal(state.reloaded,reload);
    }
  });
}
async function deniedChange(env,item,config) {
  const {ctx} = env;
  await ctx.webui();
  const kind = process.argv.find(s=>s.startsWith('--write-fault=')).split('=')[1];
  const site = (kind==='site'?'remove':'add')+'HostPermission('+JSON.stringify(item.id)+',"http://127.0.0.1/*")';
  const change = (kind==='site' || kind==='add-site') ? site :
    'updateExtensionConfiguration('+JSON.stringify({extensionId:item.id,...config})+')';
  return deny(env,kind,item,async state=>{
    state.initial = await live(ctx,item.id);
    const start = performance.now();
    try {
      state.reply = await ctx.api(change+'.then(()=> "accepted",e=>String(e.message))');
    } catch (error) {
      // Keep both handles open for diagnostics. Never retry the command
      // or turn a late reply into a successful test.
      state.failedAfterMs = Math.round(performance.now()-start);
      state.live = await live(ctx,item.id).catch(()=>null);
      await warning(env,state).catch(e=>{state.warningError=e.message;});
      throw error;
    }
    state.replyMs = Math.round(performance.now()-start);
    state.live = await live(ctx,item.id);
    if (state.reply!=='accepted') await warning(env,state);
  });
}
exports.toggle = async function toggle(env,item,kind) {
  const {ctx,waitFor} = env;
  const enable = kind==='api-enable';
  return deny(env,kind,item,async state=>{
    if (kind==='toggle') {
      const button = await waitFor(()=>ctx.page.evaluate(`(()=>{
        const manager=document.querySelector('extensions-manager')?.shadowRoot;
        const items=manager?.querySelector('extensions-item-list')?.shadowRoot;
        const card=items?.getElementById('${item.id}');
        const toggle=card?.shadowRoot?.getElementById('enableToggle');
        const rect=toggle?.getBoundingClientRect();
        if (!rect?.width || !rect.height || toggle.disabled || !toggle.checked) return;
        return {x:rect.x+rect.width/2,y:rect.y+rect.height/2};
      })()`),'enabled card toggle',12000);
      await ctx.page.call('Page.bringToFront');
      for (const type of ['mousePressed','mouseReleased']) {
        await ctx.page.call('Input.dispatchMouseEvent',{type,button:'left',...button,clickCount:1});
      }
      await waitFor(async()=>(await live(ctx,item.id)).state==='DISABLED','disabled by card');
    } else {
      const start = performance.now();
      state.reply = await ctx.page.evaluate('chrome.management.setEnabled('+
        JSON.stringify(item.id)+','+enable+').then(()=> "accepted",e=>String(e.message))');
      state.replyMs = Math.round(performance.now()-start);
    }
    state.live = await live(ctx,item.id);
    // Compare the state after the interruption as well as the UI. The
    // caller checks the exact warning after both subsequent launches.
    try { await warning(env,state); }
    catch (error) { state.warningError = error.message; }
  });
};
async function menuChange(env,item,kind) {
  const {ctx,out} = env;
  const {command} = require('./signed-install160.cjs').nativeUI;
  return deny(env,kind,item,async state=>{
    const checkReloadWarning = kind.startsWith('menu');
    if (checkReloadWarning) await ctx.page.evaluate('window.cmWriteDocument=true');
    await withWindow(ctx,out,native=>command({...env,checkReloadWarning},native,item,
      checkReloadWarning?'click':'disable','write-'+kind));
    await warning(env,state);
    await ctx.webui();
    state.live = await live(ctx,item.id);
  });
}
exports.menuChange = menuChange;
exports.pending = pending;
exports.deny = deny;
exports.withReadLock = withReadLock;
exports.live = live;
exports.saved = saved;
exports.deniedChange = deniedChange;
