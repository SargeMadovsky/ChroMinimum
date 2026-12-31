// Real CRX installation, updates, cancellation and errors. CDP observes state.
// No developerPrivate install, preference edits or direct profile writes.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {execFileSync} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');
const checkPosition = process.argv.slice(6).includes('--check-position');
const checkExtensionsPanel = process.argv.slice(6).includes('--check-extensions-panel');
const checkExtensionsLink = checkExtensionsPanel || process.argv.slice(6).includes('--check-extensions-link');
const {withWindow,inside} = require('./ubo-toolbar160.cjs');
const {fixture} = require('./local-install160.cjs');

const ubo = {name:'uBlock Origin',id:'fkgkibajhfbepljeaefdnfnegdcjomkh',version:'1.78.2',mv:2};
const tm = {name:'Tampermonkey',id:'dhdgffkkebhmkfjojejmpbldmpobfkfo',version:'5.5.1',mv:3};
const old = {...ubo,version:'1.78.0'};
const tmOld = {...tm,version:'5.4.1'};
const copies = (data,name)=>path.join(data,'inputs-'+name);
const archive = (data,name)=>path.join(copies(data,name),
  name==='ubo'?'uBlock0_1.78.2.chromium.crx':'tampermonkey.chrome.crx');
function original(env) {
  const file = path.join(env.packages,'uBlock0_1.78.0.chromium.crx');
  const bytes = fs.readFileSync(file);
  assert.equal(createHash('sha256').update(bytes).digest('hex'),
    '5f2c1669a1307f2f9dbac6ff1473dab1f014ddf44cb0a460084a3dd006878d14');
  const local = path.join(copies(env.data,'ubo'),path.basename(file));
  if (!fs.existsSync(local)) fs.writeFileSync(local,bytes,{flag:'wx'});
  assert(fs.readFileSync(local).equals(bytes));
  return local;
}
async function inspect(ctx,expected) {
  const developer = await ctx.api('getProfileConfiguration().then(p=>p.inDeveloperMode)');
  assert.equal(developer,false,'Developer mode enabled');
  const list = await ctx.items();
  assert.equal(list.length,expected.length);
  for (const item of expected) {
    const installed = list.find(x=>x.id===item.id);
    assert(installed,JSON.stringify(list));
    for (const field of ['name','version']) assert.equal(installed[field],item[field]);
    assert.equal(installed.state,item.corrupt?'DISABLED':'ENABLED');
    if (item.corrupt) {
      const disabled = await ctx.api('getExtensionInfo("'+item.id+'").then(x=>x.disableReasons)');
      assert.equal(disabled.corruptInstall,true);
    }
    assert.notEqual(installed.location,'UNPACKED');
    const access = await ctx.api('getExtensionInfo("'+item.id+'").then(x=>({file:x.fileAccess.isActive,private:x.incognitoAccess.isActive}))');
    assert.deepEqual(access,{file:false,private:false});
    if (item.mv===3 && item.id===tm.id) assert.equal(installed.userScripts.isActive,item.scripts ?? false);
  }
  if (!expected.length) {
    assert(!(await ctx.list()).some(t=>t.url?.startsWith('chrome-extension://') &&
      ['service_worker','background_page'].includes(t.type)));
  }
  (ctx.record.snapshots ||= []).push({developer,list:list.map(({id,name,version,state,location})=>
    ({id,name,version,state,location}))});
  return list;
}

const CRX = /^(Install from CRX|Установить из CRX)/;
const FOLDER = /^(Choose folder|Выбрать папку)/;
const UPDATE = /^(Update from CRX|Обновить из CRX)/;
const REPAIR = /^(Repair from CRX|Восстановить из CRX)/;
const RISK = ['Я принимаю риск','I accept the risk'];
const commands = m=>m.items.filter(i=>i.enabled && i.type==='ControlType.MenuItem');
async function open(env,native,options,retries=2) {
  const {file,folder,update,label} = options;
  const {ctx,waitFor} = env;
  const key = async code=>{await native('key',undefined,code); await delay(120);};
  if (process.argv.slice(6).includes('--center-browser')) {
    await native('place',undefined,'center');
    await delay(300);
  }
  let menu;
  for(let attempt=0;attempt<3;attempt++) {
    if (!ctx.regular) await ctx.page.call('Page.bringToFront');
    await delay(550);
    await native('extensions');
    await delay(250);
    let top = await native('menus',label+'-menu');
    // A cold start can paint the toolbar before its menu HWND is visible.
    for(let poll=0;!top.menus.length && poll<5;poll++) {
      await delay(200);
      top=await native('menus',label+'-menu');
    }
    menu = top.menus.find(m=>commands(m).some(i=>CRX.test(i.name)));
    if (ctx.regular && !menu && top.menus.some(m=>m.items.some(i=>CRX.test(i.name) && !i.enabled))) {
      // The toolbar can be visible while the extension model is initializing.
      // Dismiss the disabled menu and let the next attempt rebuild its items.
      await key(27);
      await delay(2200);
      continue;
    }
    if (menu && checkPosition) {
      inside(top.work,menu.bounds,label+' menu');
      const button = top.extensions[0].bounds;
      inside(top.work,button,label+' extensions button');
      if (ctx.record.deviceScale) for (const size of button.slice(2))
        assert(Math.abs(size-32*ctx.record.deviceScale)<=1,'Unexpected native button size');
    }
    if(menu || (top.foreground && top.menus.length)) break;
  }
  assert(menu,'Expected CM extensions menu');
  const index = commands(menu).findIndex(i=>update ? i.name===update.name :
    (folder?FOLDER:CRX).test(i.name));
  assert(index>=0,JSON.stringify(commands(menu)));
  if (update) {
    // Reset selection even if a pointer happened to hover over a command.
    await key(36);
    for(let n=0;n<index;n++) await key(40);
    await key(39);
    await delay(300);
    // The accessibility tree can publish the root before the requested
    // submenu. Retry only before activation and never dismiss a dialog.
    const rootOnly = menus=>menus.length===1 &&
      commands(menus[0]).some(i=>CRX.test(i.name)) &&
      commands(menus[0]).some(i=>i.name===update.name);
    for (let n=0;n<10;n++) {
      if (!rootOnly((await native('menus')).menus)) break;
      await delay(120);
    }
    const state = await native('menus',label+'-sub');
    const sub = state.menus.find(m=>
      commands(m).some(i=>(options.repair?REPAIR:UPDATE).test(i.name)));
    if (!sub && retries && rootOnly(state.menus)) {
      await key(27);
      await waitFor(async()=>!(await native('menus')).menus.length,'stale update menu dismissed');
      (ctx.record.dismissedMenus ||= []).push(label);
      return open(env,native,options,retries-1);
    }
    // An extension may open its changelog and dismiss the entire menu.
    if (!sub && retries && !state.foreground && !state.menus.some(m=>commands(m).length) &&
        (!state.menus.length || state.menus.some(m=>m.title.includes(update.name)))) {
      (ctx.record.dismissedMenus ||= []).push(label);
      return open(env,native,options,retries-1);
    }
    assert(sub,'Expected update command for '+update.name);
    assert(!sub.items.some(i=>labels.storeCheck.includes(i.name)),
      'Local CRX must not offer a store update');
    if (checkPosition) {
      // Keep a strict check of the entire native window. If only its outer
      // border crosses a monitor, collect all frames before failing the run.
      const controls = sub.items.filter(i=>i.bounds && i.type!=='ControlType.Menu');
      assert(controls.length>0,'Missing menu item geometry');
      for (const c of controls) inside(state.work,c.bounds,label+' '+c.name);
      try { inside(state.work,sub.bounds,label+' submenu'); }
      catch (error) {
        if (error.code!=='ERR_ASSERTION') throw error;
        (ctx.record.menuOverflow ||= []).push({label,work:state.work,bounds:sub.bounds,
          items:controls.map(i=>i.bounds)});
      }
    }
    // A pointer crossing the submenu can reset keyboard selection to Open.
    // Invoke the specific accessible item belonging to this extension.
    if (options.repair) {
      assert(!commands(sub).some(i=>/^(Enable|Включить)$/.test(i.name)));
      const status = options.legacy ? /No file hashes|Нет контрольных сумм/ : /Damaged files|Файлы повреждены/;
      assert(sub.items.some(i=>status.test(i.name)));
    }
    await native(options.repair?'repair-item':'update-item',undefined,update.name);
  } else {
    // A background menu may ignore an Enter posted to the main window.
    // Never repeat the invocation or file selection after activation.
    const selection = await native('picker-item',undefined,commands(menu)[index].name);
    if (selection.menuClosed) {
      assert(retries,'Extensions menu closed before selecting the input');
      (ctx.record.dismissedMenus ||= []).push(label);
      return open(env,native,options,retries-1);
    }
    await delay(120);
  }
  const pick = input=>execFileSync('python',['-B',path.join(__dirname,'extension-folder.py'),
    String(ctx.pid),input],{timeout:18000,windowsHide:true});
  if (folder) {
    pick(folder);
    await delay(1000);
  }
  pick(file);
  return dialog(env,native,label);
}

