// Compare matching portable kits. Results describe environments, not pure hypervisor overhead.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const median = xs => {const v = [...xs].sort((a,b) => a-b), n = v.length; return n % 2 ? v[n >> 1] : (v[n/2-1]+v[n/2])/2;};
function compare(hostDir, vmDir) {
  const h = read(path.join(hostDir, 'environment.json')), v = read(path.join(vmDir, 'environment.json'));
  assert.equal(h.environment, 'host'); assert.equal(v.environment, 'vm');
  assert.match(h.kitManifestSha256 ?? '', /^[a-f0-9]{64}$/, 'Missing kit digest');
  assert.equal(h.kitManifestSha256, v.kitManifestSha256, 'Different kits: cannot compare');
  assert.equal(h.suite, 'measure'); assert.equal(v.suite, 'measure');
  assert(Number.isInteger(h.runs) && h.runs > 0 && h.runs === v.runs, 'Different or invalid run counts');
  for (const env of [h,v]) {
    assert.deepEqual(env.checks.map(c => c.name).sort(), ['resources','startup'], 'Incomplete measurement');
    assert(env.checks.every(c => c.exitCode === 0), 'Incomplete or failed measurement');
  }
  const hs = read(path.join(hostDir, 'startup/summary.json')), vs = read(path.join(vmDir, 'startup/summary.json'));
  const hr = read(path.join(hostDir, 'resources/cm-hosted-summary.json')), vr = read(path.join(vmDir, 'resources/cm-hosted-summary.json'));
  const stages = ['window_shown','page_script','page_frame'];
  const cpuNames = ['anim background tab','anim tab in front'];
  assert.equal(hs.freshCopy, vs.freshCopy, 'Different cache modes');
  for (const r of [hs, vs]) {
    assert.equal(r.runs, h.runs, 'Missing startup runs');
    assert(r.results.length === h.runs && r.results.every(s => s.exit === 0 && s.shutdown === true),
      'Incomplete or unclean startup');
    for (const stage of stages) assert.equal(r.summary[stage]?.runs, h.runs, 'Missing stage: '+stage);
  }
  const names = hr.summary.map(r => r.name).sort();
  assert(names.length && new Set(names).size === names.length, 'Missing or duplicate memory steps');
  for (const r of [hr, vr]) {
    assert.equal(r.runs, h.runs, 'Missing resource runs');
    assert(r.clean_exit.length === h.runs && r.clean_exit.every(value => value === true), 'Unclean resource runs');
    assert.deepEqual(r.summary.map(s => s.name).sort(), names, 'Different memory steps');
    assert(Number.isInteger(r.machine.logical) && r.machine.logical > 0, 'Invalid logical CPU count');
    assert.equal(r.cpu.length, h.runs, 'Missing CPU runs');
    for (const run of r.cpu) {
      assert.deepEqual(run.map(s => s.label).sort(), cpuNames, 'Missing CPU stages');
      assert(run.every(s => s.unreadable === 0 && Number.isFinite(s.cpu_pct_machine_total)), 'Unreadable CPU counters');
    }
  }
  const rows = [];
  const add = (metric, unit, host, vm) => {
    assert(Number.isFinite(host) && Number.isFinite(vm), 'Invalid numeric result: ' + metric);
    rows.push({metric, unit, host, vm, changePercent: host === 0 ? null : +((vm/host-1)*100).toFixed(2)});
  };
  for (const stage of stages) {
    add('startup.'+stage, 'ms', hs.summary[stage].median_ms, vs.summary[stage].median_ms);
  }
  for (const row of hr.summary) {
    const other = vr.summary.find(r => r.name === row.name);
    add('private.'+row.name, 'MiB', row.private_mib, other.private_mib);
  }
  // Normalize to one logical CPU before comparison: guest and host CPU counts differ.
  for (const label of cpuNames) {
    const normalized = r => median(r.cpu.map(run =>
      run.find(step => step.label === label).cpu_pct_machine_total * r.machine.logical));
    add('cpu.'+label, '% one logical CPU', normalized(hr), normalized(vr));
  }
  assert(rows.length, 'No matching measurements');
  return {schema:1, interpretation:'Differences include guest OS, virtual graphics/storage, CPU allocation/cap and host load; not isolated virtualization overhead.', host:h, vm:v, rows};
}
if (require.main === module) {
  const [hostDir, vmDir, output] = process.argv.slice(2);
  if (!hostDir || !vmDir || !output) throw Error('Usage: node scripts/compare-vm-results.cjs <host-measure-dir> <vm-measure-dir> <new-report.json>');
  const report = compare(hostDir, vmDir);
  fs.writeFileSync(output, JSON.stringify(report, null, 2), {flag:'wx'});
  console.table(report.rows);
}
module.exports = {compare};
