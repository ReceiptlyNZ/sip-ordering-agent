const test = require('node:test');
const assert = require('node:assert/strict');
const { createClientCache, describeSipDestination, dialledNumber, lookupBusiness } = require('../src/company_lookup');

function clients(...entries) {
  return new Map(entries.map((entry, index) => [String(index), entry]));
}

test('extracts and normalizes the called number from the SIP To URI', () => {
  assert.equal(dialledNumber('sip:%2B6495551234@pbx.example'), '+6495551234');
  assert.equal(dialledNumber('sip:1001@pbx.example'), null);
});

test('destination diagnostic reports only a numeric destination and URI format', () => {
  assert.equal(describeSipDestination('sip:300@pbx.example'), '300 (URI)');
  assert.equal(describeSipDestination('"Business" <sip:%2B6495551234@pbx.example>'), '+6495551234 (name-address)');
  assert.equal(describeSipDestination('sip:someone@pbx.example'), 'non-numeric SIP destination');
  assert.equal(describeSipDestination('invalid'), 'unrecognized SIP To address');
  assert.equal(describeSipDestination('sip:%ZZ@pbx.example'), 'invalid SIP destination encoding');
});

test('matches cached numbers and retains generic greeting behavior', () => {
  const cache = clients({ companyNumber: '09 555 1234', companyName: ' Example Cafe ' });
  assert.deepEqual(lookupBusiness('sip:+6495551234@pbx.example', cache), { id: '0', name: 'Example Cafe' });
  assert.equal(lookupBusiness('sip:1001@pbx.example', cache), null);
  assert.equal(lookupBusiness('sip:+6495551235@pbx.example', cache), null);
});

test('rejects duplicate matches and invalid company names', () => {
  assert.throws(() => lookupBusiness('sip:+6495551234@pbx.example', clients(
    { companyNumber: '09 555 1234', companyName: 'First' },
    { companyNumber: '+64 9 555 1234', companyName: 'Second' },
  )), /more than one/);
  assert.throws(() => lookupBusiness('sip:+6495551234@pbx.example', clients(
    { companyNumber: '09 555 1234', companyName: '' },
  )), /invalid companyName/);
});

test('snapshot cache reports initialization and updates, then fails closed on listener error', (t) => {
  const log = t.mock.method(console, 'log', () => {});
  let onSnapshot;
  let onError;
  let stopped = false;
  let changes = 0;
  const db = {
    collection(name) {
      assert.equal(name, 'Clients');
      return {
        onSnapshot(next, error) {
          onSnapshot = next;
          onError = error;
          return () => { stopped = true; };
        },
      };
    },
  };
  const cache = createClientCache({ db, onChange: () => { changes++; } });
  assert.throws(() => cache.getClients(), /not ready/);
  assert.equal(cache.lookup('sip:1001@pbx.example'), null);
  const doc = (id, data) => ({ id, data: () => data });
  onSnapshot({ docs: [doc('a', { companyNumber: '09 555 1234', companyName: 'Old', enableSIPAgent: true })] });
  assert.equal(log.mock.calls[1].arguments[0], 'Firebase client cache initialized: 1 clients, 1 SIP-enabled');
  const previous = cache.getClients();
  onSnapshot({ docs: [doc('b', { companyNumber: '09 555 1234', companyName: 'New' })] });
  assert.equal(log.mock.calls[2].arguments[0], 'Firebase client cache updated: 1 clients, 0 SIP-enabled');
  assert.equal(cache.isCurrent(previous), false);
  assert.deepEqual(cache.lookup('sip:095551234@pbx.example'), { id: 'b', name: 'New' });
  onError(new Error('listener unavailable'));
  assert.throws(() => cache.getClients(), /not ready/);
  assert.equal(changes, 3);
  cache.stop();
  assert.equal(stopped, true);
});
