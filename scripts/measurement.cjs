// The measurement scripts accept --runs N once, before starting any browsers.
function takeRuns(args, fallback) {
  const index = args.indexOf('--runs');
  if (args.some(arg => arg.startsWith('--runs=')) || index !== args.lastIndexOf('--runs')) {
    throw new Error('Specify --runs N only once');
  }
  if (index === -1) return fallback;
  const value = args[index + 1];
  const runs = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(runs) || runs < 1) {
    throw new Error('--runs requires a positive integer');
  }
  args.splice(index, 2);
  return runs;
}

function median(values) {
  if (!values.length) throw new Error('Cannot compute a median without samples');
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

// Use the page's own sampling interval. Process snapshots run on a different
// clock and can block the Node runner while the page continues rendering.
function pageRates(start, end) {
  const elapsed = end.ms - start.ms;
  if (![start.ms, end.ms].every(Number.isFinite) || elapsed <= 0) {
    throw new Error('Invalid page sampling interval');
  }
  function rate(before, after) {
    if (![before, after].every(Number.isSafeInteger) || before < 0 || after < before) {
      throw new Error('Invalid page counter');
    }
    return +((after - before) * 1000 / elapsed).toFixed(1);
  }
  return {fps: rate(start.frames, end.frames), timer_hz: rate(start.ticks, end.ticks)};
}

// Portable profiles and settings live beside the launcher. Only the
// executable and its seed runtime belong in a disposable startup sample.
function copyFreshBundle(exe, copy) {
  const fs = require('node:fs'), path = require('node:path');
  const root = path.dirname(exe);
  const seed = path.join(root, 'core', 'seed');
  if (!fs.existsSync(path.join(seed, 'chrominimum.exe')) ||
      fs.existsSync(path.join(root, 'core-state.json')) ||
      fs.existsSync(path.join(root, 'installation.json'))) {
    throw new Error('--fresh-copy requires a clean Windows launcher bundle');
  }
  for (const file of [exe, path.join(root, 'core')]) {
    if (fs.lstatSync(file).isSymbolicLink()) throw new Error('Unexpected link in bundle');
  }
  fs.cpSync(seed, path.join(copy, 'core', 'seed'), {
    recursive: true,
    filter(source) {
      if (fs.lstatSync(source).isSymbolicLink() ||
          /^(?:profile(?:-smoke)?|local-protection)$/i.test(path.basename(source))) {
        throw new Error('--fresh-copy requires a clean seed without links or profiles');
      }
      return true;
    },
  });
  const target = path.join(copy, path.basename(exe));
  fs.copyFileSync(exe, target);
  return target;
}

module.exports = {takeRuns, median, pageRates, copyFreshBundle};
