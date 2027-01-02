import { beforeEach, expect, mock, test } from 'bun:test';

/** What happened, in order: the native commands and the requests. */
const went: string[] = [];
/** Where the requests went, whole. */
const asked: string[] = [];
let answers: Record<string, Array<unknown>> = {};
mock.module('../desktopHosting', () => ({
	hostCommand: async (name: string, args?: { address?: string; invited?: string; port?: number }) => {
		went.push([name, args?.address, args?.invited && `for ${args.invited}`, args?.port].filter((part) => part && (name !== 'tailcat_visit' || part !== 3003)).join(' '));
		const wrong = answers[name]?.shift();
		if (wrong) throw wrong;
		if (name === 'tailcat_register_key') return 'nodekey:own';
		return { proxyPort: name === 'tailcat_visit' ? 20111 : 20222, tunnelKey: 'ab'.repeat(32), sameAddress, openToLocalPrograms: false };
	}
}));
/** The port belonged to this very place before. */
let sameAddress = true;
/** Whose sign-in was ended. */
const ended: string[] = [];
/** Which ways were only for a visit. */
const visits: boolean[] = [];
mock.module('../tunnelDoor', () => ({ doorOf: (status: { visiting?: boolean }) => { visits.push(status.visiting === true); return null; }, useDoor: () => {} }));
mock.module('../authSession', () => ({ clearAuthSession: (server: string) => { went.push('sign-in ended'); ended.push(server); }, clearStoredIdentity: () => {}, getAuthToken: () => null }));
mock.module('./community', () => ({
	checkCommunityForJoin: async (server: string) => {
		went.push(`look ${new URL(server).port}`);
		const next = answers.look?.shift();
		if (next) throw next;
	}
}));
const { comeFromAfar } = await import('./fromAfar');
const { PlainProblem } = await import('./plainProblem');
const silence = () => new PlainProblem('join_page.problem_unreachable');
const account = { accessToken: 'access', refreshToken: 'refresh', user: { id: 7, username: 'Mia' } };
const door = { address: 'tcDoor', port: 3003, key: 'cd'.repeat(32) };
const HOME = { address: 'tcHome', pipePort: 3002 };
/** What the place says over this computer's own way, when it is the one of the invitation. */
const PROOF = { ...HOME, invitedAddress: 'tcDoor' };
const MOVED = ['tailcat_connect tcHome for tcDoor', 'look 20222', 'connect', 'tailcat_keep 20222'];
/** Nobody is asked to sign in again. */
const never = async () => { throw new Error('signed in again'); };
const far = () => comeFromAfar(door, async () => {});

beforeEach(() => {
	went.length = asked.length = visits.length = ended.length = 0;
	sameAddress = true;
	answers = { connect: [{ address: null }, HOME, PROOF] };
	globalThis.fetch = (async (url: string, options: RequestInit) => {
		const path = new URL(url).pathname.replace('/api/addons/tailcat/', '');
		went.push(path);
		asked.push(url);
		if ((options.headers as Record<string, string>).Authorization === 'Bearer old') return Response.json({ error: 'Sign in again' }, { status: 401 });
		if (path !== 'connect') return Response.json({ id: 'k' });
		const next = answers.connect.shift();
		if (next instanceof Error) throw next;
		return Response.json(next);
	}) as unknown as typeof fetch;
});

test('a contact that got lost is no answer; the place is dialled once', async () => {
	answers.look = [silence(), silence()];
	expect(await far().arrive()).toBe('http://127.0.0.1:20111');
	expect(went).toEqual(['tailcat_visit tcDoor', 'look 20111', 'look 20111', 'look 20111']);
});

test('a real answer is said at once', async () => {
	answers.look = [new PlainProblem('join_page.problem_not_ready')];
	expect(far().arrive()).rejects.toThrow('join_page.problem_not_ready');
});

test('this computer gets in with its own key, and only after the place has let it in', async () => {
	const way = far();
	await way.arrive();
	went.length = 0;
	expect(await way.moveIn(account, never)).toEqual({ server: 'http://127.0.0.1:20222', account });
	// The last question goes over its own way: from then on the place may end the invitation's key.
	expect(went).toEqual(['tailcat_register_key for tcDoor', 'keys', 'connect', 'connect', ...MOVED]);
	expect(asked.at(-1)).toBe('http://127.0.0.1:20222/api/addons/tailcat/connect');
	// It is a visit until the place is the one of the invitation.
	expect(visits).toEqual([true, true, false]);
});

test('when the signal is lost on the last step, the next press goes on', async () => {
	const way = far();
	await way.arrive();
	answers.connect = [new TypeError('Failed to fetch'), HOME, PROOF];
	await expect(way.moveIn(account, never)).rejects.toThrow('Failed to fetch');
	went.length = 0;
	expect(await way.moveIn(account, never)).toEqual({ server: 'http://127.0.0.1:20222', account });
	// Already at home there: nothing is registered or dialled a second time.
	went.length = 0;
	expect(await way.moveIn(account, never)).toEqual({ server: 'http://127.0.0.1:20222', account });
	expect(await way.arrive()).toBe('http://127.0.0.1:20222');
	expect(went).toEqual(['look 20222', 'look 20222']);
});

