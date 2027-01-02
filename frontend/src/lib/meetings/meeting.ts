/** A meeting as the server tells it, and what follows from it. Nothing here asks the server or the screen. */

export type Coming = 'yes' | 'maybe' | 'no';
export interface MeetingAnswer { userId: number; coming: Coming; lateMinutes: number; atMillis: number }
export interface Meeting {
	meetingId: string;
	channelId: string;
	title: string;
	note: string;
	state: 'on' | 'cancelled';
	startsAtMillis: number;
	lengthMinutes: number;
	voiceChannelId: string | null;
	/** Empty: whoever is in the room. */
	askedUserIds: number[];
	/** Who had marked this hour when it was taken, and has not answered since. */
	couldUserIds?: number[];
	answers: MeetingAnswer[];
	/** How often it was moved: an answer counts for one of these. */
	moves: number;
	movedFromMillis: number | null;
	/** So long after its end it can be read. Null: until somebody throws it away. */
	keepMillis: number | null;
	createdByUserId: number;
	updatedByUserId: number;
	createdAtMicros: number;
	revision: number;
	/** Whether the reader may move or cancel it. */
	mayChange: boolean;
}
/** What was pressed here and has not reached the server yet. */
export interface Pressed { channelId: string; coming: Coming; lateMinutes: number; forMove: number; pressedAtMillis: number }

export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
export const KNOCK_BEFORE = 10 * MINUTE;

export const endOf = (meeting: Meeting) => meeting.startsAtMillis + meeting.lengthMinutes * MINUTE;
export const isOver = (meeting: Meeting, now: number) => endOf(meeting) <= now;
/** From ten minutes before until it ends: time for the button into the voice room. */
export const isNow = (meeting: Meeting, now: number) => meeting.state === 'on' && meeting.startsAtMillis - now <= KNOCK_BEFORE && !isOver(meeting, now);
/** When nobody can read it any more. One that was cancelled goes by itself, within a week; the server takes it out. */
export const goneAt = (meeting: Meeting) => (meeting.state === 'cancelled' ? endOf(meeting) + Math.min(DAY, meeting.keepMillis ?? DAY) : meeting.keepMillis == null ? Infinity : endOf(meeting) + meeting.keepMillis);
export const answerOf = (meeting: Meeting, me: number | null) => meeting.answers.find((answer) => answer.userId === me) ?? null;

/** With what was pressed here laid over it, as long as the meeting was not moved since. */
export function withPressed(meeting: Meeting, pressed: Pressed | undefined, me: number | null): Meeting {
	if (!pressed || me === null || pressed.forMove !== meeting.moves || meeting.state !== 'on') return meeting;
	const mine = { userId: me, coming: pressed.coming, lateMinutes: pressed.lateMinutes, atMillis: pressed.pressedAtMillis };
	const there = meeting.answers.some((answer) => answer.userId === me);
	return { ...meeting, answers: there ? meeting.answers.map((answer) => (answer.userId === me ? mine : answer)) : [...meeting.answers, mine] };
}

export type MeetingNews = { kind: 'asked' | 'moved' | 'cancelled' | 'begins'; meeting: Meeting };
/**
 * One piece of news is told once on a device, also after a reload and with two tabs open. Being asked
 * for a time and hearing that it was moved to that time are one: whoever heard the one needs no other.
 */
export const newsKey = ({ kind, meeting }: MeetingNews) =>
	`${kind === 'asked' || kind === 'moved' ? `start:${meeting.moves}` : kind}:${meeting.meetingId}:${meeting.startsAtMillis}`;

/** Whether somebody counts on me, or I on it. */
const concerns = (meeting: Meeting, me: number) => {
	const answer = answerOf(meeting, me);
	return answer ? answer.coming !== 'no' : meeting.askedUserIds.includes(me);
};

/** What I should hear of, going by what this device knew before. What I did myself is no news, also not on my other devices. */
export function newsFor(before: readonly Meeting[], after: readonly Meeting[], me: number, now: number): MeetingNews[] {
	const known = new Map(before.map((meeting) => [meeting.meetingId, meeting]));
	const news: MeetingNews[] = [];
	for (const meeting of after) {
		if (isOver(meeting, now) || meeting.updatedByUserId === me) continue;
		const old = known.get(meeting.meetingId);
		if (meeting.state === 'cancelled') {
			if (old?.state === 'on' && concerns(old, me)) news.push({ kind: 'cancelled', meeting });
		} else if (!answerOf(meeting, me)) {
			const moved = !!old && old.moves !== meeting.moves;
			// Also who could not come to the old time: the new one may suit them.
			if (moved && (answerOf(old, me) || old.askedUserIds.includes(me))) news.push({ kind: 'moved', meeting });
			else if (meeting.askedUserIds.includes(me)) news.push({ kind: 'asked', meeting });
		}
	}
	return news;
}

/** What begins within ten minutes or has begun, and that I come or may come to. */
export function beginning(meetings: readonly Meeting[], me: number, now: number): MeetingNews[] {
	return meetings
		.filter((meeting) => isNow(meeting, now) && ['yes', 'maybe'].includes(answerOf(meeting, me)?.coming ?? ''))
		.map((meeting) => ({ kind: 'begins', meeting }));
}

