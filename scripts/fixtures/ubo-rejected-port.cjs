'use strict';
// Fixture for one invocation of the CDP client. Never send to the substituted port.
const fetch_ = globalThis.fetch;
globalThis.fetch = function(input,options) {
  const url = new URL(input);
  if (url.hostname!=='127.0.0.1' || url.pathname!=='/json/list') throw Error('Expected the local test target list');
  url.port = '1719';
  return fetch_(url,{...options,dispatcher:{dispatch(){throw Error('No socket allowed in this test')}}});
};
