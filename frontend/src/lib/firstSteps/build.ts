/**
 * Makes what was answered in the set-up of a new server, one thing after the other. Every piece can be asked for
 * again: what is there already stays as it is. The page loads this only when somebody is on their way through
 * the set-up, because it needs parts of the app that no sign-in page needs.
 */
import { register, login } from '../api/auth';
import { getAdminPolicy, saveAdminPolicy } from '../api/admin';
import { ensureFreshAccessToken, setRefreshToken } from '../api/authRefresh';
import { createChannelApi } from '../api/channels';
import { abandonSetup, applySetup, previewSetup, resumeSetup, SetupError, setupStatus } from '../api/communitySetup';
import { getPublicAuthPolicy } from '../api/config';
import { finishOwnerSetup } from '../api/ownerSetup';
import { uploadAdminBrandingAsset } from '../adminBrandingUpload';
import { getAuthToken, setAuthToken, setStoredDbUserId } from '../authSession';
import { accountMaker, lostAccountOfThisTab, noAnswer } from '../signingIn';
import { rulesToText } from '../houseRules/ruleText';
import { askRules, saidYes } from '../houseRules/saveRules';
import type { Door } from './answers';
import { blueprintOf, doorPolicy, forgetPlan, keepPlan, workLeft, type Plan, type Work } from './plan';

/** Who owns it now, as the sign-in page hands it on. */
export interface Owner { username: string; token: string }
export type Trouble = {
	at: Work;
	/**
	 * `line`: no answer came. `owned`: somebody else was faster. `signed_out`: the sign-in ended. `name`, `password`,
	 * `busy`: what the server didn't want. `hosted`: the Wabi app on a computer runs it and makes the account.
	 * `said`: no, for another reason. The server says it in English, so the page has words of its own for each.
	 */
	why: 'line' | 'owned' | 'signed_out' | 'name' | 'password' | 'busy' | 'hosted' | 'said';
};

const ANSWER_MS = 60_000, ROOMS_MS = 120_000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** A line that broke without saying so would keep the page waiting for good. What is asked after that is the only one on its way. */
function within<Result>(ask: (signal: AbortSignal) => Promise<Result>, ms = ANSWER_MS): Promise<Result> {
	const stop = new AbortController();
	let clock: ReturnType<typeof setTimeout>;
	const late = new Promise<never>((_, reject) => { clock = setTimeout(() => { reject(new TypeError('No answer')); stop.abort(); }, ms); });
	return Promise.race([ask(stop.signal), late]).finally(() => clearTimeout(clock));
}
const statusOf = (error: unknown): number => Number((error as { status?: unknown } | null)?.status) || 0;
export function troubleOf(at: Work, error: unknown): Trouble {
	const status = statusOf(error), words = error instanceof Error ? error.message : '';
	if (noAnswer(error) || status >= 502 || (error as Error)?.name === 'AbortError' || (error as Error)?.name === 'TimeoutError') return { at, why: 'line' };
	if (status === 429 || /too many|busy/i.test(words)) return { at, why: 'busy' };
	if (at !== 'account') return { at, why: status === 401 ? 'signed_out' : 'said' };
	if (/hosting screen/i.test(words)) return { at, why: 'hosted' };
	return { at, why: /password/i.test(words) ? 'password' : /username|handle/i.test(words) ? 'name' : 'said' };
}

/**
 * The account that owns the server, with its name, how long messages stay and who gets in: the server takes all of
 * it at once, so that nobody slips in before the door is set. An older one doesn't know that last part, and lets
 * everybody in until the next step.
 */
export async function makeOwner(server: string, plan: Plan, password: string): Promise<Owner> {
	const { name, handle, place, keep } = plan.answers;
	const account = await accountMaker({
		register: () => register(name.trim(), password, handle, [], keep, place.trim(), doorPolicy(plan.answers)),
		login: () => login(handle, password)
	}, lostAccountOfThisTab(), `${server} ${handle}`);
	setAuthToken(account.accessToken);
	setRefreshToken(account.refreshToken ?? null);
	if (account.user.id) setStoredDbUserId(account.user.id);
	return { username: account.user.username, token: account.accessToken };
}

