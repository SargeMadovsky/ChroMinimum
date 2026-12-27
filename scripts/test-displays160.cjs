// CEF 160 Windows display lab. Uses a new directory, no CDP or desktop changes.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');
const [exe,folder] = process.argv.slice(2).map(s=>path.resolve(s));
assert(exe && folder && path.basename(exe).toLowerCase()==='chrominimum.exe');
fs.mkdirSync(folder);
const env = Object.fromEntries(Object.entries(process.env).filter(([k])=>
  !/^(CHROMINIMUM_|GOOGLE_API_KEY|GOOGLE_DEFAULT_CLIENT_)/i.test(k)));
env.CHROMINIMUM_DATA_DIR = folder;
const child = spawnSync(exe,['--smoke-test','--test-displays','--url=about:blank'],
  {cwd:folder,windowsHide:true,env,timeout:55000,stdio:'ignore'});
const lines = fs.readFileSync(path.join(folder,'smoke.log'),'utf8').split(/\r?\n/);
const displays=[],rows=[];
const numbers = s=>s.split(',').map(Number);
for(const line of lines) {
  if (line.startsWith('display ')) {
    const [,scale,rect,work] = line.split(' ');
    displays.push({scale:Number(scale),rect:numbers(rect),work:numbers(work)});
  }
  if (line.startsWith('placement ')) {
    const [,id,scale,modalScale,work,owner,modal,visible] = line.split(' ');
    rows.push({id:Number(id),scale:Number(scale),modalScale:Number(modalScale),
      work:numbers(work),owner:numbers(owner),modal:numbers(modal),visible:Number(visible)});
  }
}
const result = {exit:child.status,shutdown:lines.includes('shutdown_complete'),displays,rows};
fs.writeFileSync(path.join(folder,'positions.json'),JSON.stringify(result,null,2)+'\n');
assert.equal(result.exit,0,'browser exit');
assert(result.shutdown && lines.includes('display_probe_done'),'incomplete probe');
assert.deepEqual(displays.map(d=>d.scale).sort(),[1,1.25,1.5,2]);
assert(displays.some(d=>d.rect[0]<0) && displays.some(d=>d.rect[1]<0),'negative origins');
assert.equal(rows.length,22);
for (const [index,row] of rows.entries()) {
  const expected=displays[Math.floor(index/5)%displays.length];
  assert.equal(row.id,index);
  assert.equal(row.visible,1);
  assert.equal(row.scale,expected.scale,'parent display at '+index);
  assert.equal(row.modalScale,expected.scale,'modal display at '+index);
  assert.deepEqual(row.work,expected.work);
  const [x,y,w,h]=row.modal, [l,t,sw,sh]=row.work, [a,b,c,d]=row.owner;
  assert.deepEqual([w,h],[462,312],'modal size '+index);
  assert.deepEqual([c,d],index===20?[1280,720]:[660,550],'owner size '+index);
  assert(x>=l && y>=t && x+w<=l+sw && y+h<=t+sh,'clipped '+index);
  assert(y+h>b && y<b+d,'owner overlap '+index);
  if (index<20 && index%5===1) assert(x-l<=2,'left edge '+index);
  if (index%5===2) assert(l+sw-x-w<=2,'right edge '+index);
  if (index%5===3) assert(t+sh-y-h<=2,'bottom edge '+index);
  if (index%5===4) assert(y-t<=2,'top edge '+index);
  assert(Math.abs(x-Math.max(l,Math.min(l+sw-w,a+(c-w)/2)))<=2,'horizontal position '+index);
}
console.log('Verified',rows.length,'modal positions across',displays.length,'virtual displays');
