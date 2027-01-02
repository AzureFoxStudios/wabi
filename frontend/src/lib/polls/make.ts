import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { onSignedOutHere } from '$lib/authSession';
import { showToast, toast, type ToastHandle } from '$lib/toast';
import { NotLoaded, fetchQuietly } from '$lib/flow/load';
import type { Poll } from './block';

export interface PollMaking {
	channelId: string;
	poll?: Poll | null;
	messageId?: string;
	replyTo?: string;
	question?: string;
	/** The new poll is on its way. */
	onsent?: () => void;
}

/** True once the form is there. False when it did not load, and the person has been told. */
export const openPollMaker = (making: PollMaking): Promise<boolean> => open(() => import('./PollForm.svelte'), () => ({ ...making }));

let coming: { say: () => void } | null = null;

async function open<View extends { default: unknown }>(load: () => Promise<View>, props: (view: View) => object | null): Promise<boolean> {
	if (coming) {
		coming.say();
		return false;
	}
	let note: ToastHandle | null = null;
	const mine = (coming = { say: () => void (note = toast(get(_)('common.loading'), { timeout: 120_000 })) });
	const slow = setTimeout(mine.say, 1200);
	const arrived = () => {
		clearTimeout(slow);
		note?.dismiss();
		if (coming === mine) coming = null;
	};
	let app: Record<string, unknown> | null = null;
	let over = false;
	let take = (_app: Record<string, unknown>): void => {};
	const close = () => {
		over = true;
		off();
		arrived();
		const gone = app;
		app = null;
		if (gone) take(gone);
	};
	const off = onSignedOutHere(close);
	try {
		const [{ mount, unmount }, view] = await fetchQuietly(() => Promise.all([import('svelte'), load()]), true);
		if (over) return false;
		const given = props(view);
		if (!given) {
			off();
			return false;
		}
		take = (gone) => void unmount(gone);
		app = mount(view.default as never, { target: document.body, props: { ...given, onclose: close } as never });
		return true;
	} catch (error) {
		off();
		if (!over) noLine(error);
		return false;
	} finally {
		arrived();
	}
}

function noLine(error: unknown): void {
	console.warn('[poll] the window did not load', error);
	showToast(get(_)(error instanceof NotLoaded && error.old ? 'poll.reload' : 'poll.not_loaded'));
}
