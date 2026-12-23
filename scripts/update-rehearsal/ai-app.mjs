// A pretend AI app that signs in to any of the invites, kept from one server to the next.
import { createHash } from 'node:crypto';
import { AiAppClient } from '../../frontend/scripts/ai-app-client.mjs';

export class AiApp extends AiAppClient {
	/** As the smoke client does, for every kind of invite: a project's has other rights than the server's. */
	async start() {
		const closed = await fetch(this.url, { method: 'POST', body: '{}' });
		const about = await (await fetch(closed.headers.get('www-authenticate').match(/resource_metadata="([^"]+)"/)[1])).json();
		const issuer = new URL(about.authorization_servers[0]);
		this.server = await (await fetch(`${issuer.origin}/.well-known/oauth-authorization-server${issuer.pathname}`)).json();
		this.id = (await (await fetch(this.server.registration_endpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'Made-up app', redirect_uris: [this.back] }) })).json()).client_id;
		return `${this.server.authorization_endpoint}?${new URLSearchParams({ client_id: this.id, redirect_uri: this.back, response_type: 'code', state: 'x', resource: about.resource, code_challenge: createHash('sha256').update(this.verifier).digest('base64url'), code_challenge_method: 'S256' })}`;
	}
	/** A sign-in lasts an hour; then an app renews it, as this one does. */
	async rpc(method, params, tries) {
		const first = await super.rpc(method, params, tries).catch(error => ({ status: 401, error }));
		if (first.status !== 401 || !this.tokens?.refresh_token) return first;
		const { pathname } = new URL(this.url);
		const response = await fetch(`${new URL(this.url).origin}${pathname}/token`, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: this.id, refresh_token: this.tokens.refresh_token }) });
		const renewed = await response.json();
		if (!renewed.access_token) throw new Error(`the AI app could not renew its sign-in: ${response.status} ${JSON.stringify(renewed)}`);
		this.tokens = { ...this.tokens, ...renewed };
		return super.rpc(method, params, tries);
	}
	/** The same signed-in app at the address the server has now. */
	on(server) {
		return Object.assign(new AiApp(`${server.origin}${new URL(this.url).pathname}`), { id: this.id, server: this.server, verifier: this.verifier, tokens: this.tokens });
	}
}
/** The app an owner lets in: the sign-in page is answered by `person`. */
export async function signInApp(person, connection, headers = {}) {
	const app = new AiApp(connection.url);
	const asks = Object.fromEntries(new URL(await app.start()).searchParams);
	const id = new URL(connection.url).pathname.split('/').pop();
	const { returnUrl } = await person.ok(`/api/ai-connections/${id}/allow`, { method: 'POST', body: asks, headers });
	await app.finish(returnUrl);
	const { result, error } = await app.rpc('tools/list');
	if (!result?.tools?.length) throw new Error(`the AI app has no tools: ${JSON.stringify(error)}`);
	return app;
}
