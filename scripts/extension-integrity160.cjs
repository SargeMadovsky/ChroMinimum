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
  } else if (kind==='missing') {
    assert.equal(extension.mv,2);
    fs.renameSync(target,path.join(data,'held-background.html'));
  } else if (kind==='stalled') {
    assert.equal(extension.mv,2);
    assert(!computed && !marked);
    fs.writeFileSync(target,'<!doctype html><title>Missing startup code</title>');
  } else if (kind==='altered') {
    assert.equal(extension.mv,2);
    const bytes = fs.readFileSync(target);
    // Change one whitespace character without changing byte length or markup.
    const offset = bytes.indexOf(0x20);
    assert(offset>=0);
    bytes[offset] = 0x09;
    fs.writeFileSync(target,bytes);
    assert.equal(fs.statSync(target).size,stat.size);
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

function assertDisabled(info,phase,extension,expectedHashes=true) {
  assert.equal(info.computed,expectedHashes);
  assert.equal(info.marked,expectedHashes);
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
// The component updater uses the same endpoint as extensions. Preserve the
// total and count unrelated jobs only when every reported ID is explicit.
const observedIds = new Set([
  'fkgkibajhfbepljeaefdnfnegdcjomkh', // uBlock Origin
  'ddkjiahejlhfcafbddmgiahcphecmpfh', // uBlock Origin Lite
  'dhdgffkkebhmkfjojejmpbldmpobfkfo', // Tampermonkey
  'iaiomicjabeggjcfkbimgmglanimpnae', // Tab Session Manager
]);
exports.network = ({constants,events})=>{
  const counts = new Map();
  let loopback = 0, signatureFetches = 0, updateJobs = 0;
  const updates = [];
  for (const {type,params,source} of events) {
    if (type!==constants.logEventTypes.URL_REQUEST_START_JOB || !params?.url ||
        !/^https?:\/\//.test(params.url)) continue;
    const {hostname,pathname,searchParams} = new URL(params.url);
    if (['127.0.0.1','127.0.0.2','localhost'].includes(hostname)) loopback++;
    else counts.set(hostname,(counts.get(hostname) || 0)+1);
    if (searchParams.getAll('x').some(q=>new URLSearchParams(q).get('installsource')==='signature')) {
      signatureFetches++;
    } else if (['clients2.google.com','clients2.googleusercontent.com','update.googleapis.com'].includes(hostname) &&
               /^\/service\/update2(?:\/|$)/.test(pathname)) {
      updateJobs++;
      updates.push({source:source.id,ids:searchParams.getAll('x').map(q=>new URLSearchParams(q).get('id'))});
    }
  }
  let packageUpdates = 0, unknownUpdates = 0, cancelledOtherUpdates = 0;
  if (updates.length) {
    const sent = new Map(), prepared = new Map();
    const attempted = new Set(), cancelled = new Set();
    const types = constants.logEventTypes;
    function collect(map,id,headers) {
      if (!Array.isArray(headers)) return;
      for (const header of headers) {
        if (typeof header!=='string') continue;
        const match = /^x-goog-update-appid:\s*(.*)$/i.exec(header);
        if (!match) continue;
        const ids = map.get(id) || [];
        ids.push(...match[1].split(',').map(s=>s.trim()));
        map.set(id,ids);
      }
    }
    for (const {source,params,type} of events) {
      if (type===types.CORS_REQUEST) {
        collect(prepared,source.id,params?.request_headers?.headers);
      } else if (type===types.CANCELLED) {
        cancelled.add(source.id);
      } else if ([types.HTTP_TRANSACTION_SEND_REQUEST_HEADERS,
                  types.HTTP_TRANSACTION_HTTP2_SEND_REQUEST_HEADERS,
                  types.HTTP_TRANSACTION_QUIC_SEND_REQUEST_HEADERS].includes(type)) {
        attempted.add(source.id);
        collect(sent,source.id,params?.headers);
      }
    }
    const valid = id=>/^[a-p]{32}$/.test(id);
    for (const request of updates) {
      const id = request.source;
      const ids = request.ids.concat(sent.get(id) || []);
      const planned = prepared.get(id) || [];
      // Even a cancelled attempt targeting a tested package is significant.
      if (ids.some(v=>observedIds.has(v)) || planned.some(v=>observedIds.has(v))) {
        packageUpdates++;
      } else if (!ids.length || !ids.every(valid)) {
        unknownUpdates++;
        // Keep this subset in the failing total. Prepared headers alone
        // cannot establish which IDs were actually sent over the network.
        if (!ids.length && !attempted.has(id) && cancelled.has(id) &&
            planned.length && planned.every(valid)) cancelledOtherUpdates++;
      }
    }
  }
  return {loopback,signatureFetches,updateJobs,packageUpdates,unknownUpdates,cancelledOtherUpdates,
    externalJobs:Object.fromEntries(counts)};
};

exports.installed = installed;
exports.damage = damage;
exports.inspect = inspect;
exports.assertDisabled = assertDisabled;
