<!-- Tells whoever has Wabi open that they were asked, that a meeting was moved or cancelled, that everybody said when they can, and ten minutes before one begins. Draws nothing. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { _, currentLocale } from '$lib/i18n';
	import { openChannel } from '$lib/channelNavigation';
	import { isNotificationPreviewEnabled } from '$lib/notificationSettings';
	import { showNotification } from '$lib/notificationDisplay';
	import { toast } from '$lib/toast';
	import { roomName, sayRefusals } from './actions';
	import { claim, isTold, meetingBook, newsKey, notices, questionsIn, serverNow, tell, type News } from './book';
	import { answerOf, beginning, KNOCK_BEFORE, MINUTE, whenOf, withPressed } from './meeting';
	import { nameOfPerson } from './names';
	import { now } from './now';
	import { inSight } from './sight';

	const aboutOf = (news: News) => ('question' in news ? news.question : news.meeting);
	const wordsOf = (news: News): string => {
		if ('question' in news) return get(_)(`meet.news_${news.kind}`, { values: { title: news.question.title, name: get(nameOfPerson)(news.question.createdByUserId, false) } });
		const { kind, meeting } = news;
		const now = serverNow();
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

	/** What is still so by the time somebody can read it. */
	function stillSo(news: News): boolean {
		if ('question' in news) return questionsIn(book, news.question.channelId).some((one) => one.meetingId === news.question.meetingId && (news.kind === 'all_answered' || one.mine == null));
		const { kind, meeting } = news;
		const now = all().find((one) => one.meetingId === meeting.meetingId);
		if (!now || now.startsAtMillis !== meeting.startsAtMillis) return false;
		if (kind === 'cancelled') return now.state === 'cancelled';
		return now.state === 'on' && (kind === 'begins' || !answerOf(now, book.me));
	}

	async function say(news: News): Promise<void> {
		if (isTold(newsKey(news)) || !stillSo(news)) return void tell(news);
		const { channelId, meetingId } = aboutOf(news);
		const open = { action: get(_)('meet.open'), onAction: () => openChannel(channelId) };
		if (document.hidden) {
			// It stays on the list until somebody looks: a push or a notice of the system can be off or go unseen.
			if (await pushReaches() || !document.hidden || !claim(`away:${newsKey(news)}`)) return;
			const body = isNotificationPreviewEnabled() ? wordsOf(news) : get(_)('meet.news_hidden');
			showNotification({ title: `#${roomName(channelId)}`, body }, false, undefined, { onClick: () => { window.focus(); openChannel(channelId); } });
			return;
		}
		const seen = await inSight(meetingId, news.kind);
		// Gone meanwhile: it stays on the list, and coming back looks again.
		if (document.hidden) return;
		if (seen) return void tell(news);
		if (!stillSo(news)) return void tell(news);
		if (tell(news)) notices.set(meetingId, toast(wordsOf(news), { ...open, timeout: news.kind === 'begins' ? 20_000 : 12_000 }).dismiss);
	}

	let book = get(meetingBook);
	/** The clock the cards go by: a button that comes with the time is there when its news is. */
	let clock = get(now);
	const all = () => book.meetings.map((meeting) => withPressed(meeting, book.pressed[meeting.meetingId], book.me));
	onMount(() => {
		const look = () => {
			if (book.me === null) return;
			for (const news of book.news) void say(news);
			for (const news of beginning(all(), book.me, clock)) {
				// Made this late, whoever made it knows that it is about to begin.
				const own = news.meeting.createdAtMicros / 1000 > news.meeting.startsAtMillis - KNOCK_BEFORE && news.meeting.createdByUserId === book.me;
				if (own) tell(news); else void say(news);
			}
		};
		const stop = meetingBook.subscribe((next) => { book = next; look(); });
		const stopClock = now.subscribe((at) => { clock = at; look(); });
		document.addEventListener('visibilitychange', look);
		const stopRefused = sayRefusals(true);
		return () => { stop(); stopClock(); document.removeEventListener('visibilitychange', look); stopRefused(); };
	});
</script>
