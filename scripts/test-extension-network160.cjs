'use strict';

// No browser, network or extension required. Check the evidence classifier
// against synthetic NetLog events, including shared component updater traffic.
const assert = require('node:assert/strict');
const {network} = require('./extension-integrity160.cjs');
const types = {
  URL_REQUEST_START_JOB: 1,
  HTTP_TRANSACTION_HTTP2_SEND_REQUEST_HEADERS: 2,
  HTTP_TRANSACTION_SEND_REQUEST_HEADERS: 3,
  HTTP_TRANSACTION_QUIC_SEND_REQUEST_HEADERS: 4,
};
const tm = 'dhdgffkkebhmkfjojejmpbldmpobfkfo';
const other = 'a'.repeat(32);
const url = 'https://update.googleapis.com/service/update2/json';
const job = (id,url) => ({type:1,source:{id},params:{url}});
const header = (id,apps,type=2) => ({
  type,source:{id},params:{headers:['X-Goog-Update-AppId: '+apps]},
});
function check(events,updates,matching,unknown,signatures=0) {
  const result = network({events,constants:{logEventTypes:types}});
  assert.deepEqual([result.updateJobs,result.packageUpdates,result.unknownUpdates,result.signatureFetches],
    [updates,matching,unknown,signatures]);
  assert(!JSON.stringify(result).includes(tm));
}

check([job(1,url),header(1,other)],1,0,0);
check([job(1,url),header(1,other+', '+tm)],1,1,0);
check([job(1,url),header(1,other,3),header(1,tm,4)],1,1,0);
check([job(1,url),header(2,other)],1,0,1);
check([job(1,url),header(1,other+',bad-id')],1,0,1);
check([job(1,url),header(1,other,5)],1,0,1);
check([job(1,url+'?x='+encodeURIComponent('id='+tm+'&installsource=ondemand'))],1,1,0);
check([job(1,url+'?x='+encodeURIComponent('id='+tm+'&installsource=signature'))],0,0,0,1);
check([job(1,'https://clients2.google.com/time/1/current'),job(2,'https://example.test/service/update2/json')],0,0,0);
console.log('Extension network evidence checks passed (9 cases)');
