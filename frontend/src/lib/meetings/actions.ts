/** What can be done with a meeting, the same from its card, its menu and the line on top of the room. */
import { get } from 'svelte/store';
import { _, currentLocale } from '$lib/i18n';
import { activeVoiceChannel, channels, joinVoiceChannel, leaveVoiceChannel } from '$lib/socket';
import { activeVoiceChannel as callVoiceChannel } from '$lib/callingStateStores';
import { confirmAction } from '$lib/confirm';
import { isAndroidApp } from '$lib/share/androidShare';
import { hasShareSheet, shareOutAndSay } from '$lib/share/shareOut';
import { VoiceTimeoutError } from '$lib/voiceTimeout';
import { isMobile } from '$lib/layoutStoreStates';
import { triggerBrowserDownload } from '$lib/callRecordingUtils';
import { showToast, toast } from '$lib/toast';
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import { copyToClipboard } from '$lib/shareToChannel';
import { calendarFile, fileName } from './calendarFile';
import { cancelMeeting, keepMeeting, lookAgain, lookBack, throwAway, MeetingError, onRefused, serverNow } from './book';
import { openChannel } from '$lib/channelNavigation';
import { keepLabelOf, endOf, isOver, type Coming, type Meeting } from './meeting';
import { limitRefusalText } from '$lib/limitRefusal';
import { nameOfPerson } from './names';
import { takeAlongText } from './takeAlong';

export const roomName = (id: string | null) => get(channels).find((channel) => channel.id === id)?.name ?? '';

/**
 * On an iPhone and in the Android app through the share sheet, where the calendar is one of the choices.
 * Browsers on Android share only some kinds of files, these not among them: there it is a download, as on a computer.
 */
async function give(file: File): Promise<void> {
	if (get(isMobile) && hasShareSheet() && (isAndroidApp() || !/Android/i.test(navigator.userAgent))) await shareOutAndSay({ files: [file] });
	else triggerBrowserDownload(file, file.name);
}
export async function putInCalendar(meeting: Meeting): Promise<void> {
	const place = [roomName(meeting.voiceChannelId) || `#${roomName(meeting.channelId)}`, 'Wabi'].join(', ');
	await give(calendarFile(meeting, place));
}

function textOf(meeting: Meeting): string {
	const locale = get(currentLocale) ?? undefined;
	const words = get(_);
	const names = new Intl.ListFormat(locale, { type: 'conjunction' });
	const day = new Intl.DateTimeFormat(locale, { dateStyle: 'full', timeStyle: 'short' });
	const end = new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
	// Whoever reads the file is not always "you".
	const said = (coming: Coming) => names.format(meeting.answers.filter((answer) => answer.coming === coming).map((answer) => get(nameOfPerson)(answer.userId, false)));
	return takeAlongText({
		title: meeting.title,
		when: `${day.format(meeting.startsAtMillis)} – ${end.format(endOf(meeting))}`,
		place: [`#${roomName(meeting.channelId)}`, roomName(meeting.voiceChannelId)].filter(Boolean).join(', '),
		note: meeting.note,
		people: [
			{ label: words(isOver(meeting, serverNow()) ? 'meet.came' : 'meet.they_come'), names: said('yes') },
			{ label: words('meet.maybe'), names: said('maybe') },
			{ label: words('meet.they_cant'), names: said('no') }
		].filter((group) => group.names)
	});
}
export const saveAsFile = (meeting: Meeting) => give(new File([textOf(meeting)], fileName(meeting, 'md'), { type: 'text/markdown' }));
export async function copyAsText(meeting: Meeting): Promise<void> {
	try { await copyToClipboard(textOf(meeting)); toast(get(_)('meet.copied')); }
	catch { showToast(get(_)('meet.not_copied'), 'error'); }
}
export async function keepFor(meeting: Meeting, label: string): Promise<void> {
	if (label === keepLabelOf(meeting.keepMillis)) return;
	try { await keepMeeting(meeting, label); } catch (error) {
		const status = error instanceof MeetingError ? error.status : 0;
		if (status === 404) { void lookAgain(meeting.channelId, meeting.meetingId); void lookBack(meeting.channelId, true).catch(() => {}); }
		showToast(status === 404 || status === 400 ? get(_)('meet.gone_already') : whyNot(error), 'error');
	}
}
export async function askAndThrowAway(meeting: Meeting): Promise<void> {
	const words = get(_);
	const yes = await confirmAction({ title: words('meet.throw_question', { values: { title: meeting.title } }), body: words('meet.throw_body'), confirm: words('meet.throw_away'), cancel: words('meet.keep_it'), danger: true });
	if (!yes) return;
	try { await throwAway(meeting); } catch (error) { showToast(whyNot(error), 'error'); }
}

