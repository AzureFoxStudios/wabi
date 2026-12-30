import { expect, test } from 'bun:test';
import { joiningWith, MadeBefore } from './joining';
import { PlainProblem } from './plainProblem';

const invitation = { server: 'http://192.168.1.23:3001', token: 'a'.repeat(64) };
const mia = { username: 'Mia', handle: 'mia', password: 'blue kettle 42' };
const account = { accessToken: 'access', refreshToken: 'refresh', user: { id: 7, username: 'Mia' } };
const made = () => Response.json(account);
const refused = (error: string, status = 403) => Response.json({ error }, { status });
const lost = () => { throw new TypeError('Failed to fetch'); };

function road(...answers: Array<() => Response>) {
	const asked: Array<[string, unknown]> = [];
	const pauses: number[] = [];
	const join = joiningWith(invitation, async (url, options) => {
		expect([options.credentials, options.redirect]).toEqual(['omit', 'error']);
		asked.push([url.replace(`${invitation.server}/api/auth/`, ''), JSON.parse(String(options.body))]);
		return answers.shift()!();
	}, async (ms) => { pauses.push(ms); });
	return { join, asked, pauses };
}
const registered = ['register', { ...mia, inviteToken: invitation.token }];
const signedIn = ['login', { username: 'mia', password: mia.password }];

test('the invitation and the chosen name go to the server the invitation names', async () => {
	const { join, asked } = road(made);
	expect(await join(mia)).toEqual(account);
	expect(asked).toEqual([registered] as never);
});

test('a refusal is passed on in the server’s words, and nobody is signed in by guessing', async () => {
	const { join, asked } = road(() => refused('Username already taken', 409));
	await expect(join(mia)).rejects.toThrow('Username already taken');
	expect(asked).toHaveLength(1);
});

test('a server that is busy with a whole class is asked again by itself', async () => {
	const { join, pauses } = road(() => Response.json({ retryAfter: 3 }, { status: 429 }), () => Response.json({}, { status: 429 }), made);
	let crowded = 0;
	expect(await join(mia, () => { crowded++; })).toEqual(account);
	expect(crowded).toBe(2);
	expect(pauses[0]).toBeGreaterThanOrEqual(3000); expect(pauses[0]).toBeLessThan(5001);
});

test('an account that was made while the answer got lost is found at once', async () => {
	const { join, asked } = road(lost, made);
	expect(await join(mia)).toEqual(account);
	expect(asked).toEqual([registered, signedIn] as never);
});

test('or at the next try, when the link is used up: by this very person', async () => {
	const { join, asked } = road(lost, lost, () => refused('Invitation is invalid, expired, revoked or already used'), made);
	await expect(join(mia)).rejects.toThrow(PlainProblem);
	expect(await join(mia)).toEqual(account);
	expect(asked.map(([path]) => path)).toEqual(['register', 'login', 'register', 'login']);
});

test('an answer that can’t be read is a lost one: a tunnel’s error page, or half an account', async () => {
	for (const unreadable of [() => new Response('<html>Bad gateway', { status: 502 }), () => new Response('{"accessTok', { status: 200 }), () => new Response('Access denied', { status: 403 }), () => refused('Could not save', 500)]) {
		const { join, asked } = road(unreadable, made);
		expect(await join(mia)).toEqual(account);
		expect(asked).toEqual([registered, signedIn] as never);
	}
});

test('whoever changes the name after a lost answer is shown the account they made', async () => {
	// The account exists; its own name is refused, and the sign-in gets no answer either: that is no refusal.
	const usedUp = () => refused('Invitation is invalid, expired, revoked or already used');
	const { join, asked } = road(lost, lost, () => refused('Handle already taken', 409), lost, usedUp, made, usedUp, made);
	await expect(join(mia)).rejects.toThrow(PlainProblem);
	await expect(join(mia)).rejects.toThrow('join_page.problem_unreachable_home');
	const told = await join({ username: 'Mia B', handle: 'mia_b', password: 'another one 7' }).catch((cause) => cause);
	expect(told).toBeInstanceOf(MadeBefore);
	expect(told.person).toEqual(mia);
	expect(asked.at(-1)).toEqual(signedIn as never);
	expect(await join(told.person)).toEqual(account); // the page shows that name and password, and they press Join
});

test('a real refusal after a lost answer is said, and the old password is not sent for ever', async () => {
	const no = () => refused('Invalid username or password', 401), taken = () => refused('Username already taken', 409);
	const { join, asked } = road(lost, no, taken, no, taken);
	await expect(join(mia)).rejects.toThrow(PlainProblem);
	await expect(join(mia)).rejects.toThrow('Username already taken');
	await expect(join(mia)).rejects.toThrow('Username already taken');
	expect(asked.map(([path]) => path)).toEqual(['register', 'login', 'register', 'login', 'register']);
});

test('a server that is too busy to look somebody up is busy, not away', async () => {
	const { join } = road(lost, () => refused('The server is checking a lot of passwords right now.', 429));
	await expect(join(mia)).rejects.toThrow('checking a lot of passwords');
});

test('without any answer it says what to look at, for a computer at home and for a server', async () => {
	const told = (server: string) => joiningWith({ ...invitation, server }, async () => lost())(mia).then(() => '', (cause: InstanceType<typeof PlainProblem>) => cause.text);
	expect(await told(invitation.server)).toBe('join_page.problem_unreachable_home');
	expect(await told('https://community.example')).toBe('join_page.problem_unreachable');
});
