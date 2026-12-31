/**
 * Discord's place in the shell, and the one connection behind it.
 *
 * Going to Discord and back rebuilds nothing: `MainLayout.svelte` keeps the Wabi stage mounted and
 * only covers it. This module holds the switch, the connection and the copy of the list this device
 * keeps, so that Discord's place opens without a connection too.
 */
import { derived, get, writable } from 'svelte/store';
import { browser } from '$app/environment';
import { keyOfAccount, onSignedOutHere } from '$lib/authSession';
import { _ } from '$lib/i18n';
import { isTauriRuntime } from '$lib/tauri-platform';
import { toast } from '$lib/toast';
import { discordApi, DiscordError, safeAuthorizeUrl, type DiscordApi, type DiscordTrouble, type PlaceChange } from './discordApi';
import { readStatus, type DiscordStatus } from './discordLinks';
import { awaitDiscord } from './discordReturn';

/** A sign-in under way at Discord. It outlives a reload: a phone may drop the page meanwhile. */
export interface DiscordWaiting {
	ticket: string;
	proof: string;
	authorizeUrl: string;
	until: number;
}

export interface DiscordState {
	/** Null until this server, or this device's copy, has said something. */
	status: DiscordStatus | null;
	loading: boolean;
	/** Something was pressed and the server is working on it. */
	busy: boolean;
	trouble: DiscordTrouble | null;
	waiting: DiscordWaiting | null;
	/** The code this window heard and the server did not take yet, say because the line was down. */
	code: string;
}

const nothing: DiscordState = { status: null, loading: false, busy: false, trouble: null, waiting: null, code: '' };
export const discord = writable<DiscordState>(nothing);
const change = (part: Partial<DiscordState>) => discord.update((state) => ({ ...state, ...part }));

/** Discord is on the stage. */
export const discordOpen = writable(false);
/** `list` is the phone's first page; beside a sidebar with the list it shows a server. */
export const discordView = writable<'list' | 'server' | 'connection'>('list');
const wantedGuild = writable<string | null>(null);

/** Worth a place in the rail: this server has a Discord application, or the person has a list already. */
export const discordOffered = derived(discord, ({ status }) => Boolean(status?.configured || status?.linked));
export const discordGuild = derived([discord, wantedGuild], ([{ status }, wanted]) =>
	status?.guilds.find((guild) => guild.id === wanted) ?? status?.guilds[0] ?? null
);

/* ---------------------------------------------------------------- what this device keeps */

function kept(store: 'localStorage' | 'sessionStorage', name: string) {
	const key = () => (browser ? keyOfAccount(`wabi:discord:${name}`) : null);
	/** Where this window put it last: after a sign-out nobody can say any more whose it was. */
	let used: string | null = null;
	return {
		read(): unknown {
			try {
				used = key() ?? used;
				return used ? JSON.parse(globalThis[store].getItem(used) ?? 'null') : null;
			} catch {
				return null;
			}
		},
		write(value: unknown): void {
			try {
				used = key() ?? used;
				if (!used) return;
				if (value === null) globalThis[store].removeItem(used);
				else globalThis[store].setItem(used, JSON.stringify(value));
			} catch {
				// A browser that keeps nothing only asks again next time.
			}
		}
	};
}
const keptStatus = kept('localStorage', 'list');
const keptGuild = kept('localStorage', 'server');
const keptWaiting = kept('sessionStorage', 'waiting');

function take(status: DiscordStatus): void {
	change({ status, trouble: null });
	keptStatus.write(status.linked || status.configured ? status : null);
}

function readWaiting(): DiscordWaiting | null {
	const from = keptWaiting.read() as Partial<DiscordWaiting> | null;
	const authorizeUrl = safeAuthorizeUrl(from?.authorizeUrl);
	return from && authorizeUrl && typeof from.ticket === 'string' && typeof from.proof === 'string' && Number(from.until) > Date.now()
		? { ticket: from.ticket, proof: from.proof, authorizeUrl, until: Number(from.until) }
		: null;
}

/* ---------------------------------------------------------------- going there and back */

export function openDiscord(): void {
	discordView.set('list');
	discordOpen.set(true);
	void loadDiscord();
}

export function closeDiscord(): void {
	discordOpen.set(false);
}

export function showGuild(id: string): void {
	wantedGuild.set(id);
	keptGuild.write(id);
	discordView.set('server');
}

/* ---------------------------------------------------------------- the connection */

let stopListening = () => {};
let expiry: ReturnType<typeof setTimeout> | undefined;
let api: DiscordApi = discordApi;
/** A stand-in for a check; never set by the app. */
export function useDiscordApi(next: DiscordApi | null): void {
	api = next ?? discordApi;
}

