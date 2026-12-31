// Run the real pinned response and CSP handlers with deterministic dependencies.
// No browser, profile, extension storage, or network. Patch only a temporary copy.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

function exercise(file,sha) {
  const source = fs.readFileSync(file,'utf8');
  assert.equal(createHash('sha256').update(source).digest('hex'),sha);
  const handler = name => {
    const start = source.indexOf('function '+name+'(');
    const end = source.indexOf('\n}',start);
    assert(start>=0 && end>start);
    return source.slice(start,end+2);
  };
  const code = ['onHeadersReceived','injectCSP','injectPP'].map(handler).join('\n');
  const failures = [];
  let cases = 0;
  for (const root of [true,false]) for (const previous of [false,true]) {
    for (const destination of [false,true]) for (const server of [false,true]) {
      const url = 'https://next.invalid/document';
      const policy = "img-src 'none'";
      const header = value => ({name:'Content-Security-Policy',value});
      const responseHeaders = server ? [header("object-src 'none'")] : [];
      const expected = structuredClone(responseHeaders);
      if (!(root ? destination : previous)) expected.push(header(policy));
      const page = {
        isTrusted:()=>previous, filterRequest:()=>0, filterOnHeaders:()=>0,
        filterScripting:()=>0,
      };
      const context = {
        url, itype:root ? 1 : 2, MAIN_FRAME:1, isDocument:()=>true,
        duplicate:()=>({setDocOriginFromURL(){}}), getTabHostname:()=>'next.invalid',
      };
      const sandbox = {
        µb: {
          filteringContext:{fromWebrequestDetails:()=>context},
          pageStoreFromTabId:()=>page,
          isTrustedSite:value=>{assert.equal(value,url);return destination;},
          staticNetFilteringEngine:{matchAndFetchModifiers:(_,kind)=>
            kind==='csp' ? [{result:1,value:policy}] : undefined},
          userSettings:{advancedUserEnabled:false}, updateToolbarIcon(){},
        },
        requestHeadersManager:{lookup(){}}, mimeFromHeaders:()=>'text/html',
        bodyFilterer:{canFilter:()=>false}, httpheaderFilteringEngine:{apply:()=>false},
        foilLargeMediaElement:{TYPE_BITS:4}, sessionURLFiltering:{evaluateZ:()=>0},
        logger:{enabled:false}, isGecko:false, reMediaContentTypes:/^video\//,
        responseHeaders,
      };
      const reply = vm.runInNewContext(code+'\nonHeadersReceived({responseHeaders})',sandbox);
      const actual = JSON.parse(JSON.stringify(reply?.responseHeaders ?? responseHeaders));
      assert.deepEqual(actual.slice(0,Number(server)),expected.slice(0,Number(server)));
      if (JSON.stringify(actual)!==JSON.stringify(expected)) {
        failures.push({root,previous,destination,server});
      }
      cases++;
    }
  }
  return {cases,failures};
}

// Optional second input: compare the unmodified beta with the same matrix.
// Neither file is executed until its pinned digest matches.
assert(process.argv.length === 3 || process.argv.length === 4,
  'Usage: test-ubo-trust.cjs <1.78.2 traffic.js> [1.78.3b5 traffic.js]');
const patch = path.resolve(__dirname,'../patches/ubo/1.78.2-root-document-trust.patch');
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'cm-ubo-source-'));
const file = path.join(temp,'src/js/traffic.js');
fs.mkdirSync(path.dirname(file),{recursive:true});
try {
  fs.copyFileSync(process.argv[2],file,fs.constants.COPYFILE_EXCL);
  const before = exercise(file,'9598d9a668dc1fe31bcff54521df3858e4cbbe6e0a2d486110963ee55f6d3c9d');
  execFileSync('git',['-c','core.autocrlf=false','apply','--no-index',patch],{cwd:temp,windowsHide:true});
  const after = exercise(file,'9b2590732e231942d2645d1f8e11e6b221577af08c2b24269b6e56cb5d34c02b');
  const beta = process.argv[3] && exercise(process.argv[3],
    'ded2155f6abcbd4f0d7cfe650c550027e3c0827ab82f60f5a9df5af22e9163ed');
  console.log(JSON.stringify({before,after,beta}));
  if (beta) assert.deepEqual(beta, before, 'Beta differs from the pinned 1.78.2 failure set');
  assert.equal(before.failures.length,4);
  assert(before.failures.every(f=>f.root && f.previous!==f.destination));
  assert.deepEqual(after,{cases:16,failures:[]});
} finally {
  fs.rmSync(file,{force:true});
  fs.rmdirSync(path.dirname(file));
  fs.rmdirSync(path.join(temp,'src'));
  fs.rmdirSync(temp);
}
