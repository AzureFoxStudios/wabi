/**
 * Makes what was answered in the set-up of a new server, one thing after the other. Every piece can be asked for
 * again: what is there already stays as it is. The page loads this only when somebody is on their way through
 * the set-up, because it needs parts of the app that no sign-in page needs.
 */
import { register, login } from '../api/auth';
import { getAdminPolicy, saveAdminPolicy } from '../api/admin';
import { ensureFreshAccessToken, setRefreshToken } from '../api/authRefresh';
import { applySetup, previewSetup, resumeSetup, SetupError, setupStatus } from '../api/communitySetup';
import { finishOwnerSetup } from '../api/ownerSetup';
import { uploadAdminBrandingAsset } from '../adminBrandingUpload';
import { getAuthToken, setAuthToken, setStoredDbUserId } from '../authSession';
import { accountMaker, lostAccountOfThisTab, noAnswer } from '../signingIn';
import { rulesToText } from '../houseRules/ruleText';
import { askRules, saidYes } from '../houseRules/saveRules';
import { blueprintOf, doorPolicy, forgetPlan, keepPlan, workLeft, type Plan, type Work } from './plan';

/** Who owns it now, as the sign-in page hands it on. */
export interface Owner { username: string; token: string }
export type Trouble = {
	at: Work;
	/** `line`: no answer came. `owned`: somebody else was faster. `signed_out`: the sign-in ended. `said`: the server said no, in `words`. */
	why: 'line' | 'owned' | 'signed_out' | 'said';
	words?: string;
};

const ANSWER_MS = 60_000;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** A line that broke without saying so would keep the page waiting for good. */
function answered<Result>(asked: Promise<Result>, ms = ANSWER_MS): Promise<Result> {
	let clock: ReturnType<typeof setTimeout>;
	return Promise.race([asked, new Promise<never>((_, reject) => { clock = setTimeout(() => reject(new TypeError('No answer')), ms); })]).finally(() => clearTimeout(clock));
}
const statusOf = (error: unknown): number => Number((error as { status?: unknown } | null)?.status) || 0;
function troubleOf(at: Work, error: unknown): Trouble {
	const status = statusOf(error), words = error instanceof Error ? error.message : '';
	if (noAnswer(error) || status >= 502 || (error as Error)?.name === 'AbortError' || (error as Error)?.name === 'TimeoutError') return { at, why: 'line' };
	return status === 401 && at !== 'account' ? { at, why: 'signed_out' } : { at, why: 'said', words };
}

/** The account that owns the server, with its name and how long messages stay: the server takes all three at once. */
export async function makeOwner(server: string, plan: Plan, password: string): Promise<Owner> {
	const { name, handle, place, keep } = plan.answers;
	const account = await accountMaker({
		register: () => register(name.trim(), password, handle, [], keep, place.trim()),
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
			if (!plan.digest) { plan.digest = (await answered(previewSetup(server, blueprint))).digest; keep(); }
			await answered(applySetup(server, blueprint, plan.digest), 120_000);
			return;
		} catch (error) {
			if (!(error instanceof SetupError) || error.status !== 409 || tries > 40) throw error;
			// It is being built right now, was interrupted, or the server changed since it was looked at.
			const { running, working } = await answered(setupStatus(server));
			if (working) await wait(1500);
			else if (running) { await answered(resumeSetup(server), 120_000); return; }
			else delete plan.digest;
		}
	}
}

function pictureFile(address: string): File {
	const [head, body] = address.split(','), type = /^data:([^;]+)/.exec(head)?.[1] ?? 'image/png';
	return new File([Uint8Array.from(atob(body), (letter) => letter.charCodeAt(0))], `server.${type.split('/')[1]}`, { type });
}
async function hangPicture(server: string, token: string, picture: string): Promise<void> {
	const iconUrl = await uploadAdminBrandingAsset({ server, token, file: pictureFile(picture), signal: new AbortController().signal });
	// Until now the server only kept its name, and it takes the look as a whole.
	const { config, defaults } = await getAdminPolicy<Record<string, unknown>>(token, 'frontend_app_metadata');
	await saveAdminPolicy(token, 'frontend_app_metadata', { ...defaults, ...config, iconUrl });
}
async function writeRules(server: string, token: string, { rules, sayYes }: Plan['answers']): Promise<void> {
	const { revision } = await answered(askRules(server, token, { text: rulesToText(rules), requireAckBeforePosting: sayYes, materialChange: true }));
	await answered(saidYes(server, token, revision)).catch(() => undefined);
}

/** Asked when the server turned the account down. No answer counts as no: then it says why itself. */
const hasOwner = (server: string): Promise<boolean> => answered(fetch(`${server}/api/setup/status`), 10_000)
	.then((response) => response.json()).then((status) => status?.setupRequired === false, () => false);

/**
 * Makes what is left of the plan. `onchange` is called whenever something stands. The answer is what went wrong, or
 * nothing. `makeAccount` is the only part that differs when the server is one that this computer hosts.
 */
export async function build(
	server: string, plan: Plan, makeAccount: () => Promise<unknown>, onchange: (plan: Plan, now: Work | null) => void, shelf: Storage = localStorage
): Promise<Trouble | null> {
	const keep = () => keepPlan(shelf, server, plan);
	keep();
	for (const work of workLeft(plan)) {
		onchange(plan, work);
		const make = async () => {
			if (work === 'account') { await makeAccount(); return; }
			await ensureFreshAccessToken(server).catch(() => undefined);
			const token = getAuthToken(server) ?? '';
			if (work === 'door') await saveAdminPolicy(token, 'auth_policy', doorPolicy(plan.answers));
			else if (work === 'rooms') await makeRooms(server, plan, keep);
			else if (work === 'picture') await hangPicture(server, token, plan.answers.picture);
			else await writeRules(server, token, plan.answers);
		};
		try {
			// One lost answer is no news on a weak line.
			await make().catch(async (error) => { if (troubleOf(work, error).why !== 'line') throw error; await wait(2000); await make(); });
		} catch (error) {
			const trouble = troubleOf(work, error);
			if (work === 'account' && trouble.why === 'said') {
				forgetPlan(shelf, server);
				if (statusOf(error) === 409 || await hasOwner(server)) return { at: work, why: 'owned' };
			}
			return trouble;
		}
		plan.done = [...plan.done, work];
		keep();
		onchange(plan, null);
	}
	await finishBuilding(server, shelf);
	return null;
}

/** All of it stands. The server no longer offers the owner a set-up; if it can't be told now, the next visit does. */
export async function finishBuilding(server: string, shelf: Storage = localStorage): Promise<void> {
	if (await finishOwnerSetup(server)) forgetPlan(shelf, server);
}
