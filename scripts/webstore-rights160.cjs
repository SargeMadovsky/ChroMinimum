'use strict';

// Two original signed MV3 releases with different requirements. Only the
// first installation uses the loopback fixture. Updates use the real store.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {setTimeout:delay} = require('node:timers/promises');
const {nativeUI} = require('./signed-install160.cjs');
const {withWindow} = require('./ubo-toolbar160.cjs');
const {installed} = require('./extension-integrity160.cjs');
const {live} = require('./extension-writes160.cjs');

const id = 'ddkjiahejlhfcafbddmgiahcphecmpfh';
const before = '2025.831.1814';
const after = '2026.1228.1533';
const initial = ['activeTab','declarativeNetRequest','scripting','storage'];
const additions = ['alarms','offscreen','unlimitedStorage','userScripts'];
const previous = 'ce9357ee4f3dac6b176b8d3603e40b3372f48df19365d88c809d857201a585de';
const latest = '20dfbe5ed712c41d0894a559b67fd03bd19afb004100f2f596c5d2e7a37b2ee0';
// The store loader has a 60 s deadline. Leave additional time for Chromium
// to unpack, validate and index this package's static DNR rulesets.
const reviewTimeout = 150000;
exports.listing = {id,name:'uBlock Origin Lite',lite:true,
  url:'https://chromewebstore.google.com/detail/ublock-origin-lite/'+id+'?hl=ru'};

exports.fixture = function fixture({packages,ctx}) {
  function pinned(file,digest) {
    const bytes = fs.readFileSync(path.join(packages,file));
    assert.equal(createHash('sha256').update(bytes).digest('hex'),digest,file);
    return bytes;
  }
  // The second file is the reference only. Never serve it to the updater.
  pinned(after+'.crx',latest);
  const archive = pinned(previous+'.crx',previous);
  ctx.record.referenceDigests = {previous,latest};
  return {archive,id,version:before};
};

function saved(data,item) {
  const {folder} = installed(data,item); // validates the test root and active directory
  const file = path.join(data,'profile-smoke','Default','Secure Preferences');
  const row = JSON.parse(fs.readFileSync(file,'utf8')).extensions.settings[id];
  assert.equal(row.from_webstore,true);
  const manifest = JSON.parse(fs.readFileSync(path.join(folder,'manifest.json'),'utf8'));
  for (const m of [manifest,row.manifest]) {
    assert.equal(m.manifest_version,3);
    assert.equal(m.version,item.version);
    assert.deepEqual([...m.permissions].sort(),item.version===before?initial:[...initial,...additions].sort());
    assert.deepEqual(m.host_permissions,['<all_urls>']);
  }
  return {active:row.active_permissions.api.slice().sort(),
    granted:row.granted_permissions.api.slice().sort(),
    withheld:!!row.withholding_permissions,scripts:!!row.user_scripts_enabled,
    pending:row.cm_store_review_version??null};
}

// Use the extension's own page, including on startup when its worker can be idle.
async function marker({ctx,waitFor},item,create=false) {
  const url = 'chrome-extension://'+id+'/dashboard.html';
  await ctx.page.call('Page.navigate',{url});
  await waitFor(()=>ctx.page.evaluate('location.href.split("#")[0]==='+JSON.stringify(url)+
    ' && chrome.runtime?.id==="'+id+'" && document.readyState==="complete"'),'uBO Lite dashboard',20000);
  assert.equal(await ctx.page.evaluate('chrome.runtime.getManifest().version'),item.version);
  if (create) await ctx.page.evaluate('chrome.storage.local.set({cmUpdateTest:"preserved"})');
  const value = await ctx.page.evaluate('chrome.storage.local.get("cmUpdateTest").then(x=>x.cmUpdateTest)');
  assert.equal(value,'preserved');
  if (item.version===after) {
    const allowed = await ctx.page.evaluate(
      '(async()=>{try{await chrome.userScripts.getScripts();return true}catch{return false}})()');
    assert.equal(allowed,false,'userScripts became usable without separate consent');
  }
  ctx.record.storageMarker = true;
  await ctx.webui();
}