async function dialog({ctx,waitFor},native,label,skipRisk=false,timeout=25000) {
  const read = result=>result.menus.find(m=>
    result.children.some(rect=>rect.every((v,i)=>v===m.bounds[i])) &&
    m.items.some(i=>i.type==='ControlType.Button' && i.enabled &&
      ['OK','ОК','Отмена','Cancel','Install','Установить','Update','Обновить','Repair','Восстановить',...RISK].includes(i.name)) &&
    (!skipRisk || !m.items.some(i=>RISK.includes(i.name))));
  await waitFor(async()=>read(await native('menus')),'native dialog '+label,timeout);
  await delay(550);
  const state = await native('menus',label);
  const view = read(state);
  assert(view,'Dialog disappeared');
  const lines = [...new Set([view.title,...view.items.map(x=>x.name)].filter(Boolean))];
  const buttons = view.items.filter(i=>i.type==='ControlType.Button' && i.enabled).map(i=>i.name);
  const info = {label,lines,buttons};
  (ctx.record.reviews ||= []).push(info);
  if (checkPosition) {
    const verify = ({main,work,dpi,windowsDpi,children},dialog,frame)=>{
      assert(dialog,'Missing dialog '+frame);
      const {bounds} = dialog;
      const controls = dialog.items.filter(i=>i.type==='ControlType.Button' && i.enabled);
      (ctx.record.placements ||= []).push({frame,main,work,dpi,windowsDpi,bounds,controls:controls.map(i=>i.bounds)});
      assert(children.some(rect=>rect.every((v,i)=>v===bounds[i])),'Unexpected owner '+frame);
      inside(work,bounds,frame);
      if (ctx.record.deviceScale && label==='one') {
        assert(Math.abs(bounds[2]-462*ctx.record.deviceScale)<=2,'Unexpected MV2 dialog width');
        assert(Math.abs(bounds[3]-312*ctx.record.deviceScale)<=2,'Unexpected MV2 dialog height');
      }
      for (const b of controls) inside(bounds,b.bounds,frame+' '+b.name);
      assert(bounds[1] < main[1]+main[3] && bounds[1]+bounds[3] > main[1],
        frame+' dialog outside owner vertically');
      const ideal = main[0]+(main[2]-bounds[2])/2;
      const x = Math.max(work[0],Math.min(work[0]+work[2]-bounds[2],ideal));
      assert(Math.abs(bounds[0]-x)<=Math.ceil(2*dpi/96),frame+' expected X '+x+', got '+bounds[0]);
    };
    verify(state,view,label);
    if (label==='one') {
      for (const layout of ['bottom-right','bottom','left','right','restore']) {
        await native('place',undefined,layout);
        await delay(550);
        const frame = label+'-'+layout;
        const moved = await native('menus',frame);
        if (layout==='restore') assert.deepEqual(moved.main,state.main);
        else assert.notDeepEqual(moved.main,state.main);
        verify(moved,read(moved),frame);
        const [x,y,w,h] = moved.work;
        const [dx,dy,dw,dh] = read(moved).bounds;
        const tolerance = Math.ceil(2*moved.dpi/96);
        if (layout==='bottom') assert(Math.abs(dy+dh-y-h)<=tolerance,'Expected bottom clamp');
        if (layout==='left') assert(Math.abs(dx-x)<=tolerance,'Expected left clamp');
        if (layout==='right') assert(Math.abs(dx+dw-x-w)<=tolerance,'Expected right clamp');
      }
    }
  }
  return {text:lines.join('\n'),buttons,async click(action,settleMs=750){
    info.choice = (await native('confirm-install',undefined,action)).choice;
    if (settleMs) await delay(settleMs);
  }};
}

async function selectManager(ctx,native,waitFor) {
  // A welcome or changelog tab may now own the shell. CDP alone can bring
  // the manager's WebContents to front without activating its CM tab.
  await native('select-manager-tab');
  await waitFor(async()=>/^chrome:\/\/extensions\/?$/.test((await native('manager-location')).location)
    && await ctx.page.evaluate('document.visibilityState==="visible"'),'active CM manager tab');
}

async function reject(env,native,options,reason,before) {
  const review = await open(env,native,options);
  assert.match(review.text,reason);
  assert(!review.buttons.some(b=>RISK.includes(b)||['Install','Установить','Update','Обновить','Repair','Восстановить'].includes(b)));
  await review.click('dismiss');
  await inspect(env.ctx,before);
}

