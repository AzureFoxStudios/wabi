// ---------------------------------------------------------------------------
// Where a poll stands in a text, and how it reads where none can be drawn.
// No imports: message lists and previews use this before anything else of the
// polls is loaded, and most people never load the rest.
// ---------------------------------------------------------------------------

export const MOST_ANSWERS = 10;
export const LEAST_ANSWERS = 2;
export const QUESTION_MAX = 200;
export const ANSWER_MAX = 80;

export type PollEnds = 'never' | 'hour' | 'tomorrow' | 'days3' | 'week';

export interface Poll {
	question: string;
	answers: string[];
	/** True: one answer. False: several. */
	one: boolean;
	/** ISO time, or null when it never ends. */
	ends: string | null;
}

export interface PollSpot {
	from: number;
	to: number;
	source: string;
	lead: string;
}

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export const hasPoll = (text: string): boolean => /(?:`{3}|~{3})[ \t]*poll(?:\s|$)/i.test(text);

/** For a Markdown renderer: a proper poll, marked so that show.ts finds it. False for any other block. */
export const pollBlock = (lang: string | undefined, code: string): string | false =>
	/^poll(?:\s|$)/i.test(lang ?? '') && readPoll(code) ? `<pre class="language-poll"><code>${escape(code)}</code></pre>` : false;

/** The start of a line in a quote that may open a fence. No more than that, so that a line of ten thousand ~ is looked at once. */
const QUOTED = /^((?:[ \t]|>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))*)(`{3,}|~{3,})/;
const FENCE = /^(`{3,}|~{3,})/;
const SAYS_POLL = /^[ \t]*poll(?:\s|$)/i;
/** The mark of a list, and the blanks behind it. */
const ITEM = /^([-*+]|\d{1,9}[.)])([ \t]+|$)/;

/** A line without the marks of the quote it stands in. Null when it stands outside. */
function within(line: string, lead: string): string | null {
	let at = 0;
	for (const mark of lead) {
		const blank = line[at] === ' ' || line[at] === '\t';
		if (mark === '>') {
			while (line[at] === ' ' || line[at] === '\t') at++;
			if (line[at++] !== '>') return null;
		} else if (blank) at++;
		else if (mark !== ' ' && mark !== '\t' && line.trim()) return null;
	}
	return line.slice(at);
}

/** The blanks a line begins with, up to column `most`: how many signs, and how many columns. A tab goes to the next fourth one. */
function indent(line: string, most = Infinity): { signs: number; columns: number } {
	let signs = 0, columns = 0;
	for (; line[signs] === ' ' || line[signs] === '\t'; signs++) {
		const next = line[signs] === '\t' ? columns + 4 - (columns % 4) : columns + 1;
		if (next > most) break;
		columns = next;
	}
	return { signs, columns };
}

/** Where a line can begin something: behind the marks of its list, no more than three blanks in. Null for one that only goes on, and for code. */
function beginning(line: string, lists: number[]): number | null {
	let { signs, columns } = indent(line);
	while (lists.length && columns < lists[lists.length - 1]) lists.pop();
	if (columns - (lists[lists.length - 1] ?? 0) > 3) return null;
	for (let item; (item = line.slice(signs).match(ITEM)); ) {
		const [, mark, gap] = item;
		const blanks = indent(gap).columns;
		// More than four blanks behind the mark: code begins there.
		lists.push(columns + mark.length + (blanks && blanks < 5 ? blanks : 1));
		if (!blanks || blanks > 4) return null;
		signs += mark.length + gap.length;
		columns += mark.length + blanks;
	}
	return signs;
}

interface OpenFence extends PollSpot {
	mark: string;
	poll: boolean;
	lines: string[];
	/** The column its list begins at, and how far in the fence itself stands. A line of it may stand less far in. */
	list: number;
	own: number;
}

/** What a line says inside an open fence. Null when it stands outside of it. */
function inside(line: string, { lead, list, own }: OpenFence): string | null {
	if (lead.includes('>')) return within(line, lead);
	if (!line.trim()) return '';
	if (list && indent(line).columns < list) return null;
	return line.slice(indent(line, list + own).signs);
}

/**
 * Every poll fence in a text, in order, where Markdown draws one too. Invalid polls stay in the list.
 * The server reads the same way for an AI (ai_polls.rs); read-examples.json holds both to it.
 */
export function pollSpots(text: string): PollSpot[] {
	if (!hasPoll(text)) return [];
	const found: PollSpot[] = [];
	const lists: number[] = [];
	let at = 0;
	let open: OpenFence | null = null;
	const close = () => {
		if (open?.poll) found.push({ from: open.from, to: open.to, source: open.lines.join('\n'), lead: open.lead });
		open = null;
	};
	const begin = (line: string, lead: number, list = 0): OpenFence | null => {
		const mark = line.slice(lead).match(FENCE)?.[0];
		const says = line.slice(lead + (mark?.length ?? 0));
		if (!mark || (mark[0] === '`' && says.includes('`'))) return null;
		return { from: at + lead, to: at + line.length, source: '', lead: line.slice(0, lead), mark, poll: SAYS_POLL.test(says), lines: [], list, own: Math.max(0, indent(line).columns - list) };
	};
	for (const whole of text.split('\n')) {
		const line = whole.replace(/\r$/, '');
		const said = open ? inside(line, open) : null;
		if (open && said === null) close();
		if (open) {
			const end = said!.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
			open.to = at + line.length;
			if (end && end[1].startsWith(open.mark)) close();
			else open.lines.push(said!);
		} else if (/^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*>/.test(line)) {
			const quoted = line.match(QUOTED);
			if (quoted) open = begin(line, quoted[1].length);
		} else if (line.trim()) {
			const lead = beginning(line, lists);
			if (lead !== null) open = begin(line, lead, lists[lists.length - 1]);
		}
		at += whole.length + 1;
	}
	close();
	return found;
}

const instead = (text: string, spots: readonly PollSpot[], words: (spot: PollSpot) => string): string => {
	let out = '';
	let at = 0;
	for (const spot of spots) {
		out += text.slice(at, spot.from) + words(spot);
		at = spot.to;
	}
	return out + text.slice(at);
};

/** A poll as it is written into a message. */
export function asBlock(poll: Poll): string {
	const lines = [poll.question.trim(), ...poll.answers.map((answer) => `- ${answer.trim()}`), poll.one ? 'one answer' : 'several answers'];
	if (poll.ends) lines.push(`ends: ${poll.ends}`);
	const source = lines.join('\n');
	const fence = '`'.repeat(Math.max(2, ...[...source.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
	return `${fence}poll\n${source}\n${fence}`;
}

