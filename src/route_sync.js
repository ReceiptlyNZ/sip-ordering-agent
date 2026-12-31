const fs = require('node:fs');
const path = require('node:path');
const { parsePhoneNumberFromString } = require('libphonenumber-js');

const PREFIX = 'sip-ordering-agent:';
const DESTINATION = 'sip-agent-did,s,1';
const DESTINATION_LABEL = 'Custom Destinations:SIP Agent Preserve DID';
const TEMPLATE = {
  cidnum: '',
  privacyman: false,
  alertinfo: '',
  ringing: false,
  mohclass: 'default',
  grppre: '',
  delay_answer: 0,
  pricid: false,
  pmmaxretries: '3',
  pmminlength: '10',
  reversal: false,
  rvolume: '',
  fanswer: false,
};

function nationalDid(value) {
  if (typeof value !== 'string') return null;
  const phone = parsePhoneNumberFromString(value.trim(), { defaultCountry: 'NZ', extract: false });
  if (!phone?.isValid() || phone.country !== 'NZ' || phone.ext) return null;
  return phone.formatNational().replace(/\D/g, '');
}

function knownDestination(route) {
  return route.destinationConnection === DESTINATION_LABEL ||
    /^Extensions:\s*300(?:\s|$)/.test(route.destinationConnection || '');
}

function planRoutes(clients, routes) {
  const desired = new Map();
  const ownersByDid = new Map();
  const managed = new Map();
  const blocked = new Set();
  const errors = [];
  for (const [id, client] of clients) {
    if (client.enableSIPAgent == null || client.enableSIPAgent === false) continue;
    if (client.enableSIPAgent !== true) {
      blocked.add(id);
      errors.push(`Client ${id} has an invalid enableSIPAgent value`);
      continue;
    }
    if (client.companyNumber == null || client.companyNumber === '') continue;
    const did = nationalDid(client.companyNumber);
    if (!did) {
      blocked.add(id);
      errors.push(`Client ${id} has an invalid NZ site number`);
      continue;
    }
    desired.set(id, did);
    const owners = ownersByDid.get(did) || [];
    owners.push(id);
    ownersByDid.set(did, owners);
  }
  for (const owners of ownersByDid.values()) {
    if (owners.length > 1) {
      owners.forEach((id) => blocked.add(id));
      errors.push(`Multiple enabled clients have the same site number: ${owners.join(', ')}`);
    }
  }
  for (const route of routes) {
    if (!route || typeof route.id !== 'string' || typeof route.extension !== 'string' ||
        typeof route.cidnum !== 'string') {
      throw new Error('FreePBX returned an invalid inbound route');
    }
    if (typeof route.description !== 'string' || !route.description.startsWith(PREFIX)) continue;
    const id = route.description.slice(PREFIX.length);
    if (!id || managed.has(id)) {
      blocked.add(id);
      errors.push(`Ambiguous managed route reference for client ${id || '(empty)'}`);
      continue;
    }
    managed.set(id, route);
  }

  const actions = [];
  for (const [id, route] of managed) {
    if (blocked.has(id) || desired.has(id)) continue;
    if (!knownDestination(route)) {
      errors.push(`Managed route for client ${id} has an unexpected destination`);
      continue;
    }
    actions.push({ type: 'remove', id, route });
  }
  for (const [id, did] of desired) {
    if (blocked.has(id)) continue;
    const route = managed.get(id);
    if (routes.some((item) => item.extension === did && item !== route)) {
      errors.push(`Client ${id} conflicts with an existing inbound route`);
      continue;
    }
    if (route && !knownDestination(route)) {
      errors.push(`Managed route for client ${id} has an unexpected destination`);
      continue;
    }
    const input = { ...TEMPLATE, extension: did, description: `${PREFIX}${id}`, destination: DESTINATION };
    if (!route) {
      actions.push({ type: 'add', id, input });
    } else if (route.extension !== did ||
        route.destinationConnection !== DESTINATION_LABEL ||
        Object.entries(TEMPLATE).some(([key, value]) => route[key] !== value)) {
      actions.push({ type: 'update', id, route, input });
    }
  }
  return { actions, errors };
}

