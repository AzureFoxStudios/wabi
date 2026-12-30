import type { HostAccount } from '../desktopHostFlow';
import type { JoinInvitation } from '../hostInvites';
import { PlainProblem } from './plainProblem';

export interface Newcomer { username: string; handle: string; password: string }
type Request = (url: string, options: RequestInit) => Promise<Response>;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

interface Answer { status: number; ok: boolean; body: Record<string, unknown> }
const same = (one: Newcomer, other: Newcomer) => one.handle === other.handle && one.password === other.password;

/** Their account was made at an earlier try, under another @name or password than the ones typed now. */
export class MadeBefore extends PlainProblem {
	constructor(readonly person: Newcomer) { super('join_page.problem_made_before'); }
}

/**
 * Makes the account an invitation is for. On a weak signal the answer can get lost after the server
 * has made the account, or a tunnel answers in its place; the link is used up then. So whoever got no
 * clear answer is looked for under the name and password they had chosen.
 */
export function joiningWith(invitation: JoinInvitation, request: Request = (url, options) => fetch(url, options), pause = wait) {
	/** Who may have an account already: everybody whose answer got lost, the last one first. */
	let maybe: Array<{ person: Newcomer; noes: number }> = [];
	async function ask(path: 'register' | 'login', sent: object): Promise<Answer | null> {
		try {
			const response = await request(`${invitation.server}/api/auth/${path}`, {
				method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sent),
				redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(45_000)
			});
			const body = await response.json().catch(() => null) as Record<string, unknown> | null;
			// Wabi always answers in JSON. Anything else is half an answer, or the page of a tunnel in between.
			if (!body && response.status !== 429) return null;
			return { status: response.status, ok: response.ok, body: body ?? {} };
		} catch { return null; }
	}
	const said = ({ body, status }: Answer) => new Error(String(body.error ?? status));

	/** `crowded` is called when the server is busy with others who join; this goes on by itself then. */
	return async function join(person: Newcomer, crowded = () => {}): Promise<HostAccount> {
		const register = () => ask('register', { ...person, inviteToken: invitation.token });
		let answer = await register();
		// A whole class at the same moment: the server takes them one after another.
		for (let again = 0; answer?.status === 429 && again < 8; again++) {
			crowded();
			await pause(Math.min(Number(answer.body.retryAfter) || 5, 10) * 1000 + Math.random() * 2000);
			answer = await register();
		}
		if (answer?.ok) return answer.body as unknown as HostAccount;
		if (!answer || answer.status >= 500) maybe = [{ person: { ...person }, noes: 0 }, ...maybe.filter((one) => !same(one.person, person))];
		let lost = !answer;
		for (const one of maybe) {
			const found = await ask('login', { username: one.person.handle, password: one.person.password });
			if (found?.ok) {
				// What the page shows has to be what they can sign in with later.
				if (!same(one.person, person)) throw new MadeBefore(one.person);
				return found.body as unknown as HostAccount;
			}
			// The server is busy, or wants a pause after wrong passwords: it says so itself.
			if (found?.status === 429) throw said(found);
			// Every no counts as a wrong password there. The second one is final: the first may have come
			// while the account was still being made.
			if (!found || found.status >= 500) lost = true;
			else one.noes++;
		}
		maybe = maybe.filter(({ noes }) => noes < 2);
		// A refusal while one of them could not be looked up may be the answer to their own account.
		if (lost || !answer) throw new PlainProblem(invitation.server.startsWith('http:') ? 'join_page.problem_unreachable_home' : 'join_page.problem_unreachable');
		throw said(answer);
	};
}