async function submit(env,native,options,item,before,choice) {
  const {ctx,waitFor} = env;
  let review = await open(env,native,options);
  const title = item.name+'  '+item.version;
  if (item.mv===2) {
    assert(review.text.includes(title),review.text);
    assert.match(review.text,/Manifest V2/);
    assert.match(review.text,/перехватывать запросы|intercept requests/);
    assert(review.buttons.some(b=>RISK.includes(b)));
    await inspect(ctx,before);
    if (choice==='cancel-risk') {
      await review.click('cancel');
      return inspect(ctx,before);
    }
    await review.click('risk');
    review = await dialog(env,native,options.label+'-rights',true);
  } else assert(!review.buttons.some(b=>RISK.includes(b)));
  const text = review.text;
  for(const word of [item.name,item.id,item.version,'MV'+item.mv,'CRX']) assert(text.includes(word),text);
  assert(!/developer mode|режим разработчика/i.test(text),text);
  if (options.update) assert(text.includes(options.update.version+' → '+item.version),text);
  if (options.folder) assert.match(text,/Folder matches|Папка совпадает/);
  if (options.repair) {
    assert.match(text,options.legacy ? /save file hashes|сохранит контрольные суммы/ :
      /replace the damaged files|Повреждённые файлы будут заменены/);
    assert(review.buttons.some(b=>['Repair','Восстановить'].includes(b)));
  }
  if (item.id===tm.id || item.id===ubo.id) {
    assert.match(text,/<all_urls>/);
    assert.match(text,/webRequestBlocking/);
    if (item.id===tm.id) {
      assert.match(text,/userScripts/);
      assert.match(text,/(?:Optional|Отдельно).*downloads/);
    }
  } else if (options.update) {
    assert.match(text,/bookmarks/);
    assert.match(text,/https:\/\/example\.org/);
  }
  await inspect(ctx,before);
  if (choice==='cancel') {
    await review.click('cancel');
    return inspect(ctx,before);
  }
  if (options.folder) fs.writeFileSync(path.join(options.folder,'manifest.json'),'{}');
  if (options.writeFault) {
    assert((item===ubo && options.update===old) || (item===old && !options.update));
    await review.click(options.update?'update':'accept',0);
    const status = await waitFor(async()=>{
      const ui = await native('menus');
      if (ui.menus.some(m=>m.items.some(i=>i.enabled && ['ОК','OK'].includes(i.name)))) return 'error';
      if ((await ctx.items()).find(x=>x.id===item.id && x.version===item.version)) return 'published';
    },'explicit write failure or registry update',25000);
    options.writeFault.status = status;
    if (status==='error') {
      const warning = await dialog(env,native,'update-write-error');
      options.writeFault.warned = /save|сохран|запис/i.test(warning.text);
      await warning.click('dismiss');
    }
    return;
  }
  if (options.interrupt) {
    return interruptUpgrade(env,review,options.interrupt);
  }
  const command = options.repair?'repair':options.update?'update':'accept';
  const previous = options.legacy ? new Set((await ctx.list()).map(x=>x.id)) : null;
  const registered = ()=>waitFor(async()=>{
    // The old legacy copy was also enabled with the same version. Wait for
    // its replacement's own target instead of matching that original entry.
    if (previous && !(await ctx.list()).some(x=>x.type==='background_page' &&
        x.url==='chrome-extension://'+item.id+'/background.html' && !previous.has(x.id))) return;
    return (await ctx.items()).find(x=>x.id===item.id && x.version===item.version && x.state==='ENABLED');
  },'registered '+title,25000);
  if (process.argv.includes('--measure-commit') && item.id===ubo.id) {
    await observeCommit(env,item,command,review,registered);
  } else {
    await review.click(command);
    await registered();
  }
  const list = await inspect(ctx,[...before.filter(x=>x.id!==item.id),item]);
  return list.find(x=>x.id===item.id);
}

exports.install = async function install(env,pkg) {
  const {ctx,out,mode,data} = env;
  const upgradeTM = mode==='tm-install-update';
  const crx = mode.endsWith('-crx') || upgradeTM;
  const input = fixture(env,pkg,crx);
  const item = pkg==='ubo' ? (crx?old:ubo) : upgradeTM?tmOld:tm;
  const opts = {file:item===old?original(env):archive(data,pkg),folder:crx?null:input};
  if (upgradeTM) opts.file = previousTampermonkey(env);
  await inspect(ctx,[]);
  await withWindow(ctx,out,async native=>{
    if (item.mv===2) await submit(env,native,{...opts,label:'risk-stop'},item,[],'cancel-risk');
    await submit(env,native,{...opts,label:'decline'},item,[],'cancel');
    if (item===old && process.argv.includes('--write-fault=install')) {
      const fault = require('./extension-writes160.cjs');
      const check = await fault.deny(env,'install',old,state=>submit(env,native,
        {...opts,label:'failed-install',writeFault:state},old,[],'accept'));
      assert.equal(check.before,null);
      assert.equal(check.status,'error');
      assert(check.warned);
      await inspect(ctx,[]);
    }
    ctx.record.installed = await submit(env,native,{...opts,label:'install'},item,[],'accept');
    if (item===tm && crx) {
      await reject(env,native,{file:opts.file,update:tm,label:'same'},
        /newer version|новую версию/,[tm]);
      const wrong = fixture(env,'ubo',true);
      await reject(env,native,{file:wrong,update:tm,label:'wrong'},
        /ID or signing key|ID или ключ/,[tm]);
    }
    await native('probe','installed');
  });
  return ctx.record.installed;
};

// Compare two independently observed events. The clock begins before the
// native consent click. Seeing a complete settings file does not prove that
// a storage device has flushed its cache in a sudden power loss.
async function observeCommit({ctx,data,waitFor,log},item,command,review,registered) {
  const root = path.join(data,'profile-smoke','Default');
  const pref = 'Secure Preferences';
  const sample = {command,version:item.version};
  (ctx.record.writes ||= []).push(sample);
  const start = performance.now();
  const elapsed = ()=>Math.round(performance.now()-start);
  let error;
  const watch = fs.watch(root,(_,name)=>{
    if (name!==pref || sample.savedMs!==undefined) return;
    try {
      const prefs = JSON.parse(fs.readFileSync(path.join(root,pref),'utf8'));
      const entry = prefs.extensions?.settings?.[item.id];
      if (entry?.manifest?.version===item.version &&
          (entry.disable_reasons===undefined ||
           Array.isArray(entry.disable_reasons) && entry.disable_reasons.length===0) &&
          path.basename(entry.path).startsWith(item.version+'_')) {
        sample.savedMs = elapsed();
        sample.marked = entry.cm_local_hash_version===item.version;
      }
    } catch (e) {
      if (e.code!=='ENOENT') error = e;
    }
  });
  watch.on('error',e=>{ error=e; });
  try {
    await review.click(command,0);
    await registered();
    sample.registeredMs = elapsed();
    await waitFor(()=>error || sample.savedMs!==undefined,'settings on disk',30000);
    if (error) throw error;
  } finally {
    watch.close();
    log(sample);
  }
}

