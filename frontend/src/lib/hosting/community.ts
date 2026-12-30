/**
 * What the invitation and the hosting page ask a community before the app itself is open: whether it
 * is there, what it is called, and where to go in. Small on purpose: an invitation opens on a phone.
 */
import { ensureFreshAccessToken } from '../api/authRefresh';
import { getAuthToken } from '../authSession';
import { isWabiLogo } from '../branding';
import { setPendingChannelNavigation } from '../pendingServerNavigation';
import { resolveServerAssetUrl } from '../serverAssetUrl';
import { PlainProblem } from './plainProblem';

/** Probe before switching servers, so joining never exposes a first-owner set-up. */
export async function checkCommunityForJoin(server: string, request: (url: string, options: RequestInit) => Promise<Response> = fetch): Promise<void> {
	const response = await request(`${server}/api/setup/status`, {
		credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000)
	}).catch(() => {
		// Plain http is somebody's computer at home; behind https is a server that should always be there.
		throw new PlainProblem(server.startsWith('http:') ? 'join_page.problem_unreachable_home' : 'join_page.problem_unreachable');
	});
	if (response.status === 403) throw new PlainProblem('join_page.problem_blocked');
	if (!response.ok) throw new PlainProblem('join_page.problem_unreachable');
	const status: unknown = await response.json().catch(() => null);
	if (!status || typeof status !== 'object' || !('setupRequired' in status) || typeof status.setupRequired !== 'boolean') {
		throw new PlainProblem('join_page.problem_not_wabi');
	}
	if (status.setupRequired) throw new PlainProblem('join_page.problem_not_ready');
}

/** What a community shows everybody. Both are empty when nobody chose any: Wabi's own are no answer. */
export interface Face { name: string; picture: string }

function faceOf(server: string, name: unknown, picture: unknown): Face {
	const [said, logo] = [name, picture].map((value) => typeof value === 'string' ? value.trim() : '');
	return { name: said === 'Wabi' ? '' : said, picture: logo && !isWabiLogo(logo) ? resolveServerAssetUrl(server, logo) ?? '' : '' };
}

/** What the server wrote into the page it sent: there at once, without a request. Null on another server's page. */
export function faceOnThisPage(server: string): Face | null {
	const brand = window.__WABI_SERVER_BRAND__;
	return brand && server === window.location.origin ? faceOf(server, brand.brandName, brand.logoUrl) : null;
}

export async function askForFace(server: string): Promise<Face> {
	const response = await fetch(`${server}/api/public/launch-page`, { credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000) });
	const launch = await response.json() as { brandName?: unknown; logoUrl?: unknown };
	return faceOf(server, launch.brandName, launch.logoUrl);
}

/** Asks as the person who is signed in there. */
export async function call<T>(server: string, path: string, method = 'GET'): Promise<T> {
	await ensureFreshAccessToken(server);
	const token = getAuthToken(server);
	if (!token) throw new Error('Not signed in');
	const response = await fetch(`${server}/api/${path}`, {
		method, headers: { Authorization: `Bearer ${token}` }, credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(20_000)
	});
	if (!response.ok) throw new Error(`${path}: ${response.status}`);
	return await response.json() as T;
}

interface Room { id: string; name: string; channel_type: string; position?: number }
interface Welcome { roles?: unknown[]; rooms?: unknown[]; waitingForRole?: boolean }
interface Rules { rules?: { text?: string } | null }
type Page = Record<string, unknown>;

/** The room to talk in: the one the owner named, else "general", else the first one with text. */
export function firstRoom(rooms: Room[], named?: unknown): string | null {
	const text = rooms.filter(({ channel_type }) => channel_type === 'text').sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
	return (text.find(({ id }) => id === named) ?? text.find(({ name }) => name === 'general') ?? text[0])?.id ?? null;
}

/** Nobody filled in the Welcome page: a new member would read headings with nothing below them. */
export function welcomeIsEmpty(welcome: Welcome, rules: Rules, page: Page): boolean {
	const said = ['deskWelcomeText', 'deskHelpText', 'deskHelpUrl', 'tagline', 'description', 'deskBackgroundUrl', 'deskStillUrl', 'bannerUrl']
		.some((key) => typeof page[key] === 'string' && (page[key] as string).trim());
	const posters = Array.isArray(page.deskPosterBlocks) && page.deskPosterBlocks.length > 0;
	return !welcome.waitingForRole && !welcome.roles?.length && !welcome.rooms?.length && !rules.rules?.text?.trim() && !said && !posters;
}

/**
 * Whoever has just joined goes straight to the room when the Welcome page has nothing to say, or when
 * they do not want to hear it. It counts as seen then; rules to agree to still open by themselves.
 */
export async function skipWelcome(server: string, evenIfFull = false): Promise<void> {
	const [welcome, rules, page, { channels }] = await Promise.all([
		call<Welcome>(server, 'server-center/reception'), call<Rules>(server, 'server-center/rules'),
		call<Page>(server, 'public/frontend-app-metadata'), call<{ channels: Room[] }>(server, 'channels')
	]);
	const room = firstRoom(channels, page.deskStartingRoomId);
	if (!room || !(evenIfFull && !welcome.waitingForRole) && !welcomeIsEmpty(welcome, rules, page)) return;
	await call(server, 'server-center/reception/complete', 'POST');
	setPendingChannelNavigation(server, room);
}

/** Puts the room to talk in first: set-up and the Welcome page wait for the next time then. */
export async function leadToRoom(server: string): Promise<void> {
	const [page, { channels }] = await Promise.all([call<Page>(server, 'public/frontend-app-metadata'), call<{ channels: Room[] }>(server, 'channels')]);
	const room = firstRoom(channels, page.deskStartingRoomId);
	if (room) setPendingChannelNavigation(server, room);
}
