// Real Views menu, no direct writes to extension permissions or pins.
// The only writes through chrome://extensions are the two unpacked installs.
const assert = require('node:assert/strict');
const {setTimeout:delay} = require('node:timers/promises');

module.exports = async function testMenu({
  data,launch,setup,origin,peer,visit,background,popup,closed,waitFor,log,window,
}) {
  const {mv3} = require('./extension-fixtures.cjs')(data);
  let mv3Id;
  const ubo = 'uBlock Origin';
  const probe = 'CM mv3';
  const names = [ubo,probe];
  const action = {open:0,pin:1,click:2,site:3,all:4};
  const run = steps=>launch(true,ctx=>window(ctx,async native=>{
    const ru = ctx.record.locale==='ru';
    const pins = async (wantUbo,wantMv3,frame)=>{
      const state = await native('probe',frame);
      log({frame,...state});
      assert.equal(state.extensions.length,1);
      assert.equal(state.extensions[0].name,ru?'Расширения':'Extensions');
      assert.equal(state.controls.length,+wantUbo);
      assert.equal(state.mv3.length,+wantMv3);
      const buttons = [...state.controls,...state.mv3,...state.extensions]
        .sort((a,b)=>a.bounds[0]-b.bounds[0]);
      let x = state.address[0]+state.address[2];
      for (const {bounds:[left,,width]} of buttons) {
        assert(left>=x && Math.abs(width*96/state.dpi-32)<=2,'toolbar overlap');
        x = left+width;
      }
      return state;
    };
    const key = async code=>{ await native('key',undefined,code); await delay(80); };
    const choose = async (extension,command,frame)=>{
      // Like a physical menu, Views dismisses on loss of foreground. Retry
      // only before sending any command and only after observing dismissal.
      let entries;
      for (let attempt=0;attempt<3;attempt++) {
        await ctx.page.call('Page.bringToFront');
        await delay(550);
        await native('extensions');
        await delay(220);
        const top = await native('menus',frame+'-list');
        if (!top.foreground && !top.menus.length) {
          ctx.record.focusLosses = (ctx.record.focusLosses || 0)+1;
          continue;
        }
        // Views skips disabled titles but selects the new Manage extensions command.
        const commands = top.menus.flatMap(m=>m.items)
          .filter(i=>i.type==='ControlType.MenuItem' && i.enabled).map(i=>i.name);
        const labels = commands.filter(n=>names.includes(n));
        log({frame,labels,menus:top.menus});
        assert.deepEqual([...labels].sort(),(mv3Id ? [...names] : [ubo]).sort());
        const index = commands.indexOf(extension);
        assert(index>=0,extension);
        await key(36);
        for (let i=0;i<index;i++) await key(40);
        await key(39);
        await delay(220);
        entries = await native('menus',frame);
        if (entries.foreground || entries.menus.length) break;
        ctx.record.focusLosses = (ctx.record.focusLosses || 0)+1;
      }
      assert(entries,'No foreground menu');
      log({frame,entries:entries.menus});
      const items = entries.menus.flatMap(m=>m.items);
      const expected = (ru ? ['Открыть','Закрепить на панели','По нажатию','На этом сайте','На всех сайтах']
        : ['Open','Pin to toolbar','On click','On this site','On all sites'])[action[command]];
      assert(items.some(i=>i.enabled && i.name===expected),'Missing menu command '+expected);
      if (command==='pin' && extension===probe && frame==='restricted') {
        assert(!items.some(i=>['On all sites','На всех сайтах'].includes(i.name)));
      }
      for (let i=0;i<action[command];i++) await key(40);
      await key(13);
      await delay(500);
      if (['click','site','all'].includes(command)) {
        const dialog = await native('menus',frame+'-after');
        if (dialog.menus.some(m=>m.items.some(i=>['Отмена','Cancel'].includes(i.name)))) {
          // Decline the optional reload. Every assertion uses a new navigation.
          await native('escape');
          await waitFor(async()=>(await native()).children.length===0,'closed reload prompt');
        }
      }
    };
    const check = async (phase,expected,site=origin)=>{
      await visit(ctx,'toolbar-menu-'+phase+(site===origin?'-ip':'-peer'),expected,site);
    };
    await steps({ctx,native,pins,choose,check});
  }));
  await run(async ({ctx,native,pins,choose,check})=>{
    const bg = await setup(ctx);
    await check('before',true);
    const initial = await pins(true,false,'fresh');
    await choose(ubo,'pin','unpin');
    const unpinned = await pins(false,false,'unpinned');
    assert(Math.abs((unpinned.address[2]-initial.address[2])*96/initial.dpi-36)<=2);
    await choose(ubo,'open','unpin-open');
    const panel = await waitFor(async()=>{
      const view = await popup(bg);
      return view.visible && view.host==='127.0.0.1' && view;
    },'popup from menu');
    assert(!panel.inTab);
    ctx.record.unpinnedPopup = panel;
    await closed(native,bg,'escape');
    await choose(ubo,'click','revoke');
    await check('withheld',false);
    await check('withheld-second',false,peer);
  });
  await run(async ({ctx,native,pins,choose,check})=>{
    await background(ctx,[]);
    await check('restart',false);
    await pins(false,false,'still-unpinned');
    await choose(ubo,'site','grant-site');
    await check('one',true);
    await check('other',false,peer);
    await choose(ubo,'pin','repin');
    await pins(true,false,'repinned');
    await ctx.webui();
    const item = await ctx.install(mv3);
    assert.equal(item?.state,'ENABLED');
    mv3Id = item.id;
    await check('restricted',false,peer);
    const automatic = (await native()).mv3.length===1;
    await pins(true,automatic,'mv3-installed');
    await choose(probe,'pin','restricted');
    if (automatic) {
      await pins(true,false,'mv3-unpinned');
      await choose(probe,'pin','pin-mv3');
    }
    await pins(true,true,'both');
    await native('narrow');
    await delay(400);
    const small = await pins(true,true,'narrow');
    assert(small.main[2]*96/small.dpi<800);
    await native('mv3');
    const url = 'chrome-extension://'+mv3Id+'/popup.html';
    const page = await ctx.target(t=>t.url===url,'native MV3 popup');
    const view = await waitFor(()=>page.evaluate('JSON.parse(document.documentElement.dataset.probe||"null")'),'MV3 panel');
    assert.deepEqual(view,{mv:3,id:mv3Id,view:'popup'});
    ctx.record.mv3Popup = view;
    await native('probe','mv3-popup');
  });
  await run(async ({ctx,pins,choose,check})=>{
    await background(ctx,[origin+'/*']);
    await check('one-restored',true);
    await check('other-restored',false,peer);
    await pins(true,true,'restored-both');
    await choose(ubo,'all','grant-all');
    await check('all-first',true);
    await check('all-second',true,peer);
    await choose(probe,'pin','hide-mv3');
    await pins(true,false,'only-ubo');
  });
};
