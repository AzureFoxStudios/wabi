/** What can be done with a meeting, the same from its card, its menu and the line on top of the room. */
import { get } from 'svelte/store';
import { _ } from '$lib/i18n';
import { channels, joinVoiceChannel, subscribeVoiceChannel, activeVoiceChannel } from '$lib/socket';
import { confirmAction } from '$lib/confirm';
import { hasShareSheet, shareOutAndSay } from '$lib/share/shareOut';
import { isMobile } from '$lib/layoutStoreStates';
import { triggerBrowserDownload } from '$lib/callRecordingUtils';
import { showToast, toast } from '$lib/toast';
import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
import { calendarFile } from './calendarFile';
import { cancelMeeting, lookAgain, MeetingError, onRefused } from './book';
import { openChannel } from '$lib/channelNavigation';
import { isOver, type Meeting } from './meeting';

export const roomName = (id: string | null) => get(channels).find((channel) => channel.id === id)?.name ?? '';

/** On a phone through the share sheet, where its calendar is one of the choices; on a computer as a file. */
export async function putInCalendar(meeting: Meeting): Promise<void> {
	const place = [roomName(meeting.voiceChannelId) || `#${roomName(meeting.channelId)}`, 'Wabi'].join(', ');
	const file = calendarFile(meeting, place);
	if (get(isMobile) && hasShareSheet()) await shareOutAndSay({ files: [file] });
	else triggerBrowserDownload(file, file.name);
}

/** As a click on the voice room in the list of rooms does it. */
export async function joinMeeting(meeting: Meeting): Promise<void> {
	if (!meeting.voiceChannelId) return;
	try {
		if (get(activeVoiceChannel)) await subscribeVoiceChannel(meeting.voiceChannelId);
		else await joinVoiceChannel(meeting.voiceChannelId);
	} catch (error) {
		showToast(error instanceof Error && error.message ? error.message : get(_)('chan_sidebar.err_join_voice'), 'error');
	}
}

/** Why something did not work, in the reader's language. */
export function whyNot(error: unknown): string {
	const words = get(_);
	const status = error instanceof MeetingError ? error.status : 0;
	if (status === 409) return words('meet.changed_meanwhile');
	if (status === 403) return words('meet.not_allowed');
	if (status === 429) return words('meet.too_many');
	if (status === 400 || status === 404) return words('meet.not_possible');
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
	if (meeting.state !== 'on' || isOver(meeting, now)) return [];
	const items: MenuEntry[] = [{ id: 'calendar', label: words('meet.to_calendar'), icon: 'calendar', onSelect: () => void putInCalendar(meeting) }];
	if (meeting.mayChange) {
		items.push({ id: 'change', label: words('meet.change'), icon: 'pencil', onSelect: change });
		items.push({ id: 'cancel', label: words('meet.cancel'), icon: 'x', danger: true, onSelect: () => void askAndCancel(meeting) });
	}
	return items;
}
