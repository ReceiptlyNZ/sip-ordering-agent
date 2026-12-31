const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('Gemini session forwards usage metadata to the recorder without changing audio', async () => {
  class Socket extends EventEmitter {
    static OPEN = 1;
    static CONNECTING = 0;
    constructor() {
      super();
      this.readyState = Socket.OPEN;
      this.bufferedAmount = 0;
      Socket.instance = this;
    }
    send() {}
    close() {}
  }
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/gemini.js'), 'utf8'), {
    module, exports: module.exports, require: () => Socket, URL, Buffer, setTimeout, clearTimeout,
  });
  const usage = [];
  const audio = [];
  const session = new module.exports.GeminiSession(
    { apiKey: 'test', model: 'model', voice: 'voice' },
    {
      onUsage: (value) => usage.push(value.totalTokenCount),
      onAudio: (value) => audio.push(value),
      onInterrupted: () => {},
      onTurnComplete: () => {},
      onFailure: (error) => { throw error; },
    },
    { id: 'site', name: 'Cafe' },
  );
  const connecting = session.connect();
  Socket.instance.emit('open');
  Socket.instance.emit('message', Buffer.from(JSON.stringify({ setupComplete: {} })));
  await connecting;
  Socket.instance.emit('message', Buffer.from(JSON.stringify({
    usageMetadata: { totalTokenCount: 123 },
    serverContent: { modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: 'AAA=' } }] } },
  })));
  assert.deepEqual(usage, [123]);
  assert.equal(audio[0].length, 2);
  session.close();
});
