const { NodeUserAgent } = require('zerosip');
const { alawToPCM, ulawToPCM } = require('g711');
const { loadConfig } = require('./config');
const { GeminiSession } = require('./gemini');
const { createClientCache, defaultFirestore, describeSipDestination } = require('./company_lookup');
const { createUsageRecorder } = require('./usage');
const { FreePBX } = require('./freepbx');
const { createRouteSync } = require('./route_sync');

const FRAME_BYTES = 960; // 20 ms, 24 kHz, mono PCM16.
const MAX_QUEUED_BYTES = 24000 * 2 * 15;

function supportedOffer(sdp) {
  if (!sdp) return false;
  const lines = sdp.toString('utf8').split(/\r?\n/);
  const audioLine = lines.find((line) => line.startsWith('m=audio '));
  if (!audioLine) return false;
  const fields = audioLine.split(/\s+/);
  if (Number(fields[1]) <= 0 || fields[2] !== 'RTP/AVP') return false;
  const formats = fields.slice(3);
  const firstG711 = formats.find((value) => value === '0' || value === '8');
  const audioStart = lines.indexOf(audioLine);
  const nextMedia = lines.findIndex((line, index) => index > audioStart && line.startsWith('m='));
  const audioAttributes = lines.slice(audioStart + 1, nextMedia < 0 ? undefined : nextMedia);
  const telephoneEvent = audioAttributes.some(
    (line) => /^a=rtpmap:101\s+telephone-event\/8000(?:\/1)?$/i.test(line),
  );
  const nonDuplex = audioAttributes.some(
    (line) => /^a=(sendonly|recvonly|inactive)$/i.test(line),
  );
  return firstG711 === '0' && formats.includes('8') &&
    formats.includes('101') && telephoneEvent && !nonDuplex;
}

function decodeAudio(frame) {
  const samples = frame.payloadType === 0
    ? ulawToPCM(frame.payload, 16)
    : alawToPCM(frame.payload, 16);
  const result = Buffer.alloc(samples.length * 4);
  for (let i = 0; i < samples.length; i++) {
    result.writeInt16LE(samples[i], i * 4);
    result.writeInt16LE(samples[i], i * 4 + 2);
  }
  return result;
}

