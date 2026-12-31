const test = require('node:test');
const assert = require('node:assert/strict');
const { createRouteSync, nationalDid, planRoutes } = require('../src/route_sync');

const template = {
  id: '095551234/', extension: '095551234', cidnum: '',
  description: 'sip-ordering-agent:client-a', privacyman: false, alertinfo: '',
  ringing: false, mohclass: 'default', grppre: '', delay_answer: 0, pricid: false,
  pmmaxretries: '3', pmminlength: '10', reversal: false, rvolume: '', fanswer: false,
  destinationConnection: 'Custom Destinations:SIP Agent Preserve DID',
};
const enabled = (number) => ({ enableSIPAgent: true, companyNumber: number });

test('normalizes valid NZ numbers to the trunk DID format', () => {
  assert.equal(nationalDid('+64 9 555 1234'), '095551234');
  assert.equal(nationalDid('09 555 1234'), '095551234');
  assert.equal(nationalDid('+1 202 555 0123'), null);
  assert.equal(nationalDid('not a number'), null);
});

test('plans creation, safe updates and removal of only tagged routes', () => {
  const clients = new Map([
    ['client-a', enabled('09 555 1235')],
    ['client-b', enabled('09 555 1236')],
    ['client-c', { enableSIPAgent: false }],
  ]);
  const disabled = { ...template, id: '095551237/', extension: '095551237', description: 'sip-ordering-agent:client-c' };
  const manual = { ...template, id: '092815915/', extension: '092815915', description: 'POSA Auckland' };
  const { actions, errors } = planRoutes(clients, [template, disabled, manual]);
  assert.deepEqual(errors, []);
  assert.deepEqual(actions.map(({ type, id }) => [type, id]), [
    ['remove', 'client-c'], ['update', 'client-a'], ['add', 'client-b'],
  ]);
  assert.equal(actions[1].input.extension, '095551235');
  assert.equal(actions[1].input.destination, 'sip-agent-did,s,1');
  assert.deepEqual(planRoutes(new Map([['client-a', enabled('09 555 1234')]]), [template]).actions, []);
  assert.equal(planRoutes(new Map(), [template]).actions[0].type, 'remove');
  assert.equal(planRoutes(new Map([['client-a', enabled('')]]), [template]).actions[0].type, 'remove');
});

test('migrates only managed extension-300 routes and skips unexpected destinations', () => {
  const clients = new Map([['client-a', enabled('09 555 1234')]]);
  const legacy = { ...template, destinationConnection: 'Extensions: 300 sipOrderingClient' };
  assert.equal(planRoutes(clients, [legacy]).actions[0].type, 'update');
  const changed = { ...template, destinationConnection: 'IVR:Another destination' };
  const plan = planRoutes(clients, [changed]);
  assert.equal(plan.actions.length, 0);
  assert.match(plan.errors[0], /unexpected destination/);
  const removedClient = planRoutes(new Map(), [changed]);
  assert.equal(removedClient.actions.length, 0);
  assert.match(removedClient.errors[0], /unexpected destination/);
});

test('preserves routes on invalid values, duplicate numbers, and manual conflicts', () => {
  const duplicate = new Map([['client-a', enabled('09 555 1234')], ['client-b', enabled('+64 9 555 1234')]]);
  assert.equal(planRoutes(duplicate, [template]).actions.length, 0);
  const invalid = planRoutes(new Map([['client-a', enabled('invalid')]]), [template]);
  assert.equal(invalid.actions.length, 0);
  assert.match(invalid.errors[0], /invalid NZ/);
  const manual = { ...template, description: 'POSA Auckland' };
  const conflict = planRoutes(new Map([['client-a', enabled('09 555 1234')]]), [manual]);
  assert.equal(conflict.actions.length, 0);
  assert.match(conflict.errors[0], /conflicts/);
});

