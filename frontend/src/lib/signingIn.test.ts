import { expect, test } from 'bun:test';
import { ApiRequestSessionChangedError, RequestTimeoutError } from './apiRequest';
import { accountMaker, appCanComeWhileTyping, onceLineIsQuick, noAnswer } from './signingIn';

const account = { accessToken: 'token', user: { id: 1, username: 'nora' } } as never;

function server(answers: { register?: unknown[]; login?: unknown[] }) {
	const asked: string[] = [];
	const answer = (what: 'register' | 'login') => async () => {
		asked.push(what);
		const next = answers[what]!.shift();
		if (next instanceof Error) throw next;
		return next as never;
	};
	return { asked, ask: { register: answer('register'), login: answer('login') } };
}

test('an account whose answer got lost is found by the next try, not called taken', async () => {
	const lost = { name: null as string | null };
	const { asked, ask } = server({ register: [new RequestTimeoutError()], login: [account] });
	await expect(accountMaker(ask, lost, 'nora')).rejects.toBeInstanceOf(RequestTimeoutError);
	expect(await accountMaker(ask, lost, 'nora')).toBe(account);
	expect(asked).toEqual(['register', 'login']);
	expect(lost.name).toBeNull();
});

test('a first try that never reached the server is made again', async () => {
	const lost = { name: null as string | null };
	const { asked, ask } = server({ register: [new TypeError('Failed to fetch'), account], login: [new Error('Invalid username or password')] });
	await expect(accountMaker(ask, lost, 'nora')).rejects.toThrow();
	expect(await accountMaker(ask, lost, 'nora')).toBe(account);
	expect(asked).toEqual(['register', 'login', 'register']);
});

test('a wait or a busy server is told, and the account is still looked for afterwards', async () => {
	for (const status of [408, 429, 503]) {
		const lost = { name: 'nora' as string | null };
		const { asked, ask } = server({ login: [Object.assign(new Error('Wait a minute'), { status })] });
		await expect(accountMaker(ask, lost, 'nora')).rejects.toThrow('Wait a minute');
		expect(asked).toEqual(['login']);
		expect(lost.name).toBe('nora');
	}
});

test('once the server says that the name is somebody else\'s, it is not tried again', async () => {
	const lost = { name: 'nora' as string | null };
	const { ask } = server({ login: [Object.assign(new Error('Invalid username or password'), { status: 401 })], register: [new Error('Handle already taken')] });
	await expect(accountMaker(ask, lost, 'nora')).rejects.toThrow('already taken');
	expect(lost.name).toBeNull();
});

test('while signing in has no answer either, nothing is asked twice', async () => {
	const lost = { name: 'nora' as string | null };
	const { asked, ask } = server({ login: [new RequestTimeoutError()] });
	await expect(accountMaker(ask, lost, 'nora')).rejects.toBeInstanceOf(RequestTimeoutError);
	expect(asked).toEqual(['login']);
	expect(lost.name).toBe('nora');
});

test('a refusal and another name go the ordinary way', async () => {
	const lost = { name: null as string | null };
	const refused = server({ register: [new Error('Handle already taken')] });
	await expect(accountMaker(refused.ask, lost, 'nora')).rejects.toThrow('already taken');
	expect(lost.name).toBeNull();
	lost.name = 'nora';
	const other = server({ register: [account] });
	await accountMaker(other.ask, lost, 'theo');
	expect(other.asked).toEqual(['register']);
});

test('only silence counts as no answer', () => {
	expect(noAnswer(new RequestTimeoutError())).toBe(true);
	expect(noAnswer(new TypeError('Failed to fetch'))).toBe(true);
	expect(noAnswer(new Error('Invalid username or password'))).toBe(false);
	expect(noAnswer(new ApiRequestSessionChangedError())).toBe(false);
});

test('the app waits for the sign-in only on a line that was slow to bring the page', () => {
	expect(appCanComeWhileTyping(900)).toBe(true);
	expect(appCanComeWhileTyping(45_000)).toBe(false);
});

test('a page that opened from the device waits for the first answer before it calls the line quick', () => {
	const real = { performance: globalThis.performance, observer: globalThis.PerformanceObserver, navigator: globalThis.navigator };
	const answers: { name: string; duration: number }[] = [];
	let look = () => {};
	const set = (name: string, value: unknown) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
	const tries = (duration: number) => {
		answers.length = 0;
		let quick = 0;
		const stop = onceLineIsQuick(() => quick++);
		expect(quick).toBe(0);
		answers.push({ name: 'https://wabi.test/_app/a.js', duration: 1 });
		look();
		expect(quick).toBe(0);
		answers.push({ name: 'https://wabi.test/api/setup/status', duration });
		look();
		stop();
		return quick;
	};
	try {
		set('performance', { now: () => 300, getEntriesByType: () => answers });
		set('PerformanceObserver', class { constructor(run: () => void) { look = run; } observe() {} disconnect() { look = () => {}; } });
		set('navigator', { serviceWorker: { controller: {} } });
		expect(tries(80)).toBe(1);
		expect(tries(4000)).toBe(0);
	} finally {
		set('performance', real.performance); set('PerformanceObserver', real.observer); set('navigator', real.navigator);
	}
});