const say = (key: string) => get(_)(`discord.${key}`);
const troubleOf = (error: unknown): DiscordTrouble => (error instanceof DiscordError ? error.trouble : 'no_answer');

/** The shell starts: this device's copy first, then the server. */
export function startDiscord(): () => void {
	const copy = keptStatus.read();
	const wanted = keptGuild.read();
	if (typeof wanted === 'string') wantedGuild.set(wanted);
	change({ status: copy ? readStatus(copy) : null });
	const waiting = readWaiting();
	if (waiting) wait(waiting);
	void loadDiscord();
	const stop = onSignedOutHere(() => {
		for (const each of [keptStatus, keptGuild, keptWaiting]) each.write(null);
		reset();
	});
	return () => {
		stop();
		reset();
	};
}

function reset(): void {
	stopListening();
	clearTimeout(expiry);
	round++;
	discord.set(nothing);
	wantedGuild.set(null);
	discordOpen.set(false);
}

/** Goes up with every answer that counts, so that a slow old one doesn't win over it. */
let round = 0;

export async function loadDiscord(): Promise<void> {
	// What was pressed brings the newest state itself, and must not be taken for the older one.
	if (get(discord).busy) return;
	const mine = ++round;
	change({ loading: true });
	try {
		const status = await api.status();
		if (mine === round) take(status);
	} catch (error) {
		if (mine === round) change({ trouble: troubleOf(error) });
	} finally {
		if (mine === round) change({ loading: false });
	}
}

/** One press at a time. What the server answers is the new state. */
async function press(run: () => Promise<DiscordStatus | void>, failed: (trouble: DiscordTrouble) => void = () => {}): Promise<boolean> {
	if (get(discord).busy) return false;
	const mine = ++round;
	change({ busy: true, loading: false, trouble: null });
	try {
		const status = await run();
		if (mine !== round) return false;
		if (status) take(status);
		return true;
	} catch (error) {
		if (mine === round) {
			failed(troubleOf(error));
			change({ trouble: troubleOf(error) });
		}
		return false;
	} finally {
		if (mine === round) change({ busy: false });
	}
}

function wait(waiting: DiscordWaiting | null): void {
	stopListening();
	clearTimeout(expiry);
	keptWaiting.write(waiting);
	change({ waiting, code: '' });
	stopListening = () => {};
	if (!waiting) return;
	expiry = setTimeout(() => { wait(null); change({ trouble: 'gone' }); }, Math.max(0, waiting.until - Date.now()));
	stopListening = awaitDiscord(waiting.ticket, async (back) => {
		if ('code' in back) {
			change({ code: back.code });
			return finishDiscord(back.code);
		}
		wait(null);
		change({ trouble: back.missed });
		return false;
	});
}

/** Send the person to Discord's own sign-in page, in a window of its own. */
export async function connectDiscord(): Promise<void> {
	if (get(discord).busy) return;
	// Opened by the press itself: browsers block one that opens later. The apps have no tabs and hand
	// the address to the browser. Whatever happens, the page that waits has a link as well.
	const app = isTauriRuntime();
	const tab = app ? null : window.open('', '_blank');
	if (tab) {
		tab.opener = null;
		tab.document.title = 'Discord…';
	}
	let start = null as Awaited<ReturnType<DiscordApi['start']>> | null;
	await press(async () => { start = await api.start(); });
	if (!start) return void tab?.close();
	discordView.set('connection');
	wait({ ticket: start.ticket, proof: start.proof, authorizeUrl: start.authorizeUrl, until: Date.now() + start.expiresIn * 1000 });
	if (app) window.open(start.authorizeUrl, '_blank');
	else tab?.location.replace(start.authorizeUrl);
}

/** The code from the page after Discord, heard or typed. */
export async function finishDiscord(code: string): Promise<boolean> {
	const { waiting } = get(discord);
	if (!waiting) return false;
	const done = await press(() => api.complete(waiting.ticket, waiting.proof, code), (trouble) => {
		if (trouble === 'gone') wait(null);
	});
	if (!done) return false;
	wait(null);
	discordView.set('list');
	toast(say('connected_now'));
	return true;
}

export function cancelDiscord(): void {
	wait(null);
	change({ trouble: null });
}

export async function changePlaces(change: PlaceChange): Promise<boolean> {
	return press(() => api.places(change));
}

export async function disconnectDiscord(): Promise<void> {
	if (!(await press(() => api.unlink()))) return;
	wait(null);
	keptGuild.write(null);
	wantedGuild.set(null);
	discordView.set('list');
	toast(say('disconnected_now'));
}
