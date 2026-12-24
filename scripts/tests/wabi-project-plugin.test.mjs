import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile, chmod } from 'node:fs/promises';
import { connect, createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { request as httpRequest } from 'node:http';
import { createProjectPlugin, startControl } from '../wabi-project-plugin.mjs';
import { tools, wholeServerInstructions, wholeServerTools } from '../wabi-project-mcp.mjs';
import { packagePlugin } from '../package-wabi-project-plugin.mjs';

const connection = { version: 1, serverUrl: 'https://wabi.example', channelId: 'project_one', botToken: 'private-bot-secret' };
const callback = 'https://chatgpt.com/connector_platform_oauth_redirect';
const issuer = 'https://plugin.example';
const resource = `${issuer}/mcp`;
const verifier = 'v'.repeat(43);
const hash = value => createHash('sha256').update(value).digest('base64url');
const accept = { Accept: 'application/json, text/event-stream' };
async function fixture(t, fetcher = async () => new Response(JSON.stringify({ tasks: [], pages: [] })), extra = {}) {
  let clock = Date.now();
  const plugin = createProjectPlugin({ connection, publicUrl: issuer, callbackUrls: [callback], connectionName: 'Dot · disposable Project', fetcher, now: () => clock, ...extra });
  plugin.server.listen(0, '127.0.0.1'); await once(plugin.server, 'listening');
  t.after(() => { plugin.server.close(); plugin.server.closeAllConnections(); });
  const base = `http://127.0.0.1:${plugin.server.address().port}`;
  const request = (path, options = {}) => fetch(`${base}${extra.authPath && ['/register', '/authorize', '/token', '/revoke'].includes(path.split('?')[0]) ? extra.authPath : ''}${path}`, { redirect: 'manual', ...options });
  const post = (path, params, form = false, headers = {}) => request(path, { method: 'POST', headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...headers }, body: form ? new URLSearchParams(params).toString() : JSON.stringify(params) });
  async function register() {
    const response = await post('/register', { redirect_uris: [callback], token_endpoint_auth_method: 'none' }); assert.equal(response.status, 201); return (await response.json()).client_id;
  }
  async function start(clientId, changes = {}) {
    return request(`/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: callback, resource, scope: 'project:read project:write', response_type: 'code', state: 'opaque-state', code_challenge_method: 'S256', code_challenge: hash(verifier), ...changes })}`);
  }
  async function approve(response, linkCode = plugin.rotateLink(), changes = {}) {
    const html = await response.text(), transaction = /name="transaction" value="([^"]+)"/.exec(html)?.[1];
    const cookie = response.headers.get('set-cookie').split(';')[0];
    return post('/authorize', { transaction, linkCode, consent: 'yes', ...changes }, true, { Cookie: cookie, Origin: issuer });
  }
  async function exchange(clientId, code, changes = {}) {
    return post('/token', { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: verifier, redirect_uri: callback, resource, ...changes }, true);
  }
  async function link() {
    const clientId = await register(), approved = await approve(await start(clientId)); assert.equal(approved.status, 303);
    const target = new URL(approved.headers.get('location')); assert.equal(target.searchParams.get('iss'), issuer); assert.equal(target.searchParams.get('state'), 'opaque-state');
    const tokens = await exchange(clientId, target.searchParams.get('code')); assert.equal(tokens.status, 200);
    return { clientId, ...await tokens.json() };
  }
  async function rpc(token, method, params = {}, id = 1, extraHeaders = {}) {
    return post('/mcp', { jsonrpc: '2.0', ...(id === undefined ? {} : { id }), method, params }, false, { ...accept, Authorization: `Bearer ${token}`, ...extraHeaders });
  }
  return { plugin, request, post, register, start, approve, exchange, link, rpc, advance: ms => clock += ms };
}