async function makeRooms(server: string, plan: Plan, keep: () => void): Promise<void> {
	const blueprint = blueprintOf(plan.answers);
	for (let tries = 0; ; tries++) {
		try {
			if (!plan.digest) { plan.digest = (await within((signal) => previewSetup(server, blueprint, signal))).digest; keep(); }
			await within((signal) => applySetup(server, blueprint, plan.digest!, signal), ROOMS_MS);
			return;
		} catch (error) {
			if (!(error instanceof SetupError) || error.status !== 409 || tries > 40) throw error;
			// It is being built right now, was interrupted, or the server changed since it was looked at.
			const { running, working } = await within((signal) => setupStatus(server, signal));
			if (working) await wait(1500);
			else if (running) { await within((signal) => resumeSetup(server, signal), ROOMS_MS); return; }
			else delete plan.digest;
		}
	}
}
async function channelCount(server: string, token: string): Promise<number> {
	const response = await within((signal) => fetch(`${server}/api/channels`, { headers: { Authorization: `Bearer ${token}` }, credentials: 'include', signal }));
	if (!response.ok) throw Object.assign(new Error(), { status: response.status });
	const found = await response.json(), list = Array.isArray(found) ? found : found?.channels;
	return Array.isArray(list) ? list.length : 0;
}
/** Takes back what is half made and makes one channel the ordinary way, so that there is somewhere to write. */
export async function oneChannel(server: string, name: string): Promise<void> {
	for (let tries = 0; ; tries++) {
		const { running, working, closedRooms } = await within((signal) => setupStatus(server, signal));
		if (working && tries < 40) { await wait(1500); continue; }
		if (running || closedRooms) await within((signal) => abandonSetup(server, signal), ROOMS_MS);
		break;
	}
	// A first try whose answer got lost may have made it.
	if (!await channelCount(server, getAuthToken(server) ?? '')) await createChannelApi(name, 'text');
}

function pictureFile(address: string): File {
	const [head, body] = address.split(','), type = /^data:([^;]+)/.exec(head)?.[1] ?? 'image/png';
	return new File([Uint8Array.from(atob(body), (letter) => letter.charCodeAt(0))], `place-picture.${type.split('/')[1]}`, { type });
}
type Look = Record<string, unknown>;
async function hangPicture(server: string, token: string, picture: string): Promise<void> {
	const iconUrl = await uploadAdminBrandingAsset({ server, token, file: pictureFile(picture), signal: new AbortController().signal });
	// Until now the server only kept its name, and it takes the look as a whole.
	const { config, defaults } = await getAdminPolicy<Look>(token, 'frontend_app_metadata');
	await saveAdminPolicy(token, 'frontend_app_metadata', { ...defaults, ...config, iconUrl });
}
async function writeRules(server: string, token: string, { rules, sayYes }: Plan['answers']): Promise<void> {
	const text = rulesToText(rules);
	// Published twice, members would be asked twice. So a try whose answer got lost is looked for first.
	let there = await within((signal) => askRules(server, token, undefined, signal));
	if (there.text !== text || there.requireAckBeforePosting !== sayYes) there = await within((signal) => askRules(server, token, { text, requireAckBeforePosting: sayYes, materialChange: true }, signal));
	await within((signal) => saidYes(server, token, there.revision, signal)).catch(() => undefined);
}

async function freshToken(server: string): Promise<string> {
	await ensureFreshAccessToken(server).catch(() => undefined);
	return getAuthToken(server) ?? '';
}
/** Asked when the server turned the account down. No answer counts as no: then it says why itself. */
const hasOwner = (server: string): Promise<boolean> => within((signal) => fetch(`${server}/api/setup/status`, { signal }), 10_000)
	.then((response) => response.json()).then((status) => status?.setupRequired === false, () => false);

