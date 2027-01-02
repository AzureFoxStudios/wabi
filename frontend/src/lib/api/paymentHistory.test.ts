import { expect, mock, test } from 'bun:test';

/** Keys are own properties, as in a browser. */
const memory = () => Object.create({
	getItem(key: string) { return this[key] ?? null; },
	setItem(key: string, value: string) { this[key] = value; },
	removeItem(key: string) { delete this[key]; }
}) as Storage;
Object.assign(globalThis, { localStorage: memory(), sessionStorage: memory(), document: {}, window: { location: { hostname: 'a.test', protocol: 'https:' }, addEventListener: () => {} } });
mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
let server = 'https://a.test';
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server, normalizeServerUrl: (url: string) => url, resolveServerUrl: () => ({ url: server }) }));
let answer: () => Promise<Response> = async () => { throw new Error('offline'); };
mock.module('./utils', () => ({ getApiBase: () => server, fetchWithTimeout: () => answer(), safeJsonParse: (response: Response) => response.json() }));
mock.module('./paymentCheckout', () => ({ mapIntent: (intent: unknown) => intent }));
localStorage.setItem('wabi.payment.account-links', '[{"pluginId":"promptpay","providerAccountRef":"old"}]');

const { clearAuthSession, setAuthToken } = await import('$lib/authSession');
const { deletePaymentAccountLink, listPaymentAccountLinks, upsertPaymentAccountLink } = await import('./paymentHistory');
function signIn(url: string, account: number): string {
	server = url;
	const token = `x.${btoa(JSON.stringify({ sub: String(account) }))}.x`;
	setAuthToken(token);
	return token;
}
const refs = async (token: string) => (await listPaymentAccountLinks(token)).map((link) => link.providerAccountRef);

test('without an answer only what this account saved on this server is shown', async () => {
	const olga = signIn('https://a.test', 7);
	expect(await refs(olga)).toEqual([]);
	expect(localStorage.getItem('wabi.payment.account-links')).toBeNull();
	await upsertPaymentAccountLink(olga, { pluginId: 'promptpay', providerAccountRef: 'of olga' });
	expect(await refs(olga)).toEqual(['of olga']);
	expect(await refs(signIn('https://a.test', 8))).toEqual([]);
	const elsewhere = signIn('https://b.test', 7);
	expect(await refs(elsewhere)).toEqual([]);
	await upsertPaymentAccountLink(elsewhere, { pluginId: 'promptpay', providerAccountRef: 'on b' });
	clearAuthSession();
	expect(await refs(signIn('https://b.test', 7))).toEqual([]);
	expect(await refs(signIn('https://a.test', 7))).toEqual(['of olga']);
	await deletePaymentAccountLink(olga, 'promptpay');
	expect(await refs(olga)).toEqual([]);
});

test('an answer that comes after the sign-out is not kept', async () => {
	const olga = signIn('https://a.test', 7);
	let arrive!: (response: Response) => void;
	answer = () => new Promise((resolve) => { arrive = resolve; });
	const asked = refs(olga);
	clearAuthSession();
	arrive(Response.json({ links: [{ pluginId: 'promptpay', providerAccountRef: 'of olga' }] }));
	await asked;
	expect(Object.keys(localStorage).filter((key) => key.startsWith('wabi.payment'))).toEqual([]);
});
