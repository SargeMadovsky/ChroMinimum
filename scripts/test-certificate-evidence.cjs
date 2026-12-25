// Synthetic NetLog events only. No browser, network or profile is needed.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {verifyLog, components} = require('./test-certificate-updates.cjs');

const constants = {
  logEventPhase: {PHASE_BEGIN: 1, PHASE_END: 2},
  logEventTypes: {
    URL_REQUEST_START_JOB: 1, HTTP_TRANSACTION_READ_RESPONSE_HEADERS: 2,
    CERT_VERIFY_PROC: 3, CERT_VERIFY_PROC_PATH_BUILD_ATTEMPT: 4,
    HTTP_TRANSACTION_HTTP2_SEND_REQUEST_HEADERS: 5,
  },
};
const ids = Object.keys(components);
const event = (id, type, phase, params) => ({source: {id}, type, phase, params});
const start = (id, url) => event(id, 1, 1, {url, method: 'POST'});
const response = (id, status) => event(id, 2, 0, {headers: ['HTTP/1.1 ' + status]});
const clock = [start(1, 'http://clients2.google.com/time/1/current'), response(1, 200)];
const attempt = (id, network, valid) => [
  event(id, 4, 1, {is_network_time_attempt: network}),
  event(id, 4, 2, {has_valid_path: valid}),
];
const begin = (id, sequence) => event(id, 3, 1, {crlset_sequence: sequence});
const end = (id, status) => event(id, 3, 2, {cert_status: status});
const success = [begin(-4, 42), ...attempt(-4, true, true), end(-4, 0)];
const update = (mode, apps = ids, status = 200) => [
  start(2, 'https://update.googleapis.com/service/update2/json'),
  event(2, 5, 0, {headers: ['X-Goog-Update-AppId: ' + apps.join(', '), 'X-Goog-Update-Interactivity: ' + mode]}),
  response(2, status),
];
const verify = (events, background = false) => verifyLog({constants, events}, '42', background);

test('the installed sequence, successful path and TLS result must belong to one verification', () => {
  assert.equal(verify([...clock, ...success]).verifiedWithCRLSet, 1);
  assert.throws(() => verify([...clock, begin(-3, 41), begin(-4, 42),
    ...attempt(-3, true, true), ...attempt(-4, false, true), end(-3, 0), end(-4, 0)]), /TLS/);
});

test('a failed network-time path followed by a local-clock success is insufficient', () => {
  assert.throws(() => verify([...clock, begin(-4, 42), ...attempt(-4, true, false),
    ...attempt(-4, false, true), end(-4, 0)]), /TLS/);
});

test('incomplete and failed TLS verifications cannot satisfy the check', () => {
  const unfinished = [...clock, ...success.slice(0, -1)];
  assert.throws(() => verify(unfinished), /TLS/);
  assert.throws(() => verify([...unfinished, end(-4, 4)]), /TLS/);
});

test('a fresh profile needs a successful response from the clock URL itself', () => {
  assert.throws(() => verify([clock[0], response(1, 503), ...success]), /time response/);
  assert.throws(() => verify([clock[0], start(1, 'https://example.test/'), clock[1], ...success]), /time response/);
});

test('a returning profile may reuse network time but must check all three components in the background', () => {
  assert.equal(verify([...update('bg'), ...success], true).verifiedWithCRLSet, 1);
  assert.throws(() => verify([...update('bg', ids.slice(1)), ...success], true), /Missing background/);
  assert.throws(() => verify([...update('bg', ids, 400), ...success], true), /Missing background/);
  assert.throws(() => verify([...update('fg'), ...update('bg'), ...success], true), /Manual certificate/);
});