/** How the server stands when somebody comes back to an unfinished set-up. Only looks, and changes nothing. */
export interface Standing {
	/** The plan, with what turned out to be there already, or to be settled by hand. */
	plan: Plan;
	/** Channels somebody made in the meantime. The planned ones would stand beside them. */
	others: number;
	/** The planned channels were begun. They are shut until they are finished. */
	halfMade: boolean;
}
const same = (one: Look, other: object) => Object.entries(other).every(([key, value]) => one[key] === value);
export async function lookAt(server: string, plan: Plan): Promise<Standing> {
	const token = await freshToken(server), left = workLeft(plan), asked = <Result>(work: Work, ask: () => Promise<Result>) => (left.includes(work) ? ask() : Promise.resolve(null));
	const [door, rooms, others, look, rules] = await Promise.all([
		asked('door', () => getAdminPolicy<Look>(token, 'auth_policy')),
		asked('rooms', () => within((signal) => setupStatus(server, signal))),
		asked('rooms', () => channelCount(server, token)),
		asked('picture', () => getAdminPolicy<Look>(token, 'frontend_app_metadata')),
		asked('rules', () => within((signal) => askRules(server, token, undefined, signal)))
	]);
	const done = [...plan.done], kept = [...(plan.kept ?? [])];
	if (door) {
		if (same(door.config, doorPolicy(plan.answers))) done.push('door');
		// Open to everybody is also what a server says that was never told.
		else if (!same(door.config, door.defaults)) kept.push('door');
	}
	if (rooms && plan.digest && rooms.finished?.some((one) => one.digest === plan.digest)) done.push('rooms');
	if (look?.config.iconUrl && look.config.iconUrl !== look.defaults.iconUrl) kept.push('picture');
	if (rules?.text) (rules.text === rulesToText(plan.answers.rules) ? done : kept).push('rules');
	const halfMade = !!rooms?.running;
	return { plan: { ...plan, done, kept }, halfMade, others: halfMade || done.includes('rooms') ? 0 : others ?? 0 };
}

/**
 * For an owner whose set-up stopped on another device: the plan is there, and here only what the server knows.
 * Nothing when it has channels, or when somebody is at work on them right now.
 */
export async function stoppedElsewhere(server: string): Promise<'half' | 'none' | null> {
	const token = await freshToken(server), { running, working } = await within((signal) => setupStatus(server, signal));
	if (working) return null;
	return running ? 'half' : await channelCount(server, token) ? null : 'none';
}
export const finishHere = (server: string, how: 'half' | 'none', name: string): Promise<unknown> =>
	how === 'half' ? within((signal) => resumeSetup(server, signal), ROOMS_MS) : oneChannel(server, name);

/** Who gets in now, whatever was planned. Not known: then it may be everybody. */
export async function doorNow(): Promise<Pick<Plan['answers'], 'door' | 'guests'>> {
	const policy = await getPublicAuthPolicy();
	const door: Door = !policy || (policy.mode === 'open' && policy.allowRegister) ? 'open' : policy.mode === 'invite' ? 'invite' : 'closed';
	return { door, guests: door === 'open' && policy?.allowGuest === true };
}

/**
 * Makes what is left of the plan. `onchange` is called whenever something stands. The answer is what went wrong, or
 * nothing. `makeAccount` is the only part that differs when the server is one that this computer hosts.
 */
export async function build(
	server: string, plan: Plan, makeAccount: () => Promise<unknown>, onchange: (plan: Plan, now: Work | null) => void, roomName: string, shelf: Storage = localStorage
): Promise<Trouble | null> {
	const keep = () => keepPlan(shelf, server, plan);
	keep();
	for (const work of workLeft(plan)) {
		onchange(plan, work);
		const make = async () => {
			if (work === 'account') { await makeAccount(); return; }
			const token = await freshToken(server);
			if (work === 'door') await saveAdminPolicy(token, 'auth_policy', doorPolicy(plan.answers));
			else if (work === 'rooms') await (plan.one ? oneChannel(server, roomName) : makeRooms(server, plan, keep));
			else if (work === 'picture') await hangPicture(server, token, plan.answers.picture);
			else await writeRules(server, token, plan.answers);
		};
		try {
			// One lost answer is no news on a weak line.
			await make().catch(async (error) => { if (troubleOf(work, error).why !== 'line') throw error; await wait(2000); await make(); });
		} catch (error) {
			const trouble = troubleOf(work, error);
			if (work === 'account' && trouble.why !== 'line') {
				forgetPlan(shelf, server);
				if (statusOf(error) === 409 || await hasOwner(server)) return { at: work, why: 'owned' };
			}
			return trouble;
		}
		plan.done = [...plan.done, work];
		keep();
		onchange(plan, null);
	}
	return null;
}

/**
 * They saw the last page, or want to leave it as it is. The server no longer offers the owner a set-up. If it can't
 * be told now, the next visit does, without showing anything again.
 */
export async function settle(server: string, plan: Plan, shelf: Storage = localStorage): Promise<void> {
	keepPlan(shelf, server, { ...plan, seen: true });
	const noted = await within(() => finishOwnerSetup(server), 5000).catch(() => false);
	if (noted) forgetPlan(shelf, server);
}