// An event in the already installed extension's own directory fires as
// Chromium publishes the new version. This is not a timer from program start.
async function interruptUpgrade({ctx,data,waitFor},review,boundary) {
  const dir = path.join(data,'profile-smoke','Default','Extensions',ubo.id);
  assert.equal(fs.realpathSync.native(dir),dir);
  assert.deepEqual(fs.readdirSync(dir),['1.78.0_0']);
  const event = ctx.record.updateInterruption = {boundary};
  const start = performance.now();
  const stop = () => {
    event.elapsedMs = Math.round(performance.now()-start);
    ctx.interruptUpdate();
  };
  if (boundary==='registered') {
    // Observe the same active version exposed to the user's extensions page.
    await review.click('update',0);
    await waitFor(async()=>(await ctx.items()).find(x=>x.id===ubo.id && x.version===ubo.version &&
      x.state==='ENABLED'),'active updated extension',25000);
    stop();
    return;
  }
  assert.equal(boundary,'files');
  let failure;
  const watcher = fs.watch(dir,(kind,filename)=>{
    if (kind!=='rename' || !/^1\.78\.2_\d+$/.test(filename) || event.folder) return;
    event.folder = filename;
    try { stop(); } catch (error) { failure = error; }
  });
  watcher.on('error',error=>{ failure = error; });
  try {
    await review.click('update',0);
    await waitFor(()=>failure || ctx.record.interrupted,'new version directory',25000);
    if (failure) throw failure;
    assert(fs.statSync(path.join(dir,event.folder)).isDirectory());
  } finally {
    watcher.close();
  }
}

exports.interruptUpgrade = async function(env,boundary) {
  const {ctx,out,data} = env;
  await ctx.webui();
  await inspect(ctx,[old]);
  await withWindow(ctx,out,native=>submit(env,native,
    {file:archive(data,'ubo'),label:'interrupt-update',update:old,interrupt:boundary},ubo,[old],'accept'));
};

exports.failedUpgrade = async function failedUpgrade(env,state) {
  const {ctx,out,data} = env;
  await ctx.webui();
  await inspect(ctx,[old]);
  await withWindow(ctx,out,native=>submit(env,native,
    {file:archive(data,'ubo'),label:'blocked-update',update:old,writeFault:state},ubo,[old],'accept'));
};

exports.upgrade = async function upgrade(env,alreadyUpdated=false) {
  const {ctx,out,data} = env;
  await ctx.webui();
  await inspect(ctx,[alreadyUpdated?ubo:old]);
  const file = archive(data,'ubo');
  await withWindow(ctx,out,async native=>{
    if (!alreadyUpdated) {
      const options = {file,update:old};
      await submit(env,native,{...options,label:'abort-update'},ubo,[old],'cancel');
      ctx.record.installed = await submit(env,native,{...options,label:'update'},ubo,[old],'accept');
    }
    await reject(env,native,{file:original(env),update:ubo,label:'downgrade'},
      /более новую версию|newer version/,[ubo]);
  });
};

function previousTampermonkey(env) {
  const file = path.join(env.packages,'tampermonkey-5.4.1.crx');
  assert.equal(createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
    'a124e3189ecc0981ce79ef182dd3897a75fe22fc7bf0828e9d293ad7122d3d4d');
  return file;
}
exports.previousTampermonkey = previousTampermonkey;

exports.checkBeforeUpdate = async function checkBeforeUpdate(ctx) {
  await ctx.webui();
  await inspect(ctx,[{...tmOld,scripts:true}]);
  // The old worker can invalidate its initial extension context at startup.
  // Separate this explicit readiness control from the first-navigation test.
  await delay(2500);
};

exports.upgradeTM = async function upgradeTM(env) {
  const {ctx,out,data} = env;
  const before = {...tmOld,scripts:true};
  const after = {...tm,scripts:true};
  await ctx.webui();
  await inspect(ctx,[before]);
  await withWindow(ctx,out,async native=>{
    const opts = {file:archive(data,'tampermonkey'),update:before};
    await submit(env,native,{...opts,label:'decline-upgrade'},after,[before],'cancel');
    ctx.record.installed = await submit(env,native,{...opts,label:'upgrade'},after,[before],'accept');
    await delay(1800);
    await selectManager(ctx,native,env.waitFor);
    await reject(env,native,{file:previousTampermonkey(env),update:after,label:'downgrade'},
      /newer version|новую версию/,[after]);
  });
};

exports.repair = async function repair(env,item,legacy=false) {
  const {ctx,out,data} = env;
  const before = [{...item,corrupt:!legacy}];
  const file = archive(data,item===ubo?'ubo':'tampermonkey');
  const previous = item===ubo?original(env):previousTampermonkey(env);
  await inspect(ctx,before);
  await withWindow(ctx,out,async native=>{
    if (legacy) {
      await reject(env,native,{file,update:item,label:'legacy-same'},
        /newer version|более новую версию/,before);
    }
    const opts = {file,repair:true,legacy,update:item};
    await reject(env,native,{...opts,file:previous,label:'repair-downgrade'},
      /same or a newer version|ту же или более новую версию/,before);
    if (item===ubo) {
      const wrong = fixture(env,'tampermonkey',true);
      await reject(env,native,{...opts,file:wrong,label:'repair-wrong'},
        /ID or signing key|ID или ключ/,before);
      await submit(env,native,{...opts,label:'repair-stop'},item,before,'cancel-risk');
    }
    await submit(env,native,{...opts,label:'repair-decline'},item,before,'cancel');
    ctx.record.repaired = await submit(env,native,{...opts,label:'repair'},item,before,'accept');
    if (item===tm) {
      await delay(1800);
      await selectManager(ctx,native,env.waitFor);
    }
    await reject(env,native,{file,update:item,label:'repair-same'},
      /newer version|более новую версию/,[item]);
  });
};

exports.checkUbo = async function checkUbo(ctx) {
  await ctx.webui();
  await inspect(ctx,[ubo]);
};

exports.checkTampermonkey = async function checkTampermonkey(ctx) {
  await ctx.webui();
  await inspect(ctx,[tm]);
};