function main() {
  const config = loadConfig();
  const recordUsage = createUsageRecorder(defaultFirestore());
  const ua = new NodeUserAgent(`${config.bindAddress}:${config.sipPort}`);
  let diagnoseDestination = process.env.SIP_DIAGNOSE_DESTINATION === '1';
  let routeSync;
  const clientCache = createClientCache({ onChange: () => routeSync?.schedule() });
  routeSync = createRouteSync({ cache: clientCache, pbx: new FreePBX(config) });
  if (config.freepbxUrl.startsWith('http:')) {
    console.warn('FreePBX API uses HTTP; credentials and tokens are not encrypted');
  }
  let call = null;
  let stopping = false;

  function closeCall(session, { hangup = false, reject = false } = {}) {
    if (session.closed) return;
    session.closed = true;
    if (call === session) call = null;
    clearInterval(session.playbackTimer);
    session.gemini?.close();
    try {
      if (hangup && session.answered) ua.hangup(session.id);
      else if (reject && !session.answered) ua.reject(session.id, 480);
    } catch (error) {
      console.error(`SIP call cleanup failed: ${error.message}`);
    }
  }

  function failCall(session, error) {
    if (session.closed) return;
    console.error(`Call ended: ${error.message}`);
    closeCall(session, { hangup: true, reject: true });
  }

  function queueAudio(session, pcm) {
    if (session.closed) return;
    session.turnComplete = false;
    if (session.output.length + pcm.length > MAX_QUEUED_BYTES) {
      failCall(session, new Error('Generated audio exceeded the playback buffer'));
      return;
    }
    session.output = Buffer.concat([session.output, pcm]);
  }

  function playFrame(session) {
    if (session.closed || !session.answered || session.output.length === 0) return;
    let frame;
    if (session.output.length >= FRAME_BYTES) {
      frame = session.output.subarray(0, FRAME_BYTES);
      session.output = session.output.subarray(FRAME_BYTES);
    } else if (session.turnComplete && session.output.length >= 2) {
      frame = Buffer.alloc(FRAME_BYTES);
      const length = session.output.length - (session.output.length % 2);
      session.output.copy(frame, 0, 0, length);
      session.output = session.output.subarray(length);
    } else {
      return;
    }
    const samples = new Array(FRAME_BYTES / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = frame.readInt16LE(i * 2);
    try {
      ua.sendPcmAudio(session.id, samples, 24000);
    } catch (error) {
      failCall(session, new Error(`Could not send call audio: ${error.message}`));
    }
  }

  async function incoming(event) {
    if (stopping || call) {
      ua.reject(event.callId, 486);
      return;
    }
    if (!supportedOffer(event.sdp)) {
      console.error('Rejected call: unsupported SDP offer');
      ua.reject(event.callId, 488);
      return;
    }

    const session = {
      id: event.callId,
      answered: false,
      closed: false,
      output: Buffer.alloc(0),
      turnComplete: false,
      playbackTimer: null,
      gemini: null,
    };
    call = session;
    try {
      if (diagnoseDestination) {
        console.log(`SIP destination diagnostic: ${describeSipDestination(event.to)}`);
        diagnoseDestination = false;
      }
      const business = clientCache.lookup(event.to);
      if (session.closed) return;
      console.log(business ? 'Matched dialled number to a business' : 'No business matched; using generic greeting');
      session.gemini = new GeminiSession(config, {
        onAudio: (pcm) => queueAudio(session, pcm),
        onInterrupted: () => {
          session.output = Buffer.alloc(0);
          session.turnComplete = false;
        },
        onTurnComplete: () => {
          if (session.output.length % 2 !== 0) {
            failCall(session, new Error('Gemini Live returned incomplete PCM audio'));
          } else {
            session.turnComplete = true;
          }
        },
        onFailure: (error) => failCall(session, error),
        onUsage: (metadata) => {
          if (!business) {
            console.error('Cannot record Gemini Live usage: call has no matched client');
            return;
          }
          recordUsage(business.id, config.model, metadata).catch((error) => {
            console.error(`Could not record Gemini Live usage for client ${business.id}: ${error.message}`);
          });
        },
      }, business);
      await session.gemini.connect();
      if (session.closed) return;
      ua.answer(session.id, null);
      session.answered = true;
      session.playbackTimer = setInterval(() => playFrame(session), 20);
      session.gemini.greet();
      console.log('Call answered; audio is being sent to Gemini Live');
    } catch (error) {
      failCall(session, error);
    }
  }

  function handleEvent(event) {
    if (event.type === 'IncomingCall') {
      incoming(event).catch((error) => {
        console.error(`Could not handle incoming call: ${error.message}`);
      });
    } else if (event.type === 'AudioFrame' && call?.id === event.callId) {
      if (call.answered && (event.payloadType === 0 || event.payloadType === 8)) {
        try {
          call.gemini.sendAudio(decodeAudio(event));
        } catch (error) {
          failCall(call, error);
        }
      }
    } else if ((event.type === 'CallHungUp' || event.type === 'CallFailed') &&
               call?.id === event.callId) {
      closeCall(call);
      console.log('Call ended');
    } else if (event.type === 'Registered') {
      console.log('SIP registration succeeded');
    } else if (event.type === 'RegistrationFailed') {
      console.error(`SIP registration failed: ${event.code} ${event.reason}`);
    }
  }

  const pollTimer = setInterval(() => {
    try {
      let event;
      while ((event = ua.pollEvent())) handleEvent(event);
    } catch (error) {
      console.error(`SIP event processing failed: ${error.message}`);
      shutdown(1);
    }
  }, 10);

  function shutdown(code) {
    if (stopping) return;
    stopping = true;
    if (call) closeCall(call, { hangup: true, reject: true });
    clearInterval(pollTimer);
    routeSync.stop();
    clientCache.stop();
    process.exitCode = code;
  }

  process.once('SIGINT', () => shutdown(0));
  process.once('SIGTERM', () => shutdown(0));
  try {
    ua.register(config.registrar, config.aor, config.username, config.password, 300);
    console.log('SIP registration requested');
  } catch (error) {
    console.error(`SIP registration could not start: ${error.message}`);
    shutdown(1);
  }
}

try {
  main();
} catch (error) {
  console.error(`Startup failed: ${error.message}`);
  process.exitCode = 1;
}
