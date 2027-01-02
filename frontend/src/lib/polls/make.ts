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
	locked?: boolean;
	replyTo?: string;
	question?: string;
}

export const openPollMaker = (making: PollMaking): Promise<void> => open(() => import('./PollForm.svelte'), () => ({ ...making }));

let coming: { say: () => void } | null = null;

async function open<View extends { default: unknown }>(load: () => Promise<View>, props: (view: View) => object | null): Promise<void> {
	if (coming) return coming.say();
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
		if (over) return;
		const given = props(view);
		if (!given) return off();
		take = (gone) => void unmount(gone);
		app = mount(view.default as never, { target: document.body, props: { ...given, onclose: close } as never });
	} catch (error) {
		off();
		if (!over) noLine(error);
	} finally {
		arrived();
	}
}

function noLine(error: unknown): void {
	console.warn('[poll] the window did not load', error);
	showToast(get(_)(error instanceof NotLoaded && error.old ? 'poll.reload' : 'poll.not_loaded'));
}
