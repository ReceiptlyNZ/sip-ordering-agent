const SCOPES = [
  'gql:core:read:did',
  'gql:core:write:did',
  'gql:framework:read:modules',
  'gql:framework:write:modules',
].join(' ');

const ROUTE_FIELDS = `
  id extension cidnum description privacyman alertinfo ringing mohclass grppre
  delay_answer pricid pmmaxretries pmminlength reversal rvolume fanswer destinationConnection
`;

class FreePBX {
  constructor(config, fetcher = fetch) {
    this.base = `${config.freepbxUrl}/admin/api/api`;
    this.clientId = config.freepbxClientId;
    this.clientSecret = config.freepbxKey;
    this.fetch = fetcher;
    this.token = null;
    this.tokenExpiresAt = 0;
  }

  async request(url, options) {
    const response = await this.fetch(url, {
      ...options,
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) {
      const error = new Error(`FreePBX request failed with HTTP ${response.status}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  async accessToken() {
    if (this.token && Date.now() < this.tokenExpiresAt) return this.token;
    const body = new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: this.clientId,
      client_secret: this.clientSecret,
      scope: SCOPES,
    });
    const result = await this.request(`${this.base}/token`, { method: 'POST', body });
    if (typeof result.access_token !== 'string' || !result.access_token ||
        !Number.isFinite(result.expires_in) || result.expires_in <= 0) {
      throw new Error('FreePBX returned an invalid OAuth token response');
    }
    this.token = result.access_token;
    this.tokenExpiresAt = Date.now() + Math.max(0, result.expires_in - 60) * 1000;
    return this.token;
  }

  async graphql(query, variables = {}) {
    const token = await this.accessToken();
    let result;
    try {
      result = await this.request(`${this.base}/gql`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      });
    } catch (error) {
      if (error.status === 401) this.token = null;
      throw error;
    }
    if (result.errors?.length) {
      throw new Error(`FreePBX GraphQL error: ${result.errors.map((error) => error.message).join('; ')}`);
    }
    if (!result.data) throw new Error('FreePBX GraphQL response has no data');
    return result.data;
  }

  async listRoutes() {
    const routes = [];
    let after = null;
    do {
      const data = await this.graphql(`query ($after: String) {
        allInboundRoutes(first: 100, after: $after) {
          edges { node { ${ROUTE_FIELDS} } }
          pageInfo { hasNextPage endCursor }
        }
      }`, { after });
      const page = data.allInboundRoutes;
      if (!Array.isArray(page?.edges) || typeof page.pageInfo?.hasNextPage !== 'boolean') {
        throw new Error('FreePBX returned an invalid inbound-route list');
      }
      routes.push(...page.edges.map((edge) => edge.node));
      if (!page.pageInfo.hasNextPage) break;
      if (!page.pageInfo.endCursor || page.pageInfo.endCursor === after) {
        throw new Error('FreePBX inbound-route pagination did not advance');
      }
      after = page.pageInfo.endCursor;
    } while (true);
    return routes;
  }

  async getRoute(id) {
    const data = await this.graphql(`query ($id: ID!) {
      inboundRoute(id: $id) { ${ROUTE_FIELDS} }
    }`, { id });
    if (!Object.hasOwn(data, 'inboundRoute')) throw new Error('FreePBX did not return the route');
    return data.inboundRoute;
  }

  async mutate(name, input) {
    const data = await this.graphql(`mutation ($input: ${name}Input!) {
      ${name}(input: $input) { status message }
    }`, { input });
    const result = data[name];
    if (result?.status !== true) throw new Error(`FreePBX ${name} failed: ${result?.message || 'invalid response'}`);
  }

  async startReload() {
    const data = await this.graphql(`mutation {
      doreload(input: {}) { status message transaction_id }
    }`);
    const result = data.doreload;
    if (result?.status !== true || !result.transaction_id) {
      throw new Error(`FreePBX reload could not start: ${result?.message || 'invalid response'}`);
    }
    return result.transaction_id;
  }

  async reloadStatus(id) {
    const data = await this.graphql(`query ($id: ID!) {
      fetchApiStatus(txnId: $id) { status message details }
    }`, { id });
    if (data.fetchApiStatus?.status !== true || !data.fetchApiStatus.message) {
      throw new Error('FreePBX reload status is unavailable');
    }
    return data.fetchApiStatus;
  }
}

module.exports = { FreePBX };