const ENDS = /^ends:(.*)$/i;
/** A full time with its zone. Without one it would be another moment for everybody. */
const MOMENT = /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d)(?::(\d\d)(?:\.(\d{1,9}))?)?(?:Z|([+-])(\d\d):(\d\d))$/;
const ONE = /^(one answer|one)$/i;
const SEVERAL = /^(several answers|several|many)$/i;
const ANSWER = /^[-*]\s+(.+)$/;

function momentOf(text: string): string | null {
	const found = text.match(MOMENT);
	if (!found) return null;
	const [year, month, day, hour, minute, second, zoneHour, zoneMinute] = [1, 2, 3, 4, 5, 6, 9, 10].map((part) => Number(found[part] ?? 0));
	if (year < 1000 || hour > 23 || minute > 59 || second > 59 || zoneHour > 23 || zoneMinute > 59) return null;
	const at = new Date(Date.UTC(year, month - 1, day, hour, minute, second, Number((found[7] ?? '').slice(0, 3).padEnd(3, '0'))));
	// The 30th of February would be some day in March.
	if (at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) return null;
	return new Date(at.getTime() - (found[8] === '-' ? -1 : 1) * (zoneHour * 60 + zoneMinute) * 60_000).toISOString();
}

/** A proper poll, or null when the block is ordinary text. */
export function readPoll(source: string): Poll | null {
	const lines = source.replace(/\r/g, '').split('\n').map((line) => line.trim()).filter(Boolean);
	if (!lines.length) return null;
	let question = '';
	const answers: string[] = [];
	let one: boolean | null = null;
	let ends: string | null = null;
	for (const line of lines) {
		const answer = line.match(ANSWER);
		if (answer) {
			const text = answer[1].trim();
			if (!text || text.length > ANSWER_MAX) return null;
			answers.push(text);
			continue;
		}
		if (ONE.test(line)) {
			if (one === false) return null;
			one = true;
			continue;
		}
		if (SEVERAL.test(line)) {
			if (one === true) return null;
			one = false;
			continue;
		}
		const end = line.match(ENDS);
		if (end) {
			ends = momentOf(end[1].trim());
			if (!ends) return null;
			continue;
		}
		if (!question && !answers.length) {
			if (line.length > QUESTION_MAX) return null;
			question = line;
			continue;
		}
		return null;
	}
	if (!question || answers.length < LEAST_ANSWERS || answers.length > MOST_ANSWERS) return null;
	return { question, answers, one: one !== false, ends };
}

/** The poll of a message, the one people vote in: the first proper one that is not inside a quote. */
export function pollIn(text: string): Poll | null {
	const spot = firstPollSpot(text);
	return spot && readPoll(spot.source);
}

/** True when this message is a poll people can vote in. */
export const isPollMessage = (text: string | null | undefined): boolean => Boolean(text && pollIn(text));

/** The first proper poll that is not inside a quote, with where it stands. */
export function firstPollSpot(text: string): PollSpot | null {
	for (const spot of pollSpots(text)) {
		if (spot.lead.includes('>')) continue;
		if (readPoll(spot.source)) return spot;
	}
	return null;
}

