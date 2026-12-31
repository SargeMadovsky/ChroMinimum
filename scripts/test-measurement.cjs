const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const {takeRuns, median, pageRates, copyFreshBundle} = require('./measurement.cjs');

test('fresh bundles exclude portable data and reject profiles inside the seed', t => {
  const fs = require('node:fs'), os = require('node:os');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-bundle-copy-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  const seed = path.join(root, 'core', 'seed');
  const exe = path.join(root, 'chrominimum.exe');
  fs.mkdirSync(seed, {recursive: true});
  fs.writeFileSync(exe, 'launcher');
  fs.writeFileSync(path.join(seed, 'chrominimum.exe'), 'core');
  fs.mkdirSync(path.join(root, 'profile'));
  fs.writeFileSync(path.join(root, 'shell-settings'), 'fixture');
  const copy = path.join(root, 'copy');
  assert.equal(fs.readFileSync(copyFreshBundle(exe, copy), 'utf8'), 'launcher');
  assert.deepEqual(fs.readdirSync(copy).sort(), ['chrominimum.exe', 'core']);
  assert.equal(fs.readFileSync(path.join(copy, 'core', 'seed', 'chrominimum.exe'), 'utf8'), 'core');
  fs.mkdirSync(path.join(seed, 'profile-smoke'));
  assert.throws(() => copyFreshBundle(exe, path.join(root, 'other')), /clean seed/);
  fs.writeFileSync(path.join(root, 'core-state.json'), '{}');
  assert.throws(() => copyFreshBundle(exe, path.join(root, 'third')), /clean Windows/);
});

test('median uses numeric order and averages both middle samples', () => {
  assert.equal(median([1]), 1);
  assert.equal(median([10, 2, 3]), 3);
  assert.equal(median([10, 20]), 15);
  const values = [10, 3, 2, 20];
  assert.equal(median(values), 6.5);
  assert.deepEqual(values, [10, 3, 2, 20]);
  assert.throws(() => median([]), /without samples/);
});

test('takeRuns preserves positional arguments, flags and script defaults', () => {
  const args = ['cm-hosted', '--runs', '4', 'exe', 'out', '--fresh-copy'];
  assert.equal(takeRuns(args, 3), 4);
  assert.deepEqual(args, ['cm-hosted', 'exe', 'out', '--fresh-copy']);
  assert.equal(takeRuns(args, 5), 5);
  assert.equal(takeRuns(['--runs', '1'], 3), 1);
});

test('page rates include sampling overhead in elapsed time, independent of CPU timing', () => {
  // During a 5 s CPU measurement and 500 ms of extra sampling the page
  // advances by 330 frames and 110 timer ticks.
  const start = {ms: 123.5, frames: 7, ticks: 3};
  assert.deepEqual(pageRates(start, {ms: 5623.5, frames: 337, ticks: 113}), {fps: 60, timer_hz: 20});
  assert.deepEqual(pageRates(start, {ms: 3123.5, frames: 7, ticks: 4}), {fps: 0, timer_hz: 0.3});
  assert.throws(() => pageRates(start, start), /interval/);
  assert.throws(() => pageRates(start, {...start, ms: 500, frames: 0}), /counter/);
});

test('takeRuns rejects invalid and ambiguous counts', () => {
  for (const value of ['0', '-1', '1.5', 'NaN', 'Infinity', '9007199254740992', '', '--fresh-copy']) {
    assert.throws(() => takeRuns(['--runs', value], 3), /--runs/);
  }
  assert.throws(() => takeRuns(['--runs'], 3), /--runs/);
  assert.throws(() => takeRuns(['--runs', '1', '--runs', '2'], 3), /--runs/);
  assert.throws(() => takeRuns(['--runs=0'], 3), /--runs/);
});

test('each CLI checks the count before requiring a browser or output path', () => {
  for (const script of ['measure-extra-pages.cjs', 'measure-startup-stages.cjs', 'run-cm160-checks.cjs']) {
    const child = spawnSync(process.execPath, [path.join(__dirname, script), '--runs', '1.5'], {encoding: 'utf8'});
    assert.equal(child.status, 1, script);
    assert.match(child.stderr, /--runs requires a positive integer/, script);
  }
});
