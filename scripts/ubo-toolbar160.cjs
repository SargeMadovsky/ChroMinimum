// Drive the real CM toolbar in a disposable profile.
const assert = require('node:assert/strict');
const path = require('node:path');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const {setTimeout: delay} = require('node:timers/promises');

function inside([left,top,width,height],[x,y,w,h],label) {
  assert(w>0 && h>0 && x>=left && y>=top && x+w<=left+width && y+h<=top+height,
    label+' outside bounds '+JSON.stringify({left,top,width,height,x,y,w,h}));
}

async function withWindow(ctx,out,steps) {
  const child = spawn('pwsh',[
    '-NoProfile','-NonInteractive','-File',path.join(__dirname,'ubo-toolbar-window.ps1'),
    '-BrowserId',String(ctx.pid),'-Exe',path.resolve(ctx.exe || process.argv[2]),'-Output',out,
    ...(ctx.regular ? ['-Regular'] : []),
  ],{windowsHide:true,stdio:['pipe','pipe','inherit']});
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]();
  let failure;
  child.stdin.on('error',error=>{ failure = error; });
  const exit = new Promise(resolve=>{
    child.once('exit',resolve);
    child.once('error',error=>{ failure = error; resolve(null); });
  });
  const ui = ctx.record.toolbar ||= [];
  const native = async (action='probe',frame,point) => {
    if (failure || !child.stdin.writable) throw failure || Error('Native test input closed');
    // Redirected PowerShell input may use an OEM code page. Preserve UI labels.
    const request = JSON.stringify({action,frame,point}).replace(/[^\x00-\x7f]/g,
      ch=>'\\u'+ch.charCodeAt(0).toString(16).padStart(4,'0'));
    child.stdin.write(request+'\n');
    let timer;
    try {
      const {done,value} = await Promise.race([lines.next(),new Promise((_,reject)=>{
        timer = setTimeout(()=>reject(Error('Timeout in native UI test')),20000);
      })]);
      assert(!done,'Native test process stopped');
      const result = JSON.parse(value);
      ui.push({action,frame,...result});
      assert(!result.error, JSON.stringify(result));
      return result;
    } finally { clearTimeout(timer); }
  };
  try {
    await steps(native);
  } catch (error) {
    await native('probe','ui-failure').catch(()=>{});
    throw error;
  } finally {
    child.stdin.end();
    const timeout = setTimeout(()=>child.kill(),4000);
    const code = await exit;
    clearTimeout(timeout);
    assert.equal(code,0,'Native test process exit ' + (failure?.message || code));
  }
}

function popupState() {
  const panels = chrome.extension.getViews({type:'popup'});
  if (panels.length!==1) return {count:panels.length};
  const panel = panels[0];
  const d = panel.document;
  const button = d.querySelector('#switch');
  const bounds = button?.getBoundingClientRect();
  const x = bounds && bounds.x+bounds.width/2;
  const y = bounds && bounds.y+bounds.height/2;
  return {
    count:1,url:panel.location.href,focused:d.hasFocus(),visibility:d.visibilityState,
    host:Array.from(d.querySelectorAll('#hostname > span'),s=>s.textContent).join('').trim(),
    visible:d.readyState==='complete' && !d.body.classList.contains('loading') &&
      panel.getComputedStyle(d.body).opacity==='1' && !!button?.contains(d.elementFromPoint(x,y)),
    off:d.body?.classList.contains('off'),point:{x,y},
    inTab:d.documentElement.classList.contains('intab'),
    counter:d.querySelector('[data-i18n^="popupBlockedOnThisPage"] + span')?.textContent.trim(),
  };
}

