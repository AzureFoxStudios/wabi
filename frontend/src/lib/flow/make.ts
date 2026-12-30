import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { onAuthSessionCleared } from '$lib/authSession';
import { showToast } from '$lib/toast';
import type { BoardElement, FlowRole } from '$lib/whiteboard/elementTypes';
import { flowAt, putFlow } from './fences';
import { NotLoaded, fetchQuietly } from './load';

// ---------------------------------------------------------------------------
// The door for whoever wants to write a map or send one somewhere. The windows
// behind it are only fetched when somebody opens them.
// ---------------------------------------------------------------------------

export interface FlowMaking {
	/** The map to start from. */
	source?: string;
	/** Puts it where it was asked for. False when that place is gone meanwhile. */
	put?: (source: string) => boolean;
	/** Why this map may not go to a room the server can read, in words. */
	kept?: string | null;
}
export interface FlowSending {
	source: string;
	/** It went out. */
	onsent?: () => void;
}

export const openFlowMaker = (making: FlowMaking = {}): Promise<void> => open(() => import('./FlowMaker.svelte'), { ...making });
export const openFlowSender = (sending: FlowSending): Promise<void> => open(() => import('./FlowSend.svelte'), { ...sending });

/** The map on a whiteboard, or only the chosen parts of it. */
export async function sendFromBoard(elements: readonly BoardElement[], nameOf: (role: FlowRole) => string, only?: ReadonlySet<string>): Promise<void> {
	const parts = await fetchQuietly(() => Promise.all([import('./board'), import('./text')]), true).catch(noLine);
	if (!parts) return;
	const doc = parts[0].boardToDoc(elements, '', nameOf, only);
	// Parts with nothing between them are no map anybody could play.
	if (!doc.links.length) return showToast(get(_)('flow.no_links'));
	await openFlowSender({ source: parts[1].writeFlowText(doc) });
}

/** For a plain text box: starts with the map at the cursor, or a new one. */
export function makeFlowIn(field: HTMLTextAreaElement | null | undefined, write: (text: string, cursor: number) => void): void {
	if (!field) return;
	const { selectionStart: from, selectionEnd: to, value } = field;
	void openFlowMaker({
		source: from === to ? flowAt(value, from)?.source : undefined,
		put: (source) => {
			if (!field.isConnected) return false;
			// Nothing else can write there while the window is open, except the app itself.
			const same = field.value === value;
			const next = putFlow(field.value, same ? from : field.value.length, same ? to : field.value.length, source);
			write(next.text, next.cursor);
			requestAnimationFrame(() => {
				field.focus();
				field.setSelectionRange(next.cursor, next.cursor);
			});
			return true;
		}
	});
}

/** One window is on its way. A second press on a slow line must not bring a second one. */
let coming = false;

const stillComing = () => showToast(get(_)('common.loading'));

async function open(load: () => Promise<{ default: unknown }>, props: Record<string, unknown>): Promise<void> {
	if (coming) return stillComing();
	coming = true;
	// On a weak line nobody should wonder whether the button did anything.
	const slow = setTimeout(stillComing, 1200);
	let app: Record<string, unknown> | null = null;
	let over = false;
	let take = (_app: Record<string, unknown>): void => {};
	const close = () => {
		over = true;
		off();
		const gone = app;
		app = null;
		if (gone) take(gone);
	};
	// Nothing of one account opens or stays open for the next.
	const off = onAuthSessionCleared(close);
	try {
		const [{ mount, unmount }, view] = await fetchQuietly(() => Promise.all([import('svelte'), load()]), true);
		if (over) return;
		take = (gone) => void unmount(gone);
		app = mount(view.default as never, { target: document.body, props: { ...props, onclose: close } as never });
	} catch (error) {
		off();
		noLine(error);
	} finally {
		clearTimeout(slow);
		coming = false;
	}
}

function noLine(error: unknown): void {
	console.warn('[flow] the window did not load', error);
	showToast(get(_)(error instanceof NotLoaded && error.old ? 'flow.reload' : 'flow.not_loaded'));
}
