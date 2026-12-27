// Drive the real picker and Views buttons in a new CM smoke profile.
// The extensions WebUI is an observer here, not the installation mechanism.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {setTimeout:delay} = require('node:timers/promises');
const {withWindow} = require('./ubo-toolbar160.cjs');

function fixture({packages,data},pkg,crx) {
  const copies = path.join(data,'inputs-'+pkg);
  fs.mkdirSync(copies);
  const name = pkg==='ubo'?'uBlock0_1.78.2.chromium.crx':'tampermonkey.chrome.crx';
  const archive = path.join(copies,name);
  fs.copyFileSync(path.join(packages,name),archive,fs.constants.COPYFILE_EXCL);
  const unpacked = path.join(copies,pkg);
  execFileSync('python',['-B',path.join(__dirname,'prepare-extensions160.py'),
    copies,'--stage-'+pkg,unpacked],{windowsHide:true});
  return crx ? archive : unpacked;
}

exports.fixture = fixture;

async function choose({ctx,waitFor},native,source,label) {
  const crx = source.endsWith('.crx');
  const key = async code=>{await native('key',undefined,code); await delay(90);};
  let list;
  for (let i=0;i<3;i++) {
    await ctx.page.call('Page.bringToFront');
    await delay(550);
    await native('extensions');
    await delay(250);
    list = await native('menus',label+'-list');
    if (list.foreground || list.menus.length) break;
  }
  const commands = list.menus.flatMap(m=>m.items)
    .filter(i=>i.type==='ControlType.MenuItem' && i.enabled);
  const idx = commands.findIndex(i=>(crx?/^(Install from CRX|Установить из CRX)/:
    /^(Choose folder|Выбрать папку)/).test(i.name));
  assert(idx>=0,JSON.stringify(commands));
  for (let i=0;i<=idx;i++) await key(40);
  await key(13);
  execFileSync('python',['-B',path.join(__dirname,'extension-folder.py'),
    String(ctx.pid),source],{timeout:18000,windowsHide:true,stdio:'inherit'});
  await waitFor(async()=>(await native('menus')).menus.some(m=>m.items.some(i=>
    i.type==='ControlType.Button')),'native review or error',30000);
  await delay(550);
  const review = await native('menus',label);
  const buttons = review.menus.flatMap(m=>m.items.filter(i=>i.type==='ControlType.Button' && i.enabled));
  const lines = review.menus.flatMap(m=>[m.title,...m.items.map(n=>n.name)]).filter(Boolean);
  const text = lines.join('\n');
  const accepted = buttons.some(i=>['Install','Установить'].includes(i.name));
  const item = {label,crx,accepted,lines,buttons:buttons.map(b=>b.name)};
  (ctx.record.imports ||= []).push(item);
  return {text,accepted,item};
}

async function unchanged({ctx}) {
  assert.deepEqual(await ctx.items(),[]);
  assert.equal(await ctx.api('getProfileConfiguration().then(p=>p.inDeveloperMode)'),false);
  assert(!(await ctx.list()).some(t=>t.url?.includes('chrome-extension://') &&
    ['service_worker','background_page'].includes(t.type)));
}

async function consent(env,native,file,pkg,accept) {
  const {ctx,waitFor} = env;
  const {text,accepted,item} = await choose(env,native,file,accept?'approve':'decline');
  assert(accepted,text);
  assert.match(text,pkg==='ubo'?/uBlock Origin\s+1\.78\.2/:/Tampermonkey\s+5\.5\.1/);
  assert.match(text,/<all_urls>/);
  assert.match(text,/webRequestBlocking/);
  assert.match(text,/developer mode|режим разработчика/i);
  if (item.crx) {
    assert(text.includes(pkg==='ubo'?'fkgkibajhfbepljeaefdnfnegdcjomkh':'dhdgffkkebhmkfjojejmpbldmpobfkfo'));
  } else {
    assert.match(text,/unsigned folder|папка без подписи/i);
  }
  if (pkg==='tampermonkey') {
    assert.match(text,/userScripts/);
    assert.match(text,/cookies/);
    assert.match(text,/(?:Optional|Отдельно).*downloads/);
  }
  await unchanged(env);
  // Changes made by the source owner during review must not be executed.
  if (accept && !item.crx) {
    fs.writeFileSync(path.join(file,'manifest.json'),'{}');
    item.sourceChanged = true;
  }
  item.choice = (await native('confirm-install',undefined,accept?'accept':'cancel')).choice;
  await waitFor(async()=>!(await native('menus')).menus.some(m=>m.items.some(i=>
    ['Install','Установить'].includes(i.name))),'consent dismissed');
  if (!accept) {
    await delay(500);
    await unchanged(env);
  }
}

exports.install = async function install(env,pkg) {
  const {ctx,mode,out,waitFor,log} = env;
  const input = fixture(env,pkg,mode.endsWith('-crx'));
  await unchanged(env);
  return withResult(ctx,out,async native=>{
    await consent(env,native,input,pkg,false);
    await consent(env,native,input,pkg,true);
    const item = await waitFor(async()=>{
      const list = await ctx.items();
      return list.length===1 && list[0];
    },'registration after approval',25000);
    log({item});
    ctx.record.installed = item;
    assert.equal(item.state,'ENABLED');
    assert.equal(await ctx.api('getProfileConfiguration().then(p=>p.inDeveloperMode)'),true);
    const access = await ctx.api('getExtensionInfo("'+item.id+'").then(x=>({file:x.fileAccess.isActive,private:x.incognitoAccess.isActive}))');
    assert.deepEqual(access,{file:false,private:false});
    ctx.record.access = access;
    await native('probe','accepted');
    return item;
  });
};