test('discovery and transport require auth, correct origin, versions and bounded input', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/health')).status, 200);
  const rebindingStatus = await new Promise((resolve, reject) => {
    const request = httpRequest(f.plugin.server.address() ? `http://127.0.0.1:${f.plugin.server.address().port}/health` : '', { headers: { Host: 'rebind.attacker.example' } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(rebindingStatus, 403);
  const noauth = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' }); assert.equal(noauth.status, 401); assert(noauth.headers.get('www-authenticate').includes('resource_metadata'));
  assert.equal((await f.request('/.well-known/oauth-protected-resource')).status, 200);
  const discovery = await (await f.request('/.well-known/oauth-authorization-server')).json(); assert.deepEqual(discovery.code_challenge_methods_supported, ['S256']);
  const tokens = await f.link();
  const initialized = await (await f.rpc(tokens.access_token, 'initialize', { protocolVersion: '2025-06-18' })).json(); assert.equal(initialized.result.protocolVersion, '2025-06-18'); assert(initialized.result.instructions.includes('Done only'));
  assert(initialized.result.instructions.includes('^c/src/auth.ts:120-135'));
  assert(initialized.result.instructions.includes('a citation grants no access'));
  assert.equal((await f.rpc(tokens.access_token, 'ping', {}, 2, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await f.rpc(tokens.access_token, 'ping', {}, 2, { 'MCP-Protocol-Version': 'wrong' })).status, 400);
  assert.equal((await f.rpc(tokens.access_token, 'ping', {}, 2, { Accept: 'text/event-stream' })).status, 406);
  assert.equal((await f.request('/mcp', { headers: { Authorization: `Bearer ${tokens.access_token}` } })).status, 405);
  assert.equal((await f.post('/mcp', { jsonrpc: '2.0', id: 3, method: 'ping', params: 'invalid' }, false, { ...accept, Authorization: `Bearer ${tokens.access_token}` })).status, 400);
  assert.equal((await f.post('/mcp', { content: 'x'.repeat(140000) }, false, { ...accept, Authorization: `Bearer ${tokens.access_token}` })).status, 413);
});
test('a request body held across revocation cannot start a Project operation', async t => {
  let reads = 0; const f = await fixture(t, async () => { reads++; return new Response(JSON.stringify({ tasks: [], pages: [] })); });
  const tokens = await f.link(), incoming = once(f.plugin.server, 'request');
  let request;
  const response = new Promise((resolve, reject) => {
    request = httpRequest(`http://127.0.0.1:${f.plugin.server.address().port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${tokens.access_token}` } }, response => { response.resume(); resolve(response.statusCode); });
    request.on('error', reject);
  });
  request.write('{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"project_brief"}');
  await incoming; f.plugin.revoke(); request.end('}');
  assert.equal(await response, 401); assert.equal(reads, 0);
});
test('callbacks, resource, consent and cookie bind private single-use linking', async t => {
  const f = await fixture(t), client = await f.register(), code = f.plugin.rotateLink();
  assert.equal((await f.post('/register', { redirect_uris: ['https://evil.example/callback'] })).status, 400);
  assert.equal((await f.start(client, { redirect_uri: 'https://evil.example/callback' })).status, 400);
  assert.equal((await f.start(client, { resource: 'https://other.example/mcp' })).status, 400);
  assert.equal((await f.approve(await f.start(client), code, { consent: 'no' })).status, 403);
  assert.equal(f.plugin.consentStatus().lastConsentFailure.reason, 'consent_missing');
  assert.equal((await f.approve(await f.start(client), 'wrong')).status, 403);
  assert.equal(f.plugin.consentStatus().lastConsentFailure.reason, 'code_mismatch');
  const started = await f.start(client), html = await started.text(), transaction = /name="transaction" value="([^"]+)"/.exec(html)[1];
  assert.equal((await f.post('/authorize', { transaction, linkCode: code, consent: 'yes' }, true, { Origin: issuer })).status, 403);
  assert.equal(f.plugin.consentStatus().lastConsentFailure.reason, 'cookie_missing');
  assert.deepEqual(Object.keys(f.plugin.consentStatus().lastConsentFailure), ['reason', 'at']);
  assert(!JSON.stringify(f.plugin.consentStatus()).includes(code));
  const approved = await f.approve(await f.start(client), code); assert.equal(approved.status, 303);
  assert.equal(f.plugin.consentStatus().lastConsentFailure, null);
  assert.equal((await f.approve(await f.start(client), code)).status, 403);
});
test('PKCE, code replay, client and resource binding reject bad token exchanges', async t => {
  const f = await fixture(t), client = await f.register(), other = await f.register();
  const approved = await f.approve(await f.start(client)); const code = new URL(approved.headers.get('location')).searchParams.get('code');
  assert.equal((await f.exchange(other, code)).status, 400);
  assert.equal((await f.exchange(client, code, { code_verifier: 'z'.repeat(43) })).status, 400);
  assert.equal((await f.exchange(client, code, { resource: 'https://other.example' })).status, 400);
  assert.equal((await f.exchange(client, code)).status, 200);
  assert.equal((await f.exchange(client, code)).status, 400);
});
test('consent pages preserve browser form origin while refusing opaque or foreign submissions', async t => {
  const f = await fixture(t), client = await f.register(), linkCode = f.plugin.rotateLink();
  const started = await f.start(client);
  assert.equal(started.headers.get('referrer-policy'), 'same-origin');
  assert(started.headers.get('content-security-policy').includes("form-action 'self' https://chatgpt.com;"));
  assert(!started.headers.get('content-security-policy').includes('evil.example'));
  const html = await started.text(), transaction = /name="transaction" value="([^"]+)"/.exec(html)[1];
  const cookie = started.headers.get('set-cookie').split(';')[0];
  const params = { transaction, linkCode, consent: 'yes' };
  for (const badOrigin of ['null', 'https://evil.example', undefined]) {
    const response = await f.post('/authorize', params, true, { Cookie: cookie, ...(badOrigin ? { Origin: badOrigin } : {}) });
    assert.equal(response.status, 403);
  }
  // Rejected submissions must not consume the legitimate one-use consent.
  const approved = await f.post('/authorize', params, true, { Cookie: cookie, Origin: issuer });
  assert.equal(approved.status, 303);
  assert.equal(approved.headers.get('referrer-policy'), 'no-referrer');
  const code = new URL(approved.headers.get('location')).searchParams.get('code');
  assert.equal((await f.exchange(client, code)).status, 200);
});
test('operator-preserved public client registration still requires fresh private consent and PKCE', async t => {
  const client = 'p'.repeat(43), expires = Date.now() + 86400000;
  const registeredClients = { version: 1, issuer, clients: [{ clientId: client, redirectUris: [callback], expires }] };
  const f = await fixture(t, undefined, { registeredClients });
  assert.equal((await f.start(client)).status, 200);
  assert.equal((await f.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' }, false, { ...accept, Authorization: `Bearer ${client}` })).status, 401);
  assert.equal((await f.approve(await f.start(client), 'wrong')).status, 403);
  const approved = await f.approve(await f.start(client)); assert.equal(approved.status, 303);
  const code = new URL(approved.headers.get('location')).searchParams.get('code');
  assert.equal((await f.exchange(client, code, { code_verifier: 'z'.repeat(43) })).status, 400);
  assert.equal((await f.exchange(client, code)).status, 200);
  f.advance(86400001); assert.equal((await f.start(client)).status, 400);
  const valid = { connection, publicUrl: issuer, callbackUrls: [callback], connectionName: 'Dot' };
  for (const registration of [
    { ...registeredClients, issuer: 'https://elsewhere.example' },
    { ...registeredClients, clients: [registeredClients.clients[0], registeredClients.clients[0]] },
    { ...registeredClients, clients: [{ clientId: 'bad', redirectUris: [callback], expires }] },
    { ...registeredClients, clients: [{ clientId: client, redirectUris: ['https://evil.example/callback'], expires }] },
    { ...registeredClients, clients: [{ clientId: client, redirectUris: [callback], expires: Date.now() + 31 * 86400000 }] }
  ]) assert.throws(() => createProjectPlugin({ ...valid, registeredClients: registration }));
  const expired = await fixture(t, undefined, { registeredClients: { ...registeredClients, clients: [{ ...registeredClients.clients[0], expires: Date.now() - 1 }] } });
  assert.equal((await expired.start(client)).status, 400);
});
test('expiry, rotating renewal, wrong client and revocation invalidate credentials', async t => {
  const f = await fixture(t), tokens = await f.link(), other = await f.register();
  const renewal = (token, clientId = tokens.clientId) => f.post('/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: token, resource }, true);
  assert.equal((await renewal(tokens.refresh_token, other)).status, 400);
  f.advance(3600001); assert.equal((await f.rpc(tokens.access_token, 'ping')).status, 401);
  const renewed = await renewal(tokens.refresh_token); assert.equal(renewed.status, 200); const current = await renewed.json();
  assert.equal((await renewal(tokens.refresh_token)).status, 400);
  assert.equal((await f.post('/revoke', { client_id: tokens.clientId, token: current.refresh_token }, true)).status, 200);
  assert.equal((await f.rpc(current.access_token, 'ping')).status, 401);
  assert.equal((await renewal(current.refresh_token)).status, 400);
  const newLink = await f.link(); f.plugin.revoke(); assert.equal((await f.rpc(newLink.access_token, 'ping')).status, 401);
});
test('expired pairing and authorization code cannot complete linking', async t => {
  const f = await fixture(t), client = await f.register(), linkCode = f.plugin.rotateLink(); f.advance(600001);
  assert.equal((await f.approve(await f.start(client), linkCode)).status, 403);
  const approved = await f.approve(await f.start(client)); f.advance(60001);
  assert.equal((await f.exchange(client, new URL(approved.headers.get('location')).searchParams.get('code'))).status, 400);
});
test('tools use one configured Project, identify tools-only access and redact secrets', async t => {
  let refused = false, reads = 0;
  const f = await fixture(t, async (url, options) => {
    assert(url.startsWith('https://wabi.example/api/projects/project_one/') || url.startsWith('https://wabi.example/api/wiki/project_one/'));
    assert.equal(options.headers.Authorization, `Bot ${connection.botToken}`); reads++;
    return new Response(JSON.stringify(refused ? { error: connection.botToken } : { tasks: [], pages: [] }), { status: refused ? 403 : 200 });
  });
  const tokens = await f.link();
  const tools = await (await f.rpc(tokens.access_token, 'tools/list')).json(); assert.equal(tools.result.tools.length, 11); assert(tools.result.tools.every(x => !x.annotations.openWorldHint));
  assert.equal(tools.result.tools[0]._meta['openai/profile'], true);
  const profile = await (await f.rpc(tokens.access_token, 'tools/call', { name: 'connection_profile' })).json();
  const data = JSON.parse(profile.result.content[0].text); assert.equal(data.harness, 'none'); assert.equal(data.connectionMode, 'project_tools'); assert.equal(data.channelId, connection.channelId);
  assert(!JSON.stringify(profile).includes(connection.botToken)); assert(profile.result._meta['wabi/bookkeeping']);
  const count = reads;
  const cross = await (await f.rpc(tokens.access_token, 'tools/call', { name: 'read_card', arguments: { taskId: '../other', channelId: 'other' } })).json(); assert.equal(cross.result.isError, true); assert.equal(reads, count);
  refused = true;
  const denied = await (await f.rpc(tokens.access_token, 'tools/call', { name: 'connection_profile' })).json(); assert.equal(denied.result.isError, true); assert(!JSON.stringify(denied).includes(connection.botToken));
});
test('direct HTTP client creates, claims, adds evidence and finishes exactly one card; stale save fails', async t => {
  let card, writes = 0;
  const f = await fixture(t, async (url, options) => {
    const patch = options.body && JSON.parse(options.body);
    if (options.method === 'POST' && url.endsWith('/tasks')) { card = { ...patch, taskId: 'task_direct', revision: 1 }; writes++; }
    else if (options.method === 'POST' && url.endsWith('/claim')) { assert.equal(patch.expectedRevision, card.revision); card = { ...card, status: 'in_progress', assigneeUserId: 123, revision: card.revision + 1 }; writes++; }
    else if (options.method === 'PUT') { assert.equal(patch.expectedRevision, card.revision); card = { ...card, ...patch, revision: card.revision + 1 }; writes++; }
    return new Response(JSON.stringify(card ?? { tasks: [], pages: [] }));
  });
  const tokens = await f.link();
  const tool = async (name, args) => (await (await f.rpc(tokens.access_token, 'tools/call', { name, arguments: args })).json()).result;
  let result = await tool('create_card', { operationId: randomUUID(), title: 'Direct plugin smoke', description: 'One disposable card' }); card = JSON.parse(result.content[0].text);
  assert(result.content[1].text.includes('Done requires'));
  result = await tool('claim_card', { taskId: card.taskId, expectedRevision: card.revision }); card = JSON.parse(result.content[0].text);
  result = await tool('update_card', { taskId: card.taskId, expectedRevision: card.revision, notes: 'Direct-client acceptance passed', status: 'done' }); assert(!result.isError);
  const stale = await tool('update_card', { taskId: card.taskId, expectedRevision: 1, notes: 'Overwrite' }); assert.equal(stale.isError, true); assert.equal(writes, 3);
  const saved = JSON.parse((await tool('read_card', { taskId: card.taskId })).content[0].text); assert.equal(saved.status, 'done'); assert.equal(saved.notes, 'Direct-client acceptance passed');
});
test('package carries a real configurable endpoint, no secret and refuses overwrite', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'wabi-plugin-package-')); t.after(() => rm(temp, { recursive: true, force: true }));
  const destination = join(temp, 'plugin');
  await packagePlugin('https://my-community.example/mcp', destination);
  const manifest = JSON.parse(await readFile(join(destination, 'plugin.json'), 'utf8'));
  const mcp = JSON.parse(await readFile(join(destination, 'mcp.json'), 'utf8'));
  assert.equal(manifest.name, 'wabi-project'); assert.equal(mcp.mcpServers.wabi.type, 'streamable-http'); assert.equal(mcp.mcpServers.wabi.url, 'https://my-community.example/mcp');
  assert(!(await readFile(join(destination, 'skills/wabi-project/SKILL.md'), 'utf8')).includes(connection.botToken));
  await writeFile(join(destination, 'keep.txt'), 'User work');
  await assert.rejects(packagePlugin('https://my-community.example/mcp', destination));
  assert.equal(await readFile(join(destination, 'keep.txt'), 'utf8'), 'User work');
  for (const endpoint of ['http://remote.example/mcp', 'https://user:pass@example.org/mcp', 'https://example.org/mcp?token=secret']) await assert.rejects(packagePlugin(endpoint, join(temp, 'bad')));
});
test('invalid public origins, labels and callback config fail closed', () => {
  const valid = { connection, publicUrl: issuer, callbackUrls: [callback], connectionName: 'Dot' };
  for (const publicUrl of ['http://remote.example', 'https://user:pass@example.org', 'https://example.org/path', 'https://example.org?token=x']) assert.throws(() => createProjectPlugin({ ...valid, publicUrl }));
  for (const callbackUrls of [[], ['https://evil.example/cb#fragment'], ['http://evil.example/cb']]) assert.throws(() => createProjectPlugin({ ...valid, callbackUrls }));
  assert.throws(() => createProjectPlugin({ ...valid, connectionName: 'bad\nlabel' }));
});
test('namespaced authorization works through discovery and private control socket', async t => {
  const f = await fixture(t, undefined, { authPath: '/project-plugin' });
  const metadata = await (await f.request('/.well-known/oauth-authorization-server')).json(); assert.equal(metadata.authorization_endpoint, issuer + '/project-plugin/authorize');
  const tokens = await f.link(); assert.equal((await f.rpc(tokens.access_token, 'ping')).status, 200);
  const directory = await mkdtemp(join(tmpdir(), 'wabi-control-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const socketPath = join(directory, 'control.sock'), control = await startControl(f.plugin, socketPath); t.after(() => control.close());
  const command = line => new Promise((resolve, reject) => {
    const socket = connect(socketPath); let text = ''; socket.on('error', reject); socket.on('data', data => text += data.toString()); socket.on('end', () => resolve(JSON.parse(text))); socket.on('connect', () => socket.end(line + '\n'));
  });
  const linked = await command('link'); assert.equal(linked.linkCode.length, 43);
  assert.deepEqual(await command('status'), { lastConsentFailure: null });
  assert.equal((await f.approve(await f.start(tokens.clientId), 'wrong')).status, 403);
  const diagnostic = await command('status');
  assert.equal(diagnostic.lastConsentFailure.reason, 'code_mismatch');
  assert.deepEqual(Object.keys(diagnostic.lastConsentFailure), ['reason', 'at']);
  assert(!JSON.stringify(diagnostic).includes(linked.linkCode));
  await assert.rejects(startControl(f.plugin, socketPath));
  assert.equal((await command('revoke')).revoked, true); assert.equal((await f.rpc(tokens.access_token, 'ping')).status, 401);
  assert.deepEqual(await command('status'), { lastConsentFailure: null });
  await chmod(directory, 0o755); await assert.rejects(startControl(f.plugin, join(directory, 'unsafe.sock')));
});

// Native loopback sign-in (--loopback-callback). The shared list and the fixed texts below are the
// same for the Rust gateway: helpers/wabi-project/tests/contracts.py holds it to the same answers.
const vectors = JSON.parse(await readFile(new URL('../../helpers/wabi-project/tests/loopback-vectors.json', import.meta.url), 'utf8'));
const script = fileURLToPath(new URL('../wabi-project-plugin.mjs', import.meta.url));
const generic = 'Cannot start Wabi Project plugin. Use a protected --connection FILE, --public-url ORIGIN, --name LABEL and at least one exact --callback URL.\n';
const optionHint = '--loopback-callback must be typed exactly as http://127.0.0.1/PATH, for example http://127.0.0.1/callback, at most 4 times. Give no port: any port from 1024 to 65535 is then accepted for that path. PATH is one or more parts of letters, digits, _ or -, joined by single slashes. No localhost, no https, no query, no fragment, no dot, no percent sign, no trailing slash; 128 characters at most.\n';
const callbackHint = '--callback takes https addresses when --public-url is https. For a command-line client that returns to its own computer, such as Codex, use --loopback-callback http://127.0.0.1/callback instead.\n';
const notice = uri => `<p>After you connect, this browser returns to a program on this computer at <strong>${uri}</strong>. Continue only if you started this sign-in on this computer just now.</p>`;
const policy = (origins = ' https://chatgpt.com') => `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${origins}; frame-ancestors 'none'; base-uri 'none'`;
const consentText = 'personal Planner access.</p>', form = '<form method="post" action="/authorize">';
const loop = 'http://127.0.0.1/callback', back = 'http://127.0.0.1:36085/callback';
const refused = [400, { error: 'Only operator-approved callbacks and public PKCE clients are supported.' }];
const unregistered = [400, { error: 'Unregistered client or callback.' }];
const full = [429, { error: 'Too many pending connections.' }];
const portAddress = n => `http://127.0.0.1:${20000 + n}/callback`;
// The registration body Codex 0.179.0 sends, field for field.
const codex = uri => ({ client_name: 'Codex', redirect_uris: [uri], grant_types: ['authorization_code', 'refresh_token'], token_endpoint_auth_method: 'none', response_types: ['code'], scope: 'project:read project:write', application_type: 'native' });
const answer = async response => [response.status, await response.json()];
const header = response => response.headers.get('content-security-policy');
async function native(t, extra = { loopbackCallbackUrls: [loop] }) {
  const f = await fixture(t, undefined, extra);
  const add = async params => answer(await f.post('/register', params));
  async function registered(params) { const [status, row] = await add(params); assert.equal(status, 201); return row.client_id; }
  const refresh = (clientId, tokens) => f.post('/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource }, true);
  async function signIn(uri) {
    const clientId = await registered(codex(uri)), approved = await f.approve(await f.start(clientId, { redirect_uri: uri })); assert.equal(approved.status, 303);
    const tokens = await f.exchange(clientId, new URL(approved.headers.get('location')).searchParams.get('code'), { redirect_uri: uri }); assert.equal(tokens.status, 200);
    return { clientId, ...await tokens.json() };
  }
  return { ...f, add, registered, refresh, signIn };
}
// The real command line, with a protected made-up connection file and a spare port.
async function commandLine(t) {
  const directory = await mkdtemp(join(tmpdir(), 'wabi-plugin-start-')); t.after(() => rm(directory, { recursive: true, force: true }));
  const file = async (name, text) => { const path = join(directory, name); await writeFile(path, text, { mode: 0o600 }); return path; };
  const good = await file('connection.json', JSON.stringify(connection));
  const probe = createNetServer().listen(0, '127.0.0.1'); await once(probe, 'listening');
  const port = String(probe.address().port); probe.close(); await once(probe, 'close');
  // A gateway that starts is stopped again as soon as it says so; the result is then [null, its messages].
  const start = (extra, { callbackUrls = [callback], publicUrl = issuer, file: path = good } = {}) => spawn(process.execPath, [script, '--connection', path, '--public-url', publicUrl, '--name', 'T', '--port', port, ...callbackUrls.flatMap(url => ['--callback', url]), ...extra], { stdio: ['ignore', 'ignore', 'pipe'] });
  async function run(extra, { signal = 'SIGTERM', ...rest } = {}) {
    const child = start(extra, rest);
    let text = '', started = false; const limit = setTimeout(() => child.kill('SIGKILL'), 10000);
    child.stderr.on('data', data => { text += data; if (!started && text.includes('listening on ')) { started = true; child.kill(signal); } });
    const [code] = await once(child, 'close'); clearTimeout(limit); return [started ? null : code, text];
  }
  return { run, start, file, directory, port: Number(port), listening: `Wabi Project plugin listening on 127.0.0.1:${port}. Connect ${resource}\n` };
}
const option = values => values.flatMap(value => ['--loopback-callback', value]);

// Pins: these pass on the gateway as it was before the option existed, and after.
test('pin: without the option a native registration is refused as before', async t => {
  const f = await native(t, {});
  assert.deepEqual(await f.add(codex(back)), refused); assert.deepEqual(await f.add({ redirect_uris: [callback, back] }), refused);
  assert.deepEqual(await answer(await f.start(await f.register(), { redirect_uri: back })), unregistered);
});
test('pin: start-up refusals keep the generic sentence, and sixteen callbacks are the limit', async t => {
  const { run, file, listening } = await commandLine(t), many = Array.from({ length: 17 }, (_, n) => `https://web${n}.example/cb`);
  for (const value of ['http://127.0.0.1:36085/callback', 'http://localhost:36085/callback', 'http://[::1]:36085/callback']) {
    const [code, text] = await run(['--callback', value]); assert.equal(code, 1, value); assert(text.endsWith(generic), value);
  }
  for (const extra of [['--port', 'nope'], ['--callback', 'http://evil.example/cb'], ['--callback', 'https://user@example.org/cb'], ['--callback', 'not a url'], ['--unknown', 'x'], ['--callback'], ['--name', '']]) assert.deepEqual(await run(extra), [1, generic], String(extra));
  assert.deepEqual(await run([], { callbackUrls: [] }), [1, generic]);
  assert.deepEqual(await run([], { file: await file('broken.json', `{"botToken":"${connection.botToken}"`) }), [1, generic]);
  assert.deepEqual(await run([], { callbackUrls: ['http://evil.example/cb'], publicUrl: 'http://127.0.0.1:4999' }), [1, generic]);
  assert.deepEqual(await run([], { callbackUrls: many }), [1, generic]);
  assert.deepEqual(await run([], { callbackUrls: many.slice(0, 16) }), [null, listening]);
  const f = await native(t, { callbackUrls: many.slice(0, 16) });
  assert.equal(header(await f.request('/health')), policy(many.slice(0, 16).map(url => ` ${new URL(url).origin}`).join('')));
});
test('pin: a web consent page keeps its text and its policy header', async t => {
  const f = await native(t, {}), page = await f.start(await f.register());
  assert.equal(page.status, 200); assert.equal(header(page), policy()); assert((await page.text()).includes(consentText + form));
  assert.equal(header(await f.request('/health')), policy());
});

// New behaviour: each of these fails on the gateway as it was before the option existed.
test('the exact Codex registration signs in to a loopback return', async t => {
  const f = await native(t), [status, row] = await f.add(codex(back)); assert.equal(status, 201); assert.deepEqual(row.redirect_uris, [back]);
  const client = row.client_id, page = await f.start(client, { redirect_uri: back }); assert.equal(page.status, 200);
  assert.equal(header(page), policy(' http://127.0.0.1:36085')); assert(page.headers.get('set-cookie').includes('; Secure')); assert.equal(page.headers.get('referrer-policy'), 'same-origin');
  assert((await page.clone().text()).includes(consentText + notice(back) + form));
  const approved = await f.approve(page); assert.equal(approved.status, 303);
  const location = approved.headers.get('location'), sent = new URL(location).searchParams; assert(location.startsWith(`${back}?code=`));
  assert.equal(sent.get('state'), 'opaque-state'); assert.equal(sent.get('iss'), issuer); assert.equal(sent.get('code').length, 43);
  // The token step is unchanged: the address must be the authorised one, port included.
  for (const redirect_uri of ['http://127.0.0.1:36086/callback', loop, 'http://localhost:36085/callback', callback]) assert.deepEqual(await answer(await f.exchange(client, sent.get('code'), { redirect_uri })), [400, { error: 'invalid_grant' }], redirect_uri);
  const exchanged = await f.exchange(client, sent.get('code'), { redirect_uri: back }); assert.equal(exchanged.status, 200);
  const tokens = await exchanged.json(); assert.equal((await (await f.rpc(tokens.access_token, 'tools/list')).json()).result.tools.length, 11);
  assert.equal((await f.exchange(client, sent.get('code'), { redirect_uri: back })).status, 400); assert.equal((await f.refresh(client, tokens)).status, 200);
  // Each client is held to the addresses it registered itself.
  const web = await f.register();
  for (const [id, redirect_uri] of [[client, 'http://127.0.0.1:36086/callback'], [client, callback], [web, back]]) assert.deepEqual(await answer(await f.start(id, { redirect_uri })), unregistered);
  // Every other response keeps the header it has today, a web consent page on the same gateway included.
  const webPage = await f.start(web); assert.equal(header(webPage), policy()); assert((await webPage.text()).includes(consentText + form)); assert.equal(header(approved), policy());
  for (const path of ['/health', '/mcp', '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/nothing']) assert.equal(header(await f.request(path)), policy(), path);
  // A registration that mixes both kinds gets the loopback page for its loopback return only.
  const both = await f.registered({ redirect_uris: [callback, back] }); assert.equal(header(await f.start(both)), policy());
  const local = await f.start(both, { redirect_uri: back }); assert.equal(header(local), policy(' http://127.0.0.1:36085')); assert((await local.text()).includes(notice(back)));
});
test('shared redirect list at the register endpoint', async t => {
  const { entries, accept: good, refuse } = vectors.redirect, f = await native(t, { loopbackCallbackUrls: entries }); assert(refuse.length >= 40);
  for (const uri of good) assert.equal((await f.add(codex(uri)))[0], 201, uri);
  for (const uri of refuse) assert.deepEqual(await f.add(codex(uri)), refused, JSON.stringify(uri));
  // One unapproved entry refuses the whole request, and only a string can be approved.
  for (const params of [{ redirect_uris: [good[0], refuse[0]] }, { redirect_uris: [good[0], 7] }, { redirect_uris: [[good[0]]] }, { redirect_uris: [] }, { redirect_uris: good[0] }, { ...codex(good[0]), token_endpoint_auth_method: 'client_secret_post' }]) assert.deepEqual(await f.add(params), refused, JSON.stringify(params));
});
test('shared redirect list at the authorize endpoint', async t => {
  const { entries, accept: good, refuse } = vectors.redirect, f = await native(t, { loopbackCallbackUrls: entries }), clients = [];
  for (const uri of good) {
    clients.push(await f.registered(codex(uri))); const page = await f.start(clients.at(-1), { redirect_uri: uri }); assert.equal(page.status, 200, uri);
    assert.equal(header(page), policy(` http://127.0.0.1:${uri.split(':')[2].split('/')[0]}`), uri); assert((await page.text()).includes(notice(uri)), uri);
  }
  for (const uri of refuse) {
    const response = await f.start(clients[0], { redirect_uri: uri }); assert.equal(header(response), policy(), JSON.stringify(uri)); assert.deepEqual(await answer(response), unregistered, JSON.stringify(uri));
  }
  assert.deepEqual(await answer(await f.start(clients[0], { redirect_uri: good[1] })), unregistered);
});
test('shared option list decides the start, with one fixed hint line or one line per entry', async t => {
  const { run, listening } = await commandLine(t), { max, accept: good, refuse } = vectors.option;
  const on = values => listening + values.map(value => `Native loopback sign-in is on: any port at ${value}\n`).join('');
  for (const value of good) assert.deepEqual(await run(option([value])), [null, on([value])], value);
  for (const value of refuse) assert.deepEqual(await run(option([value])), [1, optionHint + generic], JSON.stringify(value));
  const entries = Array.from({ length: max + 1 }, (_, n) => `http://127.0.0.1/cb${n}`), four = entries.slice(0, max);
  for (const values of [entries, [...four, four[0]]]) assert.deepEqual(await run(option(values)), [1, optionHint + generic]);
  assert.deepEqual(await run(option(four)), [null, on(four)]);
  // A value typed twice is one entry.
  assert.deepEqual(await run(option([four[0], four[1], four[0]])), [null, on(four.slice(0, 2))]);
  const valid = { connection, publicUrl: issuer, callbackUrls: [callback], connectionName: 'Dot' };
  for (const loopbackCallbackUrls of [loop, [7], [[loop]], null]) assert.throws(() => createProjectPlugin({ ...valid, loopbackCallbackUrls }), { message: optionHint.trimEnd() });
});
test('start-up hints are two constants printed before the generic sentence', async t => {
  const { run, file } = await commandLine(t);
  for (const value of ['http://127.0.0.1:36085/callback', 'http://localhost:36085/callback', 'http://[::1]:36085/callback', 'http://127.0.0.1/callback', 'http://localhost/TYPED-TEXT', 'http://localhost']) {
    assert.deepEqual(await run(['--callback', value]), [1, callbackHint + generic], value);
    assert.deepEqual(await run(['--callback', value, ...option([loop])]), [1, callbackHint + generic], value);
  }
  assert.deepEqual(await run(option(['http://127.0.0.1/callback?TYPED-TEXT'])), [1, optionHint + generic]);
  // A bad option value is named first.
  assert.deepEqual(await run(['--callback', back, ...option([back])]), [1, optionHint + generic]);
  // Every other refusal keeps the one generic line, with the option as without it.
  for (const extra of [['--loopback-callback'], ['--port', 'nope'], ['--listen', 'nowhere'], ['--callback', 'http://evil.example/cb'], ['--callback', 'http://127.0.0.1.evil.example/cb'], ['--callback', 'http://127-0-0-1/cb'], ['--callback', 'HTTP://127.0.0.1/cb'], ['--callback', 'https://user@example.org/cb'], ['--name', '']]) assert.deepEqual(await run([...option([loop]), ...extra]), [1, generic], String(extra));
  const broken = await file('broken.json', `{"botToken":"${connection.botToken}"`);
  for (const value of [loop, 'bad']) assert.deepEqual(await run(option([value]), { file: broken }), [1, generic], value);
  assert.deepEqual(await run([...option(['bad']), '--port', 'nope']), [1, generic]);
});
test('an empty value of another option does not hide a hint', async t => {
  const { run } = await commandLine(t);
  for (const name of ['--auth-path', '--port', '--listen', '--control-socket', '--registered-clients', '--callback']) {
    for (const extra of [[...option(['bad']), name, ''], [name, '', ...option(['bad'])]]) assert.deepEqual(await run(extra), [1, optionHint + generic], String(extra));
    // Without a loopback mistake the empty value refuses the start with the generic line, as before.
    assert.deepEqual(await run([...option([loop]), name, '']), [1, generic], name);
  }
  assert.deepEqual(await run(['--callback', back, '--auth-path', '']), [1, callbackHint + generic]);
  for (const name of ['--connection', '--public-url', '--name', '--unknown']) assert.deepEqual(await run([...option(['bad']), name, '']), [1, generic], name);
});
test('a refused loopback page keeps the fixed policy header', async t => {
  const f = await native(t), client = await f.registered(codex(back));
  for (const changes of [{ state: '' }, { resource: 'wrong' }, { scope: 'project:read' }, { code_challenge_method: 'plain' }, { client_id: 'A'.repeat(43) }]) {
    const response = await f.start(client, { redirect_uri: back, ...changes }); assert.equal(response.status, 400, JSON.stringify(changes)); assert.equal(header(response), policy(), JSON.stringify(changes));
  }
  for (let n = 0; n < 128; n++) assert.equal((await f.start(client, { redirect_uri: back })).status, 200, String(n));
  const response = await f.start(client, { redirect_uri: back }); assert.equal(header(response), policy()); assert.deepEqual(await answer(response), full);
});
test('a gateway for native clients only needs no web callback', async t => {
  const f = await native(t, { callbackUrls: [], loopbackCallbackUrls: [loop] }), { run, listening } = await commandLine(t);
  assert.equal(header(await f.request('/health')), policy('')); assert.deepEqual(await f.add({ redirect_uris: [callback] }), refused);
  const tokens = await f.signIn(back); assert.equal((await (await f.rpc(tokens.access_token, 'tools/list')).json()).result.tools.length, 11);
  assert.deepEqual(await run(option([loop]), { callbackUrls: [] }), [null, `${listening}Native loopback sign-in is on: any port at ${loop}\n`]);
  assert.deepEqual(await run(option(['http://localhost/callback']), { callbackUrls: [] }), [1, optionHint + generic]);
  const bare = { connection, connectionName: 'Dot', publicUrl: issuer }; assert.deepEqual(createProjectPlugin({ ...bare, loopbackCallbackUrls: [loop] }).loopbackCallbackUrls, [loop]);
  for (const extra of [{}, { callbackUrls: [] }, { callbackUrls: null, loopbackCallbackUrls: [loop] }]) assert.throws(() => createProjectPlugin({ ...bare, ...extra }), { message: 'Specify exact allowed OAuth callback URLs.' });
});
test('stored registrations hold exact callbacks only, with the option as without it', async t => {
  const client = 'p'.repeat(43), registeredClients = uri => ({ version: 1, issuer, clients: [{ clientId: client, redirectUris: [uri], expires: Date.now() + 60000 }] });
  const f = await native(t, { loopbackCallbackUrls: [loop], registeredClients: registeredClients(callback) }); assert.equal((await f.start(client)).status, 200);
  assert.deepEqual(await answer(await f.start(client, { redirect_uri: back })), unregistered);
  assert.equal((await f.add(codex(back)))[0], 201);
  const { run, file, listening } = await commandLine(t), stored = async uri => ['--registered-clients', await file('clients.json', JSON.stringify(registeredClients(uri)))];
  assert.deepEqual(await run([...option([loop]), ...await stored(back)]), [1, generic]);
  assert.deepEqual(await run([...option([loop]), ...await stored(callback)]), [null, `${listening}Native loopback sign-in is on: any port at ${loop}\n`]);
});
test('a listed local address that also matches an entry is a loopback return', async t => {
  // Only under an http public URL (local tests) can one address be both.
  const local = 'http://127.0.0.1:4999', listed = 'http://127.0.0.1:8999/callback', changes = { redirect_uri: listed, resource: `${local}/mcp` };
  for (const [loopbackCallbackUrls, matches] of [[[loop], true], [[], false]]) {
    const f = await native(t, { publicUrl: local, callbackUrls: [listed], loopbackCallbackUrls }), page = await f.start(await f.registered(codex(listed)), changes);
    assert.equal(page.status, 200); assert.equal(header(page), policy(' http://127.0.0.1:8999')); assert.equal((await page.text()).includes(notice(listed)), matches);
    assert.equal(header(await f.request('/health')), policy(' http://127.0.0.1:8999')); assert.equal((await f.add(codex(back)))[0], matches ? 201 : 400);
  }
});
// Registration capacity. P1: loopback-only registrations never take a web place. P2: the web table is as
// before. P3: loopback-only registrations have their own limit. P6: a mixed registration is a web one.
test('loopback registrations have their own places and never take a web place', async t => {
  const f = await native(t), web = { redirect_uris: [callback] }, mixed = { redirect_uris: [back, callback] };
  for (let n = 0; n < 32; n++) assert.equal((await f.add(codex(portAddress(n))))[0], 201, String(n));
  assert.deepEqual(await f.add(codex(back)), full);
  const first = await f.registered(web), second = await f.registered(mixed);
  for (let n = 2; n < 128; n++) assert.equal((await f.add(web))[0], 201, String(n));
  for (const params of [web, mixed, codex(back)]) assert.deepEqual(await f.add(params), full);
  f.advance(30 * 86400000 - 1); assert.deepEqual(await f.add(mixed), full);
  for (const id of [first, second]) assert.equal((await f.start(id)).status, 200);
  assert.equal((await f.start(second, { redirect_uri: back })).status, 200);
  f.advance(1); for (const id of [first, second]) assert.deepEqual(await answer(await f.start(id)), unregistered);
  assert.equal((await f.add(mixed))[0], 201);
});
test('a full web table leaves room for loopback registrations', async t => {
  const f = await native(t), web = { redirect_uris: [callback] };
  for (let n = 0; n < 128; n++) assert.equal((await f.add(web))[0], 201, String(n));
  assert.deepEqual(await f.add(web), full); const tokens = await f.signIn(back); assert.equal((await f.refresh(tokens.clientId, tokens)).status, 200);
});
// P4: a loopback-only registration that never completes a sign-in frees its place within fifteen minutes.
test('a loopback registration without a sign-in frees its place after fifteen minutes', async t => {
  const f = await native(t), ids = []; for (let n = 0; n < 32; n++) ids.push(await f.registered(codex(portAddress(n))));
  f.advance(15 * 60000 - 1); assert.deepEqual(await f.add(codex(back)), full); assert.equal((await f.start(ids[0], { redirect_uri: portAddress(0) })).status, 200);
  f.advance(1); assert.deepEqual(await answer(await f.start(ids[0], { redirect_uri: portAddress(0) })), unregistered);
  for (let n = 0; n < 32; n++) assert.equal((await f.add(codex(portAddress(n))))[0], 201, String(n));
  assert.deepEqual(await f.add(codex(back)), full);
});
// P5: a signed-in loopback client keeps its registration for as long as it holds a live refresh token.
test('a signed-in loopback client keeps its place while it can refresh', async t => {
  const f = await native(t), fill = async count => { for (let n = 0; n < count; n++) assert.equal((await f.add(codex(portAddress(n))))[0], 201, String(n)); assert.deepEqual(await f.add(codex(back)), full); };
  let tokens = await f.signIn(back); const client = tokens.clientId;
  // Three days, renewed every twenty hours, with the table filled again and a web client registered each time.
  for (let round = 0; round < 4; round++) {
    f.advance(20 * 3600000); await fill(31); await f.register();
    const renewed = await f.refresh(client, tokens); assert.equal(renewed.status, 200); tokens = await renewed.json();
  }
  assert.equal((await f.rpc(tokens.access_token, 'ping')).status, 200);
  // Once no live refresh token names it, the next registration takes its place.
  f.advance(24 * 3600000); await fill(32); assert.deepEqual(await answer(await f.refresh(client, tokens)), [400, { error: 'invalid_grant' }]);
  // An operator revocation frees the places of signed-in clients too, once their sign-in time is over.
  f.advance(900000); for (let n = 0; n < 32; n++) await f.signIn(portAddress(n));
  f.advance(900000); assert.deepEqual(await f.add(codex(back)), full); f.plugin.revoke(); assert.equal((await f.add(codex(back)))[0], 201);
});

// A control socket left behind makes the next start fail, so no way to stop or to fail may leave one.
const unix = { skip: process.platform === 'win32' && 'control sockets need Unix' };
test('a stop removes the control socket, also at the moment the socket appears', unix, async t => {
  const { run, start, directory, listening } = await commandLine(t), socket = join(directory, 'control.sock'), extra = ['--control-socket', socket];
  for (const signal of ['SIGTERM', 'SIGINT']) { assert.deepEqual(await run(extra, { signal }), [null, listening], signal); assert.equal(existsSync(socket), false, signal); }
  for (let n = 0; n < 12; n++) {
    const child = start(extra), closed = once(child, 'close'), limit = Date.now() + 10000; child.stderr.resume();
    while (!existsSync(socket) && child.exitCode === null && Date.now() < limit) await new Promise(setImmediate);
    child.kill('SIGTERM'); assert.deepEqual(await closed, [0, null], `stop ${n}`); assert.equal(existsSync(socket), false, `stop ${n}`);
  }
});
test('a second stop signal during the start leaves no control socket', unix, async t => {
  const { start, directory } = await commandLine(t), socket = join(directory, 'control.sock');
  for (let n = 0; n < 12; n++) {
    const child = start(['--control-socket', socket]), closed = once(child, 'close'), limit = Date.now() + 10000; child.stderr.resume();
    while (!existsSync(socket) && child.exitCode === null && Date.now() < limit) await new Promise(setImmediate);
    child.kill('SIGINT'); child.kill('SIGTERM');
    await closed; assert.equal(existsSync(socket), false, `stop ${n}`);
  }
});
test('a control socket path that is too long ends the start and leaves no control socket', unix, async t => {
  const { run, directory } = await commandLine(t), long = join(directory, 'c'.repeat(120));
  assert.deepEqual(await run(['--control-socket', long]), [1, generic]);
  assert.deepEqual((await readdir(directory)).filter(name => name.startsWith('c'.repeat(20))), []);
});
test('text that is not UTF-8 never starts a gateway under an altered name', async t => {
  const { run } = await commandLine(t); assert.deepEqual(await run(['--name', 'T\uFFFD']), [1, generic]);
});
test('a refused start leaves no control socket: busy port, or an empty value', unix, async t => {
  const { run, directory, port, listening } = await commandLine(t), socket = join(directory, 'control.sock'), extra = ['--control-socket', socket];
  const busy = createNetServer().listen(port, '127.0.0.1'); t.after(() => busy.close()); await once(busy, 'listening');
  assert.deepEqual(await run(extra), [1, generic]); assert.equal(existsSync(socket), false);
  busy.close(); await once(busy, 'close');
  assert.deepEqual(await run([...extra, '--registered-clients', '']), [1, generic]); assert.equal(existsSync(socket), false);
  assert.deepEqual(await run(extra), [null, listening]);
});

// One connection for a whole server (--whole-server), off unless the operator types it.
const { channelId: _one, ...noRoom } = connection, roomScope = 'rooms:read rooms:write', projectScope = 'project:read project:write';
const openRooms = [{ id: 'project_one', name: 'Website plans', kind: 'planning' }, { id: 'project_two', name: 'Garden', kind: 'planning' }, { id: 'room_chat', name: 'Kitchen table', kind: 'text' }];
// A made-up server where the bot may open three rooms; it records every request.
function server() {
  const calls = [], rooms = structuredClone(openRooms);
  return { calls, rooms, fetcher: async (url, request) => {
    const path = url.slice(`${connection.serverUrl}/api`.length); calls.push(`${request.method} ${path}`);
    return new Response(JSON.stringify(path === '/bot/rooms' ? { bot: { id: 9, username: 'helper' }, rooms } : path === '/bot/send-message' ? { messageId: 'msg_new' } : { tasks: [], pages: [], taskId: 'task_one' }));
  } };
}
const tool = async (f, token, name, args = {}) => { const { result } = await (await f.rpc(token, 'tools/call', { name, arguments: args })).json(); return result.isError ? result.content[0].text : { ...result, value: JSON.parse(result.content[0].text) }; };
async function signIn(f, scope, clientId) {
  clientId ??= await f.register(); const page = await f.start(clientId, { scope }); assert.equal(page.status, 200);
  const approved = await f.approve(page); assert.equal(approved.status, 303);
  const tokens = await f.exchange(clientId, new URL(approved.headers.get('location')).searchParams.get('code')); assert.equal(tokens.status, 200);
  return { clientId, ...await tokens.json() };
}
// Everything a client is told, without the random parts.
async function face(f, scope) {
  const seen = [];
  for (const path of ['/health', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/mcp', '/nothing']) {
    const response = await f.request(path); seen.push([path, response.status, response.headers.get('www-authenticate'), response.headers.get('content-security-policy'), await response.text()]);
  }
  const clientId = await f.register(), page = await f.start(clientId, { scope });
  seen.push((await page.text()).replace(/value="[A-Za-z0-9_-]{43}"/, 'value="T"'), await answer(await f.start(clientId, { scope: 'other:read' })));
  const { access_token: token, refresh_token: _, clientId: __, ...rest } = await signIn(f, scope); seen.push(rest);
  for (const [method, params] of [['initialize', {}], ['ping', {}], ['tools/list', {}], ['tools/call', { name: 'connection_profile' }], ['tools/call', { name: 'list_cards', arguments: { roomId: 'project_two' } }], ['tools/call', { name: 'list_rooms' }], ['tools/call', { name: 'list_wiki' }], ['tools/call', { name: 'claim_card', arguments: { taskId: 'task_one', expectedRevision: 3 } }]]) seen.push(await (await f.rpc(token, method, params)).text());
  return seen;
}

// Pin: this passes on the gateway as it was before the option existed, and after.
test('pin: without the option everything a client is told keeps every byte', async t => {
  const seen = await face(await fixture(t, server().fetcher), projectScope);
  assert.equal(createHash('sha256').update(JSON.stringify(seen)).digest('hex'), '5cb13767420d5aaf74d9d6eb6648c6aaf1415bb02057829d5131ddb0cad8667c');
});

// New behaviour: each of these fails on the gateway as it was before the option existed.
test('whole server: the consent page says what the connection covers and gives nothing away', async t => {
  const wabi = server(), f = await fixture(t, wabi.fetcher, { wholeServer: true }), clientId = await f.register(), page = await (await f.start(clientId, { scope: roomScope })).text();
  assert(page.includes('<p>Whole server <strong>https://wabi.example</strong></p><p>This connection covers every room on this server that the server owner has let its bot into. There it can read everything, edit cards and wiki, write in forum threads, and answer in chat when someone calls the bot, or without a call in a room where the owner has allowed that. The owner can add and remove rooms later; that changes what this connection reaches without a new sign-in. It opens no private chats and has no terminal or personal Planner access.</p><form method="post"'), page);
  assert(page.includes('Allow this AI connection to read and write in every room this bot has been let into, now and later.')); assert(page.includes('>Connect server</button>'));
  // The page is open to anyone who starts a sign-in: no room id, name, kind or number, and no request to Wabi for it.
  for (const text of ['project_one', 'Shared Project', 'this Project', ...openRooms.flatMap(room => [room.name, room.kind])]) assert(!page.includes(text), text);
  assert.deepEqual(wabi.calls, []);
  const none = await fixture(t, async () => assert.fail('asked Wabi'), { wholeServer: true, connection: noRoom }), other = await (await none.start(await none.register(), { scope: roomScope })).text();
  assert.equal(other.replace(/value="[A-Za-z0-9_-]{43}"/, ''), page.replace(/value="[A-Za-z0-9_-]{43}"/, ''));
});
test('whole server: the scope names are its own in discovery, sign-in, token and tools', async t => {
  const f = await fixture(t, server().fetcher, { wholeServer: true }), seen = JSON.stringify(await face(f, roomScope)); assert(!seen.includes('project:'));
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server']) assert.deepEqual((await (await f.request(path)).json()).scopes_supported, roomScope.split(' '));
  const noauth = await f.post('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize' }); assert(noauth.headers.get('www-authenticate').endsWith(`scope="${roomScope}"`)); assert.deepEqual(await noauth.json(), { error: 'Connect this Wabi server first.' });
  const clientId = await f.register(), refusal = [400, { error: 'Use this resource, room scopes and PKCE S256.' }];
  for (const scope of [projectScope, 'rooms:read', 'rooms:read project:write', `${roomScope} project:read`]) assert.deepEqual(await answer(await f.start(clientId, { scope })), refusal, scope);
  const tokens = await signIn(f, roomScope, clientId); assert.equal(tokens.scope, roomScope);
  const renewed = await f.post('/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource }, true); assert.equal((await renewed.json()).scope, roomScope);
  const project = await fixture(t); assert.deepEqual(await answer(await project.start(await project.register(), { scope: roomScope })), [400, { error: 'Use this resource, Project scopes and PKCE S256.' }]);
});
test('whole server: a token of one gateway or mode does not work on another', async t => {
  const clients = { version: 1, issuer, clients: [{ clientId: 'C'.repeat(43), redirectUris: [callback], expires: Date.now() + 86400000 }] }, clientId = 'C'.repeat(43);
  // The same address and the same registered client, so only the token itself can make the difference.
  const make = extra => fixture(t, server().fetcher, { registeredClients: clients, ...extra });
  const gateways = [[await make({ wholeServer: true }), roomScope], [await make({}), projectScope], [await make({ wholeServer: true }), roomScope]];
  for (const [one, scope] of gateways) {
    const tokens = await signIn(one, scope, clientId); assert.equal((await one.rpc(tokens.access_token, 'ping')).status, 200);
    for (const [other] of gateways) if (other !== one) {
      assert.equal((await other.rpc(tokens.access_token, 'ping')).status, 401);
      assert.equal((await other.post('/token', { grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh_token, resource }, true)).status, 400);
    }
  }
});
test('whole server: one sign-in moves between rooms, and a closed room or private chat is refused', async t => {
  const wabi = server(), f = await fixture(t, wabi.fetcher, { wholeServer: true, connection: noRoom }), { access_token: token } = await signIn(f, roomScope);
  const hello = await (await f.rpc(token, 'initialize')).json(); assert.equal(hello.result.instructions, wholeServerInstructions);
  const listed = (await (await f.rpc(token, 'tools/list')).json()).result.tools, scopes = [{ type: 'oauth2', scopes: roomScope.split(' ') }];
  assert.deepEqual(listed.map(row => row.name), ['connection_profile', ...wholeServerTools.map(row => row.name)]);
  listed.slice(1).forEach((row, n) => { const plain = wholeServerTools[n]; assert.deepEqual(row, { ...plain, annotations: { ...plain.annotations, openWorldHint: false }, securitySchemes: scopes, _meta: { securitySchemes: scopes } }); });
  assert.deepEqual(listed[0].securitySchemes, scopes); assert(!JSON.stringify(listed).includes('this Project'));
  wabi.calls.length = 0;
  assert.deepEqual((await tool(f, token, 'connection_profile')).value, { id: 'https://wabi.example/rooms', name: 'Dot · disposable Project', serverUrl: 'https://wabi.example', defaultRoomId: null, connectionMode: 'whole_server_tools', harness: 'none', accessChecked: true, identity: 'configured_bot_service', workspaceVerified: false });
  assert.deepEqual((await tool(f, token, 'list_rooms')).value.items.map(row => row.roomId), openRooms.map(room => room.id)); assert.deepEqual(wabi.calls.splice(0), ['GET /bot/rooms', 'GET /bot/rooms']);
  for (const roomId of ['project_one', 'project_two']) assert.equal((await tool(f, token, 'list_cards', { roomId })).value.roomId, roomId);
  assert.deepEqual(wabi.calls.splice(0), ['GET /bot/rooms', 'GET /projects/project_one/tasks', 'GET /bot/rooms', 'GET /projects/project_two/tasks']);
  for (const roomId of ['room_closed', 'dm-7-9']) assert((await tool(f, token, 'read_chat', { roomId })).startsWith('This room is not open to this connection.'));
  assert.equal(await tool(f, token, 'list_cards'), 'This connection has no default room. Call list_rooms and pass one of its roomId values.');
  assert.deepEqual([...new Set(wabi.calls.splice(0))], ['GET /bot/rooms']);
  assert.equal((await tool(f, token, 'claim_card', { roomId: 'project_two', taskId: 'task_one', expectedRevision: 3 })).content.length, 2);
  const said = await tool(f, token, 'reply_in_chat', { roomId: 'room_chat', messageId: 'msg_1', text: 'Hello' }); assert.equal(said.content.length, 1); assert.equal(said.value.messageId, 'msg_new');
  wabi.rooms.splice(1, 1); assert((await tool(f, token, 'list_cards', { roomId: 'project_two' })).startsWith('This room is not open to this connection.'));
});
test('whole server: the command line takes the flag anywhere, once, and says that it is on', async t => {
  const { run, file, listening } = await commandLine(t), on = `${listening}Whole-server mode is on: this connection covers every room this bot has been let into.\n`, path = await file('no-room.json', JSON.stringify(noRoom));
  for (const extra of [['--whole-server'], ['--whole-server', '--name', 'Second'], ['--name', 'Second', '--whole-server']]) assert.deepEqual(await run(extra), [null, on], String(extra));
  assert.deepEqual(await run(['--whole-server'], { file: path }), [null, on]);
  assert.deepEqual(await run(['--whole-server', ...option([loop])]), [null, `${on}Native loopback sign-in is on: any port at ${loop}\n`]);
  for (const extra of [['--whole-server', '--whole-server'], ['--whole-server', 'yes'], ['--whole-server=yes']]) assert.deepEqual(await run(extra), [1, generic], String(extra));
  assert.deepEqual(await run([], { file: path }), [1, generic]);
  // As the value of another option it is that value, as before.
  assert.deepEqual(await run(['--name', '--whole-server']), [null, listening]);
});