/** The message is only a poll, with no other words around it. */
export const pollAlone = (text: string): boolean => Boolean(pollIn(text) && !outsidePolls(text).trim());

/** The words of a message without its poll, for where the card is drawn on its own. */
export const withoutPoll = (text: string): string => {
	const spot = firstPollSpot(text);
	return spot ? instead(text, [spot], () => '') : text;
};

/** Puts a poll in place of the first proper one, and keeps the words around it. */
export function replacePoll(text: string, poll: Poll): string {
	const spot = firstPollSpot(text);
	if (!spot) return asBlock(poll);
	const block = asBlock(poll);
	const lead = spot.lead.replace(/[^>\s]/g, ' ');
	return text.slice(0, spot.from) + block.replace(/\n/g, `\n${lead}`) + text.slice(spot.to);
}

/** `/poll` or `/poll Where do we eat?` */
export function readPollCommand(typed: string): { question: string } | null {
	const match = typed.trim().match(/^\/poll(?:\s+([\s\S]*))?$/i);
	return match ? { question: (match[1] ?? '').trim().slice(0, QUESTION_MAX) } : null;
}

export const storedMessageId = (id: string | null | undefined): boolean => Boolean(id && !String(id).startsWith('optimistic:'));

/** For previews of one line: the question in place of the block. */
export const pollsAsWords = (text: string, say: (question: string) => string = (question) => `Poll: ${question}`): string =>
	instead(text, pollSpots(text), ({ source }) => {
		const poll = readPoll(source);
		return poll ? say(poll.question) : source;
	});

/** The words around the polls. */
export const outsidePolls = (text: string): string => instead(text, pollSpots(text), () => '');

/** Ends at this moment, for the person who made it. */
export function endedNow(poll: Poll, at = new Date()): Poll {
	return { ...poll, ends: at.toISOString() };
}

export function endsAt(choice: PollEnds, now = new Date()): string | null {
	if (choice === 'never') return null;
	const at = new Date(now);
	if (choice === 'hour') at.setHours(at.getHours() + 1);
	else if (choice === 'tomorrow') at.setDate(at.getDate() + 1);
	else if (choice === 'days3') at.setDate(at.getDate() + 3);
	else at.setDate(at.getDate() + 7);
	return at.toISOString();
}

export const hasEnded = (poll: Poll, now = Date.now()): boolean => Boolean(poll.ends && Date.parse(poll.ends) <= now);

/** Same answers, in the same order: votes still belong to them. */
export const sameAnswers = (a: Poll, b: Poll): boolean => a.answers.length === b.answers.length && a.answers.every((answer, i) => answer === b.answers[i]);

const KEYCAPS = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
export const VOTE_IDS = ['0031-FE0F-20E3', '0032-FE0F-20E3', '0033-FE0F-20E3', '0034-FE0F-20E3', '0035-FE0F-20E3', '0036-FE0F-20E3', '0037-FE0F-20E3', '0038-FE0F-20E3', '0039-FE0F-20E3', '1F51F'] as const;

export function voteIndex(emojiId: string): number | null {
	const id = emojiId.trim();
	const named = VOTE_IDS.indexOf(id.toUpperCase() as (typeof VOTE_IDS)[number]);
	if (named >= 0) return named;
	const loose = id.toUpperCase().match(/^003([1-9])(?:-FE0F)?-20E3$/);
	if (loose) return Number(loose[1]) - 1;
	const glyph = KEYCAPS.indexOf(id);
	return glyph >= 0 ? glyph : null;
}

export const isPollVote = (emojiId: string): boolean => voteIndex(emojiId) !== null;

/** How many signs of a message are answers of its poll. They are drawn on the card, every other reaction under it. */
export const answersIn = (text: string | null | undefined): number => (text && pollIn(text)?.answers.length) || 0;

/** Did anybody vote? Any of the ten signs counts: with more answers it would become a vote. */
export const votedOn = (reactions: Record<string, string[]> | null | undefined): boolean =>
	Object.entries(reactions ?? {}).some(([id, people]) => people.length > 0 && isPollVote(id));

/**
 * Why new words cannot take the place of a message, as the end of `delivery.poll_…`; null when they can. A vote is only
 * a number, so once there is one it would count for whatever stands at that number now.
 */
export function editBreaksPoll(there: { text?: string | null; reactions?: Record<string, string[]> | null } | undefined, next: string): 'locked' | 'votes_there' | 'gone' | null {
	const now = pollIn(next);
	if (!there) return now ? 'gone' : null;
	if (!votedOn(there.reactions)) return null;
	const before = pollIn(there.text ?? '');
	if (!before) return now ? 'votes_there' : null;
	return now && now.one === before.one && sameAnswers(now, before) ? null : 'locked';
}
