const test = require('node:test');
const assert = require('node:assert/strict');
const { FreePBX } = require('../src/freepbx');

const config = {
  freepbxUrl: 'https://pbx.example',
  freepbxClientId: 'client',
  freepbxKey: 'secret',
};

test('requests limited scopes and retrieves every inbound route page', async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push(url);
    if (url.endsWith('/token')) {
      assert.equal(options.body.get('scope'), [
        'gql:core:read:did', 'gql:core:write:did',
        'gql:framework:read:modules', 'gql:framework:write:modules',
      ].join(' '));
      return Response.json({ access_token: 'token', expires_in: 3600 });
    }
    assert.equal(options.headers.authorization, 'Bearer token');
    const body = JSON.parse(options.body);
    return Response.json({ data: { allInboundRoutes: body.variables.after
      ? { edges: [{ node: { id: 'b' } }], pageInfo: { hasNextPage: false, endCursor: 'b' } }
      : { edges: [{ node: { id: 'a' } }], pageInfo: { hasNextPage: true, endCursor: 'a' } },
    } });
  };
  const routes = await new FreePBX(config, fetcher).listRoutes();
  assert.deepEqual(routes, [{ id: 'a' }, { id: 'b' }]);
  assert.equal(calls.filter((url) => url.endsWith('/token')).length, 1);
});

test('invalidates an unauthorized token for the next reconciliation', async () => {
  let tokenRequests = 0;
  const fetcher = async (url) => {
    if (url.endsWith('/token')) {
      tokenRequests++;
      return Response.json({ access_token: `token-${tokenRequests}`, expires_in: 3600 });
    }
    if (tokenRequests === 1) return new Response(null, { status: 401 });
    return Response.json({ data: { inboundRoute: null } });
  };
  const pbx = new FreePBX(config, fetcher);
  await assert.rejects(pbx.getRoute('123/'), /HTTP 401/);
  assert.equal(await pbx.getRoute('123/'), null);
  assert.equal(tokenRequests, 2);
});