test('when the change-over itself fails, the next press tries that again and nothing before it', async () => {
	const way = far();
	await way.arrive();
	answers.tailcat_connect = ['tailcat socks exited immediately (bad address or no network)', 'could not bind the private tunnel forwarder'];
	await expect(way.moveIn(account, never)).rejects.toThrow('join_page.problem_no_way');
	// The invitation's own way ended with the try: asking there again could never work.
	went.length = 0;
	await expect(way.moveIn(account, never)).rejects.toThrow('join_page.problem_no_way');
	expect(went).toEqual(['tailcat_connect tcHome for tcDoor']);
	went.length = 0;
	expect(await way.arrive()).toBe('http://127.0.0.1:20222');
	expect((await way.moveIn(account, never)).server).toBe('http://127.0.0.1:20222');
	expect(went).toEqual(['tailcat_connect tcHome for tcDoor', 'look 20222', 'look 20222', 'connect', 'tailcat_keep 20222']);
});

test('only a place that knows the invitation is kept, and only then an old sign-in on its port ends', async () => {
	sameAddress = false;
	const way = far();
	await way.arrive();
	await way.moveIn(account, never);
	expect(went.slice(-2)).toEqual(['tailcat_keep 20222', 'sign-in ended']);
	expect(ended).toEqual(['http://127.0.0.1:20222']);
});

test('another place that answers is not kept, no sign-in ends, and the next press begins with the invitation', async () => {
	sameAddress = false;
	const way = far();
	await way.arrive();
	answers.connect = [HOME, { ...PROOF, invitedAddress: 'tcSomebodyElse' }, HOME, PROOF];
	await expect(way.moveIn(account, never)).rejects.toThrow('join_page.problem_not_same_place');
	expect(went.join()).not.toMatch(/keep|ended/);
	expect(went.at(-1)).toBe('tailcat_disconnect');
	went.length = 0;
	expect((await way.moveIn(account, never)).server).toBe('http://127.0.0.1:20222');
	expect(went[0]).toBe('tailcat_visit tcDoor');
	expect(went).toContain('tailcat_keep 20222');
});

test('a place that does not know the account is another place', async () => {
	const way = far();
	await way.arrive();
	const fetched = globalThis.fetch;
	globalThis.fetch = (async (url: string, options: RequestInit) => new URL(url).port === '20222' ? Response.json({ error: 'Sign in again' }, { status: 401 }) : fetched(url, options)) as unknown as typeof fetch;
	let again = 0;
	await expect(way.moveIn(account, async () => { again++; return account; })).rejects.toThrow('join_page.problem_not_same_place');
	expect(again).toBe(1);
	expect(went.join()).not.toMatch(/keep|ended/);
});

test('a place that cannot say it yet is not kept either, and the next press asks again', async () => {
	const way = far();
	await way.arrive();
	answers.connect = [HOME, { ...HOME, invitedAddress: null }, PROOF];
	await expect(way.moveIn(account, never)).rejects.toThrow('join_page.problem_almost');
	expect(went.join()).not.toMatch(/keep|ended/);
	went.length = 0;
	await way.moveIn(account, never);
	expect(went).toEqual(['look 20222', 'connect', 'tailcat_keep 20222']);
});

test('a sign-in that ran out meanwhile is renewed, once', async () => {
	const way = far();
	await way.arrive();
	went.length = 0;
	const old = { ...account, accessToken: 'old' };
	let again = 0;
	expect((await way.moveIn(old, async () => { again++; return account; })).account).toBe(account);
	expect(again).toBe(1);
	expect(went.slice(0, 3)).toEqual(['tailcat_register_key for tcDoor', 'keys', 'keys']);
	const other = far();
	await other.arrive();
	await expect(other.moveIn(old, async () => old)).rejects.toThrow('Sign in again');
});

test('a renewed sign-in stays, also when a later step fails', async () => {
	const way = far();
	await way.arrive();
	answers.tailcat_connect = ['could not bind the private tunnel forwarder'];
	const old = { ...account, accessToken: 'old' };
	await expect(way.moveIn(old, async () => account)).rejects.toThrow('join_page.problem_no_way');
	// The page still holds the old one.
	expect((await way.moveIn(old, never)).account).toBe(account);
});

test('what the app itself says about a failure stays in the log', async () => {
	answers.tailcat_visit = ['could not bind the private tunnel forwarder'];
	const why = await far().arrive().catch((cause: unknown) => cause) as InstanceType<typeof PlainProblem>;
	expect([why.text, why.detail]).toEqual(['join_page.problem_no_way', undefined]);
});

test('what a server or the browser says about a failure stays in the log too', () => {
	const { plainly } = far();
	expect(plainly({ text: 'join_page.problem_unknown', detail: 'Failed to fetch' })).toEqual({ text: 'join_page.problem_unknown' });
	expect(plainly({ text: 'join_page.problem_unreachable', detail: '502' })).toEqual({ text: 'join_page.problem_unreachable_far' });
});
