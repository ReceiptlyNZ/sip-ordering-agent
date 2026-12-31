const { applicationDefault, getApps, initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { parsePhoneNumberFromString } = require('libphonenumber-js');

function normalizePhone(value) {
  if (typeof value !== 'string') return null;
  const phone = parsePhoneNumberFromString(value.trim(), {
    defaultCountry: 'NZ',
    extract: false,
  });
  return phone?.isValid() && !phone.ext ? phone.number : null;
}

function dialledNumber(to) {
  if (typeof to !== 'string') return null;
  const match = /^sips?:([^@;?]+)@/i.exec(to.trim());
  if (!match) return null;
  try {
    return normalizePhone(decodeURIComponent(match[1]));
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

function describeSipDestination(to) {
  if (typeof to !== 'string') return 'missing SIP To address';
  const match = /sips?:([^@;?\s<>]+)@/i.exec(to);
  if (!match) return 'unrecognized SIP To address';
  try {
    const user = decodeURIComponent(match[1]);
    if (!/^\+?\d{1,32}$/.test(user)) return 'non-numeric SIP destination';
    const format = /^sips?:/i.test(to.trim()) ? 'URI' : 'name-address';
    return `${user} (${format})`;
  } catch (error) {
    if (error instanceof URIError) return 'invalid SIP destination encoding';
    throw error;
  }
}

function defaultFirestore() {
  const app = getApps().find((item) => item.name === '[DEFAULT]') ||
    initializeApp({ credential: applicationDefault() });
  return getFirestore(app);
}

function lookupBusiness(to, clients) {
  const number = dialledNumber(to);
  if (!number) return null;
  const matches = [...clients.entries()].filter(
    ([, client]) => normalizePhone(client.companyNumber) === number,
  );
  if (matches.length > 1) {
    throw new Error('Dialled number matches more than one Firebase client');
  }
  if (matches.length === 0) return null;

  const [id, client] = matches[0];
  const name = client.companyName;
  if (typeof name !== 'string' || !name.trim() ||
      name.trim().length > 160 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw new Error('Matched Firebase client has an invalid companyName');
  }
  return { id, name: name.trim() };
}

function createClientCache({ db = defaultFirestore(), onChange = () => {} } = {}) {
  let clients = null;
  let unsubscribe;
  let retryTimer;
  let stopped = false;

  function subscribe() {
    console.log('Subscribing to Firebase Clients cache');
    unsubscribe = db.collection('Clients')
      .onSnapshot((snapshot) => {
        if (stopped) return;
        const initial = clients === null;
        clients = new Map(snapshot.docs.map((doc) => {
          const { companyNumber, companyName, enableSIPAgent } = doc.data();
          return [doc.id, { companyNumber, companyName, enableSIPAgent }];
        }));
        const enabled = [...clients.values()].filter((client) => client.enableSIPAgent === true).length;
        console.log(`Firebase client cache ${initial ? 'initialized' : 'updated'}: ${clients.size} clients, ${enabled} SIP-enabled`);
        onChange();
      }, (error) => {
        if (stopped) return;
        clients = null;
        console.error(`Firebase client cache listener failed: ${error.message}`);
        onChange();
        retryTimer = setTimeout(subscribe, 5000);
      });
  }

  subscribe();
  return {
    getClients() {
      if (!clients) throw new Error('Firebase client cache is not ready');
      return clients;
    },
    isCurrent(snapshot) {
      return clients !== null && clients === snapshot;
    },
    lookup(to) {
      if (!dialledNumber(to)) return null;
      return lookupBusiness(to, this.getClients());
    },
    stop() {
      stopped = true;
      clearTimeout(retryTimer);
      unsubscribe?.();
      clients = null;
    },
  };
}

module.exports = { createClientCache, defaultFirestore, describeSipDestination, dialledNumber, lookupBusiness, normalizePhone };