module.exports = async function toolbar({
  mode,launch,boot,origin,installUbo,settings,background,visit,upgradeUbo,trustTransitions,assertPage,readPage,data,packages,signed,
  waitFor,base,log,out,paintIfHidden,capture,checkAfterAll,reports,results,
}) {
  const demo = mode==='ubo-toolbar-demo';
  const control = mode==='ubo-toolbar-control';
  const peer = origin.replace('127.0.0.1','127.0.0.2');
  const url = (phase,site) => site+'/probe?p=toolbar-'+phase+(site===origin?'-ip':'-peer');
  const tabs = bg => bg.evaluate('new Promise(resolve=>chrome.tabs.query({},tabs=>resolve('+
    'tabs.map(t=>({id:t.id,win:t.windowId,url:t.url,active:t.active})))))');
  const selected = async (bg,target) => waitFor(async()=>{
    const tab = (await tabs(bg)).find(t=>t.active && t.url===target);
    return tab && Number.isInteger(tab.id) && tab;
  },'selected native tab '+target,12000);
  const popup = bg => bg.evaluate('('+popupState.toString()+')()');
  const stored = bg => bg.evaluate('new Promise(resolve=>chrome.storage.local.get("netWhitelist",x=>'+
    'resolve((x.netWhitelist||[]).filter(h=>["127.0.0.1","127.0.0.2"].includes(h)))))');
  const badge = (bg,id) => bg.evaluate('new Promise(resolve=>chrome.browserAction.getBadgeText({tabId:'+id+'},resolve))');
  const counters = (bg,id) => bg.evaluate(`(()=>{
    const store = self.µBlock.pageStoreFromTabId(${id});
    return {host:store.tabHostname,blocked:store.counts.blocked.any,
      scripts:store.counts.blocked.script,allowed:store.counts.allowed.any,
      pending:!!store.badgeTimer,context:self.µBlock.filteringContext.tabId};
  })()`);
  let serial = 0;
  async function command(page,cmd) {
    await page.evaluate('document.title='+JSON.stringify('ChroMinimum test tabs '+cmd+'#'+(++serial)));
  }
  async function checkButton(native,name,visible) {
    const state = await native('probe',name);
    log({name,...state});
    assert(state.address,'The CM address field must be visible to UI Automation');
    assert.equal(state.controls.length,visible?1:0,'toolbar button count for '+name);
    if (visible) {
      const b = state.controls[0];
      assert(b.enabled);
      const size = 32*state.dpi/96;
      assert(Math.abs(b.bounds[2]-size)<=2 && Math.abs(b.bounds[3]-size)<=2,'toolbar dimensions');
      assert(b.bounds[0]>state.address[0]+state.address[2]);
    }
    return (state.main[2]-state.address[2])*96/state.dpi;
  }
  async function completedRequests(ctx,filtered) {
    const text = await ctx.page.evaluate('document.getElementById("network").textContent');
    const count = filtered ? 2 : 4;
    assert(text.endsWith(' · '+count+(ctx.record.locale==='ru'?' из 4':' of 4')),text);
    return count;
  }
  async function navigate(ctx,bg,phase,site,filtered) {
    await visit(ctx,'toolbar-'+phase+(site===origin?'-ip':'-peer'),filtered,site);
    const page = ctx.record.pages.at(-1);
    assertPage(page,filtered);
    page.completed = await completedRequests(ctx,filtered);
    const tab = await selected(bg,url(phase,site));
    const expected = filtered ? '2' : '';
    const view = {phase,id:tab.id,expected,first:await counters(bg,tab.id)};
    (ctx.record.counts ||= []).push(view);
    // Keep the two-block requirement even on a stale badge. Capture the
    // extension's actual popup as evidence before failing the full run.
    await waitFor(async()=>(await badge(bg,tab.id))===expected,'badge for '+phase,9000)
      .catch(error=>{ view.error=error.message; });
    view.value = await badge(bg,tab.id);
    view.final = await counters(bg,tab.id);
    log(view);
    checkAfterAll('count-'+phase,()=>{
      assert(!view.error,view.error);
      assert.equal(view.value,expected);
      assert.equal(view.final.blocked,filtered?2:0);
    });
    return tab;
  }

  async function clickInPopup(target,point) {
    for (const type of ['mousePressed','mouseReleased']) {
      await target.call('Input.dispatchMouseEvent',{type,...point,button:'left',clickCount:1});
    }
  }
  async function refreshFromPopup(ctx,target,bg,tab,wasOff,row) {
    const point = await waitFor(()=>target.evaluate(`(()=>{
      const btn=document.querySelector('body.needReload #refresh');
      if (!btn) return false;
      const r=btn.getBoundingClientRect(),x=r.x+r.width/2,y=r.y+r.height/2;
      return btn.contains(document.elementFromPoint(x,y)) && {x,y};
    })()`),'uBO refresh action',6000);
    const phase = new URL(tab.url).searchParams.get('p');
    const others = await tabs(bg);
    const start = results.http.length;
    const time = await ctx.page.evaluate('performance.timeOrigin');
    await clickInPopup(target,point);
    // An actual document reload must come from the extension, with no
    // Page.navigate or page script acting on its behalf.
    await waitFor(()=>ctx.page.evaluate('performance.timeOrigin>'+time+
      ' && document.readyState==="complete" && !!window.replies').catch(()=>false),
    'popup reloaded selected tab',15000);
    if (wasOff) await waitFor(()=>ctx.page.evaluate(
      'document.querySelector(".cm-lab-promoted").getClientRects().length===0 && '+
      '!document.querySelector("#gate").classList.contains("cm-gated")'),'new filters');
    await delay(300);
    row.reload = {phase,received:results.http.slice(start).filter(h=>h.phase===phase).map(h=>h.asset).sort(),
      ...await ctx.page.evaluate('('+readPage.toString()+')()')};
    log({reload:row.reload});
    assertPage(row.reload,wasOff);
    row.reload.completed = await completedRequests(ctx,wasOff);
    assert.deepEqual(await tabs(bg),others);
    await waitFor(async()=>(await badge(bg,tab.id))===(wasOff?'2':''),'badge after popup reload',9000);
    row.reloadedBadge = await badge(bg,tab.id);
  }

  async function show(ctx,native,bg,tab,name,off,change=false,count=2) {
    const before = await tabs(bg);
    assert.deepEqual(await selected(bg,tab.url),tab);
    assert.equal((await popup(bg)).count,0);
    const row = {name,tab,off,change,tabCount:before.length,badge:await badge(bg,tab.id)};
    (ctx.record.popups ||= []).push(row);
    row.totals = await counters(bg,tab.id);
    const expected = base()+'popup-fenix.html?tabId='+tab.id;
    const hostname = new URL(tab.url).hostname;
    const start = performance.now();
    const click = await native('click');
    const panel = await waitFor(async()=>{
      row.panel = await popup(bg);
      return row.panel.visible && row.panel;
    },'real extension popup ready for '+name,12000);
    row.observedMs = Math.round(performance.now()-start);
    assert.equal(panel.url,expected);
    assert.equal(panel.host,hostname);
    assert.equal(panel.off,off);
    assert.equal(panel.inTab,false);
    assert.deepEqual(await tabs(bg),before,'popup must not open or select another tab');
    assert.equal((await stored(bg)).includes(hostname),off);
    const shown = await native('probe',name);
    row.actionTitle = shown.controls[0].name;
    checkAfterAll('panel-'+name,()=>{
      assert.equal(row.badge,off?'':String(count));
      assert.equal(row.totals.blocked,off?0:count);
      assert.equal(Number.parseInt(panel.counter,10),off?0:count);
      assert.equal(row.actionTitle,off?'uBlock Origin (off)':'uBlock Origin ('+count+')');
    });
    assert.equal(shown.children.length,1,'expected one owned popup window');
    const [bx,by,bw,bh] = click.controls[0].bounds;
    const [px,py,pw,ph] = shown.children[0];
    if (process.argv.slice(6).includes('--check-position')) inside(shown.work,shown.children[0],'uBO popup');
    assert(px<bx+bw && px+pw>bx && py>=by && py<by+3*bh && ph>bh,'popup anchored under the button');
    log(row);
    if (!change) return;
    const target = await ctx.target(t=>t.url===panel.url,'popup target for native input');
    try {
      row.frameRequests = await paintIfHidden(target);
      await capture(target,name+'-contents');
      await clickInPopup(target,panel.point);
      await waitFor(async()=>{
        row.after = await popup(bg);
        row.trusted = await stored(bg);
        return row.after.off===!off && row.trusted.includes(hostname)===!off;
      },'uBO power switch and saved site choice',12000);
      assert.deepEqual(row.trusted,off?[]:[hostname]);
      assert.deepEqual(await tabs(bg),before);
      log({name,trusted:row.trusted});
      await refreshFromPopup(ctx,target,bg,tab,off,row);
    } finally { target.close(); }
  }
  async function closed(native,bg,how) {
    if (how==='escape') {
      const ready = await waitFor(async()=>{
        const panel = await popup(bg);
        return panel.count===1 && panel.focused && panel.visibility==='visible' && panel;
      },'popup keyboard focus before Escape',4500);
      assert.equal(ready.focused,true);
    }
    if (how) await native(how);
    await waitFor(async()=>(await popup(bg)).count===0,'popup closed by '+(how||'tab switch'),6000);
    await waitFor(async()=>(await native()).children.length===0,'native window destroyed');
  }

  async function openPeer(ctx,native,bg,a) {
    // Exercise exactly the link offered by the manual preview.
    const link = await ctx.page.evaluate(`(()=>{
      const a = document.querySelector('a[href]');
      const r = a.getBoundingClientRect();
      return {url:a.href,x:devicePixelRatio*(r.x+r.width/2),
        bottom:devicePixelRatio*(innerHeight-r.y-r.height/2)};
    })()`);
    assert.equal(link.url,url('demo',peer));
    await native('link',null,link);
    const second = await ctx.target(t=>t.type==='page' && t.url===link.url,'second CM tab');
    await selected(bg,a.url);
    await command(ctx.page,'activate:1');
    await selected(bg,link.url);
    const peerCtx = {...ctx,page:second,go:async dest=>{
      await second.call('Page.navigate',{url:dest});
      await waitFor(()=>second.evaluate('location.href==='+JSON.stringify(dest)+
        ' && document.readyState==="complete"'),'second CM site',20000);
    }};
    return {second,peerCtx};
  }
  function frameProbe() {
    return new Promise(resolve=>{
      const calls = [];
      const cancelled = requestAnimationFrame(t=>calls.push(['cancelled',t]));
      cancelAnimationFrame(cancelled);
      requestAnimationFrame(t=>{
        calls.push(['first',t]);
        requestAnimationFrame(t=>calls.push(['next',t]));
      });
      requestAnimationFrame(t=>calls.push(['same',t]));
      setTimeout(()=>resolve({calls,timeline:document.timeline.currentTime}),600);
    });
  }
  async function lateInBackground(ctx,native,bg,a) {
    const {second,peerCtx} = await openPeer(ctx,native,bg,a);
    const b = await navigate(peerCtx,bg,'active',peer,true);
    assert.equal(b.win,a.win);
    assert.notEqual(b.id,a.id);
    await ctx.page.evaluate('document.title=location.hostname');
    const before = await tabs(bg);
    const response = await ctx.page.evaluate('fetch("/cm-lab-deny-data?p=toolbar-hidden")'+
      '.then(r=>r.text()).catch(e=>e.name)');
    assert.equal(response,'TypeError');
    await delay(2000);
    assert(!results.http.some(h=>h.phase==='toolbar-hidden'));
    assert.deepEqual(await tabs(bg),before);
    const activeTitle = (await native('probe','still-second')).controls[0].name;
    const hidden = ctx.record.late.hidden = {
      back:{id:a.id,store:await counters(bg,a.id),badge:await badge(bg,a.id)},
      front:{id:b.id,store:await counters(bg,b.id),badge:await badge(bg,b.id),activeTitle},
    };
    log(hidden);
    checkAfterAll('late-hidden',()=>{
      assert.equal(hidden.back.store.blocked,6);
      assert.equal(hidden.front.store.blocked,2);
      assert.equal(hidden.back.store.pending,false);
      assert.equal(hidden.front.store.pending,false);
      assert.equal(hidden.back.badge,'6');
      assert.equal(hidden.front.badge,'2');
      assert.equal(activeTitle,'uBlock Origin (2)');
    });
    await show(ctx,native,bg,b,'still-second-panel',false);
    await command(second,'activate:0');
    await selected(bg,a.url);
    await closed(native,bg);
    await second.evaluate('document.title=location.hostname');
    await show(ctx,native,bg,a,'back-to-first',false,false,6);
    await closed(native,bg,'escape');
  }

  async function checkWarning(ctx,result,kind,native) {
    const notice = await ctx.target(t=>t.type==='page' && t.url==='chrominimum://blocked/',
      'local warning for the extension-created '+kind);
    try {
      await waitFor(()=>notice.evaluate('document.readyState==="complete" && !!document.querySelector("h1")'),
        'local warning rendered');
      result.warning = await notice.evaluate('location.href');
      result.heading = await notice.evaluate('document.querySelector("h1").textContent.trim()');
      assert.equal(result.heading,ctx.record.locale==='ru'?'Переход заблокирован':'Navigation blocked');
      assert.equal(results.localProtection.requests,0,'Blocked host reached the fixture');
      result.visibility = await notice.evaluate('document.visibilityState');
      assert(await notice.evaluate(`(() => {
        const heading=document.querySelector('h1');
        const rect=heading.getBoundingClientRect();
        return heading.checkVisibility({opacityProperty:true,visibilityProperty:true}) &&
          rect.width>0 && rect.height>0 && rect.top>=0 && rect.bottom<=innerHeight;
      })()`), 'Expected visible warning text inside the viewport');
      if (native) {
        // Keep the first native sample, then record a second without CDP
        // requesting a frame. Capture the page itself only afterwards.
        await delay(900);
        await native('menus','blocked-window-later');
        if (process.argv.includes('--check-covered-warning')) {
          assert.equal(result.visibility,'visible','Covered active page should be painted');
          assert(await notice.evaluate('performance.getEntriesByName("first-paint").length>0'),
            'Missing first paint of the covered warning');
        }
        await capture(notice,'blocked-window-page');
        await native('menus','blocked-window-painted');
      }
      log(result);
    } finally { notice.close(); }
  }

  // Exercise chrome.windows.create from the signed MV2 background page.
  async function extensionWindows(ctx,bg,native,control,protection) {
    const original=await tabs(bg);
    assert.equal(original.length,1);
    const [first]=original;
    const call=(method,...args)=>bg.evaluate('new Promise(resolve=>chrome.windows.'+
      method+'('+args.map(x=>JSON.stringify(x)).join(',')+
      ',w=>resolve(chrome.runtime.lastError?{error:chrome.runtime.lastError.message}:w||true)))');
    // Resolve the original HWND before the first new window can take focus.
    await native('probe','before-create');
    const cases=protection ? ['blocked-window'] : ['inactive','normal','popup','multiple','empty'];
    if(!control && !protection) {
      cases.push('opener','extension');
      for(const options of [{tabId:first.id},{left:-100000,top:-100000,width:800,height:600}]) {
        const result=await call('create',options);
        assert(result.error,JSON.stringify(result));
        (ctx.record.windowErrors ||= []).push(result.error);
        assert.deepEqual((await tabs(bg)).map(t=>t.id),[first.id]);
      }
    }
    for(const name of cases) {
      const type=name==='popup'?'popup':'normal';
      const target=protection?protection.url:name==='extension'?first.url:origin+'/?extension-window='+name;
      if(name==='extension') assert(target.startsWith('chrome-extension://'));
      const urls=name==='multiple'?[target,target+'-2']:name==='empty'?[]:[target];
      const options={type,width:840,height:580,left:60,top:60};
      let before;
      if(name==='inactive') {
        options.focused=false;
        await waitFor(async()=>!(await native('menus')).menus.some(m=>m.bounds[2]>300 &&
          m.bounds[3]>200),'previous window closed');
        await ctx.page.call('Page.bringToFront');
        await call('update',first.win,{focused:true});
        before=await native('remember-foreground');
        await waitFor(async()=>(await call('get',first.win,{})).focused,'original window focused');
      }
      if(name==='opener') options.setSelfAsOpener=true;
      if(urls.length) options.url=urls.length===1?urls[0]:urls;
      const w=await call('create',options);
      assert(Number.isInteger(w.id) && w.id>0 && w.id!==first.win,JSON.stringify(w));
      const record={name,original:first.win,id:w.id,type:w.type,initialFocus:w.focused};
      (ctx.record.extensionWindows ||= []).push(record);
      try {
        const current=await waitFor(async()=>{
          const info=await call('get',w.id,{populate:true});
          return info.tabs?.length && info.tabs.every(t=>t.status==='complete' &&
            (protection ? t.url==='chrominimum://blocked/' :
             !urls.length || (name==='extension'?t.url===target:t.title==='Local extensions test'))) && info;
        },'extension window loaded');
        record.tabs=current.tabs.map(t=>({id:t.id,url:t.url,active:t.active}));
        await delay(350);
        const state=await native('menus','created-'+name);
        if(protection) await checkWarning(ctx,protection.window={},'window',native);
        const other=state.menus.filter(m=>m.bounds[2]>300 && m.bounds[3]>200);
        record.titles=other.map(m=>m.title);
        assert.equal(other.length,1,JSON.stringify(record));
        record.bounds=other[0].bounds;
        const names=other[0].items.map(i=>i.name);
        record.shell=names.some(n=>/^(Расширения|Extensions)$/.test(n)) &&
          names.some(n=>/^uBlock Origin\b/.test(n)) && !/Chromium/.test(other[0].title);
        assert.equal(w.type,type);
        record.focused=current.focused;
        if(name==='inactive') {
          record.wasForeground=before.foreground;
          record.sameForeground=state.sameForeground;
          record.originalForeground=state.foreground;
          record.laterFocus=(await call('get',w.id,{})).focused;
          record.originalFocused=(await call('get',first.win,{})).focused;
          assert.equal(w.focused,false,JSON.stringify(record));
          assert.equal(current.focused,false,JSON.stringify(record));
          assert.equal(record.laterFocus,false);
          assert(state.sameForeground && state.foreground===before.foreground &&
            record.originalFocused,JSON.stringify(record));
        }
        assert.equal(current.width,options.width);
        assert.equal(current.height,options.height);
        if(!control) {
          assert.match(other[0].title,/ChroMinimum/);
          const address=other[0].items.find(i=>i.address!==undefined);
          assert(address,'Missing address field');
          record.address=address.address;
          if(protection) assert.equal(record.address,protection.window.warning);
          else if(urls.length && name!=='extension') assert(record.address.includes('?extension-window='+name));
          if(!urls.length) assert.equal(current.tabs[0].url,'about:blank');
        }
        assert.equal(current.type,type);
        assert.equal(current.tabs.length,urls.length||1);
        assert(current.tabs.every(t=>t.windowId===w.id));
        if(urls.length) assert.deepEqual(record.tabs.map(t=>t.url),protection?[protection.window.warning]:urls);
        assert(current.tabs[0].active);
        assert.equal(record.shell,!control,JSON.stringify(record));
        const resize=await call('update',w.id,{width:910,height:620});
        assert.equal(resize.id,w.id,JSON.stringify(resize));
        record.resized=[resize.width,resize.height];
        assert.deepEqual(record.resized,[910,620]);
      } finally {
        assert.equal(await call('remove',w.id),true);
        await waitFor(async()=>{
          const after=await tabs(bg);
          return after.length===1 && after[0].active && after[0].id===first.id &&
            after[0].win===first.win && after[0].url===first.url;
        },'original tab after window removal');
        if(protection?.window) {
          await waitFor(async()=>!(await native('menus')).menus.some(m=>m.bounds[2]>300 &&
            m.bounds[3]>200),'blocked window closed');
          protection.window.returned=true;
        }
      }
    }
  }

  // Neither an inactive request nor a foreground one may spawn a new browser.
  async function extensionTabs(ctx,bg,native,protection) {
    const original = await tabs(bg);
    assert.equal(original.length,1,'Expected one initial CM tab');
    const [first] = original;
    assert(first.active);
    for(const active of protection ? [true] : [false,true]) {
      const name = protection ? 'blocked' : active ? 'foreground' : 'background';
      const target = protection ? protection.url : origin+'/?extension-tab='+name;
      const options = {url:target,active,openerTabId:first.id};
      const created = await bg.evaluate('new Promise(resolve=>chrome.tabs.create('+
        JSON.stringify(options)+',t=>resolve(t?{id:t.id,win:t.windowId,active:t.active}:'+
        '{error:chrome.runtime.lastError?.message})))');
      assert.equal(created.win,first.win,JSON.stringify(created));
      assert.equal(created.active,active);
      if (protection) {
        await checkWarning(ctx,protection,'tab');
      } else {
        await waitFor(()=>bg.evaluate('new Promise(resolve=>chrome.tabs.get('+created.id+
          ',t=>resolve(t?.status==="complete" && t.title==="Local extensions test")))'),
          'local extension fixture loaded');
      }
      const list = await waitFor(async()=>{
        const items=await tabs(bg);
        return items.some(t=>t.id===created.id && t.url===(protection?.warning || target)) && items;
      },'extension tab loaded');
      assert.equal(list.length,2);
      assert.deepEqual(list.filter(t=>t.active).map(t=>t.id),[active?created.id:first.id]);
      const state=await native('menus','api-'+name);
      assert(!state.menus.some(m=>/Chromium/.test(m.title)),'Unexpected Chromium window');
      (ctx.record.extensionTabs ||= []).push({active,original:first.id,created,list});
      await bg.evaluate('new Promise(resolve=>chrome.tabs.remove('+created.id+',()=>resolve(true)))');
      await waitFor(async()=>{
        const after=await tabs(bg);
        return after.length===1 && after[0].active && after[0].id===first.id;
      },'return to original tab');
    }
  }

  const setup = async ctx=>{
    await ctx.webui();
    const bg = await installUbo(ctx);
    // Keep the default badge on. Apply identical filters to both sites.
    await settings(ctx,bg,true);
    await delay(1500);
    return bg;
  };
  if (demo) {
    await launch(true,setup);
    await launch(true,null,null,url('demo',origin));
    results.presentation = Object.fromEntries([...reports].map(([k,v])=>[k,JSON.parse(v)]));
    log({presentation:results.presentation});
    return;
  }
  if (process.argv.slice(6).some(f=>['--check-extension-windows','--window-control'].includes(f))) {
    await launch(true,async ctx=>{
      const bg=await setup(ctx);
      await withWindow(ctx,out,native=>extensionWindows(ctx,bg,native,
        process.argv.slice(6).includes('--window-control')));
    });
    return;
  }
  if (mode.startsWith('ubo-toolbar-install-')) {
    await launch(true,async ctx=>{
      const bg = await setup(ctx);
      await withWindow(ctx,out,async native=>{
        if (process.argv.slice(6).includes('--check-extension-tabs')) {
          await extensionTabs(ctx,bg,native);
        }
        const tab = await navigate(ctx,bg,'local-install',origin,true);
        await show(ctx,native,bg,tab,'local-first',false);
        await closed(native,bg,'escape');
      });
    });
    if (signed && mode.endsWith('-crx')) {
      const upgrade = await upgradeUbo();
      await launch(true,async ctx=>{
        await upgrade(ctx);
        const bg = await background(ctx);
        await settings(ctx,bg,false);
        await withWindow(ctx,out,async native=>{
          if (results.localProtection) {
            await extensionTabs(ctx,bg,native,results.localProtection);
            const check = ui => extensionWindows(ctx,bg,ui,false,results.localProtection);
            if (process.argv.includes('--check-covered-warning')) {
              const {withCoveredWarning} = require('./test-occlusion.cjs');
              await withCoveredWarning(ctx.pid,out,native,check);
            } else await check(native);
          }
          const tab = await navigate(ctx,bg,'local-update',origin,true);
          await show(ctx,native,bg,tab,'updated',false);
          await closed(native,bg,'escape');
        });
      });
    }
    await launch(true,ctx=>withWindow(ctx,out,async native=>{
      if (signed) await require('./signed-install160.cjs').checkUbo(ctx);
      const bg = await background(ctx);
      if (signed) await settings(ctx,bg,false);
      const tab = await navigate(ctx,bg,'local-restart',peer,true);
      await show(ctx,native,bg,tab,'local-again',false);
      await closed(native,bg,'escape');
      if (process.argv.slice(6).includes('--manage')) {
        const menu = require('./signed-install160.cjs');
        const access = key=>menu.site({ctx,waitFor},native,'ubo',key,'filter-'+key);
        await access('click');
        await visit(ctx,'toolbar-blocked-peer',false,peer);
        await visit(ctx,'toolbar-blocked-ip',false,origin);
        await access('site');
        await visit(ctx,'toolbar-one-ip',true,origin);
        await visit(ctx,'toolbar-other-peer',false,peer);
        await access('all');
        await visit(ctx,'toolbar-both-peer',true,peer);
        await visit(ctx,'toolbar-both-ip',true,origin);
      }
      const cycleTrust = process.argv.slice(6).find(f=>f.startsWith('--cycle-trust='));
      if (cycleTrust || process.argv.slice(6).includes('--check-trust')) {
        await visit(ctx,'trust-initial',true,origin);
        await trustTransitions(ctx,bg,cycleTrust?Number(cycleTrust.split('=')[1]):0);
      }
      if (results.updateRecovery || process.argv.slice(6).some(f=>
          ['--write-fault=update','--write-fault=update-close','--write-fault=install'].includes(f))) {
        const {ubo} = require('./signed-install160.cjs').nativeUI;
        const {installed,waitForCleanup} = require('./extension-integrity160.cjs');
        const {folder} = installed(data,ubo);
        const recovery = results.updateRecovery || (results.writeRecovery = {});
        recovery.active = path.basename(folder);
        recovery.cleaned = await waitForCleanup(folder);
        log(recovery);
      }
    }));
    return;
  }
  if (mode==='ubo-toolbar-menu') {
    return require('./extensions-menu160.cjs')({
      data,launch,setup,origin,peer,visit,background,popup,closed,waitFor,log,
      window:(ctx,steps)=>withWindow(ctx,out,steps),
    });
  }
  if (mode==='ubo-toolbar-cost') {
    for (const phase of ['first','repeat','warm']) await boot('boot-cost-'+phase,true,false);
    return;
  }
  if (mode==='ubo-toolbar-empty') {
    // Same lab switch and pages on the two binaries, no installed extensions.
    await boot('boot-empty-first',true,false);
    await boot('boot-empty-repeat',true,false);
    await boot('boot-empty-off',false,false);
    return;
  }
  if (mode==='ubo-toolbar-startup') {
    // Identical setup and first navigations for both builds. Never start
    // UI Automation or attach DevTools to the measured processes.
    await launch(true,setup);
    await boot('boot-toolbar',true,true);
    await boot('boot-toolbar-repeat',true,true);
    await boot('boot-toolbar-opt-out',false,false);
    return;
  }
  if (process.argv.slice(6).includes('--late')) {
    await launch(true,setup);
    await launch(true,ctx=>withWindow(ctx,out,async native=>{
      const bg = await background(ctx);
      const tab = await navigate(ctx,bg,'late',origin,true);
      const read = async () => ({
        store:await counters(bg,tab.id),badge:await badge(bg,tab.id),
        document:await bg.evaluate('({state:document.visibilityState,timeline:document.timeline.currentTime})'),
      });
      await delay(1800);
      ctx.record.late = {before:await read(),events:[]};
      const steps = ['one','two','three'];
      for (const [i,step] of steps.entries()) {
        const phase = 'toolbar-after-'+step;
        const response = await ctx.page.evaluate('fetch("/cm-lab-deny-data?p='+phase+
          '").then(r=>r.text()).catch(e=>e.name)');
        assert.equal(response,'TypeError');
        await delay(2000);
        const observation = {phase,expected:3+i,...await read()};
        if (!control) observation.title = (await native()).controls[0].name;
        ctx.record.late.events.push(observation);
        log(observation);
        assert(!results.http.some(h=>h.phase===phase),'late request reached the server');
        checkAfterAll(phase,()=>{
          assert.equal(observation.store.blocked,3+i);
          assert.equal(observation.badge,String(3+i));
          if (!control) assert.equal(observation.title,'uBlock Origin ('+(3+i)+')');
        });
      }
      await checkButton(native,'late-badge',!control);
      if (!control) {
        await show(ctx,native,bg,tab,'late-panel',false,false,5);
        await closed(native,bg,'escape');
        const frame = ctx.record.late.frame = await bg.evaluate('('+frameProbe.toString()+')()');
        log(frame);
        checkAfterAll('background-frame',()=>{
          assert.deepEqual(frame.calls.map(c=>c[0]),['first','same','next']);
          assert(frame.calls[0][1]>0 && frame.calls[0][1]===frame.calls[1][1]);
          assert(frame.calls[2][1]>frame.calls[0][1] && frame.timeline>=frame.calls[2][1]);
          for (const e of ctx.record.late.events) assert.equal(e.store.pending,false);
        });
        await lateInBackground(ctx,native,bg,tab);
      }
    }));
    return;
  }
  let emptyWidth;
  const hidden = async (native,name)=>{
    const menu = (await native()).extensions.length;
    if (name==='no-opt-in') assert.equal(menu,0);
    const width = await checkButton(native,name,false) - 36*menu;
    if (emptyWidth===undefined) emptyWidth=width;
    assert(Math.abs(width-emptyWidth)<=2,'hidden action must release the toolbar space');
  };
  await launch(true,ctx=>withWindow(ctx,out,async native=>{
    await hidden(native,'before-install');
    const bg = await setup(ctx);
    // The unmodified popup renders an empty label when pageDomain is empty.
    // Confirm this case before checking both displayed IP hostnames exactly.
    ctx.record.domains = await bg.evaluate(`(async()=>{
      const {domainFromHostname} = await import(chrome.runtime.getURL('js/uri-utils.js'));
      return ['localhost','127.0.0.1','127.0.0.2'].map(h=>domainFromHostname(h));
    })()`);
    log({domains:ctx.record.domains});
    assert.deepEqual(ctx.record.domains,['','127.0.0.1','127.0.0.2']);
    const a = await navigate(ctx,bg,'installed',origin,true);
    const width = await checkButton(native,'installed',!control);
    const menu = (await native()).extensions.length;
    assert(Math.abs(width-emptyWidth-36*menu-(control?0:36))<=2,'address field width');
    if (!control) {
      await show(ctx,native,bg,a,'first',false);
      await closed(native,bg,'escape');
    }
  }));
  await launch(true,ctx=>withWindow(ctx,out,async native=>{
    const bg = await background(ctx);
    const a = await navigate(ctx,bg,'primary',origin,true);
    await checkButton(native,'restored',!control);
    const {second,peerCtx} = await openPeer(ctx,native,bg,a);
    const b = await navigate(peerCtx,bg,'second',peer,true);
    assert.equal(b.win,a.win);
    assert.notEqual(b.id,a.id);
    assert.equal((await tabs(bg)).length,2);
    await ctx.page.evaluate('document.title=location.hostname');
    if (control) {
      await hidden(native,'control-second');
      await command(second,'activate:0');
      await selected(bg,a.url);
      await hidden(native,'control-first');
      return;
    }
    await show(ctx,native,bg,b,'second',false);
    await command(second,'activate:0');
    await selected(bg,a.url);
    await closed(native,bg);
    await second.evaluate('document.title=location.hostname');
    await show(ctx,native,bg,a,'primary',false,true);
    await closed(native,bg,'escape');
    const trusted = await navigate(ctx,bg,'allowed',origin,false);
    assert.equal(trusted.id,a.id);
    await show(ctx,native,bg,trusted,'allowed',true);
    await closed(native,bg,'click');
    await command(ctx.page,'activate:1');
    await selected(bg,b.url);
    const protectedSite = await navigate(peerCtx,bg,'unaffected',peer,true);
    assert.equal(protectedSite.id,b.id);
    await ctx.page.evaluate('document.title=location.hostname');
    await show(ctx,native,bg,protectedSite,'unaffected',false);
    await closed(native,bg,'escape');
    await command(second,'close:0');
    await waitFor(async()=>(await tabs(bg)).length===1,'original tab closed');
    await second.evaluate('document.title=location.hostname');
    await show(ctx,native,bg,protectedSite,'survivor',false);
    await closed(native,bg,'escape');
  }));

  if (control) return;
  await launch(true,ctx=>withWindow(ctx,out,async native=>{
    const bg = await background(ctx);
    const a = await navigate(ctx,bg,'saved',origin,false);
    await show(ctx,native,bg,a,'saved',true,true);
    await closed(native,bg,'escape');
    const on = await navigate(ctx,bg,'enabled',origin,true);
    await show(ctx,native,bg,on,'enabled',false);
    await closed(native,bg,'escape');
    await ctx.webui();
    const id = ctx.record.background.id;
    const enable = async yes=>{
      await ctx.page.evaluate('chrome.management.setEnabled('+JSON.stringify(id)+','+yes+')');
      await waitFor(async()=>(await ctx.items()).find(x=>x.id===id)?.state===(yes?'ENABLED':'DISABLED'),
        'extension enabled = '+yes,12000);
    };
    await enable(false);
    await visit(ctx,'toolbar-disabled-ip',false);
    await hidden(native,'disabled');
    await ctx.webui();
    await enable(true);
    const resumed = await background(ctx);
    const relaunch = await navigate(ctx,resumed,'reloaded',peer,true);
    await show(ctx,native,resumed,relaunch,'reloaded',false);
    await closed(native,resumed,'escape');
  }));
  await launch(false,ctx=>withWindow(ctx,out,async native=>{
    await visit(ctx,'toolbar-no-opt-in-ip',false);
    await hidden(native,'no-opt-in');
  }));
};

module.exports.withWindow = withWindow;
module.exports.inside = inside;
