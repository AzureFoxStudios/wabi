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

const FENCE = /^((?:[ \t]|>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))*)(`{3,}|~{3,})/;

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

/** Every poll fence in a text, in order. Invalid polls stay in the list so a preview can still name them. */
export function pollSpots(text: string): PollSpot[] {
	if (!hasPoll(text)) return [];
	const found: PollSpot[] = [];
	const lines = text.split('\n');
	let at = 0;
	let open: (PollSpot & { mark: string; poll: boolean; lines: string[] }) | null = null;
	const close = () => {
		if (open?.poll) found.push({ from: open.from, to: open.to, source: open.lines.join('\n'), lead: open.lead });
		open = null;
	};
	for (const whole of lines) {
		const line = whole.replace(/\r$/, '');
		const inner = open ? within(line, open.lead) : null;
		if (open && inner === null) close();
		if (open) {
			const end = inner!.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
			open.to = at + line.length;
			if (end && end[1].startsWith(open.mark)) close();
			else open.lines.push(inner!);
		} else {
			const start = line.match(FENCE);
			const says = start ? line.slice(start[0].length) : '';
			if (start && !says.includes('`')) open = { from: at + start[1].length, to: at + line.length, source: '', lead: start[1], mark: start[2], poll: /^[ \t]*poll(?:\s|$)/i.test(says), lines: [] };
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

const ENDS = /^ends:\s*(\S+)\s*$/i;
const ONE = /^(one answer|one)$/i;
const SEVERAL = /^(several answers|several|many)$/i;
const ANSWER = /^[-*]\s+(.+)$/;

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
			if (!Number.isFinite(Date.parse(end[1]))) return null;
			ends = new Date(end[1]).toISOString();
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

/** The first proper poll in a message that is not inside a quote. */
export function pollIn(text: string): Poll | null {
	for (const spot of pollSpots(text)) {
		if (spot.lead.includes('>')) continue;
		const poll = readPoll(spot.source);
		if (poll) return poll;
	}
	return null;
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

const TICK_MAX = 2_147_483_647;

/** How long until the end, or until midnight, whichever comes first. */
export function nextPollTick(ends: string | null, now = Date.now()): number {
	const midnight = new Date(now);
	midnight.setHours(24, 0, 0, 0);
	const untilMidnight = midnight.getTime() - now;
	const untilEnd = ends ? Date.parse(ends) - now : untilMidnight;
	return Math.min(TICK_MAX, Math.max(50, Math.min(untilMidnight, untilEnd > 0 ? untilEnd : untilMidnight)));
}

/** For previews of one line: the question in place of the block. */
export const pollsAsWords = (text: string, say: (question: string) => string = (question) => `Poll: ${question}`): string =>
	instead(text, pollSpots(text), ({ source, lead }) => {
		const poll = readPoll(source);
		const words = poll ? say(poll.question) : source;
		return lead.includes('>') ? words : words;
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