exports.negative = async function negative(env) {
  const {ctx,out,data} = env;
  await ctx.webui();
  await inspect(ctx,[]);
  const folder = fixture(env,'ubo',false);
  const file = archive(data,'ubo');
  const bad = path.join(data,'corrupt.crx');
  const bytes = fs.readFileSync(file);
  bytes[bytes.length-1] ^= 1;
  fs.writeFileSync(bad,bytes,{flag:'wx'});
  fs.appendFileSync(path.join(folder,'js/traffic.js'),'\n');
  await withWindow(ctx,out,async native=>{
    await reject(env,native,{file:bad,label:'corrupt'},/подпис|signature/i,[]);
    await reject(env,native,{folder,file,label:'modified'},/не совпадает|do not match/i,[]);
  });
};

exports.pair = async function pair(env) {
  const {ctx,out} = env;
  await ctx.webui();
  const first = !env.restart;
  if(first) await inspect(ctx,[]);
  await withWindow(ctx,out,async native=>{
    if(first) {
      await submit(env,native,{file:fixture(env,'ubo',true),label:'one'},ubo,[],'accept');
      await submit(env,native,{file:fixture(env,'tampermonkey',true),label:'two'},tm,[ubo],'accept');
    }
    await inspect(ctx,[ubo,tm]);
    const label = first?'both':'restart';
    let state, menu;
    for (let attempt=0;attempt<2;attempt++) {
      await ctx.page.call('Page.bringToFront');
      await delay(650);
      await native('extensions');
      await delay(350);
      state = await native('menus',label);
      menu = state.menus.find(m=>commands(m).some(i=>CRX.test(i.name)));
      if (menu || state.foreground || state.menus.some(m=>commands(m).length) ||
          !state.menus.some(m=>!state.children.some(rect=>rect.every((v,i)=>v===m.bounds[i])))) break;
      (ctx.record.dismissedMenus ||= []).push(label);
    }
    assert(menu,'Expected the CM menu');
    if (checkPosition) inside(state.work,menu.bounds,'installed menu');
    ctx.record.actions = commands(menu).map(x=>x.name);
    for (const pkg of [ubo,tm]) assert(ctx.record.actions.includes(pkg.name));
    await native('key',undefined,27);
  });
};

function panelRow(ctx,menu,item,enabled,pinned,frame) {
  const locale = Number(ctx.record.locale==='ru');
  const suffix = ' — '+item.name;
  const row = commands(menu).find(i=>i.name===item.name);
  assert(row,frame+' extension row');
  const buttons = menu.items.filter(i=>['ControlType.Button','ControlType.CheckBox'].includes(i.type) &&
    i.name.endsWith(suffix));
  assert.equal(buttons.length,2,frame+' row buttons');
  const control = (key,on,available)=>{
    const name = labels[key][locale]+suffix;
    const button = buttons.find(i=>i.name===name);
    assert(button,frame+' missing '+name);
    inside(row.bounds,button.bounds,name);
    assert.equal(button.offscreen,false,name);
    assert.equal(button.enabled,available,name);
    assert.equal(button.toggle,on?'On':'Off',name);
    return button;
  };
  const toggle = control(enabled?'disable':'enable',enabled,true);
  const pin = control(enabled ? (pinned?'unpin':'pin') : (pinned?'pinned':'unpinned'),pinned,enabled);
  const [left,right] = buttons.map(b=>b.bounds).sort((a,b)=>a[0]-b[0]);
  assert(left[0]+left[2]<=right[0],frame+' overlapping controls');
  return {toggle,pin};
}

// Only the two native row controls change state here. Chromium reports the pin
// for enabled extensions only, so check the saved choice again after enabling.
async function exercisePanel({ctx,waitFor},native,item) {
  const info = ()=>ctx.api('getExtensionInfo("'+item.id+'").then(x=>({state:x.state,pin:x.pinnedToToolbar}))');
  const initial = (await info()).pin;
  assert.equal(typeof initial,'boolean','Initial MV3 pin');
  const root = m=>commands(m).some(i=>CRX.test(i.name));
  const step = async (enabled,pinned,frame,action)=>{
    const state = enabled?'ENABLED':'DISABLED';
    await waitFor(async()=>{
      const current = await info();
      return current.state===state && (!enabled || current.pin===pinned);
    },frame+' Chromium state');
    // MenuButtonController ignores clicks for 100 ms after closing its menu.
    await delay(200);
    await native('extensions');
    await delay(300);
    const top = await native('menus',frame);
    const menu = top.menus.find(root);
    assert(menu,frame+' extensions menu');
    if (checkPosition) inside(top.work,menu.bounds,frame);
    const {toggle,pin} = panelRow(ctx,menu,item,enabled,pinned,frame);
    assert.equal(top.extensions.length,1);
    const start = top.address[0]+top.address[2];
    const end = top.extensions[0].bounds[0];
    const actions = top.toolbar.filter(i=>i.bounds[0]>=start && i.bounds[0]<end);
    let title = item.name;
    if (enabled && pinned && item.id===tm.id) {
      // CM exposes the active tab's action title as the accessible label.
      // Tampermonkey changes it on restricted chrome:// pages.
      const worker = await ctx.target(t=>t.type==='service_worker' &&
        t.url==='chrome-extension://'+item.id+'/background.js','Tampermonkey worker');
      const actionInfo = await worker.evaluate(`(async()=>{
        const [tab] = await chrome.tabs.query({active:true,currentWindow:true});
        return {id:chrome.runtime.id,title:await chrome.action.getTitle({tabId:tab.id})};
      })()`);
      assert.equal(actionInfo.id,tm.id);
      title = actionInfo.title || item.name;
    }
    assert.deepEqual(actions.map(i=>i.name),enabled && pinned?[title]:[],frame+' toolbar');
    (ctx.record.panel ||= []).push({frame,state,pinned,visible:actions.length===1,action});
    if (action) await native('panel-click',undefined,(action==='pin'?pin:toggle).name);
    else await native('key',undefined,27);
    await waitFor(async()=>!(await native('menus')).menus.some(root),frame+' menu closed');
  };
  await step(true,initial,'panel-initial','toggle');
  await step(false,initial,'panel-disabled','toggle');
  await step(true,initial,'panel-enabled','pin');
  await step(true,!initial,'panel-pin-changed','toggle');
  await step(false,!initial,'panel-disabled-again','toggle');
  await step(true,!initial,'panel-enabled-again','pin');
  await step(true,initial,'panel-restored');
  return initial;
}

exports.exercisePanel = exercisePanel;

