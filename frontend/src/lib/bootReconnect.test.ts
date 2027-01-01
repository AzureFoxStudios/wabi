import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

/** The start page keeps probing for a returning person's session while the sign-in form is shown. */
test('the start page stops probing once somebody has signed in, so nothing replaces their connection', async () => {
	const page = readFileSync(new URL('../routes/(app)/+page.svelte', import.meta.url), 'utf8');
	const source = page.slice(page.indexOf('const probeReconnect = () => {'), page.indexOf('let reconnectTimer = setInterval(probeReconnect'));
	expect(source.length).toBeGreaterThan(200);
	// Run the real function with stand-ins for what the page gives it.
	const run = (signedIn: boolean) => {
		const calls: string[] = [];
		const probe = new Function('env', `with (env) { ${source}; return probeReconnect; }`)({
			disposed: false, loggedIn: signedIn, reconnectAttempts: 0, maxReconnectAttempts: 10, reconnectTimer: 1, savedUsername: null,
			clearInterval: () => calls.push('stop'), getAuthToken: () => 'token', getApiBase: () => '', AbortSignal: { timeout: () => undefined },
			fetch: () => ({ then: (use: (res: { ok: boolean }) => void) => { calls.push('ask'); finish = () => use({ ok: true }); return { catch() {} }; } }),
			ensureLayoutRouter: () => {}, syncFollowNotificationPoller: () => {}, dismissDocumentBootShell: () => {},
			initSocket: () => calls.push('connect'),
		});
		probe();
		return calls;
	};
	let finish = () => {};
	expect(run(true)).toEqual(['stop']);
	const calls = run(false);
	expect(calls).toEqual(['ask']);
	finish();
	expect(calls).toContain('connect');
	// The answer that arrives after a sign-in is ignored too.
	expect(source).toContain('if (res.ok && !disposed && !loggedIn)');
});
