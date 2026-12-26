// Run the actual inline JS from sync_blank_canvas with page states that
// can change between the native URL check and the queued renderer task.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const vm = require('node:vm');

const source = fs.readFileSync(process.argv[2] || path.join(__dirname,'..','src','lib.rs'),'utf8');
const fn = source.split('fn sync_blank_canvas(')[1]?.split('\n}')[0];
const script = fn?.match(/let script = format!\(\s*"([^"]*)"/)?.[1]
  .replace(/\\\r?\n\s*/g,'').replaceAll('{{','{').replaceAll('}}','}');
assert(script?.includes('document.documentElement.style.colorScheme'));
const tests = [
  ['about:blank',false,null,false],
  ['about:blank',true,null,true],
  ['about:blank',true,0,true],
  ['',true,0,true],
  ['about:blank',true,1,false],
  ['https://example.invalid/',false,null,false],
  ['https://example.invalid/',true,null,false],
  ['https://example.invalid/',true,0,false],
  ['https://example.invalid/',true,1,false],
  ['about:blank#other',true,0,false],
];
const failures = [];
for (const [bg,scheme] of [['#272725','dark'],['#ffffff','light']]) {
  const js = new vm.Script(script.replace('{bg}',bg).replace('{scheme}',scheme));
  for (const [URL,root,children,expected] of tests) {
    const style = {};
    const document = {URL,documentElement:root?{style}:null,
      body:children===null ? null : {childNodes:{length:children}}};
    try {
      js.runInNewContext({document});
      assert.deepEqual(style,expected?{backgroundColor:bg,colorScheme:scheme}:{});
    } catch (e) {
      failures.push({URL,root,children,scheme,error:e.name});
    }
  }
}
console.log(JSON.stringify({tests:2*tests.length,failures}));
assert.equal(failures.length,0);
