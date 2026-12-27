const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {compare} = require('./compare-vm-results.cjs');
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ChroMinimum-vm-report-'));
  const write = (dir, name, value) => {const file = path.join(dir, name); fs.mkdirSync(path.dirname(file), {recursive: true}); fs.writeFileSync(file, JSON.stringify(value));};
  const host = path.join(root, 'host'), vm = path.join(root, 'vm');
  for (const [dir, env, logical, startup, memory, cpu] of [[host,'host',16,200,100,1],[vm,'vm',4,300,150,4]]) {
    write(dir, 'environment.json', {environment:env, suite:'measure', runs:2, kitManifestSha256:'a'.repeat(64), checks:[{name:'startup',exitCode:0},{name:'resources',exitCode:0}]});
    write(dir, 'startup/summary.json', {runs:2, results:[1,2].map(()=>({exit:0,shutdown:true})),
      summary:Object.fromEntries(['window_shown','page_script','page_frame'].map(s=>[s,{median_ms:startup,runs:2}]))});
    write(dir, 'resources/cm-hosted-summary.json', {runs:2, machine:{logical}, clean_exit:[true,true], summary:[{name:'one page',private_mib:memory}], cpu:[1,2].map(()=>['anim background tab','anim tab in front'].map(label=>({label,cpu_pct_machine_total:cpu,unreadable:0})))});
  }
  return {host,vm,write};
}
test('compares environment differences and normalizes CPU counts', () => {
  const f=fixture(), result=compare(f.host,f.vm);
  assert.equal(result.rows.find(r=>r.metric==='startup.page_frame').changePercent,50);
  assert.equal(result.rows.find(r=>r.metric==='private.one page').changePercent,50);
  assert.equal(result.rows.find(r=>r.metric==='cpu.anim background tab').changePercent,0);
});
test('refuses measurements from different kits', () => {
  const f=fixture(), file=path.join(f.vm,'environment.json'), env=JSON.parse(fs.readFileSync(file));
  env.kitManifestSha256='different';fs.writeFileSync(file,JSON.stringify(env));
  assert.throws(()=>compare(f.host,f.vm),/Different kits/);
});
test('refuses incomplete or failed measurements', () => {
  const f=fixture(), file=path.join(f.vm,'environment.json'), env=JSON.parse(fs.readFileSync(file));
  env.checks[0].exitCode=1;fs.writeFileSync(file,JSON.stringify(env));
  assert.throws(()=>compare(f.host,f.vm),/Incomplete or failed/);
});

for (const [reason,name,change,message] of [
  ['different sample sizes','environment.json',r=>r.runs++,/run counts/],
  ['duplicate checks','environment.json',r=>r.checks[1].name='startup',/Incomplete/],
  ['lost frame','startup/summary.json',r=>r.summary.page_frame.runs--,/Missing stage/],
  ['bad exit','startup/summary.json',r=>r.results[0].shutdown=false,/unclean startup/],
  ['different workloads','resources/cm-hosted-summary.json',r=>r.summary[0].name='other',/memory steps/],
  ['missing CPU sample','resources/cm-hosted-summary.json',r=>r.cpu.pop(),/CPU runs/],
  ['missing CPU stage','resources/cm-hosted-summary.json',r=>r.cpu[1].pop(),/CPU stages/],
  ['null CPU counter','resources/cm-hosted-summary.json',r=>r.cpu[1][0].cpu_pct_machine_total=null,/Unreadable/],
]) {
  test('refuses '+reason,()=>{
    const f=fixture(), data=JSON.parse(fs.readFileSync(path.join(f.vm,name)));
    change(data);
    f.write(f.vm,name,data);
    assert.throws(()=>compare(f.host,f.vm),message);
  });
}
