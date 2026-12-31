const net = require('node:net');

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function loadConfig() {
  try {
    process.loadEnvFile();
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const address = required('SIP_BIND_ADDRESS');
  if (net.isIP(address) !== 4 || address === '0.0.0.0') {
    throw new Error('SIP_BIND_ADDRESS must be a specific local IPv4 address');
  }
  const port = Number(process.env.SIP_PORT || 5060);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SIP_PORT must be a port number between 1 and 65535');
  }
  const domain = required('SIP_DOMAIN');
  const extension = required('SIP_EXTENSION');
  const registrar = process.env.SIP_REGISTRAR?.trim() || `sip:${domain}`;
  if (!registrar.startsWith('sip:') || /[\s<>]/.test(registrar)) {
    throw new Error('SIP_REGISTRAR must be a sip: URI for the UDP registrar');
  }
  if (/[\s@<>:]/.test(domain) || /[\s@<>:]/.test(extension)) {
    throw new Error('SIP_DOMAIN and SIP_EXTENSION must not contain URI syntax');
  }
  const freepbxUrl = new URL(required('FREEPBX_BASE_URL'));
  if (!['http:', 'https:'].includes(freepbxUrl.protocol) ||
      freepbxUrl.username || freepbxUrl.password || freepbxUrl.pathname !== '/' ||
      freepbxUrl.search || freepbxUrl.hash) {
    throw new Error('FREEPBX_BASE_URL must be an HTTP(S) origin without credentials or a path');
  }
  if (extension !== '300') {
    throw new Error('SIP_EXTENSION must be 300 for managed inbound routes');
  }

  return {
    bindAddress: address,
    sipPort: port,
    registrar,
    aor: `sip:${extension}@${domain}`,
    username: extension,
    password: required('SIP_PASSWORD'),
    apiKey: required('GEMINI_API_KEY'),
    model: process.env.GEMINI_MODEL?.trim() || 'gemini-4-live',
    voice: process.env.GEMINI_VOICE?.trim() || 'Aoede',
    freepbxUrl: freepbxUrl.origin,
    freepbxClientId: required('FREEPBX_CLIENT_ID'),
    freepbxKey: required('FREEPBX_KEY'),
  };
}

module.exports = { loadConfig };