function createStateFile(filename) {
  return {
    read() {
      let raw;
      try {
        raw = fs.readFileSync(filename, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return null;
        throw error;
      }
      const state = JSON.parse(raw);
      if (state.pending !== true ||
          (state.transactionId !== null && typeof state.transactionId !== 'string')) {
        throw new Error('Invalid FreePBX reload state file');
      }
      return state;
    },
    write(state) {
      const temporary = `${filename}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temporary, filename);
    },
    clear() {
      fs.unlinkSync(filename);
    },
  };
}

function createRouteSync({ cache, pbx, state = createStateFile(path.join(__dirname, '..', '.freepbx-sync-state.json')) }) {
  let stopped = false;
  let running = false;
  let timer;
  let requested = false;

  async function applyPending() {
    const pending = state.read();
    if (!pending) return;
    let id = pending.transactionId;
    if (!id) {
      id = await pbx.startReload();
      state.write({ pending: true, transactionId: id });
    }
    for (let attempt = 0; attempt < 30; attempt++) {
      const result = await pbx.reloadStatus(id);
      if (result.message === 'Executed') {
        state.clear();
        console.log('FreePBX configuration applied');
        return;
      }
      if (result.message === 'Failed') {
        state.write({ pending: true, transactionId: null });
        throw new Error(`FreePBX configuration reload failed: ${result.details || 'unknown error'}`);
      }
      if (result.message !== 'Processing') {
        throw new Error(`Unexpected FreePBX reload status: ${result.message}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 2000));
    }
    throw new Error('FreePBX configuration reload is still pending');
  }

  async function reconcile() {
    const snapshot = cache.getClients();
    await applyPending();
    if (!cache.isCurrent(snapshot) || stopped) return;
    const routes = await pbx.listRoutes();
    if (!cache.isCurrent(snapshot) || stopped) return;
    const { actions, errors } = planRoutes(snapshot, routes);
    for (const error of errors) console.error(`FreePBX sync: ${error}`);
    let attempted = false;
    try {
      for (const action of actions) {
        if (!cache.isCurrent(snapshot) || stopped) break;
        if (action.route) {
          const current = await pbx.getRoute(action.route.id);
          if (JSON.stringify(current) !== JSON.stringify(action.route)) {
            throw new Error(`Managed route for client ${action.id} changed during reconciliation`);
          }
        }
        if (action.type !== 'remove') {
          const currentRoutes = await pbx.listRoutes();
          if (currentRoutes.some((route) =>
            route.extension === action.input.extension && route.id !== action.route?.id)) {
            throw new Error(`Inbound route for client ${action.id} is already in use`);
          }
        }
        if (!cache.isCurrent(snapshot) || stopped) break;
        if (!attempted) {
          state.write({ pending: true, transactionId: null });
          attempted = true;
        }
        if (action.type === 'add') {
          await pbx.mutate('addInboundRoute', action.input);
        } else if (action.type === 'update') {
          await pbx.mutate('updateInboundRoute', {
            ...action.input,
            oldExtension: action.route.extension,
            oldCidnum: action.route.cidnum,
          });
        } else {
          await pbx.mutate('removeInboundRoute', { id: action.route.id });
        }
        console.log(`FreePBX managed route ${action.type} completed for client ${action.id}`);
      }
    } finally {
      if (attempted) await applyPending();
    }
  }

  async function run() {
    if (running || stopped) return;
    running = true;
    requested = false;
    try {
      await reconcile();
    } catch (error) {
      console.error(`FreePBX route sync failed: ${error.message}`);
    } finally {
      running = false;
      if (!stopped) timer = setTimeout(run, requested ? 0 : 60000);
    }
  }

  return {
    schedule() {
      if (stopped) return;
      requested = true;
      if (!running) {
        clearTimeout(timer);
        timer = setTimeout(run, 0);
      }
    },
    stop() {
      stopped = true;
      clearTimeout(timer);
    },
    reconcile,
  };
}

module.exports = { createRouteSync, createStateFile, nationalDid, planRoutes };
