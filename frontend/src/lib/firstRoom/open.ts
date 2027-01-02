/**
 * The small room stands over the page while the app loads and starts behind it, and goes when the app shows
 * the same room. Nothing is reloaded in between, so there is no moment in which a message could get lost:
 * until the app is really there, this one goes on reading and sending.
 */
import { mount, unmount } from 'svelte';
import { get, writable, type Readable } from 'svelte/store';
import { goto } from '$app/navigation';
import { updated } from '$app/state';
import { page } from '$app/stores';
import { getStoredDbUserId } from '$lib/authSession';
import { ask, checkCommunityForJoin, type Room } from '$lib/hosting/community';
import { setPendingChannelNavigation } from '$lib/pendingServerNavigation';
import { homePath } from '$lib/place';
import { setConfiguredServerUrl } from '$lib/serverUrl';
import FirstRoom, { type Foot } from './FirstRoom.svelte';
import { outboxOf } from './outbox';
import { talkIn } from './talk';

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Nobody has touched a key for this long: they are not in the middle of a word. */
const STILL_MS = 1500;
/** The app is open but does not show the room, because a notice came first. */
const PATIENCE_MS = 20_000;
/** It shows the room without one of the last messages: that one was deleted, or it is about to come. */
const NEARLY_MS = 5000;

export async function openFirstRoom(server: string, room: Room, place: string, name: string, arrived: Readable<number>, bring: () => Promise<void>): Promise<void> {
	const talk = talkIn(room.id, { id: String(getStoredDbUserId(server) ?? ''), name }, (path, method, body) => ask(server, path, method, body), outboxOf(room.id));
	const field = { text: '', typed: 0, composing: false, focused: false, refused: false };
	const foot = writable<Foot>('loading');
	let now = false; // somebody pressed "Open Wabi"
	const over = document.createElement('div'), behind = document.querySelector<HTMLElement>('[data-wabi-app]');
	document.body.append(over);
	const small = mount(FirstRoom, { target: over, props: { place, room: room.name, kept: room.kept, talk, arrived, field, foot, open: () => { now = true; } } });
	// What is behind it can't be reached: not by a finger, not by a key, and the app's own field does not take the cursor.
	if (behind) behind.inert = true;
	// What is in the field is not on the device, and what is on its way may not be. Whoever reloads or closes the page is asked first.
	const leaving = (event: BeforeUnloadEvent) => { if (talk.busy() || field.text.trim()) event.preventDefault(); };
	addEventListener('beforeunload', leaving);
	const close = async () => {
		talk.stop();
		removeEventListener('beforeunload', leaving);
		if (behind) behind.inert = false;
		await unmount(small);
		over.remove();
	};
	const quiet = () => !talk.busy() && !field.composing && Date.now() - field.typed > STILL_MS;
	const empty = () => quiet() && !field.text.trim();

	// The messages first, then the app. Two of its files at a time leave room for what somebody sends.
	void talk.look().catch(() => {}).then(() => window.__wabiFetchAtOnce?.(2));
	await bring();
	setConfiguredServerUrl(server, true);
	let app: typeof import('./appSide');
	try {
		// The server was updated meanwhile: then SvelteKit itself would load the page anew, whatever stands in the field.
		if (await updated.check().catch(() => false)) throw new Error('another version');
		setPendingChannelNavigation(server, room.id); // it counts for five minutes, and the files may have taken longer
		await goto(homePath(), { replaceState: true, keepFocus: true, noScroll: true });
		if (get(page).error) throw get(page).error;
		app = await import('./appSide');
	} catch {
		// One of the app's files got lost in a way no browser asks for again without a new start, and a new
		// start forgets what is in the field. So it waits until nothing is there and nothing is on its way.
		foot.set('send-first');
		// Leaving while nobody answers would end on the browser's own error page.
		const answers = () => checkCommunityForJoin(server).then(() => true, () => false);
		// Asking takes a moment, and somebody may write in it.
		while (!(empty() && await answers() && empty())) await wait(500);
		return location.replace(homePath());
	}
	// Until the app knows who they are it forgets every draft when it learns it, so they can't go there before.
	let ready = 0, nearly = 0;
	for (; ; await wait(200)) {
		if (!app.knowsMe()) continue;
		ready ||= Date.now();
		if (Date.now() - ready > PATIENCE_MS) foot.set('open');
		const shows = app.appShows(room.id, talk.shown());
		nearly = shows === 'nearly' ? nearly || Date.now() : 0;
		// Words that came back stay here with the reason, until somebody has done something about them.
		if (quiet() && (now || !field.refused && (shows === 'all' || nearly && Date.now() - nearly > NEARLY_MS))) break;
	}
	const { text, focused } = field;
	await close();
	app.goOnWriting(room.id, text, focused);
}
