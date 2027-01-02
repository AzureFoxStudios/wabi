/**
 * How the main window and the windows opened from it talk. Desktop: Tauri events addressed to one
 * window. Web: postMessage between opener and pop-up, same origin only. Nothing is broadcast that
 * carries a session.
 */
import { isDesktopTauri } from '$lib/tauri-platform';
import type { NativeExportInput } from '$lib/workspaces/fileExportCore';
import type { WindowDrafts } from './windowDrafts';
import type { WindowPlace } from './windowPlaces';

export type ToMain =
	/** `account`: whose window it is, once it has a token. */
	| { type: 'hello'; id: string; panelId: string; server: string; account?: string | null }
	| { type: 'token'; id: string; request: number; server: string; refused: string }
	| { type: 'dock'; id: string }
	/** Told to close, with something typed: it goes along, and the main window says close again. */
	| { type: 'drafts'; id: string; drafts: WindowDrafts }
	/** Something in the window opens in center stage (a conversation, a channel, a note), which is here. */
	| { type: 'navigate'; id: string; detail: { view: string; channelId?: string; scopeId?: string; noteId?: string } }
	/** Desktop: ask for the save window. Only the main window may (own_page.rs), and the person still picks the place. */
	| { type: 'save'; id: string; request: number; input: NativeExportInput }
	/** How large the page in the window is, and in a browser where the window stands. */
	| { type: 'place'; id: string; place: WindowPlace }
	| { type: 'bye'; id: string };
export type ToWindow =
	| { type: 'token'; request: number; token: string | null; ended: boolean; guest: boolean }
	| { type: 'ended'; server: string }
	/** The save window is asked for. The person may take any time over it. */
	| { type: 'saving'; request: number }
	/** What the app answered, or null when it refused. */
	| { type: 'saved'; request: number; result: unknown }
	/** The main window shows another server. */
	| { type: 'elsewhere' }
	/** `taken`: the main window has what was typed. */
	| { type: 'close'; taken?: true }
	/** It could not take that: another wiki page is being written there, or it is not signed in to the same account. */
	| { type: 'kept'; why: 'busy' | 'other_account' };
export type Reply = (message: ToWindow) => void;

const EVENT = 'wabi-window';
/** Asks windows left over from before a reload to say hello again. Carries nothing. */
const ROLL_CALL = 'wabi-window-roll-call';

/** Enough of a token to tell two apart, and useless on its own. */
export const tokenMark = (token: string | null | undefined): string => (token ? token.slice(-12) : '');

type Envelope<T> = { [EVENT]: T };
const unwrap = <T>(event: MessageEvent): T | null =>
	event.origin === location.origin && event.data && typeof event.data === 'object' ? ((event.data as Envelope<T>)[EVENT] ?? null) : null;

/** Main window: hear from the windows it opened. `source` is the web window to focus later. */
export async function listenAsMain(handle: (message: ToMain, reply: Reply, source: Window | null) => void): Promise<() => void> {
	if (isDesktopTauri()) {
		const { emit, emitTo, listen } = await import('@tauri-apps/api/event');
		const stop = await listen<ToMain>(EVENT, ({ payload }) => {
			// The app names these windows (pop_out.rs); an answer only ever goes to one of them.
			if (!payload?.id?.startsWith('detached-')) return;
			handle(payload, (message) => void emitTo({ kind: 'WebviewWindow', label: payload.id }, EVENT, message), null);
		}, { target: { kind: 'WebviewWindow', label: 'main' } });
		void emit(ROLL_CALL);
		return stop;
	}
	const onMessage = (event: MessageEvent): void => {
		const message = unwrap<ToMain>(event);
		const source = event.source as Window | null;
		if (!message || !source || source === window) return;
		handle(message, (answer) => source.postMessage({ [EVENT]: answer }, location.origin), source);
	};
	window.addEventListener('message', onMessage);
	const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(ROLL_CALL);
	channel?.postMessage(null);
	return () => {
		window.removeEventListener('message', onMessage);
		channel?.close();
	};
}

export interface MainLink {
	id: string;
	/** False when the window this came from is gone, so nobody will answer. */
	send(message: ToMain): boolean;
	stop(): void;
}

/** A window opened from the main one: its line back. Null when it was not opened from Wabi. */
export async function connectToMain(handle: (message: ToWindow) => void, onRollCall: () => void): Promise<MainLink | null> {
	if (isDesktopTauri()) {
		const { getCurrentWindow } = await import('@tauri-apps/api/window');
		const { emitTo, listen } = await import('@tauri-apps/api/event');
		const { label } = getCurrentWindow();
		const stops = [await listen<ToWindow>(EVENT, ({ payload }) => handle(payload), { target: { kind: 'WebviewWindow', label } }), await listen(ROLL_CALL, onRollCall)];
		return {
			id: label,
			send: (message) => {
				void emitTo({ kind: 'WebviewWindow', label: 'main' }, EVENT, message);
				return true;
			},
			stop: () => stops.forEach((stop) => stop())
		};
	}
	const main = window.opener as Window | null;
	if (!main) return null;
	const onMessage = (event: MessageEvent): void => {
		const message = event.source === main ? unwrap<ToWindow>(event) : null;
		if (message) handle(message);
	};
	window.addEventListener('message', onMessage);
	const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(ROLL_CALL);
	if (channel) channel.onmessage = onRollCall;
	return {
		id: window.name,
		send: (message) => {
			if (main.closed) return false;
			main.postMessage({ [EVENT]: message }, location.origin);
			return true;
		},
		stop: () => {
			window.removeEventListener('message', onMessage);
			channel?.close();
		}
	};
}

/**
 * Ask before the person closes this window with `unsaved` things in it. A browser asks in its own
 * words; `ask` is for the desktop, which asks nothing by itself. The answer stops the asking.
 */
export function askBeforeClosing(unsaved: () => boolean, ask: () => Promise<boolean>): () => Promise<void> {
	if (!isDesktopTauri()) {
		const onLeave = (event: BeforeUnloadEvent): void => { if (unsaved()) event.preventDefault(); };
		window.addEventListener('beforeunload', onLeave);
		return async () => window.removeEventListener('beforeunload', onLeave);
	}
	let asking = false;
	// As long as something listens here, the window waits to be closed from here.
	const listening = import('@tauri-apps/api/window').then(({ getCurrentWindow }) => getCurrentWindow().onCloseRequested(async (event) => {
		event.preventDefault();
		if (asking) return;
		asking = true;
		const go = !unsaved() || await ask();
		asking = false;
		if (!go) return;
		await stop();
		await closeSelf();
	}));
	listening.catch((error) => console.warn('[windowLink] Closing will not ask:', error));
	const stop = async (): Promise<void> => { await (await listening.catch(() => null))?.(); };
	return stop;
}

/** Close this window (a script may close a pop-up it was opened as; the desktop needs asking). */
export async function closeSelf(): Promise<void> {
	if (!isDesktopTauri()) return window.close();
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	await getCurrentWindow().close();
}