exports.exercise = async function exercise(run,old,{phase,inspect,check,automaticSetting,closed}) {
  const updated = {...old,version:after};
  const issues = [];
  // Retain the full control sequence for a missing notice. A changed version,
  // extra request or early permission grant is always a hard stop.
  const expect = (ctx,condition,detail)=>{
    if (!condition) {
      (ctx.record.missing ||= []).push(detail);
      issues.push(ctx.record.phase+' '+detail);
    }
  };
  // Give each browser process its own unpack directory. Never inspect a
  // user's temporary files, and never let a later launch hide a leak.
  async function launch(step,options) {
    let temp;
    await run(step,{
      ...options,
      beforeLaunch(env) {
        temp = fs.mkdtempSync(path.join(env.CHROMINIMUM_DATA_DIR,'unpack-'));
        for (const k of Object.keys(env)) if (/^(temp|tmp)$/i.test(k)) delete env[k];
        env.TEMP = env.TMP = temp;
      },
      afterExit(record) {
        const roots = [temp,path.join(path.dirname(temp),'profile-smoke','Default','Extensions','Temp')];
        const dirs = roots.filter(root=>fs.existsSync(root)).flatMap(root=>
          fs.readdirSync(root,{withFileTypes:true}).filter(f=>f.isDirectory()).map(f=>path.join(root,f.name)));
        record.leftoverPackages = dirs.filter(dir=>fs.existsSync(path.join(dir,'store.crx')) ||
          fs.existsSync(path.join(dir,'CRX_INSTALL'))).length;
        expect({record},record.leftoverPackages===0,'unpacked packages after exit');
      },
    });
  }

  async function verify(env,item,restricted,pending) {
    const {ctx} = env;
    await inspect(env,item);
    const disk = saved(env.data,item);
    const api = await live(ctx,id);
    const scripts = (await ctx.items())[0].userScripts;
    (ctx.record.rights ||= []).push({disk,api,scripts});
    const upgraded = item.version===after;
    for (const set of [disk.active,disk.granted]) {
      for (const name of initial) assert(set.includes(name),'Missing original permission '+name);
      for (const name of additions) assert.equal(set.includes(name),upgraded,'Saved permission '+name);
    }
    assert.equal(api.files,false);
    assert.equal(api.incognito,false);
    assert.equal(api.scripts,false);
    assert.equal(disk.scripts,false);
    if (upgraded) assert.equal(scripts.isEnabled,true,'Missing separate userScripts control');
    if (restricted) {
      assert.equal(disk.withheld,true);
      assert.equal(api.hosts,'ON_CLICK');
    }
    expect(ctx,disk.pending===(pending?before:null),'stored review marker '+pending);
    return api;
  }

  async function reminder(env,native,item,frame,pending) {
    const {ctx} = env;
    const started = performance.now();
    for (let n=1;;n++) {
      const {rows,root} = await nativeUI.command(env,native,item,'storeStatus',frame+'-'+n);
      const ready = rows.some(i=>i.enabled && ['Проверить обновление…','Check for update…'].includes(i.name));
      const visible = rows.some(i=>['Проверьте новые разрешения','Review new permissions'].includes(i.name));
      const notice = root.some(i=>['Новые права · ','New permissions · '].some(prefix=>i.name===prefix+item.name));
      const elapsedMs = Math.round(performance.now()-started);
      (ctx.record.reminders ||= []).push({frame,ready,visible,notice,elapsedMs});
      if (ready) {
        expect(ctx,notice===pending,frame+' main menu notice '+pending);
        expect(ctx,visible===pending,frame+' reminder '+pending);
        return;
      }
      if (elapsedMs>=reviewTimeout) {
        // Continue to an independent restart to distinguish a stuck menu
        // from an unwanted installation. Never activate a disabled item.
        assert.equal(frame,'rights-auto','Store check did not finish');
        expect(ctx,false,'automatic check never returned to idle');
        return;
      }
      await delay(3000);
    }
  }

  await phase(launch,'rights-limit',[],async env=>{
    const {ctx,out,waitFor} = env;
    const access = await verify(env,old,false,false);
    await marker(env,old,true);
    if (access.hosts!=='ON_CLICK') {
      assert.equal(access.hosts,'ON_ALL_SITES');
      await ctx.go(ctx.origin+'/manage');
      await withWindow(ctx,out,native=>nativeUI.command(env,native,old,'click','rights-click'));
      await ctx.webui();
      await waitFor(()=>saved(env.data,old).withheld,'saved site restriction');
    }
    await verify(env,old,true,false);
  });

  await phase(launch,'rights-auto',[old],async env=>{
    const {ctx,out} = env;
    await verify(env,old,true,false);
    await withWindow(ctx,out,async native=>{
      await automaticSetting(env,native,'rights-enable',false,'store-auto');
      await delay(12000);
      assert(closed(await native('menus','rights-auto-result')),'Unexpected consent window in background');
      await reminder(env,native,old,'rights-auto',true);
    });
    await verify(env,old,true,true);
    await marker(env,old);
  });

  async function restart(label,item,pending) {
    await phase(launch,label,[],async env=>{
      await verify(env,item,true,pending);
      await marker(env,item);
      await delay(6500);
      await withWindow(env.ctx,env.out,async native=>{
        await reminder(env,native,item,label,pending);
        await automaticSetting(env,native,label+'-auto',true,pending?undefined:'off');
      });
      await verify(env,item,true,pending);
    });
  }
  await restart('rights-restart',old,true);

  for (const accept of [false,true]) {
    const label = accept?'rights-accept':'rights-refuse';
    await phase(launch,label,[old],async env=>{
      const {ctx,out} = env;
      await verify(env,old,true,true);
      await withWindow(ctx,out,async native=>{
        const review = await check(env,native,old,label,true,reviewTimeout);
        for (const token of [id,before,after,old.name,...additions]) {
          assert(review.text.includes(token),review.text);
        }
        // Inspect only CM's own private download in this disposable profile.
        const files = fs.readdirSync(env.data,{withFileTypes:true}).filter(f=>f.isDirectory())
          .map(f=>path.join(env.data,f.name,'store.crx')).filter(file=>fs.existsSync(file));
        assert.equal(files.length,1);
        ctx.record.reviewedDigest = createHash('sha256').update(fs.readFileSync(files[0])).digest('hex');
        assert.equal(ctx.record.reviewedDigest,latest,'Unexpected live store package');
        const delta = /(?:Новые обязательные разрешения|New required permissions):\s*([^\r\n]+)/.exec(review.text);
        const names = delta ? delta[1].split(',').map(n=>n.trim()).sort() : [];
        ctx.record.newPermissions = names;
        expect(ctx,JSON.stringify(names)===JSON.stringify(additions),'required permission delta');
        await verify(env,old,true,true);
        // UIA can read the text before the compositor has painted the popup.
        await delay(900);
        await native('menus',label+'-consent');
        await review.click(accept?'update':'cancel');
        if (accept) {
          const done = await nativeUI.dialog(env,native,'rights-updated');
          assert.match(done.text,/Расширение обновлено|Extension updated/i);
          assert(done.text.includes(after));
          await done.click('dismiss');
        }
        await env.waitFor(async()=>closed(await native('menus')),'review dismissed');
        await reminder(env,native,accept?updated:old,label,!accept);
      });
      await verify(env,accept?updated:old,true,!accept);
    });
    await restart(label+'-restart',accept?updated:old,!accept);
  }
  assert.deepEqual(issues,[],'Missing permission review details: '+issues.join(', '));
};
