/**
 * The app's half of the handover (open.ts). It belongs to the app's files and is loaded when they are here.
 */
import { get } from 'svelte/store';
import { currentChannel } from '$lib/channelStore';
import { composerDrafts, type ComposerDraft } from '$lib/composerDraftState';
import { channelMessages } from '$lib/messageStore';
import { currentUser } from '$lib/presenceIdentity';

const box = () => document.querySelector<HTMLTextAreaElement>('.composer .composer__input');

/** The live connection has said who is signed in. */
export const knowsMe = () => Boolean(get(currentUser)?.dbUserId);

/** Does the app show this room, with the last messages the small one showed? One of them may have been deleted. */
export function appShows(room: string, messages: string[]): 'all' | 'nearly' | '' {
	if (get(currentChannel) !== room || !box()) return '';
	const there = new Set((get(channelMessages)[room] ?? []).map(({ id }) => id)), last = messages.slice(-5);
	const missing = last.filter((id) => !there.has(id)).length;
	return !missing ? 'all' : missing < last.length ? 'nearly' : '';
}

/** Puts what somebody was writing into the app's own field. */
export function goOnWriting(room: string, text: string, focused: boolean): void {
	const empty: ComposerDraft = { text: '', gifCaption: '', entities: [], files: [], spoiler: false, createAlbum: false, albumName: '', reply: null, editing: null };
	// 'channel' is what Chat.svelte calls its own field.
	if (text) composerDrafts.bring(room, 'channel', (here) => ({ ...(here ?? empty), text: here?.text ? `${here.text}\n${text}` : text }));
	if (!focused) return;
	const field = box();
	field?.focus({ preventScroll: true });
	field?.setSelectionRange(field.value.length, field.value.length);
}