exports.mv3 = async function mv3(env) {
  const {ctx,data,out} = env;
  const sample = JSON.parse(execFileSync('python',['-B',path.join(__dirname,'signed-fixture160.py'),
    data,...(checkExtensionsPanel?['--panel']:[])],{windowsHide:true,encoding:'utf8'}));
  const v1 = {...sample,version:'1.0'};
  const v2 = {...sample,version:'2.0'};
  await ctx.webui();
  await inspect(ctx,[]);
  const file = s=>path.join(data,'probe-'+s+'.crx');
  await withWindow(ctx,out,async native=>{
    await submit(env,native,{file:file('1'),label:'initial'},v1,[],'accept');
    await reject(env,native,{file:file('other'),label:'other',update:v1},
      /ID or signing key|ID или ключ/,[v1]);
    const options = {file:file('2'),update:v1};
    await submit(env,native,{...options,label:'decline-rights'},v2,[v1],'cancel');
    const grants = () => ctx.api('getExtensionInfo("'+sample.id+'").then(x=>x.permissions)');
    const before = ctx.record.before = await grants();
    assert(!JSON.stringify(before).includes('example.org'));
    await submit(env,native,{...options,label:'accept-rights'},v2,[v1],'accept');
    const after = ctx.record.after = await grants();
    assert(JSON.stringify(after).includes('example.org'));
    await reject(env,native,{file:file('1'),label:'downgrade',update:v2},
      /более новую версию|newer version/,[v2]);
    if (checkExtensionsPanel) v2.initialPin = await exercisePanel(env,native,v2);
    if (checkExtensionsLink) {
      // Match a menu with only disabled extensions. Keep the list and details
      // tabs alive together to ensure the command picks the right one.
      const state = expected=>env.waitFor(async()=> (await ctx.items()).some(
        x=>x.id===v2.id && x.state===expected), 'fixture '+expected);
      await command(env,native,v2,'disable','fixture-disable');
      await state('DISABLED');
      await command(env,native,v2,'details','fixture-details');
      const url = 'chrome://extensions/?id='+v2.id;
      const details = await ctx.target(t=>t.type==='page' && t.url===url,url);
      await env.waitFor(()=>details.evaluate(`!document.hidden && document.querySelector('extensions-manager')
        ?.shadowRoot.querySelector('extensions-detail-view')?.data?.id === '${v2.id}'`),'fixture details');
      await native('extensions');
      await delay(300);
      const top = await native('menus','fixture-menu');
      const menu = top.menus.find(m=>commands(m).some(i=>i.name===v2.name));
      const ru = ctx.record.locale==='ru';
      assert(menu?.items.some(i=>!i.enabled && i.name===(ru?'Отключены':'Disabled')));
      assert.equal(commands(menu)[0].name,ru?'Управление расширениями':'Manage extensions');
      await native('open-manager');
      await env.waitFor(()=>ctx.page.evaluate("!document.hidden && location.href==='chrome://extensions/'"),
        'back to the original manager tab');
      assert(await details.evaluate('document.hidden'));
      assert.equal((await ctx.list()).filter(t=>t.type==='page' && t.url==='chrome://extensions/').length,1);
      assert.equal((await native('probe','manager-reused')).location,'chrome://extensions/');
      ctx.record.managerReused = true;
      await command(env,native,v2,'enable','fixture-enable');
      await state('ENABLED');
    }
  });
  return v2;
};

exports.restarted = async function restarted(env,expected) {
  const {ctx,data,out,waitFor} = env;
  await ctx.webui();
  await inspect(ctx,[expected]);
  if (checkExtensionsPanel) {
    const pin = await ctx.api('getExtensionInfo("'+expected.id+'").then(x=>x.pinnedToToolbar)');
    assert.equal(pin,expected.initialPin,'MV3 pin after restart');
    ctx.record.restartedPin = pin;
    // Install two more inert packages to check keyboard navigation past
    // several rows, space for a long name and both pin states side by side.
    await withWindow(ctx,out,async native=>{
      const installed = [expected];
      for (const extra of expected.panel) {
        const file = path.join(data,'probe-'+extra.label+'.crx');
        await submit(env,native,{file,label:extra.label},extra,installed,'accept');
        installed.push(extra);
      }
      const [reader,notes] = expected.panel;
      const pinned = item=>ctx.api('getExtensionInfo("'+item.id+'").then(x=>x.pinnedToToolbar)');
      const readerPin = await pinned(reader);
      const notesPin = await pinned(notes);
      assert.equal(typeof readerPin,'boolean');
      assert.equal(typeof notesPin,'boolean');
      if (pin===notesPin) await command(env,native,expected,'pin','fixture-pin');
      await command(env,native,reader,'disable','reader-disable');
      await waitFor(async()=>(await ctx.items()).some(i=>i.id===reader.id && i.state==='DISABLED'),
        'reader disabled');
      await native('extensions');
      await delay(300);
      const top = await native('menus','panel-mixed');
      const menu = top.menus.find(m=>commands(m).some(i=>CRX.test(i.name)));
      assert(menu,'Mixed menu');
      if (checkPosition) inside(top.work,menu.bounds,'Mixed menu');
      panelRow(ctx,menu,expected,true,!notesPin,'panel-mixed');
      panelRow(ctx,menu,reader,false,readerPin,'panel-mixed');
      panelRow(ctx,menu,notes,true,notesPin,'panel-mixed');
      assert.equal(await pinned(expected),!notesPin);
      assert.equal(await pinned(notes),notesPin);
      ctx.record.mixedRows = installed.length;
      await native('key',undefined,27);
    });
  }
};

