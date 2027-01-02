/**
 * Coming in from another home. The invitation brings a key that opens the place for joining and nothing
 * else. Once there is an account, this computer's own key takes its place, and the app keeps the way: it
 * connects by itself whenever it opens with this place (`tailcat_open`, `tunnelDoor.ts`).
 * Design: docs/plans/2026-09-01-tailcat-private-access.md, "An invitation with a key of its own"
 */
import { clearAuthSession, clearStoredIdentity } from '../authSession';
import { hostCommand } from '../desktopHosting';
import type { FarDoor } from '../hostInvites';
import { doorOf, useDoor } from '../tunnelDoor';
import { checkCommunityForJoin } from './community';
import { PlainProblem, type Problem } from './plainProblem';
import type { HostAccount } from './status';

interface Tunnel { proxyPort: number; tunnelKey: string; sameAddress: boolean; openToLocalPrograms: boolean }
/** A contact that came a moment too early gets lost; after this long the other computer is probably off. */
const PATIENCE = 20_000;
/** How often to ask for the address, 1.5 s apart. The place lets several new computers in at once, so the last one may wait its turn. */
const TRIES = 40;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What the app's own part says about a failure is for a log: it speaks of parts nobody here has to know. */
async function native<T>(name: string, args?: Record<string, unknown>): Promise<T> {
	try { return await hostCommand<T>(name, args); }
	catch (cause) {
		console.warn('[From another house]', name, cause);
		throw new PlainProblem('join_page.problem_no_way');
	}
}

async function through(opening: Promise<Tunnel>, visiting = false): Promise<{ server: string; before: boolean; tunnel: Tunnel }> {
	const tunnel = await opening;
	// Every request needs the tunnel's key from here on.
	useDoor(doorOf({ connected: true, visiting, ...tunnel }));
	return { server: `http://127.0.0.1:${tunnel.proxyPort}`, before: tunnel.sameAddress, tunnel };
}

/** The sign-in has run out: it lasts 15 minutes, and a lost signal can last longer. */
class SignedOut extends Error {}

async function ask<T>(url: string, options: RequestInit = {}): Promise<T> {
	const response = await fetch(url, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(45_000), ...options, headers: { 'Content-Type': 'application/json', ...options.headers } });
	const body = await response.json().catch(() => null) as { error?: unknown } | null;
	if (!response.ok || !body) throw new (response.status === 401 ? SignedOut : Error)(String(body?.error ?? response.status));
	return body as T;
}

export function comeFromAfar({ address, port, key }: FarDoor, pause = wait) {
	/** Where the way that is open now begins: the invitation's, or this computer's own. */
	let here = '';
	/** How this computer reaches the place by itself, as the place has said it. */
	let home: { address: string; pipePort: number } | null = null;
	/** The way there. `kept` only once it has proved to be the same place. */
	let own: { server: string; before: boolean; tunnel: Tunnel; kept: boolean } | null = null;
	/** The sign-in that took the place of one that had run out. A step after it may still fail, and the next press goes on with this one. */
	let renewed: HostAccount | null = null;

	/** The place answers there. The app dials again by itself meanwhile, so the first silence is no answer. */
	async function answers(server: string): Promise<string> {
		for (const began = Date.now(); ;) {
			try { await checkCommunityForJoin(server); return server; }
			catch (cause) { if (Date.now() - began > PATIENCE || !(cause instanceof PlainProblem) || !/_unreachable/.test(cause.text)) throw cause; }
			await pause(1500);
		}
	}

	/** Opens the way with the invitation's key, or with this computer's own once it has one. Where the place is then. */
	async function arrive(): Promise<string> {
		if (home) return answers(await settle(home));
		return answers(here ||= (await through(native<Tunnel>('tailcat_visit', { address, pipePort: port, key }), true)).server);
	}

	/** Somebody who has an account there already, on another computer or from a try before this one. */
	const signIn = (username: string, password: string) =>
		ask<HostAccount>(`${here}/api/auth/login`, { method: 'POST', body: JSON.stringify({ username: username.replace(/^@/, ''), password }) });

	/** This computer's own way in. The invitation's ends with it, so a failed try is made good here and not there. Nothing is kept yet. */
	async function settle(at: { address: string; pipePort: number }): Promise<string> {
		own ??= { ...await through(native<Tunnel>('tailcat_connect', { ...at, invited: address }), true), kept: false };
		return here = own.server;
	}

	/** Nothing of it stays, and the next press begins again with the invitation. */
	async function startOver(): Promise<void> {
		here = '';
		home = own = null;
		useDoor(null);
		await native('tailcat_disconnect').catch(() => {});
	}

	/** From the invitation's key to this computer's own. After a lost signal it goes on where it was. `again` signs in once more. */
	async function moveIn(account: HostAccount, again: () => Promise<HostAccount>): Promise<{ server: string; account: HostAccount }> {
		account = renewed ?? account;
		if (!here) await arrive();
		const member = async <T>(path: string, options: RequestInit = {}): Promise<T> => {
			const as = () => ask<T>(`${here}/api/addons/tailcat/${path}`, { ...options, headers: { Authorization: `Bearer ${account.accessToken}` } });
			try { return await as(); }
			catch (cause) {
				if (!(cause instanceof SignedOut)) throw cause;
				account = renewed = await again();
				return as();
			}
		};
		if (!home) {
			const publicKey = await native<string>('tailcat_register_key', { invited: address });
			await member('keys', { method: 'POST', body: JSON.stringify({ publicKey }) });
			// The address is there once the place has let the new key in.
			for (let tries = 0; !home; tries++) {
				const info = await member<{ address: string | null; pipePort: number }>('connect');
				if (info.address) home = { address: info.address, pipePort: info.pipePort };
				else if (tries >= TRIES) throw new PlainProblem('join_page.problem_almost');
				else await pause(1500);
			}
		}
		// The place starts its door anew for the new key, and the app dials again until it is open.
		const server = await answers(await settle(home));
		if (own && !own.kept) {
			// The place that answers here has to know this account and the invitation. Asked over this
			// computer's own way, so it knows as well that the invitation's key may end.
			const { invitedAddress } = await member<{ invitedAddress?: string | null }>('connect').catch((cause) => {
				if (cause instanceof SignedOut) return { invitedAddress: 'somebody else' };
				throw cause;
			});
			if (!invitedAddress) throw new PlainProblem('join_page.problem_almost');
			if (invitedAddress !== address) {
				await startOver();
				throw new PlainProblem('join_page.problem_not_same_place');
			}
			await native('tailcat_keep', { port: own.tunnel.proxyPort });
			own.kept = true;
			useDoor(doorOf({ connected: true, visiting: false, ...own.tunnel }));
			if (!own.before) {
				// Another place may have had this port: what was kept under it is not for this one.
				clearAuthSession(server);
				clearStoredIdentity(server);
			}
		}
		return { server, account };
	}

	/** Only what the app has words for. What a server or a browser says about a failure is for the log. */
	function plainly(why: Problem): Problem {
		if (why.detail) console.warn('[From another house]', why.text, why.detail);
		return { text: /_unreachable/.test(why.text) ? 'join_page.problem_unreachable_far' : why.text };
	}
	return { arrive, signIn, moveIn, plainly };
}