test('reconciliation rechecks ownership, applies changes and confirms reload', async () => {
  const snapshot = new Map([['client-a', enabled('09 555 1235')]]);
  const calls = [];
  let stateValue = null;
  const state = {
    read: () => stateValue,
    write: (value) => { stateValue = value; calls.push(['state', value.transactionId]); },
    clear: () => { stateValue = null; calls.push(['clear']); },
  };
  const pbx = {
    listRoutes: async () => [template],
    getRoute: async (id) => {
      assert.equal(id, template.id);
      return template;
    },
    mutate: async (name, input) => calls.push([name, input.oldExtension, input.extension]),
    startReload: async () => { calls.push(['reload']); return 'txn-1'; },
    reloadStatus: async () => ({ status: true, message: 'Executed' }),
  };
  const cache = { getClients: () => snapshot, isCurrent: (value) => value === snapshot };
  const sync = createRouteSync({ cache, pbx, state });
  await sync.reconcile();
  assert.deepEqual(calls, [
    ['state', null], ['updateInboundRoute', '095551234', '095551235'],
    ['reload'], ['state', 'txn-1'], ['clear'],
  ]);
  assert.equal(stateValue, null);
});

test('resumes pending reload and refuses to overwrite a concurrently edited route', async () => {
  const snapshot = new Map([['client-a', enabled('09 555 1235')]]);
  let stateValue = { pending: true, transactionId: 'old-txn' };
  const state = {
    read: () => stateValue,
    write: (value) => { stateValue = value; },
    clear: () => { stateValue = null; },
  };
  let mutationCalled = false;
  const pbx = {
    reloadStatus: async (id) => {
      assert.equal(id, 'old-txn');
      return { status: true, message: 'Executed' };
    },
    listRoutes: async () => [template],
    getRoute: async () => ({ ...template, description: 'changed by administrator' }),
    mutate: async () => { mutationCalled = true; },
  };
  const cache = { getClients: () => snapshot, isCurrent: (value) => value === snapshot };
  const sync = createRouteSync({ cache, pbx, state });
  await assert.rejects(sync.reconcile(), /changed during reconciliation/);
  assert.equal(mutationCalled, false);
  assert.equal(stateValue, null);
});

test('retains failed reload state for retry without marking it applied', async () => {
  const snapshot = new Map([['client-a', enabled('09 555 1235')]]);
  let stateValue = null;
  const state = {
    read: () => stateValue,
    write: (value) => { stateValue = value; },
    clear: () => { stateValue = null; },
  };
  const pbx = {
    listRoutes: async () => [template],
    getRoute: async (id) => {
      assert.equal(id, template.id);
      return template;
    },
    mutate: async () => {},
    startReload: async () => 'txn-2',
    reloadStatus: async () => ({ status: true, message: 'Failed', details: 'reload failed' }),
  };
  const cache = { getClients: () => snapshot, isCurrent: (value) => value === snapshot };
  const sync = createRouteSync({ cache, pbx, state });
  await assert.rejects(sync.reconcile(), /reload failed/);
  assert.deepEqual(stateValue, { pending: true, transactionId: null });
});

test('creates a new route without querying a nonexistent DID directly', async () => {
  const snapshot = new Map([['client-a', enabled('09 555 1234')]]);
  let stateValue = null;
  const calls = [];
  const state = {
    read: () => stateValue,
    write: (value) => { stateValue = value; },
    clear: () => { stateValue = null; },
  };
  const pbx = {
    listRoutes: async () => [],
    getRoute: async () => { throw new Error('FreePBX errors for nonexistent routes'); },
    mutate: async (name, input) => calls.push([name, input.extension]),
    startReload: async () => 'txn-3',
    reloadStatus: async () => ({ status: true, message: 'Executed' }),
  };
  const cache = { getClients: () => snapshot, isCurrent: (value) => value === snapshot };
  await createRouteSync({ cache, pbx, state }).reconcile();
  assert.deepEqual(calls, [['addInboundRoute', '095551234']]);
});

test('refuses creation if another route appears during reconciliation', async () => {
  const snapshot = new Map([['client-a', enabled('09 555 1234')]]);
  let lists = 0;
  let mutated = false;
  const pbx = {
    listRoutes: async () => ++lists === 1 ? [] : [{ ...template, description: 'Manual route' }],
    mutate: async () => { mutated = true; },
  };
  const state = { read: () => null };
  const cache = { getClients: () => snapshot, isCurrent: (value) => value === snapshot };
  await assert.rejects(createRouteSync({ cache, pbx, state }).reconcile(), /already in use/);
  assert.equal(mutated, false);
});