// Exercise browser UI only. The privileged WebUI API is a read-only oracle here.
const labels = {
  storeCheck:['Check for update…','Проверить обновление…'],
  pin:['Pin to toolbar','Закрепить на панели'], scripts:['Allow user scripts','Пользовательские скрипты'],
  unpin:['Unpin from toolbar','Открепить от панели'], pinned:['Pinned','Закреплено'], unpinned:['Unpinned','Не закреплено'],
  click:['On click','По нажатию'], site:['On this site','На этом сайте'], all:['On all sites','На всех сайтах'],
  details:['Permissions and details','Разрешения и сведения'],
  enable:['Enable','Включить'], disable:['Disable','Отключить'], remove:['Remove…','Удалить…'],
};
async function command(env,native,item,key,frame,confirm) {
  const {ctx,waitFor} = env;
  const press = async code=>{await native('key',undefined,code);await delay(100);};
  const name = item.name;
  const preview = key==='storeStatus';
  const command = labels[preview?'storeCheck':key][Number(ctx.record.locale==='ru')];
  let selected;
  for (let attempt=0;attempt<3;attempt++) {
    if (!ctx.regular) await ctx.page.call('Page.bringToFront');
    await delay(550);
    await native('extensions');
    await delay(250);
    const top = await native('menus');
    const root = top.menus.find(m=>(preview?m.items:commands(m)).some(i=>CRX.test(i.name)));
    if (!root && !top.foreground && !top.menus.some(m=>commands(m).length)) continue;
    assert(root,'Extensions menu '+frame);
    const index = commands(root).findIndex(i=>i.name===name);
    assert(index>=0,name+' not listed in '+frame);
    await press(36);
    for (let i=0;i<index;i++) await press(40);
    await press(39);
    await delay(270);
    // Opening an accessible submenu is asynchronous. Never retry an
    // activated command, only re-open a root menu that lost selection.
    const hasSub = m=>m.items.some(i=>i.type==='ControlType.Menu' && i.name===name);
    for(let poll=0;poll<10;poll++) {
      const menus = (await native('menus')).menus;
      if (menus.some(hasSub) || !menus.some(m=>commands(m).length)) break;
      if (poll===9 && attempt<2 && menus.length===1 &&
          commands(menus[0]).some(i=>CRX.test(i.name))) {
        await press(27);
      }
      await delay(120);
    }
    if(attempt<2 && !(await native('menus')).menus.length) continue;
    const state = await native('menus',frame);
    if (!state.foreground && !state.menus.some(m=>commands(m).length)) continue;
    selected = state.menus.find(hasSub);
    // The submenu can collapse between the last poll and the screenshot.
    // No command has been sent. Close only the known root and reopen it.
    if (!selected && attempt<2 && state.menus.length===1 &&
        state.menus[0].items.some(i=>CRX.test(i.name))) {
      await press(27);
      await waitFor(async()=>(await native('menus')).children.length===0,'extensions menu dismissed');
      continue;
    }
    if (preview) {
      // Read the update reminder without activating the command. While the
      // automatic check is running the same item can still be disabled.
      assert(selected?.items.some(i=>i.name===command),frame+' missing '+command);
      if (checkPosition) inside(state.work,selected.bounds,frame);
      // UIA can expose the root as a list of MenuItems with no Menu node.
      // Dismiss both windows before opening a fresh snapshot.
      const open = async()=>(await native('menus')).children.length>0;
      await press(27);
      if (await open()) await press(27);
      await waitFor(async()=>!(await open()),'store submenu dismissed');
      return {rows:selected.items,root:root.items};
    }
    assert(selected?.items.some(i=>i.enabled && i.name===command),frame+' missing '+command);
    if (key==='storeCheck') assert(!selected.items.some(i=>UPDATE.test(i.name) || REPAIR.test(i.name)));
    if (checkPosition) inside(state.work,selected.bounds,frame);
    if (['click','site','all'].includes(key)) {
      const origin = await ctx.page.evaluate('location.origin');
      assert(selected.items.some(i=>i.name.endsWith(' · '+origin)),origin);
    }
    if (key==='enable') {
      assert(!selected.items.some(i=>labels.pin.includes(i.name) || labels.all.includes(i.name)));
    }
    const reply = await native('manage-item',undefined,{name,command,retryIfClosed:attempt<2});
    if (reply.menuClosed) {
      (ctx.record.dismissedMenus ||= []).push(frame);
      selected = undefined;
      continue;
    }
    break;
  }
  assert(selected,'Lost menu before '+frame);
  (ctx.record.commands ||= []).push({name,key,frame,confirm});
  // In a write-failure run we must inspect the warning and the reload
  // choice together before dismissing either one.
  if (env.checkReloadWarning) {
    assert(item===ubo && key==='click' && !confirm && ctx.record.writeFault);
    return;
  }
  if (env.onMenuRevocation) {
    assert(item===ubo && key==='click' && !confirm && ctx.interruptMenu);
    return env.onMenuRevocation();
  }
  await delay(600);
  if (confirm) {
    const prompt = await dialog(env,native,frame+'-dialog');
    for (const word of [name,item.version,item.id]) assert(prompt.text.includes(word),prompt.text);
    if (key==='enable') assert.match(prompt.text,/Manifest V2/);
    if (key==='remove') assert.match(prompt.text,/нельзя отменить|cannot be undone/);
    if (key==='scripts') assert.match(prompt.text,/читать и изменять|read and change/);
    await prompt.click(confirm);
  } else if (['click','site','all'].includes(key)) {
    const after = await native('menus');
    const cancel = after.menus.find(m=>m.items.some(i=>['Отмена','Cancel'].includes(i.name)));
    if (cancel) {
      // A posted Escape can be ignored by a background modal. Only cancel
      // the identified reload choice, never another permission or error dialog.
      assert(cancel.items.some(i=>i.enabled && ['Перезагрузить','Reload'].includes(i.name)));
      const {choice} = await native('confirm-install',undefined,'cancel');
      assert(['Отмена','Cancel'].includes(choice));
      await waitFor(async()=>(await native()).children.length===0,'reload prompt closed');
    }
  }
}

exports.nativeUI = {open,dialog,command,selectManager,ubo,tm};
exports.site = (env,native,pkg,key,frame)=>command(env,native,pkg==='ubo'?ubo:tm,key,frame);
exports.scriptMenu = async (ctx,id,yes,waitFor,out)=>{
  assert.equal(id,tm.id);
  await withWindow(ctx,out,async native=>{
    await command({ctx,waitFor},native,tm,'scripts',yes?'allow-scripts':'revoke-scripts',yes?'allow':null);
  });
  await waitFor(async()=>(await ctx.items()).find(i=>i.id===id)?.userScripts.isActive===yes,'userScripts setting');
};