/** Of one room: the next that is on, or else one that was cancelled and that somebody may still count on. */
export function nextOf(meetings: readonly Meeting[], me: number | null, now: number): Meeting | null {
	const ahead = meetings.filter((meeting) => !isOver(meeting, now)).sort((a, b) => a.startsAtMillis - b.startsAtMillis);
	return ahead.find((meeting) => meeting.state === 'on') ?? ahead.find((meeting) => me !== null && concerns(meeting, me)) ?? null;
}

/**
 * What stands between the messages. One that is over goes with the conversation it was made in:
 * in a room that forgets its messages it would otherwise stay behind alone.
 */
export function inStream(meetings: readonly Meeting[], firstMessageAt: number | undefined, now: number): Meeting[] {
	return meetings
		.filter((meeting) => endOf(meeting) + DAY > now || (firstMessageAt !== undefined && meeting.createdAtMicros / 1000 >= firstMessageAt))
		.sort((a, b) => a.createdAtMicros - b.createdAtMicros);
}

const localDay = (at: number) => { const day = new Date(at); return Date.UTC(day.getFullYear(), day.getMonth(), day.getDate()) / DAY; };
export const daysUntil = (at: number, now: number) => localDay(at) - localDay(now);

export interface When { day: string; time: string; short: string; away: string }
/** In the reader's own clock. "Sunday, 3 January", "20:00 to 21:00", "Sun 20:00" and "in 2 days". */
export function whenOf(meeting: Pick<Meeting, 'startsAtMillis' | 'lengthMinutes'>, now: number, locale: string | undefined): When {
	const start = meeting.startsAtMillis;
	const end = start + meeting.lengthMinutes * MINUTE;
	const days = daysUntil(start, now);
	const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
	const write = (at: number, how: Intl.DateTimeFormatOptions) => new Intl.DateTimeFormat(locale, how).format(at);
	const clock: Intl.DateTimeFormatOptions = { hour: 'numeric', minute: '2-digit' };
	const year: Intl.DateTimeFormatOptions = new Date(start).getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' };
	const minutes = Math.ceil((start - now) / MINUTE);
	const away = minutes > 0 && minutes < 60 ? relative.format(minutes, 'minute')
		: minutes > 0 && minutes < 12 * 60 ? relative.format(Math.round(minutes / 60), 'hour')
		: relative.format(days, 'day');
	const near = days >= 0 && days < 7;
	return {
		day: write(start, { weekday: 'long', day: 'numeric', month: 'long', ...year }),
		time: `${write(start, clock)} – ${write(end, clock)}`,
		short: days === 0 ? write(start, clock) : write(start, near ? { weekday: 'short', ...clock } : { weekday: 'short', day: 'numeric', month: 'short', ...clock }),
		away
	};
}

/** The steps that rooms have, from a day on: counted from its end, anything shorter is gone before people are back. */
export const KEEP_FOR = ['24h', '3d', '7d', '14d', '30d', '90d', 'forever'];
const UNITS: Record<string, number> = { s: 1000, m: MINUTE, h: 60 * MINUTE, d: DAY };
export const keepMillisOf = (label: string): number | null => (label === 'forever' ? null : parseInt(label, 10) * (UNITS[label.slice(-1)] ?? DAY));
export function keepLabelOf(millis: number | null): string {
	if (millis == null) return 'forever';
	if (millis > DAY && millis % DAY === 0) return `${millis / DAY}d`;
	const unit = ['h', 'm', 's'].find((one) => millis % UNITS[one] === 0) ?? 's';
	return `${Math.round(millis / UNITS[unit])}${unit}`;
}
/** As the room does it; the server does the same when nobody says. Null: how the room does it is not known. */
export function keepLike(room: string | null): string | null {
	return !room || room === 'live' ? null : keepLabelOf(keepMillisOf(room));
}

/** What the two fields of the form say, as one moment here. Null while one is empty or wrong. */
export function momentOf(date: string, time: string): number | null {
	const [year, month, day] = date.split('-').map(Number);
	const [hour, minute] = time.split(':').map(Number);
	if (!year || !month || !day || !Number.isInteger(hour) || !Number.isInteger(minute)) return null;
	const at = new Date(year, month - 1, day, hour, minute);
	return at.getFullYear() === year && at.getMonth() === month - 1 && at.getDate() === day ? at.getTime() : null;
}
const two = (n: number) => String(n).padStart(2, '0');
export function fieldsOf(at: number): { date: string; time: string } {
	const day = new Date(at);
	return { date: `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}`, time: `${two(day.getHours())}:${two(day.getMinutes())}` };
}
/** The next full hour that leaves an hour to hear of it. */
export function firstGuess(now: number): number {
	const at = new Date(now + 60 * MINUTE);
	if (at.getMinutes() || at.getSeconds() || at.getMilliseconds()) at.setHours(at.getHours() + 1, 0, 0, 0);
	return at.getTime();
}