async function withResult(ctx,out,actions) {
  let result;
  await withWindow(ctx,out,async native=>{result=await actions(native);});
  return result;
}

exports.reject = async function reject(env) {
  const {ctx,out} = env;
  const crx = fixture(env,'ubo',true);
  const folder = path.join(path.dirname(crx),'ubo');
  const bytes = fs.readFileSync(crx);
  bytes[bytes.length-1] ^= 1;
  fs.writeFileSync(crx,bytes);
  fs.appendFileSync(path.join(folder,'js/traffic.js'),'\n');
  await ctx.webui();
  await unchanged(env);
  await withWindow(ctx,out,async native=>{
    for (const [label,file] of [['bad-signature',crx],['changed-ubo',folder]]) {
      const {text,accepted} = await choose(env,native,file,label);
      assert(!accepted,text);
      assert.match(text,file===crx?/подпис|signature/i:/манифест|manifest/i);
      await native('escape');
      await delay(500);
      await unchanged(env);
    }
  });
};

// The optional user-scripts switch is a separate explicit gesture in Chromium.
exports.userScripts = async function userScripts(ctx,id,enable,waitFor,out) {
  await ctx.go('chrome://extensions/?id='+id);
  const point = await waitFor(()=>ctx.page.evaluate('('+function() {
    const detail = document.querySelector('extensions-manager')?.shadowRoot
      .querySelector('extensions-detail-view')?.shadowRoot;
    const row = detail?.querySelector('#allow-user-scripts');
    const toggle = row?.shadowRoot?.querySelector('#crToggle');
    if (!toggle || !toggle.offsetWidth) return null;
    toggle.scrollIntoView({block:'center',behavior:'instant'});
    const r = toggle.getBoundingClientRect();
    return {x:r.x+r.width/2,y:r.y+r.height/2,checked:row.checked};
  }.toString()+')()'),'user scripts toggle',10000);
  assert.equal(point.checked,!enable);
  await ctx.page.call('Page.bringToFront');
  await delay(350);
  const {x,y} = point;
  for (const type of ['mousePressed','mouseReleased']) {
    await ctx.page.call('Input.dispatchMouseEvent',{type,x,y,button:'left',clickCount:1});
  }
  await waitFor(async()=>(await ctx.items()).find(i=>i.id===id)?.userScripts?.isActive===enable,
    'user scripts state '+enable,8000);
  const shot = await ctx.page.call('Page.captureScreenshot');
  fs.writeFileSync(path.join(out,enable?'scripts-on.png':'scripts-off.png'),Buffer.from(shot.data,'base64'));
  await ctx.webui();
};

// Exercise the same picker when the menu already contains an action.
// The second extension must not replace the first or inherit script access.
exports.combined = async function combined(env) {
  const {ctx,out,waitFor} = env;
  await ctx.webui();
  const ubo = await exports.install({...env,mode:'ubo-toolbar-install-crx'},'ubo');
  const again = path.join(env.data,'inputs-ubo','uBlock0_1.78.2.chromium.crx');
  const folder = fixture(env,'tampermonkey',false);
  await withWindow(ctx,out,async native=>{
    const duplicate = await choose(env,native,again,'duplicate');
    assert(!duplicate.accepted);
    assert.match(duplicate.text,/existing installations|наличие расширения/);
    await native('escape');
    await delay(500);
    const tm = await choose(env,native,folder,'second');
    assert(tm.accepted);
    assert.match(tm.text,/Tampermonkey\s+5\.5\.1/);
    assert.match(tm.text,/userScripts/);
    assert.match(tm.text,/downloads/);
    assert.deepEqual((await ctx.items()).map(item=>item.id),[ubo.id]);
    tm.item.choice = (await native('confirm-install',undefined,'accept')).choice;
    await waitFor(async()=>(await ctx.items()).length===2,'two extensions',20000);
    await exports.pair(ctx,out,native);
  });
};

exports.pair = async function pair(ctx,out,original) {
  await ctx.webui();
  const items = await ctx.items();
  assert.deepEqual(items.map(x=>x.name).sort(),['Tampermonkey','uBlock Origin']);
  assert(items.every(x=>x.state==='ENABLED'));
  assert.equal(items.find(x=>x.name==='Tampermonkey').userScripts.isActive,false);
  await ctx.page.call('Page.bringToFront');
  await delay(600);
  const check = async native=>{
    await native('extensions');
    await delay(450);
    const menu = await native('menus',ctx.record.imports?'both':'reopened');
    const cm = menu.menus.find(m=>m.items.some(i=>i.type==='ControlType.MenuItem' &&
      /^(Install from CRX|Установить из CRX)/.test(i.name)));
    assert(cm,'Expected the application menu with local import commands');
    ctx.record.actions = cm.items.filter(i=>i.type==='ControlType.MenuItem').map(i=>i.name);
    for (const item of items) assert(ctx.record.actions.includes(item.name));
    await native('key',undefined,27);
  };
  if (original) await check(original);
  else await withWindow(ctx,out,check);
};
