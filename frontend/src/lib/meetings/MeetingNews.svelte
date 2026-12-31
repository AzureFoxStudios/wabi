<!-- Tells whoever has Wabi open that they were asked, that a meeting was moved or cancelled, and ten minutes before one begins. Draws nothing. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { _, currentLocale } from '$lib/i18n';
	import { openChannel } from '$lib/channelNavigation';
	import { isNotificationPreviewEnabled } from '$lib/notificationSettings';
	import { showNotification } from '$lib/notificationDisplay';
	import { toast } from '$lib/toast';
	import { roomName, whyNot } from './actions';
	import { meetingBook, onRefused, tell } from './book';
	import { beginning, KNOCK_BEFORE, MINUTE, whenOf, withPressed, type MeetingNews } from './meeting';
	import { nameOfPerson } from './names';

	const wordsOf = ({ kind, meeting }: MeetingNews): string => {
		const now = Date.now();
		const { short } = whenOf(meeting, now, get(currentLocale) ?? undefined);
		const values = { title: meeting.title, when: short, name: get(nameOfPerson)(meeting.createdByUserId, false) };
		if (kind !== 'begins') return get(_)(`meet.news_${kind}`, { values });
		const ahead = Math.ceil((meeting.startsAtMillis - now) / MINUTE);
		const minutes = new Intl.RelativeTimeFormat(get(currentLocale) ?? undefined, { numeric: 'always' }).format(ahead === 0 ? -0 : ahead, 'minute');
		return get(_)(ahead > 0 ? 'meet.news_begins' : Math.abs(ahead) < 1 ? 'meet.news_begins_now' : 'meet.news_began', { values: { ...values, away: minutes } });
	};

	/** A closed page gets a push. An open one behind others does too, if this device has it: one of the two is enough. */
	async function pushReaches(): Promise<boolean> {
		if (!navigator.onLine || !('serviceWorker' in navigator)) return false;
		try { return Boolean(await (await navigator.serviceWorker.getRegistration())?.pushManager?.getSubscription()); } catch { return false; }
	}

	async function say(news: MeetingNews): Promise<void> {
		if (!tell(news)) return;
		const { meeting } = news;
		const words = wordsOf(news);
		if (document.hidden && (await pushReaches())) return;
		// Made or answered this late, whoever comes knows that it is about to begin.
		if (document.hidden) showNotification({ title: `#${roomName(meeting.channelId)}`, body: isNotificationPreviewEnabled() ? words : get(_)('meet.news_hidden') }, false, undefined, { onClick: () => { window.focus(); openChannel(meeting.channelId); } });
		toast(words, { action: get(_)('meet.open'), onAction: () => openChannel(meeting.channelId), timeout: news.kind === 'begins' ? 30_000 : 12_000 });
	}

	onMount(() => {
		/** Known on this page for less than the ten minutes: nobody has to be told what they just did. */
		const seen = new Map<string, number>();
		let book = get(meetingBook);
		const look = () => {
			if (book.me === null) return;
			for (const news of book.news) void say(news);
			const now = Date.now();
			const meetings = book.meetings.map((meeting) => withPressed(meeting, book.pressed[meeting.meetingId], book.me));
			for (const news of beginning(meetings, book.me, now)) {
				const key = `${news.meeting.meetingId}:${news.meeting.startsAtMillis}`;
				const own = news.meeting.createdAtMicros / 1000 > news.meeting.startsAtMillis - KNOCK_BEFORE && news.meeting.createdByUserId === book.me;
				if (seen.has(key)) continue;
				seen.set(key, now);
				if (own) tell(news); else void say(news);
			}
		};
		const stop = meetingBook.subscribe((next) => { book = next; look(); });
		const timer = setInterval(look, 15_000);
		const stopRefused = onRefused((meeting, error) => {
			if (error.status === 409 && meeting) toast(get(_)('meet.answer_too_late', { values: { title: meeting.title } }), { action: get(_)('meet.open'), onAction: () => openChannel(meeting.channelId), timeout: 12_000 });
			else toast(whyNot(error), { tone: 'error' });
		});
		return () => { stop(); clearInterval(timer); stopRefused(); };
	});
</script>
