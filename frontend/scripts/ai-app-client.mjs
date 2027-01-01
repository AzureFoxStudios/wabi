import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

/** A small MCP client: it finds everything from the one address, as an AI app does. */
export class AiAppClient {
	constructor(url) { this.url = url; this.back = 'http://127.0.0.1:45997/callback'; this.verifier = randomUUID() + randomUUID(); }
	async start() {
		const closed = await fetch(this.url, { method: 'POST', body: '{}' });
		assert.equal(closed.status, 401);
		const about = await (await fetch(closed.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1])).json();
		assert.deepEqual(about.scopes_supported, ['rooms:read', 'rooms:write']);
		const issuer = new URL(about.authorization_servers[0]);
		this.server = await (await fetch(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`)).json();
		const { client_id } = await (await fetch(this.server.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Test', redirect_uris: [this.back] }) })).json();
		this.id = client_id;
		return `${this.server.authorization_endpoint}?${new URLSearchParams({ client_id, redirect_uri: this.back, response_type: 'code', state: 'x', resource: about.resource, code_challenge: createHash('sha256').update(this.verifier).digest('base64url'), code_challenge_method: 'S256' })}`;
	}
	async finish(address) {
		const answer = new URL(address).searchParams;
		assert.equal(answer.get('state'), 'x');
		const response = await fetch(this.server.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', client_id: this.id, redirect_uri: this.back, code: answer.get('code'), code_verifier: this.verifier }) });
		this.tokens = await response.json();
		assert(this.tokens.access_token, JSON.stringify(this.tokens));
	}
	/** A person signs in on Wabi's own page, in `page`, and lets it in. */
	async allowedBy(page, name, password) {
		const start = await this.start();
		await page.route(`${this.back}*`, (route) => route.fulfill({ body: 'back' }));
		await page.goto(start);
		await page.locator('#ai-name').fill(name);
		await page.locator('#ai-password').fill(password);
		await page.getByRole('button', { name: 'Sign in' }).click();
		await page.getByRole('button', { name: 'Allow', exact: true }).click();
		await page.waitForURL(/45997\/callback\?code=/);
		await this.finish(page.url());
	}
	async rpc(method, params = {}, tries = 20) {
		const response = await fetch(this.url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.tokens.access_token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
		// The server limits requests by address; every client of a local check shares one.
		if (response.status === 429 && tries > 1) { await new Promise((resolve) => setTimeout(resolve, 1000)); return this.rpc(method, params, tries - 1); }
		return { status: response.status, ...(await response.json()) };
	}
	async tool(name, args = {}) {
		const { result } = await this.rpc('tools/call', { name, arguments: args });
		const text = result.content[0].text;
		return result.isError ? { refused: text } : JSON.parse(text);
	}
	/** What the tool's text tells an AI to do: name a file, then run the command in the answer. Gives the uploadId. */
	async bring(fileName, bytes) {
		const place = await this.tool('prepare_file', { fileName, fileSize: bytes.length });
		assert(place.send, place.refused);
		const folder = await mkdtemp(join(tmpdir(), 'wabi-ai-file-')), path = join(folder, 'it');
		try {
			await writeFile(path, bytes);
			const { stdout } = await promisify(execFile)('bash', ['-c', place.send.replace('FILE', path)]);
			assert(stdout.includes(`"uploadedBytes":${bytes.length}`), stdout);
		} finally { await rm(folder, { recursive: true, force: true }); }
		return place.uploadId;
	}
}
