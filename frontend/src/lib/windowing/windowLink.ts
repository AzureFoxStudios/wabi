/**
 * How the main window and the windows opened from it talk. Desktop: Tauri events addressed to one
 * window. Web: postMessage between opener and pop-up, same origin only. Nothing is broadcast that
 * carries a session.
 */
import { isDesktopTauri } from '$lib/tauri-platform';

export type ToMain =
	/** `account`: whose window it is, once it has a token. */
	| { type: 'hello'; id: string; panelId: string; server: string; account?: string | null }
	| { type: 'token'; id: string; request: number; server: string; refused: string }
	| { type: 'dock'; id: string }
	/** Something in the window opens in center stage (a conversation, a channel, a note), which is here. */
	| { type: 'navigate'; id: string; detail: { view: string; channelId?: string; scopeId?: string; noteId?: string } }
	| { type: 'bye'; id: string };
export type ToWindow =
	| { type: 'token'; request: number; token: string | null; ended: boolean; guest: boolean }
	| { type: 'ended'; server: string }
	/** The main window shows another server. */
	| { type: 'elsewhere' }
	| { type: 'close' };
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
		const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
		const { emit, emitTo } = await import('@tauri-apps/api/event');
		const stop = await getCurrentWebviewWindow().listen<ToMain>(EVENT, ({ payload }) => {
			// Labels are given out by openPanelWindow; an answer only ever goes to one of those windows.
			if (!payload?.id?.startsWith('detached-')) return;
			handle(payload, (message) => void emitTo({ kind: 'WebviewWindow', label: payload.id }, EVENT, message), null);
		});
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
		const { getCurrentWebviewWindow } = await import('@tauri-apps/api/webviewWindow');
		const { emitTo, listen } = await import('@tauri-apps/api/event');
		const self = getCurrentWebviewWindow();
		const stops = [await self.listen<ToWindow>(EVENT, ({ payload }) => handle(payload)), await listen(ROLL_CALL, onRollCall)];
		return {
			id: self.label,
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

/** Close this window (a script may close a pop-up it was opened as; the desktop needs asking). */
export async function closeSelf(): Promise<void> {
	if (!isDesktopTauri()) return window.close();
	const { getCurrentWindow } = await import('@tauri-apps/api/window');
	await getCurrentWindow().close();
}
