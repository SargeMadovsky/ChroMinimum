'use strict';

// Test-only file operations. The runner creates a new mkdtemp root and never
// takes an existing profile as input. Keep the active version separate from
// any directory awaiting Chromium's delayed garbage collection.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');

function installed(data,extension) {
  assert.equal(path.dirname(data),fs.realpathSync.native(os.tmpdir()));
  assert(/^cm-ext160-[\w-]{6}$/.test(path.basename(data)));
  const profile = path.join(data,'profile-smoke','Default');
  const pref = path.join(profile,'Secure Preferences');
  assert.equal(fs.realpathSync.native(pref),pref);
  const entry = JSON.parse(fs.readFileSync(pref,'utf8')).extensions.settings[extension.id];
  const relative = path.normalize(entry.path);
  assert.equal(path.dirname(relative),extension.id);
  assert.equal(path.basename(relative).split('_')[0],extension.version);
  assert(/^\d+(?:\.\d+){1,3}_\d+$/.test(path.basename(relative)));
  const folder = path.join(profile,'Extensions',relative);
  assert.equal(fs.realpathSync.native(folder),folder);
  return {folder,marked:entry.cm_local_hash_version===extension.version};
}

function damage(data,extension,kind) {
  const {folder,marked} = installed(data,extension);
  const metadata = path.join(folder,'_metadata','computed_hashes.json');
  const computed = fs.existsSync(metadata);
  const file = extension.mv===2 ? 'background.html' : 'background.js';
  const target = kind==='metadata' ? metadata : path.join(folder,file);
  assert.equal(fs.realpathSync.native(target),target);
  const stat = fs.statSync(target);
  assert(stat.isFile() && stat.nlink===1 && stat.size>0);
  if (kind==='metadata') {
    assert(computed && marked);
    fs.renameSync(target,path.join(data,'held-hash-list.json'));
  } else {
    assert.equal(kind,'background');
    fs.truncateSync(target,0);
  }
  return {kind,computed,marked,bytes:stat.size};
}

async function inspect(ctx,extension,waitFor,info,phase) {
  await ctx.webui();
  const read = ()=>ctx.api('getExtensionInfo("'+extension.id+'").then(x=>({state:x.state,'+
    'version:x.version,corrupt:x.disableReasons.corruptInstall,views:x.views.map(v=>v.type)}))');
  const start = performance.now();
  await waitFor(async()=>{
    const current = info[phase] = await read();
    return current.state==='DISABLED' && current.corrupt && !current.views.length;
  },'corruption state',10000).catch(error=>{
    if (error.message!=='Timeout: corruption state') throw error;
  });
  info[phase].waitMs = Math.round(performance.now()-start);
}

function assertDisabled(info,phase,extension) {
  assert.equal(info.computed,true);
  assert.equal(info.marked,true);
  assert.equal(info[phase].version,extension.version);
  assert.equal(info[phase].state,'DISABLED');
  assert.equal(info[phase].corrupt,true);
  assert.deepEqual(info[phase].views,[]);
}

// With two rapid restarts, the previous directory can legally survive
// until Chrome's regular startup sweep (30 s, retry after another 30 s).
exports.waitForCleanup = async folder=>{
  const parent = path.dirname(folder);
  const done = ()=>fs.readdirSync(parent).length===1 && fs.existsSync(folder);
  if (done()) return true;
  await new Promise((resolve,reject)=>{
    const watcher = fs.watch(parent,()=>{ if (done()) finish(); });
    const timer = setTimeout(()=>finish(Error('Unexpected extension versions left on disk')),70000);
    function finish(error) {
      watcher.close();
      clearTimeout(timer);
      if (error) reject(error);
      else resolve();
    }
    watcher.on('error',finish);
    if (done()) finish();
  });
  return done();
};

// Count HTTP jobs in the test profile without exposing URLs or query data.
// Chromium requests store signatures using a nested "x" parameter. That
// path is forbidden for these local CRX tests even if the transfer fails.
exports.network = ({constants,events})=>{
  const counts = new Map();
  let loopback = 0, signatureFetches = 0;
  for (const {type,params} of events) {
    if (type!==constants.logEventTypes.URL_REQUEST_START_JOB || !params?.url ||
        !/^https?:\/\//.test(params.url)) continue;
    const {hostname,searchParams} = new URL(params.url);
    if (['127.0.0.1','127.0.0.2','localhost'].includes(hostname)) loopback++;
    else counts.set(hostname,(counts.get(hostname) || 0)+1);
    if (searchParams.getAll('x').some(q=>new URLSearchParams(q).get('installsource')==='signature')) {
      signatureFetches++;
    }
  }
  return {loopback,signatureFetches,externalJobs:Object.fromEntries(counts)};
};

exports.installed = installed;
exports.damage = damage;
exports.inspect = inspect;
exports.assertDisabled = assertDisabled;
