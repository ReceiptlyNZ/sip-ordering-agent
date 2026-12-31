const test = require('node:test');
const assert = require('node:assert/strict');
const { createUsageRecorder } = require('../src/usage');

test('records Gemini Live usage at $4 per million tokens in AI history', async () => {
  const writes = [];
  const ref = (path) => ({
    path,
    collection: (name) => ({ doc: (id = 'event') => ref(`${path}/${name}/${id}`) }),
  });
  const db = {
    collection: (name) => ({ doc: (id) => ref(`${name}/${id}`) }),
    runTransaction: async (callback) => callback({
      get: async () => ({ exists: false }),
      set: (target, data, options) => writes.push({ path: target.path, data, options }),
      create: (target, data) => writes.push({ path: target.path, data }),
    }),
  };
  const record = createUsageRecorder(db, {
    fieldValue: { increment: (value) => value, serverTimestamp: () => 'now' },
  });
  await record('site', 'live-model', { totalTokenCount: 250000 });
  assert.equal(writes[0].path, 'Clients/site/AITokens/summary');
  assert.equal(writes[0].data.totalTokensUsed, 250000);
  assert.equal(writes[0].data.estimatedCost, 1);
  assert.equal(writes[1].path, 'Clients/site/AITokens/summary/history/event');
  assert.equal(writes[1].data.cost, 1);
  assert.equal(writes[1].data.operation, 'sip_call');
  assert.equal(writes[1].data.model, 'live-model');
  assert.ok(writes[1].data.timestamp instanceof Date);
  await assert.rejects(record('site', 'live-model', { totalTokenCount: -1 }), /invalid usage/);
  await assert.rejects(record('site', 'live-model', {}), /invalid usage/);
  await record('site', 'live-model', { totalTokenCount: 0 });
  assert.equal(writes.length, 2);
});
