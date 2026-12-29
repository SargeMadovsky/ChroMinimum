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
  CORS_REQUEST: 5,
  CANCELLED: 6,
};
const tm = 'dhdgffkkebhmkfjojejmpbldmpobfkfo';
const other = 'a'.repeat(32);
const url = 'https://update.googleapis.com/service/update2/json';
const job = (id,url) => ({type:1,source:{id},params:{url}});
const header = (id,apps,type=2) => ({
  type,source:{id},params:{headers:['X-Goog-Update-AppId: '+apps]},
});
const prepared = (id,apps)=>({
  type:5,source:{id},params:{request_headers:{headers:['X-Goog-Update-AppId: '+apps]}},
});
const cancelled = id=>({type:6,source:{id}});
function check(events,updates,matching,unknown,signatures=0,otherCancelled=0) {
  const result = network({events,constants:{logEventTypes:types}});
  assert.deepEqual([result.updateJobs,result.packageUpdates,result.unknownUpdates,result.signatureFetches],
    [updates,matching,unknown,signatures]);
  assert.equal(result.cancelledOtherUpdates,otherCancelled);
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
check([prepared(1,other),job(1,url),cancelled(1)],1,0,1,0,1);
check([prepared(1,tm),job(1,url),cancelled(1)],1,1,0);
check([prepared(2,tm),job(1,url),cancelled(1)],1,0,1);
check([prepared(1,other),job(1,url),cancelled(2)],1,0,1);
check([prepared(1,other+',bad-id'),job(1,url),cancelled(1)],1,0,1);
check([prepared(1,other),job(1,url),header(1,tm),cancelled(1)],1,1,0);
check([prepared(1,tm),job(1,url),header(1,other)],1,1,0);
check([prepared(1,other),job(1,url),{type:3,source:{id:1}},cancelled(1)],1,0,1);
console.log('Extension network evidence checks passed (17 cases)');