exports.manage = async function manage(env) {
  const {ctx,out,phase,waitFor} = env;
  ctx.record.phase = phase;
  await ctx.webui();
  await withWindow(ctx,out,async native=>{
    const act = (...args)=>command(env,native,...args);
    const buttons = async (u,t,frame)=>{
      // TM can replace its accessible name. Count buttons between address and
      // menu, identify uBO separately and verify both against Chromium.
      const readPins = state=>{
        assert.equal(state.extensions.length,1);
        const right = state.address[0]+state.address[2];
        const end = state.extensions[0].bounds[0];
        const visible = state.toolbar.filter(i=>i.bounds[0]>=right && i.bounds[0]+i.bounds[2]<=end);
        const count = visible.filter(i=>/^uBlock Origin\b/.test(i.name)).length;
        return {ubo:count,tm:visible.length-count};
      };
      // The registry can update one layout before both buttons reach
      // the toolbar. Wait for geometry, then verify a separate capture.
      await waitFor(async()=>{
        const state = await native();
        const pins = readPins(state);
        return pins.ubo===+u && pins.tm===+t && state.controls.length===+u;
      },frame+' toolbar layout');
      const state = await native('probe',frame);
      const pins = readPins(state);
      assert.equal(state.controls.length,+u,frame);
      (ctx.record.pins ||= []).push({frame,...pins});
      assert.deepEqual(pins,{ubo:+u,tm:+t},frame);
      for (const item of await ctx.items()) {
        if (item.state!=='ENABLED') continue;
        const pinned = await ctx.api('getExtensionInfo("'+item.id+'").then(x=>x.pinnedToToolbar)');
        assert.equal(pinned,item.id===ubo.id?u:t,item.name+' pinned in '+frame);
      }
    };
    const status = async (u,t,scripts=false)=>{
      const list = await ctx.items();
      const states = [ubo,tm].map(pkg=>list.find(i=>i.id===pkg.id)?.state || '-');
      const allowed = list.find(i=>i.id===tm.id)?.userScripts?.isActive;
      (ctx.record.states ||= []).push({states,allowed});
      assert.deepEqual(states,[u,t]);
      assert.equal(list.length,[u,t].filter(v=>v!=='-').length);
      if (t==='ENABLED') assert.equal(allowed,scripts);
      assert.equal(await ctx.api('getProfileConfiguration().then(p=>p.inDeveloperMode)'),false);
    };
    const peer = ctx.origin.replace('127.0.0.1','127.0.0.2');
    const hosts = async (item,expected,granted=[ctx.origin])=>{
      const result = await ctx.api('getExtensionInfo("'+item.id+'").then(x=>x.permissions.runtimeHostPermissions)');
      (ctx.record.sites ||= []).push({id:item.id,...result});
      assert.equal(result.hostAccess,expected);
      if (expected==='ON_SPECIFIC_SITES') {
        assert.deepEqual(result.hosts.filter(h=>h.granted).map(h=>h.host).sort(),
            granted.map(origin=>origin+'/*').sort());
      }
    };
    const E = 'ENABLED', D = 'DISABLED';
    if (phase==='install') {
      await inspect(ctx,[]);
      await submit(env,native,{file:fixture(env,'ubo',true),label:'manage-ubo'},ubo,[],'accept');
      await submit(env,native,{file:fixture(env,'tampermonkey',true),label:'manage-tm'},tm,[ubo],'accept');
      await delay(1800);
      await selectManager(ctx,native,waitFor);
      await buttons(true,true,'initial');
      await act(tm,'pin','unpin-default');
      await buttons(true,false,'just-ubo');
      await act(ubo,'pin','unpin-ubo');
      await buttons(false,false,'hidden');
      await act(tm,'pin','pin-tm');
      await buttons(false,true,'single');
      await act(ubo,'pin','pin-ubo');
      await buttons(true,true,'both-pinned');
      await act(tm,'scripts','cancel-scripts','cancel');
      await status(E,E);
      await act(tm,'scripts','grant-scripts','allow');
      await status(E,E,true);
      for (const item of [ubo,tm]) {
        const prefix = item===ubo?'ubo':'tm';
        await act(item,'details',prefix+'-details');
        const url = 'chrome://extensions/?id='+item.id;
        const page = await ctx.target(t=>t.type==='page' && t.url===url,url);
        await waitFor(()=>page.evaluate('document.querySelector("extensions-manager")?.shadowRoot.querySelector("extensions-detail-view")?.data?.id==="'+item.id+'"'),'details loaded');
        const details = await page.evaluate('('+function() {
          const detail = document.querySelector('extensions-manager').shadowRoot
              .querySelector('extensions-detail-view').shadowRoot;
          return ['#permissions-list','extensions-runtime-host-permissions',
            '#allow-user-scripts','#allow-on-file-urls','#allow-incognito']
            .filter(selector=>detail.querySelector(selector)?.getClientRects().length);
        }.toString()+')()');
        (ctx.record.details ||= []).push({id:item.id,details});
        assert(details.includes('extensions-runtime-host-permissions'));
        if (item===tm) assert(details.includes('#allow-user-scripts'));
        fs.writeFileSync(path.join(out,prefix+'-details.png'),Buffer.from((await page.call('Page.captureScreenshot')).data,'base64'));
        await page.call('Page.close');
        await ctx.page.call('Page.bringToFront');
        await hosts(item,'ON_ALL_SITES');
        for (const [key,expected] of [['click','ON_CLICK'],['site','ON_SPECIFIC_SITES']]) {
          await ctx.go(ctx.origin+'/manage');
          await act(item,key,prefix+'-'+key);
          await ctx.webui();
          await hosts(item,expected);
        }
      }
      await act(tm,'disable','disable-tm');
      await status(E,D);
      await buttons(true,false,'one-left');
      await act(ubo,'disable','disable-ubo');
      await status(D,D);
      await buttons(false,false,'disabled');
    } else if (phase==='restore') {
      await status(D,D);
      await buttons(false,false,'still-disabled');
      await act(ubo,'enable','decline-mv2','cancel');
      await status(D,D);
      await act(ubo,'enable','enable-ubo','risk');
      await status(E,D);
      await act(tm,'enable','enable-tm');
      await status(E,E,true);
      await buttons(true,true,'restored');
      for (const item of [ubo,tm]) {
        await hosts(item,'ON_SPECIFIC_SITES');
        const prefix = item===ubo?'ubo':'tm';
        await ctx.go(peer+'/manage');
        await act(item,'site',prefix+'-add-peer');
        await ctx.webui();
        await hosts(item,'ON_SPECIFIC_SITES',[ctx.origin,peer]);
        await ctx.go(ctx.origin+'/manage');
        await act(item,'click',prefix+'-drop-first');
        await ctx.webui();
        await hosts(item,'ON_SPECIFIC_SITES',[peer]);
        await ctx.go(ctx.origin+'/manage');
        await act(item,'all',prefix+'-all');
        await ctx.webui();
        await hosts(item,'ON_ALL_SITES');
      }
      await act(tm,'scripts','revoke');
      await status(E,E);
      await act(tm,'pin','unpin-tm');
      await buttons(true,false,'only-ubo');
    } else if (phase==='remove') {
      await inspect(ctx,[ubo,tm]);
      await buttons(true,false,'persisted');
      await act(ubo,'remove','keep-ubo','cancel');
      await inspect(ctx,[ubo,tm]);
      await act(ubo,'remove','remove-ubo','remove');
      await status('-',E);
      await buttons(false,false,'removed');
      await act(tm,'disable','tm-off');
      await status('-',D);
      await act(tm,'remove','remove-disabled','remove');
      await status('-','-');
    } else {
      await inspect(ctx,[]);
      await buttons(false,false,'empty');
      await ctx.page.call('Page.bringToFront');
      await delay(550);
      await native('extensions');
      await delay(300);
      const state = await native('menus','empty-menu');
      const root = state.menus.find(m=>commands(m).some(i=>CRX.test(i.name)));
      assert(root,'Expected the empty extensions menu');
      const items = commands(root).map(i=>i.name);
      // Older builds expose the first row as a disabled title.
      const manage = ctx.record.locale==='ru'?'Управление расширениями':'Manage extensions';
      if (items[0]===manage) items.shift();
      const automatic = ctx.record.locale==='ru'?'Автоматически обновлять расширения':'Update extensions automatically';
      if (items.at(-1)===automatic) items.pop();
      assert.equal(items.length,2);
      assert.match(items[0],CRX);
      assert.match(items[1],FOLDER);
      await native('key',undefined,27);
    }
  });
};
