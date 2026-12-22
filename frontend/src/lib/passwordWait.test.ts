import { beforeEach, expect, mock, test } from 'bun:test';
import { init, addMessages, locale } from 'svelte-i18n';

mock.module('$app/environment', () => ({ browser: true, dev: false, building: false }));
const stored = new Map<string, string>();
(globalThis as any).localStorage = {
	getItem: (key: string) => stored.get(key) ?? null,
	setItem: (key: string, value: string) => void stored.set(key, value),
	removeItem: (key: string) => void stored.delete(key)
};
(globalThis as any).window ??= { location: { origin: 'https://a.example', hostname: 'a.example', protocol: 'https:' } };
(globalThis as any).document ??= { documentElement: { setAttribute() {} } };
const { passwordWaitText, passwordWaitOf } = await import('./passwordWait');
const { deviceProofHeader, keepDeviceProof, signInRequest } = await import('./deviceProof');
const { requestStepupToken } = await import('./api/stepup');
const en = (await import('./i18n/locales/en.json')).default;
const es = (await import('./i18n/locales/es.json')).default;

const wait = (retryAfter: number) => ({ type: 'TooManyAttempts', retryAfter, error: 'server sentence' });

beforeEach(() => { stored.clear(); });

test('the wait is shown in the reader’s language, rounded up, and only for wrong passwords', () => {
	addMessages('en', en); addMessages('es', es);
	init({ fallbackLocale: 'en', initialLocale: 'en' });
	expect(passwordWaitText(429, wait(30))).toBe('Too many wrong passwords were tried here. Wait 30 seconds, then try again.');
	expect(passwordWaitText(429, wait(241))).toContain('Wait 5 minutes');
	expect(passwordWaitText(429, wait(1))).toContain('Wait a moment');
	expect(passwordWaitText(429, { type: 'PasswordChecksBusy', retryAfter: 5, error: 'x' })).toContain('checking a lot of passwords');
	locale.set('es');
	expect(passwordWaitText(429, wait(30))).toContain('Espera 30 segundos');
	expect(passwordWaitText(429, { type: 'RateLimitExceeded', error: 'x' })).toBeNull();
	expect(passwordWaitText(401, wait(30))).toBeNull();
	locale.set('en');
});

test('a step-up that must wait carries the sentence, a wrong password does not', async () => {
	const original = globalThis.fetch;
	try {
		globalThis.fetch = (async () => Response.json(wait(60), { status: 429 })) as any;
		const waiting = await requestStepupToken('https://a.example', 't', 'x').catch((error) => error);
		expect(passwordWaitOf(waiting)).toContain('Wait 60 seconds');
		globalThis.fetch = (async () => Response.json({ error: 'invalid password' }, { status: 401 })) as any;
		const wrong = await requestStepupToken('https://a.example', 't', 'x').catch((error) => error);
		expect(passwordWaitOf(wrong)).toBeNull();
	} finally { globalThis.fetch = original; }
});

test('each account on this device keeps its own proof, the newest one', () => {
	const at = 'https://a.example';
	for (const proof of ['1.7.x.1.t', '1.8.y.1.t', '1.7.x.2.t']) keepDeviceProof({ deviceProof: proof }, at);
	expect(deviceProofHeader(at)).toEqual({ 'X-Wabi-Device-Proof': '1.7.x.2.t,1.8.y.1.t' });
	for (let id = 10; id < 20; id++) keepDeviceProof({ deviceProof: `1.${id}.z.1.t` }, at);
	expect(Object.values(deviceProofHeader(at))[0].split(',')).toHaveLength(5);
});

test('a device proof stays with its own server and is dropped only for a server that refuses the header', async () => {
	keepDeviceProof({ deviceProof: 'p1' }, 'https://a.example');
	keepDeviceProof({}, 'https://a.example');
	expect(deviceProofHeader('https://a.example')).toEqual({ 'X-Wabi-Device-Proof': 'p1' });
	expect(deviceProofHeader('https://b.example')).toEqual({});
	const sent: unknown[] = [];
	const answer = await signInRequest('https://a.example', async (proof) => {
		sent.push(proof);
		if (Object.keys(proof).length) throw new TypeError('Failed to fetch');
		return new Response('ok');
	});
	expect(await answer.text()).toBe('ok');
	expect(sent).toEqual([{ 'X-Wabi-Device-Proof': 'p1' }, {}]);
	expect(deviceProofHeader('https://a.example')).toEqual({ 'X-Wabi-Device-Proof': 'p1' });
});