/** Into the voice room, to talk. Whoever is in another one leaves it: a second room is only for listening. */
export async function hopIn(voiceRoom: string): Promise<void> {
	try {
		const before = get(callVoiceChannel)?.id ?? get(activeVoiceChannel);
		if (before && before !== voiceRoom) await leaveVoiceChannel(before);
		await joinVoiceChannel(voiceRoom);
	} catch (error) {
		// The first was said already, the second is somebody who changed their mind.
		if (error instanceof VoiceTimeoutError || (error as Error | null)?.name === 'AbortError') return;
		showToast(get(_)('chan_sidebar.err_join_voice'), 'error');
	}
}

/** Why something did not work, in the reader's language. */
export function whyNot(error: unknown): string {
	const words = get(_);
	const limit = limitRefusalText(error);
	if (limit) return limit;
	const status = error instanceof MeetingError ? error.status : 0;
	if (status === 409) return words('meet.changed_meanwhile');
	if (status === 403) return words('meet.not_allowed');
	if (status === 429) return words('meet.too_many');
	if (status === 400 || status === 404 || status === 410) return words('meet.not_possible');
	return words('meet.no_answer');
}

/** Says when an answer that waited here did not count. `opens`: this window can go to the room. */
export const sayRefusals = (opens: boolean) => onRefused((meeting, error) => {
	const go = opens && meeting ? { action: get(_)('meet.open'), onAction: () => openChannel(meeting.channelId) } : {};
	if (error.status === 409 && meeting) toast(get(_)('meet.answer_too_late', { values: { title: meeting.title } }), { ...go, timeout: 12_000 });
	else toast(whyNot(error), { tone: 'error' });
});

export async function askAndCancel(meeting: Meeting): Promise<void> {
	const words = get(_);
	const yes = await confirmAction({ title: words('meet.cancel_question', { values: { title: meeting.title } }), body: words('meet.cancel_body'), confirm: words('meet.cancel'), cancel: words('meet.keep'), danger: true });
	if (!yes) return;
	try {
		await cancelMeeting(meeting);
	} catch (error) {
		if (error instanceof MeetingError && error.status === 409) void lookAgain(meeting.channelId, meeting.meetingId);
		showToast(whyNot(error), 'error');
	}
}

export function menuOf(meeting: Meeting, now: number, change: () => void): MenuEntry[] {
	const words = get(_);
	const over = isOver(meeting, now);
	const away: MenuEntry = { id: 'throw', label: words('meet.throw_away'), icon: 'trash', danger: true, onSelect: () => void askAndThrowAway(meeting) };
	if (meeting.state !== 'on') return [];
	const along: MenuEntry[] = [
		{ id: 'save', label: words('meet.save_file'), icon: 'download', onSelect: () => void saveAsFile(meeting) },
		{ id: 'copy', label: words('meet.copy'), icon: 'copy', onSelect: () => void copyAsText(meeting) }
	];
	if (over) return meeting.mayChange ? [...along, away] : along;
	const items: MenuEntry[] = [{ id: 'calendar', label: words('meet.to_calendar'), icon: 'calendar', onSelect: () => void putInCalendar(meeting) }, ...along];
	if (meeting.mayChange) {
		items.push({ id: 'change', label: words('meet.change'), icon: 'pencil', onSelect: change });
		items.push({ id: 'cancel', label: words('meet.cancel'), icon: 'x', danger: true, onSelect: () => void askAndCancel(meeting) });
	}
	return items;
}
