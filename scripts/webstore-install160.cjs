// Explicit online test only. Use the real listing and Chromium's native prompt
// in the disposable profile created by test-extensions160.cjs.
const assert = require('node:assert/strict');
const {setTimeout:delay} = require('node:timers/promises');
const {withWindow} = require('./ubo-toolbar160.cjs');
const {exercisePanel,nativeUI} = require('./signed-install160.cjs');

function listing(peer) {
  if (process.argv[5]==='webstore-rights') return require('./webstore-rights160.cjs').listing;
  const tm = ['webstore-tm','webstore-update','webstore-auto','webstore-fixture'].includes(process.argv[5]) ||
    (process.argv[5]==='webstore-selected' && !peer);
  const {id,name} = tm ? nativeUI.tm :
    {id:'iaiomicjabeggjcfkbimgmglanimpnae',name:'Tab Session Manager'};
  const url = 'https://chromewebstore.google.com/detail/'+
    (tm ? 'tampermonkey/'+id+'?hl=ru' : 'tab-session-manager/'+id+'?hl=ru&utm_source=ext_sidebar');
  return {id,name,tm,url};
}

async function request({ctx,waitFor,peer},native,accept) {
  const {tm,name,url,lite} = listing(peer);
  const {page} = ctx;
  const point = await waitFor(()=>page.evaluate(`(()=>{
    if (location.href!==${JSON.stringify(url)} || !document.title.includes(${JSON.stringify(name)})) return;
    const b = [...document.querySelectorAll('button')].find(b=>b.innerText==='Установить');
    if (!b || b.disabled) return;
    const r = b.getBoundingClientRect(), x = r.x+r.width/2, y = r.y+r.height*0.72;
    if (b.contains(document.elementFromPoint(x,y))) return {x,y};
  })()`),'visible Web Store install button',30000);
  for (const type of ['mousePressed','mouseReleased']) {
    await page.call('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
  }
  const dialog = state=>state.menus.find(m=>m.items.some(i=>i.type==='ControlType.Window' &&
      ['Установить "'+name+'"?','Add "'+name+'"?'].includes(i.name)));
  await waitFor(async()=>dialog(await native('menus')),'native store prompt',20000);
  await delay(1200);
  const prompt = dialog(await native('menus',accept?'store-consent':'store-cancel'));
  assert(prompt?.items.some(i=>i.type==='ControlType.Button' && i.enabled &&
    ['Установить расширение','Add extension'].includes(i.name)));
  assert.equal(await page.evaluate('location.href'),url);
  const action = tm?'webstore-tm':lite?'webstore-lite':'webstore';
  const {choice} = await native('confirm-install',undefined,accept?action:'cancel');
  (ctx.record.choices ||= []).push(choice);
  await waitFor(async()=>!dialog(await native('menus')),'prompt dismissed');
}

async function inspect(ctx,version,peer) {
  const {id,name} = listing(peer);
  await ctx.webui();
  assert.equal(await ctx.api('getProfileConfiguration().then(p=>p.inDeveloperMode)'),false);
  const items = await ctx.items();
  assert.equal(items.length,peer?2:1);
  const item = items.find(i=>i.id===id);
  assert(item);
  if (peer) {
    const previous = items.find(i=>i.id===peer.id);
    for (const key of ['name','version','state','location']) assert.equal(previous?.[key],peer[key]);
  }
  const {state,location} = item;
  assert.deepEqual({id:item.id,name:item.name,version:item.version,state,location},
    {id,name,version,state:'ENABLED',location:'FROM_STORE'});
  return ctx.record.store = {id,name,version,state,location};
}

exports.install = async function install(env) {
  const {ctx,out,waitFor,peer} = env;
  const {id,name,tm,url,lite} = listing(peer);
  const before = peer ? [{id:peer.id,name:peer.name,version:peer.version,enabled:true}] : [];
  await ctx.go(url);
  const list = ()=>ctx.page.evaluate('chrome.management.getAll().then(a=>a.map(({id,name,version,enabled})=>({id,name,version,enabled})))');
  await withWindow(ctx,out,async native=>{
    assert.deepEqual(await list(),before);
    await request(env,native,false);
    await delay(1200);
    assert.deepEqual(ctx.record.afterCancel=await list(),before);
    if (tm && process.argv.includes('--write-fault=store')) {
      const fault = require('./extension-writes160.cjs');
      const check = await fault.deny(env,'store',{id},async state=>{
        await request(env,native,true);
        state.status = await waitFor(async()=>{
          if ((await list()).some(x=>x.id===id)) return 'published';
          const text = await ctx.page.evaluate('document.body.innerText');
          if (/free disk space|свободное место/i.test(text)) return 'error';
          const ui = await native('menus');
          if (ui.menus.some(m=>m.items.some(i=>/free disk space|свободное место/i.test(i.name)))) {
            return 'dialog';
          }
        },'Web Store installation or reported write failure',45000);
        if (state.status==='error') {
          // Text can already be in the DOM while the store is animating
          // the error into view. Check the actual on-screen message too.
          await waitFor(()=>ctx.page.evaluate(`[...document.querySelectorAll('body *')].some(el=>{
            if (![...el.childNodes].some(node=>node.nodeType===3 &&
                /free disk space|свободное место/i.test(node.textContent))) return false;
            const r=el.getBoundingClientRect();
            const top=document.elementFromPoint(r.x+r.width/2,r.y+r.height/2);
            return r.width>0 && r.height>0 && el.contains(top) &&
              el.checkVisibility({opacityProperty:true,visibilityProperty:true});
          })`),'visible store save error',7000);
          await delay(500);
          state.visible = true;
        }
        await native('menus','store-write-result');
        if (state.status==='dialog') await native('escape');
      });
      assert.equal(check.before,null);
      assert(['error','dialog'].includes(check.status),'Store published a package absent from disk');
      assert.deepEqual(await list(),[]);
      await ctx.go(url);
    }
    await request(env,native,true);
    let installed, result;
    try {
      installed = await waitFor(async()=>(await list()).find(x=>x.id===id && x.enabled),
        'enabled '+name,45000);
    } finally {
      await delay(1500);
      result = await native('menus','store-result');
      ctx.record.afterConsent = await list();
      ctx.record.buttons = await ctx.page.evaluate(
        "[...document.querySelectorAll('button')].map(b=>b.innerText).filter(Boolean).slice(0,10)");
    }
    assert.equal(installed.name,name);
    assert(installed.version);
    ctx.record.installed = installed;
    // A Chromium success bubble can create a second browser window in CEF.
    // Inspect the process before bringing the listing back to the foreground.
    ctx.record.extraWindows = result.menus.map(m=>m.title);
    assert.deepEqual(ctx.record.extraWindows,[],'Unexpected post-install window');
    if (tm || (lite && await ctx.page.evaluate('document.hidden'))) {
      // The store package opens its own welcome tab. Return to the
      // original CM tab before checking its visible listing and consent.
      await native('select-store-tab',undefined,lite?'lite':undefined);
    }
    await ctx.page.call('Page.bringToFront');
    await waitFor(()=>ctx.page.evaluate(`!document.hidden && [...document.querySelectorAll('button')]
      .some(b=>b.innerText.startsWith('Удалить') && b.getClientRects().length)`),
      'Web Store finished installing',15000);
    await delay(500);
    const final = await native('menus','store-finished');
    assert.equal(final.menus.length,0);
  });
  return inspect(ctx,ctx.record.installed.version,peer);
};

exports.restarted = async function restarted(env,installed) {
  const {ctx,out} = env;
  const item = await inspect(ctx,installed.version);
  const {name} = item;
  await withWindow(ctx,out,async native=>{
    await exercisePanel(env,native,item);
    if (process.argv.includes('--write-fault=store')) {
      // Compare the live MV3 action before the idle worker can go away
      // during Chromium's delayed cleanup of superseded directories.
      const fixture = require('./extension-integrity160.cjs');
      const {folder} = fixture.installed(env.data,item);
      ctx.record.cleaned = await fixture.waitForCleanup(folder);
    }
    await nativeUI.command(env,native,item,'remove','store-remove','remove');
    const menu = ctx.record.toolbar.find(x=>x.frame==='store-remove').menus
      .find(m=>m.items.some(i=>i.type==='ControlType.Menu' && i.name===name));
    assert(!menu.items.some(i=>/^(Update from CRX|Обновить из CRX)/.test(i.name)));
    await env.waitFor(async()=>!(await ctx.items()).length,'uninstalled from test profile');
    ctx.record.removed = true;
  });
};
