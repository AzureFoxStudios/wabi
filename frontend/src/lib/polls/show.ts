import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { CLOSED } from '$lib/copiedText';
import { hasPoll, readPoll } from './block';
import { PollLive, type PollWhere } from './place.svelte';
import { NotLoaded, fetchQuietly, waitAfter } from '$lib/flow/load';

// ---------------------------------------------------------------------------
// The one door between a text and its polls. A poll starts as its question and
// answers. The card is only fetched when somebody comes near.
// ---------------------------------------------------------------------------

export interface PollPlace {
	html: string;
	channelId?: string;
	messageId?: string;
	clientMessageId?: string;
	authorId?: string;
	canVote?: boolean;
	/** False: the poll people vote in is not in this part of the message. */
	holds?: boolean;
}

interface Shown {
	pre: HTMLElement;
	host: HTMLElement;
	source: string;
	live: PollLive;
	stop: () => void;
}

const MARKS = 'pre.language-poll, pre[data-reader-language="poll"]';

export const holdsPoll = (html: string): boolean => html.includes('language-poll') || html.includes('data-reader-language="poll"') || hasPoll(html);

const liveOf = (place: PollPlace, first: boolean): PollWhere => ({
	channelId: place.channelId ?? '',
	messageId: place.messageId ?? '',
	clientMessageId: place.clientMessageId ?? '',
	authorId: place.authorId ?? '',
	canVote: Boolean(place.canVote),
	first
});

export function pollCards(node: HTMLElement, place: PollPlace) {
	let shown: Shown[] = [];
	let html = place.html;
	let gone = false;
	let current = place;

	const look = () => {
		if (gone) return;
		const all = [...node.querySelectorAll<HTMLElement>(MARKS)].filter((pre) => !pre.closest('.poll-place'));
		const found = all.filter((pre) => !pre.closest(CLOSED));
		const votable = current.holds === false ? undefined : all.find((pre) => !pre.closest('blockquote') && readPoll(pre.textContent ?? ''));
		const lost = shown.filter((one) => !found.includes(one.pre) || one.pre.textContent !== one.source);
		const staying = shown.filter((one) => !lost.includes(one));
		shown = found.map((pre) => {
			// Votes are for the first one, also while that one is still under a cover.
			const first = pre === votable;
			const same = staying.find((one) => one.pre === pre);
			if (same) {
				same.live.set(liveOf(current, first));
				return same;
			}
			const at = lost.findIndex((one) => one.source === pre.textContent);
			if (at < 0) return show(pre, current, first);
			const [moved] = lost.splice(at, 1);
			moved.pre = pre;
			moved.live.set(liveOf(current, first));
			pre.style.display = 'none';
			pre.after(moved.host);
			return moved;
		});
		for (const one of lost) one.stop();
	};
	const clear = () => {
		for (const one of shown) one.stop();
		shown = [];
	};
	if (holdsPoll(html)) look();
	return {
		update(next: PollPlace) {
			current = next;
			html = next.html;
			if (shown.length || holdsPoll(html)) queueMicrotask(look);
		},
		destroy() {
			gone = true;
			clear();
		}
	};
}

const fetchCard = () => fetchQuietly(() => Promise.all([import('svelte'), import('./PollCard.svelte')]));
let card: ReturnType<typeof fetchCard> | null = null;
let failures = 0;
let old = 0;
function getCard(): ReturnType<typeof fetchCard> {
	return (card ??= fetchCard().catch((error) => {
		card = null;
		failures++;
		if (error instanceof NotLoaded && error.old) old++;
		throw error;
	}));
}

function show(pre: HTMLElement, place: PollPlace, first: boolean): Shown {
	const source = pre.textContent ?? '';
	const poll = readPoll(source);
	const host = document.createElement('div');
	host.className = 'poll-place';
	pre.style.display = 'none';
	pre.after(host);
	const live = new PollLive(liveOf(place, first));
	if (!poll) {
		pre.style.display = '';
		host.remove();
		return { pre, host, source, live, stop() {} };
	}
	const quoted = Boolean(pre.closest('blockquote'));
	host.append(sketch(poll.question, poll.answers));

	let stopped = false;
	let off: (() => void) | null = null;
	let forget = () => {};
	const again = () => {
		if (old >= 2 && !host.querySelector('.poll-sketch__lost')) host.append(Object.assign(document.createElement('span'), { className: 'poll-sketch__lost', textContent: get(_)('poll.reload') }));
		const retry = () => {
			forget();
			watch.observe(host);
		};
		const timer = setTimeout(retry, waitAfter(failures) * 1000);
		addEventListener('online', retry);
		forget = () => {
			clearTimeout(timer);
			removeEventListener('online', retry);
		};
	};
	const play = async () => {
		watch.disconnect();
		const loaded = await getCard().catch((error) => console.warn('[poll] the card did not load', error));
		if (stopped) return;
		if (!loaded) return again();
		const [{ mount, unmount }, { default: PollCard }] = loaded;
		const box = document.createElement('div');
		try {
			const app = mount(PollCard, {
				target: box,
				props: { source, live, quoted }
			});
			host.replaceChildren(box);
			off = () => void unmount(app);
		} catch (error) {
			console.error('[poll] this poll cannot be shown', error);
			host.hidden = true;
			pre.style.display = '';
		}
	};
	const watch = new IntersectionObserver((entries) => entries.some((entry) => entry.isIntersecting) && void play(), { rootMargin: '240px 0px' });
	watch.observe(host);
	const one: Shown = {
		pre, host, source, live,
		stop() {
			stopped = true;
			forget();
			watch.disconnect();
			off?.();
			host.remove();
			one.pre.style.display = '';
		}
	};
	return one;
}

function sketch(question: string, answers: string[]): HTMLElement {
	const box = document.createElement('div');
	box.className = 'poll-sketch';
	const title = document.createElement('strong');
	title.textContent = question;
	box.append(title);
	for (const answer of answers) {
		const row = document.createElement('div');
		row.textContent = answer;
		box.append(row);
	}
	return box;
}
