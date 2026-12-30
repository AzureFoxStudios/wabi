import { NUMBER, UNIT_WORDS, VALUE, percent, readCarries, readSource, readSpan, tidy, unclear, wordList, type Carries, type HowOften } from './amount';
import { SECONDS, canGiveTo, roundsIn, roundsInDay, secondsInRound } from './engine';
import {
	FLOW_LIMITS, FLOW_VIEWS, PART_KINDS, emptyDoc,
	type Dial, type FlowDoc, type FlowViewName, type Link, type LoopStep, type Measure, type Num, type Part, type PartKind, type Rule, type Span, type TimeUnit
} from './types';

// ---------------------------------------------------------------------------
// A flow map as text, small enough to type into a message:
//
//   Tap -> Bucket: 2 water
//   store Bucket: limit 10
//   Bucket -> Garden
//
// A line that makes no sense is named and left out; the rest still plays.
// The words are English in every language, like code, so a map copied from one
// person to another always works. docs/architecture/FLOW_MAPS.md lists them.
// ---------------------------------------------------------------------------

export interface FlowMistake {
	line: number;
	/** Text key: `flow.mistake.<why>`. */
	why: 'line' | 'word' | 'name' | 'part' | 'dial' | 'link' | 'twice' | 'many' | 'long' | 'empty' | 'time' | 'short' | 'uneven' | 'late' | 'far' | 'full' | 'nobody' | 'clock' | 'whole' | 'player' | 'share' | 'odds' | 'after' | 'fed' | 'place' | 'same';
	what: string;
}
export interface FlowReading {
	doc: FlowDoc;
	mistakes: FlowMistake[];
}

const KIND_WORDS = wordList<PartKind>({
	...(Object.fromEntries(PART_KINDS.map((kind) => [kind, kind])) as Record<PartKind, PartKind>),
	// What people who know other tools type anyway.
	pool: 'store', converter: 'step', trader: 'step', gate: 'chance', drain: 'exit', end: 'goal'
});

// ---------------------------------------------------------------------------
// Small pieces
// ---------------------------------------------------------------------------

/** Cuts at `mark` wherever it is not inside quotes, braces or brackets. */
function cut(text: string, mark: string, most = Infinity): string[] {
	const parts: string[] = [];
	let quoted = false;
	let deep = 0;
	let from = 0;
	for (let i = 0; i < text.length; i++) {
		const c = text[i];
		if (c === '"') quoted = !quoted;
		else if (quoted) continue;
		else if (c === '{' || c === '(') deep++;
		else if (c === '}' || c === ')') deep = Math.max(0, deep - 1);
		else if (deep === 0 && text.startsWith(mark, i) && parts.length < most - 1) {
			parts.push(text.slice(from, i));
			i += mark.length - 1;
			from = i + 1;
		}
	}
	parts.push(text.slice(from));
	return parts.map((part) => part.trim());
}

const bare = (text: string) => text.trim().replace(/^"(.*)"$/s, '$1').replace(/\s+/g, ' ').trim();
/** A name as every line sees it, so that a long one is the same part wherever it stands. */
const called = (text: string) => bare(text).slice(0, 80).trim();
function unique(names: string[]): string[] {
	const seen = new Set<string>();
	return names.filter((name) => !seen.has(name.toLowerCase()) && seen.add(name.toLowerCase()));
}
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** "12:30", "8 pm": only a map with a clock knows when that is. */
const ON_THE_CLOCK = /\d:\d|\d\s*[ap]\.?\s?m\b/i;
const A_NUMBER = String.raw`\d|\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|half|noon|midnight|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b`;
/**
 * A name behind a time that is the rest of the time: "8:00 and at 18", "9:00-12:00, 14:00-18:00", "8:30 p.m.", "8:00 every 2 h".
 * "8:00 To school" is a name. When in doubt it is no name: a visit that gets lost has to be named.
 */
const MORE_TIME = new RegExp(
	[
		String.raw`^[^\p{L}\p{N}\p{Extended_Pictographic}\p{RI}("\u00a1\u00bf#]`,
		String.raw`^\d+(?:\s*[-\u2013]\s*\d+)?$`,
		String.raw`^(?:am|pm)\b|^[ap]\.\s?m\b|^(?:in the|at) (?:morning|afternoon|evening|night)\b`,
		String.raw`^\(?(?:and|or|to|until|till|then)\b.*(?:${A_NUMBER})`,
		String.raw`^(?:every|each)\b.*(?:${A_NUMBER}|\b(?:day|night|morning|afternoon|evening|week|weekday|weekend|month|year|hour|quarter|minute|round)s?\b)`,
		String.raw`^(?:every|each)\s+(?:other|mon|tues?|wed|thu(?:rs)?|fri|sat|sun)\b`
	].join('|'),
	'iu'
);
const goesOn = (text: string) => !text.startsWith('"') && (ON_THE_CLOCK.test(text) || MORE_TIME.test(text));
/** "A --> B" and "A ->> B" are other arrows, not a part called "A -". */
const ARROW_REST = /^[-=<>.]|[-=<>]$|\s[-=.~]+$/;
/** "Purse -> Hat 20 coins", "source Rain 2 every 3 rounds": a long name, or a line without its colon? */
const NO_COLON = /\s(?:every|per|takes|limit|starts?|while|when|between|chance)\s|\s\(?[\p{Sc}]?\d[\d.,]*\)?[%\p{Sc}]?\s+\p{L}|\s\(?\p{Sc}?\d[^)]*\)$/iu;

function num(text: string): Num {
	return text.startsWith('{') ? called(text.slice(1, -1)) : Number(text);
}

/** "7:30", "19:00", "7 pm": seconds into the day. */
function clockTime(text: string): number | null {
	const found = text.trim().match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/i);
	if (!found || (!found[2] && !found[3])) return null;
	let hour = Number(found[1]);
	if (found[3]) hour = (hour % 12) + (/pm/i.test(found[3]) ? 12 : 0);
	const minutes = Number(found[2] ?? 0);
	return hour > 24 || minutes > 59 ? null : (hour * 3600 + minutes * 60) % 86400;
}

/** With a word in it, it may be what something is called: then quotes help. */
const notNamed = (text: string) => (/\p{L}{2}/u.test(text) && !/[{}"]/.test(text) ? 'name' : 'word');

const wrap = (n: number, around: number) => ((n % around) + around) % around;

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

interface Line {
	n: number;
	text: string;
}

export function readFlowText(source: string): FlowReading {
	const doc = emptyDoc();
	const mistakes: FlowMistake[] = [];
	const wrong = (line: number, why: FlowMistake['why'], what = '') => {
		if (mistakes.length < 20) mistakes.push({ line, why, what: what.length > 60 ? `${what.slice(0, 57)}...` : what });
	};
	if (source.length > FLOW_LIMITS.text) {
		wrong(1, 'long', String(FLOW_LIMITS.text));
		return { doc, mistakes };
	}

	const lines: Line[] = source
		.replace(/\r\n?/g, '\n')
		.split('\n')
		// One space is as good as ten thousand, and much faster to look through.
		.map((text, i) => ({ n: i + 1, text: text.replace(/[\u201c\u201d]/g, '"').replace(/"[^"]*"|\u2192/g, (found) => (found === '\u2192' ? '->' : found)).replace(/\s+/g, ' ').trim() }))
		.filter((line) => line.text && !line.text.startsWith('//') && !line.text.startsWith('#'));

	const headOf = (text: string): [string, string] => {
		const [head, ...rest] = cut(text, ':', 2);
		return [head, rest[0] ?? ''];
	};

	// First what everything else is measured in.
	const later: Line[] = [];
	let length: string | null = null;
	let cycle: string | null = null;
	let opens = 0;
	const timed: { line: number; head: string; rest: string }[] = [];
	for (const line of lines) {
		const [head, rest] = headOf(line.text);
		const word = head.toLowerCase();
		if (['title', 'about', 'round', 'length', 'cycle', 'day starts', 'seed', 'start as', 'show'].includes(word) && line.text.includes(':')) timed.push({ line: line.n, head: word, rest });
		else later.push(line);
	}
	for (const [i, { line, head, rest }] of timed.entries()) {
		const twoWays = /^(?:round|length|cycle)$/.test(head) && unclear(rest);
		if (twoWays) wrong(line, 'word', twoWays);
		if (timed.findIndex((one) => one.head === head) < i) wrong(line, 'twice', head);
		else if (head === 'title') doc.title = bare(rest).slice(0, 120);
		else if (head === 'about') doc.about = bare(rest).slice(0, 600);
		else if (head === 'seed') {
			if (/^\d{1,9}$/.test(rest)) doc.seed = Number(rest) || 1;
			else wrong(line, 'word', rest);
		}
		else if (head === 'length') length = rest;
		else if (head === 'cycle') cycle = rest;
		else if (head === 'round') {
			const long = readSpan(tidy(rest));
			if (long && long.unit !== 'round' && long.from > 0 && long.from === long.to) doc.round = Math.min(SECONDS.year, Math.max(1, long.from * SECONDS[long.unit as keyof typeof SECONDS]));
			else wrong(line, 'time', rest);
		} else if (head === 'day starts') {
			const at = clockTime(rest);
			if (at === null) wrong(line, 'time', rest);
			else opens = at;
		} else if (head === 'show') {
			const views = cut(rest, ',').map((name) => name.toLowerCase());
			const known = views.filter((name): name is FlowViewName => FLOW_VIEWS.includes(name as FlowViewName));
			for (const name of views) if (!known.includes(name as FlowViewName)) wrong(line, 'word', name);
			if (known.length) doc.show = [...new Set(known)];
		}
	}
	const clocked = doc.round > 0;
	const start = timed.find((one) => one.head === 'day starts');
	if (opens && !clocked) wrong(start!.line, 'clock', start!.rest);
	const cycleWord = (word: string) => same(word, doc.cycle.name) || same(word, `${doc.cycle.name}s`);
	/** "every fight" on a map of fights, and a month as long as the map says. A day is always a day. */
	const unitOf = (word: string): TimeUnit | undefined => {
		const unit = UNIT_WORDS[word.toLowerCase()];
		return unit !== 'round' && unit !== 'day' && cycleWord(word) ? 'cycle' : unit;
	};
	const roundsOf = (n: number, unit: TimeUnit) => roundsIn(doc, n, unit);
	/** Every time that was given, to find out whether a map without a clock needs one. */
	const times: { line: number; unit: TimeUnit; what: string }[] = [];
	/** Nothing on a map is quicker than one round. */
	const timeOf = (line: number, long: Span | null | undefined, what: string): Span | null => {
		if (!long) return null;
		times.push({ line, unit: long.unit, what });
		if (long.from > 0 && roundsOf(long.from, long.unit) < 1) wrong(line, 'short', what);
		return long;
	};
	/** Everything takes whole rounds. That is named when it makes more than a tenth of a difference. */
	const even = (line: number, meant: number, is: number, what: string) => {
		if (meant >= 1 && Math.abs(is / meant - 1) > 0.1) wrong(line, 'uneven', what);
	};
	/** A stretch between two times goes from the first one up in whole rounds. */
	const evenSpan = (line: number, { from, to, unit }: Span, what: string) => {
		const [least, most] = [roundsOf(from, unit), roundsOf(to, unit)];
		if (most > least && least >= 1) even(line, most, least + Math.floor(most - least + 1e-9), what);
	};
	const isRound = ({ from, to, unit }: Span) => from === to && roundsOf(from, unit) === 1;
	// A map that counts in weeks has no days to show.
	if (clocked && doc.round <= SECONDS.day) {
		doc.cycle = { name: 'day', rounds: Math.max(1, Math.round(SECONDS.day / doc.round)) };
		doc.opens = Math.round(opens / doc.round);
		doc.length = 7;
	}
	if (cycle !== null) {
		const [name, long] = cut(tidy(cycle), ',');
		const size = long ? readSpan(long) : null;
		const rounds = size && size.from === size.to ? Math.max(1, Math.round(roundsOf(size.from, size.unit))) : 0;
		// "every 1 100" is no word for anybody.
		const odd = /^\d|["{},]/.test(bare(name)) || (rounds > 1 && UNIT_WORDS[bare(name).toLowerCase()] === 'round');
		if (odd) wrong(timed.find((one) => one.head === 'cycle')!.line, 'word', bare(name));
		// With a clock a day is as long as it is.
		if (rounds && doc.round && UNIT_WORDS[bare(name).toLowerCase()] === 'day' && rounds !== doc.cycle.rounds) wrong(timed.find((one) => one.head === 'cycle')!.line, 'time', cycle);
		else if (rounds && rounds <= FLOW_LIMITS.rounds) doc.cycle = { name: odd ? 'cycle' : bare(name).slice(0, 40).trim() || 'round', rounds };
		else if (!(clocked && same(name, 'day'))) wrong(timed.find((one) => one.head === 'cycle')!.line, 'time', cycle);
	}
	if (length !== null) {
		// A fight or a month here is one of the map, and so is a day.
		const long = readSpan(tidy(length), (word) => (cycleWord(word) ? 'cycle' : UNIT_WORDS[word.toLowerCase()]));
		const { line } = timed.find((one) => one.head === 'length')!;
		if (long && long.from > 0 && long.from === long.to) {
			doc.length = long.unit === 'cycle' ? long.from : roundsOf(long.from, long.unit) / doc.cycle.rounds;
			times.push({ line, unit: long.unit, what: length });
			if (doc.length * doc.cycle.rounds > FLOW_LIMITS.rounds) wrong(line, 'many');
		} else wrong(line, 'time', length);
	}
	const most = FLOW_LIMITS.rounds / doc.cycle.rounds;
	doc.length = Math.min(most, Math.max(1 / doc.cycle.rounds, doc.length));

	const day = roundsInDay(doc);
	/** A time on the clock, as rounds since the day started. */
	const inDay = (text: string): number | null => {
		if (clocked) {
			const at = clockTime(text);
			return at === null ? null : wrap(Math.round(at / doc.round) - doc.opens, day);
		}
		const plain = text.trim().match(/^(?:round\s+)?(\d+)$/i);
		return plain && (day < 2 || Number(plain[1]) <= day) ? wrap(Number(plain[1]), day) : null;
	};
	/** The same number twice is the whole day. */
	const hoursOf = (text: string): [number, number] | null => {
		const [a, b, more] = text.split(/\s*(?:-|–|\bto\b|\band\b)\s*/);
		if (more !== undefined) return null;
		const from = a === undefined ? null : inDay(a);
		const to = b === undefined ? null : inDay(b);
		if (from === null || to === null) return null;
		// Twenty minutes on a map that goes by the hour are still open for one round.
		return [from, from === to && clocked && clockTime(a) !== clockTime(b) ? wrap(to + 1, day) : to];
	};

	// Then the lines, one by one. Parts may be used before they are described.
	const parts = new Map<string, Part & { known?: boolean }>();
	/** Null when the map is full. */
	const partOf = (name: string): (Part & { known?: boolean }) | null => {
		const key = name.toLowerCase();
		let part = parts.get(key);
		if (!part) {
			if (parts.size >= FLOW_LIMITS.parts) return null;
			part = { id: name, kind: 'store', name };
			parts.set(key, part);
		}
		return part;
	};
	/** Lines on the map: every link, and what a rule points at. */
	let drawn = 0;
	let full = false;
	const tooMany = (line: number) => {
		if (!full) wrong(line, 'many');
		full = true;
	};
	/** Room for one more of these? */
	const room = (line: number, list: readonly unknown[], most: number = FLOW_LIMITS.lines): boolean => {
		if (list.length < most) return true;
		tooMany(line);
		return false;
	};
	const dialUses: { line: number; name: string; whole: boolean; part?: Part }[] = [];
	const dialLines = new Map<Dial, number>();
	/** Sliders that say how often: "5 a day". */
	const paced = new Set<Dial>();
	const useOf = (line: number, value: Num, whole = false, part?: Part): Num => {
		if (typeof value === 'string') dialUses.push({ line, name: value, whole, part });
		return value;
	};
	/** Half a coin never goes anywhere. */
	const wholeOf = (line: number, value: Num, part?: Part): Num => {
		if (typeof value === 'string' || Number.isInteger(value)) return useOf(line, value, true, part);
		wrong(line, 'whole', String(value));
		return Math.max(1, Math.round(value));
	};
	/** "0,5" would be two numbers. */
	const askAbout = (line: number, text: string) => {
		const what = unclear(text);
		if (what) wrong(line, 'word', what);
	};
	const rules: { line: number; part: Part; text: string }[] = [];
	const nameChecks: { line: number; names: string[] }[] = [];
	const doingChecks: string[][] = [];
	/** What a part waits for somebody to do. */
	const waits: { line: number; names: string[] }[] = [];
	/** Where a part, a step of the loop or a link was described. */
	const linesOf = new Map<object, number>();
	/** Shares at the end of a chain, until it is known which part of it is the chance. */
	const chains: Link[][] = [];
	/** Links with a number of their own, and those that say "all". */
	const counted = new Set<Link>();
	const everything = new Set<Link>();
	const numbers: { line: number; name: string; rest: string; text: string }[] = [];
	const rows: { line: number; name: string; rest: string; text: string }[] = [];
	const players: { line: number; measure: Measure }[] = [];
	/** Names that may be a line without its colon. */
	const unsaid: { line: number; name: string }[] = [];
	let loopOpen = false;

	/** What every part can have. True when it was one of those. */
	const common = (part: Pick<Part, 'note' | 'planned' | 'at'>, prop: string): boolean => {
		if (/^".*"$/.test(prop)) part.note = bare(prop).slice(0, 160);
		else if (/^(planned|not built(?: yet)?)$/i.test(prop)) part.planned = true;
		else {
			const at = prop.match(new RegExp(String.raw`^at\s+(${NUMBER})\s+(${NUMBER})$`, 'i'));
			if (!at) return false;
			part.at = [Math.min(12, Math.max(1, Number(at[1]))), Math.min(24, Math.max(1, Number(at[2])))];
		}
		return true;
	};

	const readPart = (line: number, kind: PartKind, name: string, rest: string) => {
		if (!name) return wrong(line, 'line', rest);
		const part = partOf(name);
		if (!part) return tooMany(line);
		if (part.known) return wrong(line, 'twice', name);
		part.known = true;
		part.kind = kind;
		linesOf.set(part, line);
		if (kind === 'rule') {
			rules.push({ line, part, text: rest });
			return;
		}
		askAbout(line, rest);
		const often: (HowOften & { prop: string })[] = [];
		/** The first one counts. */
		const isNew = (key: 'during' | 'odds' | 'hours' | 'start' | 'limit' | 'kinds' | 'takes', prop: string): boolean => {
			if (part[key] !== undefined) wrong(line, 'word', prop);
			return part[key] === undefined;
		};
		for (const prop of cut(tidy(rest), ',').filter(Boolean)) {
			if (common(part, prop)) continue;
			let found: RegExpMatchArray | null;
			if ((kind === 'source' || kind === 'store') && (found = prop.match(/^(?:only\s+)?while\s+(.+)$/i))) {
				if (!isNew('during', prop)) continue;
				part.during = unique(found[1].split(/\s+or\s+/i).map(called)).slice(0, FLOW_LIMITS.lines);
				doingChecks.push(part.during);
				waits.push({ line, names: [...part.during] });
				continue;
			}
			if (kind === 'source') {
				if ((found = prop.match(/^chance\s+(.+)$/i))) {
					const odds = percent(found[1]);
					if (odds === null) wrong(line, 'word', prop);
					else if (isNew('odds', prop)) part.odds = useOf(line, odds);
				} else if ((found = prop.match(/^(?:only\s+)?(?:between|from)\s+(.+)$/i))) {
					const hours = hoursOf(found[1]);
					// From midnight to midnight is always.
					if (!hours) wrong(line, !clocked && ON_THE_CLOCK.test(found[1]) ? 'clock' : 'time', found[1]);
					else if (day < 2) wrong(line, clocked ? 'short' : 'clock', found[1]);
					else if (hours[0] !== hours[1] && isNew('hours', prop)) part.hours = hours;
				} else often.push({ ...readSource(prop, unitOf), prop });
				continue;
			} else if (kind === 'store') {
				if ((found = prop.match(/^(starts?|limit|holds|max|at most)(?:\s+with|\s+at)?\s+(.+)$/i))) {
					const { amount, share, every, wrong: unread } = readCarries(found[2], unitOf);
					if (amount === undefined || share !== undefined || every || unread) wrong(line, 'word', prop);
					const key = /^start/i.test(found[1]) ? 'start' : 'limit';
					if (amount !== undefined && isNew(key, prop)) part[key] = wholeOf(line, amount);
					if (amount === 0 && key === 'limit') wrong(line, 'word', prop);
					// It begins full.
					if (typeof part.start === 'number' && typeof part.limit === 'number' && part.limit > 0 && part.start > part.limit) wrong(line, 'full', `start ${part.start}`);
					continue;
				}
				if ((found = prop.match(/^(?:kinds\s+(\d+)|(\d+)\s+kinds)$/i))) {
					if (isNew('kinds', prop)) part.kinds = Math.min(1000, Number(found[1] ?? found[2]));
					continue;
				}
			} else if (kind === 'step' && (found = prop.match(/^takes\s+(.+)$/i))) {
				const takes = timeOf(line, readSpan(found[1], unitOf), found[1]);
				if (!takes) wrong(line, 'time', found[1]);
				else if (isNew('takes', prop)) {
					part.takes = takes;
					const least = roundsOf(takes.from, takes.unit);
					even(line, least, Math.ceil(least - 1e-9), found[1]);
					evenSpan(line, takes, found[1]);
				}
				continue;
			}
			wrong(line, 'word', prop);
		}
		// "900 euros, once a month" is one thing said in two pieces.
		let times: number | undefined;
		for (const said of often) {
			if (said.wrong || (said.gives !== undefined && part.gives !== undefined) || (said.every && part.every)) wrong(line, said.wrong === 'word' ? notNamed(said.prop) : (said.wrong ?? 'word'), said.prop);
			if (said.gives !== undefined) part.gives ??= wholeOf(line, said.gives, part);
			if (said.every && !part.every) {
				part.every = timeOf(line, said.every, said.when!)!;
				evenSpan(line, said.every, said.when!);
				const first = roundsOf(said.every.from, said.every.unit);
				// A run as long as that would be too much work, so only longer rounds help.
				if (first > Math.max(1, Math.round(doc.length * doc.cycle.rounds))) wrong(line, first > FLOW_LIMITS.rounds ? 'far' : 'late', said.when!);
			}
			times ??= said.times;
		}
		if (!times || !part.every) return;
		if (typeof part.gives !== 'string' && Number.isInteger(times)) part.gives = (part.gives ?? 1) * times;
		else {
			// A slider cannot be doubled, but it can come twice as often. And half a time a day is every second day.
			const often = (n: number) => Math.round((n / times) * 1e6) / 1e6;
			part.every = timeOf(line, { from: often(part.every.from), to: often(part.every.to), unit: part.every.unit }, rest);
		}
	};

	/** "A -> B ..> C": what stands between the arrows, and which of them are dotted. Null when there are too many. */
	const arrows = (text: string): { ends: string[]; dotted: boolean[] } | null => {
		const ends: string[] = [];
		const dotted: boolean[] = [];
		let left = text;
		for (;;) {
			const solid = cut(left, '->', 2);
			const dots = cut(left, '..>', 2);
			const first = solid.length < 2 ? dots : dots.length < 2 || solid[0].length < dots[0].length ? solid : dots;
			ends.push(first[0]);
			if (first.length < 2) return { ends, dotted };
			if (ends.length > FLOW_LIMITS.links) return null;
			dotted.push(first === dots);
			left = first[1];
		}
	};

	const readLink = (line: number, text: string) => {
		const [head, rest] = headOf(text);
		const found = arrows(head);
		if (!found) return tooMany(line);
		const { dotted } = found;
		const names = found.ends.map(called);
		if (names.some((name) => !name) || found.ends.some((end) => ARROW_REST.test(end))) return wrong(line, 'link', text);
		const last = found.ends[found.ends.length - 1];
		if (!rest && !last.startsWith('"') && NO_COLON.test(last)) unsaid.push({ line, name: names[names.length - 1] });
		const props: Partial<Link> = {};
		// A dotted line only says something, so all of it is words.
		const says = dotted.length > 0 && dotted.every(Boolean);
		if (says && rest) props.label = bare(/^"[^"]*"$/.test(rest) ? rest : rest.replaceAll('"', '')).slice(0, 120);
		if (!says) askAbout(line, rest);
		let all = false;
		for (const prop of says ? [] : cut(tidy(rest), ',').filter(Boolean)) {
			let found: RegExpMatchArray | null;
			if (/^"[^"]*"$/.test(prop)) props.label = bare(prop).slice(0, 120);
			else if ((found = prop.match(/^(?:first(?:\s+one)?\s|(?:then\s+)?\+)\s*(.+)$/i)) && !/^an?\s/i.test(found[1]) && readCarries(found[1], unitOf).amount !== undefined) {
				const { amount, share, wrong: unread } = readCarries(found[1], unitOf, isRound);
				const key = /^first/i.test(prop) ? 'first' : 'more';
				if (amount !== undefined) props[key] ??= wholeOf(line, amount);
				if (amount === undefined || share !== undefined || unread) wrong(line, 'word', prop);
			} else {
				const said = readCarries(prop, unitOf, isRound);
				// The second price, or the second name.
				if (said.wrong || (said.share !== undefined && props.share !== undefined) || (said.amount !== undefined && props.amount !== undefined) || (said.share === undefined && said.amount === undefined && !all && props.thing)) wrong(line, said.wrong && !said.every ? notNamed(prop) : 'word', prop);
				if (said.share !== undefined) props.share ??= useOf(line, said.share);
				if (said.every) times.push({ line, unit: said.every.unit, what: prop });
				if (said.amount !== undefined && props.amount === undefined) props.amount = wholeOf(line, said.amount);
				else if (said.amount !== undefined) continue;
				if (said.thing) props.thing = said.thing;
				all ||= !!said.all;
			}
		}
		// "+3 coins" alone is three coins, and with "first 20" alone nobody knows what the second one costs.
		if ((props.first !== undefined || props.more !== undefined) && props.amount === undefined) {
			wrong(line, 'word', rest);
			props.amount = props.first ?? props.more;
			delete props.first;
			delete props.more;
		}
		const chain: Link[] = [];
		for (let i = 0; i + 1 < names.length; i++) {
			const from = partOf(names[i]);
			const to = partOf(names[i + 1]);
			if (!from || !to || drawn >= FLOW_LIMITS.links) return tooMany(line);
			if (from === to) {
				wrong(line, 'link', names[i]);
				continue;
			}
			const base = `${from.id} -> ${to.id}`;
			let id = base;
			for (let n = 2; doc.links.some((link) => link.id === id); n++) id = `${base} ${n}`;
			drawn++;
			const link: Link = { id, from: from.id, to: to.id, amount: 1, ...props, ...(dotted[i] ? { remark: true } : {}) };
			doc.links.push(link);
			linesOf.set(link, line);
			if (props.amount !== undefined) counted.add(link);
			else if (all) everything.add(link);
			if (link.share !== undefined && !link.remark) chain.push(link);
		}
		if (chain.length > 1) chains.push(chain);
	};

	const readLoop = (line: number, text: string) => {
		const loop = doc.loop!;
		const [head, rest] = headOf(text);
		const stepOf = (raw: string): LoopStep | null => {
			const found = raw.match(/^("[^"]*"|[^"(]+?)\s*(?:\(([^)]*)\))?\s*("[^"]*")?$/);
			if (!found || !bare(found[1])) return null;
			const name = bare(found[1]).slice(0, 60);
			let step = loop.steps.find((one) => same(one.name, name));
			if (!step) {
				if (!room(line, loop.steps, FLOW_LIMITS.steps)) return null;
				step = { name, ...(name.endsWith('?') ? { choice: true } : {}) };
				loop.steps.push(step);
			}
			for (const prop of cut(found[2] ?? '', ',').filter(Boolean)) if (!common(step, prop)) step.when = bare(prop);
			if (step.at && !linesOf.has(step)) linesOf.set(step, line);
			if (found[3]) step.note = bare(found[3]).slice(0, 160);
			return step;
		};
		const found = arrows(head);
		const steps = found?.ends.map(stepOf);
		if (!found || !steps || steps.some((step) => !step)) return full ? undefined : wrong(line, 'line', text);
		found.dotted.forEach((dots, i) => {
			const [from, to] = [steps[i]!, steps[i + 1]!];
			if (from !== to && room(line, loop.links, FLOW_LIMITS.steps * 2)) loop.links.push({ from: from.name, to: to.name, ...(rest ? { label: bare(rest).slice(0, 120) } : {}), ...(dots ? { remark: true } : {}) });
		});
	};

	for (const { n: line, text } of later) {
		if (loopOpen && /^[-*]\s/.test(text)) {
			readLoop(line, text.slice(1).trim());
			continue;
		}
		loopOpen = false;
		const [head, rest] = headOf(text);
		if (cut(head, '->').length > 1 || cut(head, '..>').length > 1) {
			readLink(line, text);
			continue;
		}
		const [, word = '', tail = ''] = head.match(/^(\S+)\s*(.*)$/) ?? [];
		const name = called(tail);
		const key = word.toLowerCase();
		if (KIND_WORDS[key]) {
			readPart(line, KIND_WORDS[key], name, rest);
			if (!rest && !tail.startsWith('"') && (NO_COLON.test(tail) || /\s\d+$/.test(tail))) unsaid.push({ line, name });
		}
		else if (key === 'dial') {
			const dial = readDial(name, tidy(rest), (what) => wrong(line, 'word', what));
			if (!dial) wrong(line, 'line', text);
			else if (doc.dials.some((one) => same(one.name, name))) wrong(line, 'twice', name);
			else if (room(line, doc.dials)) {
				doc.dials.push(dial);
				if (dial.unit && readSource(`1 ${dial.unit}`, unitOf).every) paced.add(dial);
				dialLines.set(dial, line);
			}
		} else if (key === 'doing') {
			if (!name) wrong(line, 'line', text);
			else if (doc.doings.some((one) => same(one.key, name))) wrong(line, 'twice', name);
			else if (room(line, doc.doings)) doc.doings.push({ key: name, says: bare(rest).slice(0, 120) });
		} else if (key === 'player') {
			const visits: FlowDoc['players'][number]['visits'] = [];
			for (const visit of cut(rest, ';').filter(Boolean)) {
				if (!room(line, visits)) break;
				const [when, does = ''] = cut(visit, '=', 2);
				const found = when.match(clocked ? /^(\d{1,2}(?!\d)(?::\d{2})?(?:\s*(?:am|pm)\b)?)\s*(.*)$/i : /^(\d+)\s*(.*)$/);
				const at = found ? inDay(found[1]) : null;
				const doings = cut(does, ',').filter(Boolean).map((one) => one.match(new RegExp(String.raw`^("[^"]*"|[^\d"]+?)\s+(${NUMBER})\s*([a-z]*)$`, 'i')));
				if (!clocked && ON_THE_CLOCK.test(when)) {
					wrong(line, 'clock', visit);
					continue;
				}
				// "look 1 h 30 min", "cook for 30 min", "look 5 apples", "8:00 and 18:00 = look 30".
				if (at === null || !doings.length || doings.some((one) => !one || /\s(?:for|about|around|to|until|up to|~)$/i.test(one[1]) || (one[3] && !unitOf(one[3]))) || goesOn(found![2])) {
					wrong(line, 'time', visit);
					continue;
				}
				if (day < 2) {
					wrong(line, clocked ? 'short' : 'clock', visit);
					continue;
				}
				doingChecks.push(doings.map((one) => called(one![1])));
				visits.push({
					at,
					name: bare(found![2]).slice(0, 40),
					does: doings.slice(0, FLOW_LIMITS.lines).map((one) => {
						const rounds = roundsOf(Number(one![2]), unitOf(one![3]) ?? (clocked ? 'min' : 'round'));
						if (rounds > 0 && rounds < 1) wrong(line, 'short', one![0]);
						even(line, rounds, Math.round(rounds), one![0]);
						return { doing: called(one![1]), rounds: rounds > 0 ? Math.max(1, Math.round(rounds)) : 0 };
					})
				});
			}
			if (!name) wrong(line, 'line', text);
			else if (doc.players.some((one) => same(one.name, name))) wrong(line, 'twice', name);
			else if (room(line, doc.players, 12)) doc.players.push({ name, visits: visits.sort((a, b) => a.at - b.at) });
		} else if (key === 'number') {
			if (room(line, numbers, 6)) numbers.push({ line, name, rest, text });
		} else if (key === 'chart') {
			const chart: NonNullable<FlowDoc['chart']> = { ...(name ? { name } : {}), parts: [], marks: [] };
			let marking = false;
			for (const raw of cut(rest, ',').filter(Boolean)) {
				const marks = raw.match(/^marks\s+(.+)$/i);
				marking ||= !!marks;
				(marking ? chart.marks : chart.parts).push(called(marks?.[1] ?? raw));
			}
			chart.parts = unique(chart.parts);
			if (chart.parts.length > 4) wrong(line, 'many');
			chart.parts = chart.parts.slice(0, 4);
			chart.marks = unique(chart.marks).slice(0, FLOW_LIMITS.lines);
			nameChecks.push({ line, names: chart.parts }, { line, names: chart.marks });
			if (chart.parts.length) doc.chart = chart;
			else wrong(line, 'line', text);
		} else if (key === 'row') {
			if (room(line, rows)) rows.push({ line, name, rest, text });
		} else if (key === 'loop') {
			doc.loop = { name, steps: [], links: [] };
			loopOpen = true;
		} else if (!rest && parts.has(called(text).toLowerCase())) continue;
		else {
			// "Coins: store, starts 5" is the same thing the other way round.
			const [turned = '', ...props] = cut(rest, ',');
			const kind = KIND_WORDS[turned.toLowerCase()];
			if (kind && kind !== 'rule' && bare(head)) readPart(line, kind, called(head), props.join(', '));
			else wrong(line, 'line', text);
		}
	}

	// What is only known once every line was read.
	for (const { line, name, rest, text } of rows) {
		const of = parts.get(called(rest).toLowerCase());
		if (of) {
			doc.rows.push({ name, bars: [], of: of.id });
			continue;
		}
		const every = tidy(rest).match(/^every\s+(.+)$/i);
		const long = every && timeOf(line, readSpan(every[1], unitOf, true), every[1]);
		const bars = cut(rest, ';').filter(Boolean).slice(0, 2 * FLOW_LIMITS.lines).map((bar) => {
			const found = bar.match(/^(\S+(?:\s*(?:am|pm))?\s*(?:-|–)\s*\S+(?:\s*(?:am|pm)\b)?)\s*(.*)$/i);
			const hours = found && !goesOn(found[2]) && hoursOf(found[1]);
			return hours ? { from: hours[0], to: hours[1], name: bare(found[2]).slice(0, 40) } : null;
		});
		if (bars.length && bars.every(Boolean) && day < 2) wrong(line, clocked ? 'short' : 'clock', rest);
		else if (long && long.from === long.to) {
			const rounds = roundsOf(long.from, long.unit);
			even(line, rounds, Math.round(rounds), every![1]);
			doc.rows.push({ name, bars: [], every: Math.max(1, Math.round(rounds)) });
		} else if (!clocked && ON_THE_CLOCK.test(rest)) wrong(line, 'clock', rest);
		else if (bars.length && bars.every(Boolean)) doc.rows.push({ name, bars: bars as { from: number; to: number; name: string }[] });
		else wrong(line, rest && !/\d/.test(rest) ? 'part' : 'time', rest || text);
	}
	const list = [...parts.values()];
	// "Save 10 000" and "100 push-ups" are names. The numbers beside them are read, the ones in them are not.
	const numbered = list.map((part) => part.name).filter((one) => (/\d{3}/.test(one) || tidy(one) !== one) && !/^[\d.,\s]+$/.test(one)).sort((a, b) => b.length - a.length);
	const besideNames = (text: string): string => {
		if (!numbered.length) return tidy(text);
		const any = new RegExp(String.raw`"[^"]*"|(?<![\p{L}\d])(?:${numbered.map((one) => one.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\p{L}\d])`, 'giu');
		return tidy(text.replace(any, (found) => (found[0] === '"' ? found : `"${found}"`)));
	};
	for (const { line, name, rest, text } of numbers) {
		askAbout(line, rest);
		const measure = readMeasure(line, name, besideNames(rest));
		if (measure) doc.numbers.push(measure);
		else wrong(line, 'line', text);
	}
	for (const { line, part, text } of rules) {
		askAbout(line, text);
		const rule = readRule(besideNames(text), (value) => useOf(line, value), part, (what) => wrong(line, 'word', what));
		if (typeof rule === 'string') {
			wrong(line, rule ? 'word' : 'line', rule || text);
			parts.delete(part.name.toLowerCase());
			continue;
		}
		if (drawn + rule.on.length + 1 > FLOW_LIMITS.links) {
			tooMany(line);
			rule.on = rule.on.slice(0, Math.max(0, FLOW_LIMITS.links - drawn - 1));
		}
		drawn += rule.on.length + 1;
		part.rule = rule;
		nameChecks.push({ line, names: [rule.of] }, { line, names: rule.on });
	}
	// "Rain -> Lands? -> Field: 80%" is about what lands, not about how much it rains.
	for (const chain of chains) {
		const lucky = chain.filter(({ from }) => {
			const part = parts.get(from.toLowerCase())!;
			return part.known ? part.kind === 'chance' : from.endsWith('?');
		});
		for (const link of chain) if (lucky.length ? !lucky.includes(link) : link !== chain[chain.length - 1]) delete link.share;
	}
	const into = new Set(doc.links.filter((link) => !link.remark).map((link) => link.to));
	const outOf = new Map<string, Link[]>();
	for (const link of doc.links) if (!link.remark) (outOf.get(link.from) ?? outOf.set(link.from, []).get(link.from)!).push(link);
	for (const part of list) {
		if (part.known) continue;
		const outs = outOf.get(part.id) ?? [];
		if (outs.some((link) => link.share !== undefined)) part.kind = 'chance';
		else if (part.name.endsWith('?') && outs.length) part.kind = 'choice';
		else if (!into.has(part.id) && outs.length) part.kind = 'source';
		else part.kind = outs.length ? 'store' : 'goal';
	}
	for (const link of doc.links) {
		if (link.remark) continue;
		const line = linesOf.get(link)!;
		const from = parts.get(link.from.toLowerCase());
		const to = parts.get(link.to.toLowerCase());
		// A rule that made no sense is gone, and so is what hung on it.
		if (!from || !to) continue;
		if (!canGiveTo(from, to)) {
			// Drawn as what it is: a line that carries nothing.
			wrong(line, 'link', `${from.name} -> ${to.name}`);
			link.remark = true;
		} else if (link.share !== undefined && from.kind !== 'chance') {
			wrong(line, 'after', odds(link.share));
			delete link.share;
		}
		// Only what somebody pays gets dearer.
		if ((link.first !== undefined || link.more !== undefined) && from.kind !== 'choice' && to.kind !== 'step') {
			wrong(line, 'word', link.first !== undefined ? `first ${value(link.first)}` : `then +${value(link.more!)}`);
			delete link.first;
			delete link.more;
		}
		// Nothing can't be carried, and what costs nothing is never bought.
		if (link.amount === 0 && from.kind !== 'chance' && !link.remark) wrong(line, 'word', '0');
		if (from.kind === 'source' && to.kind !== 'step' && !link.remark && !counted.has(link)) link.all = true;
		// Only what comes in by itself can go along whole. A store would be empty at once.
		else if (everything.has(link)) wrong(line, 'word', 'all');
	}
	for (const part of list) {
		if (part.kind !== 'chance' && part.kind !== 'choice') continue;
		const outs = (outOf.get(part.id) ?? []).filter((link) => !link.remark);
		if (outs.length && !doc.links.some((link) => link.to === part.id && !link.remark)) wrong(linesOf.get(part) ?? linesOf.get(outs[0])!, 'fed', part.name);
		if (part.kind === 'chance' && outs.length > 1 && outs.every((link) => link.share === undefined) && outs.some((link) => counted.has(link))) wrong(linesOf.get(outs[0])!, 'odds', part.name);
	}
	doc.parts = [...parts.values()].map(({ known: _known, ...part }) => part);
	const find = (name: string) => parts.get(name.toLowerCase())?.id;
	const meant = new Set(nameChecks.flatMap(({ names }) => names.map((name) => name.toLowerCase())));
	for (const { line, names } of nameChecks)
		names.forEach((name, i) => {
			const id = find(name);
			if (id) names[i] = id;
			else wrong(line, 'part', name);
		});
	for (const part of doc.parts) if (part.rule) part.rule.of = find(part.rule.of) ?? part.rule.of;
	for (const measure of doc.numbers) measure.part = find(measure.part) ?? measure.part;
	for (const names of doingChecks)
		names.forEach((name, i) => {
			const known = doc.doings.find((one) => same(one.key, name));
			if (known) names[i] = known.key;
			else if (doc.doings.length < 2 * FLOW_LIMITS.lines) doc.doings.push({ key: name, says: '' });
		});
	// "while look and cook", "while not cook": nobody ever does that.
	const done = new Set(doc.players.flatMap((player) => player.visits.flatMap((visit) => visit.does.map((one) => one.doing.toLowerCase()))));
	for (const { line, names } of waits) for (const name of names) if (!done.has(name.toLowerCase())) wrong(line, 'nobody', name);
	// A real name stands on another line as well.
	for (const { line, name } of unsaid) {
		const part = parts.get(name.toLowerCase());
		if (meant.has(name.toLowerCase())) continue;
		// "store Barrel 12" beside a Barrel. "Level 2" alone is a name.
		if (!NO_COLON.test(name) && !parts.has(name.replace(/\s\d+$/, '').toLowerCase())) continue;
		if (part && !doc.links.some((link) => (link.from === part.id || link.to === part.id) && linesOf.get(link) !== line) && (!part.known || linesOf.get(part) === line)) wrong(line, 'name', name);
	}
	for (const player of doc.players) for (const visit of player.visits) for (const one of visit.does) one.doing = doc.doings.find((doing) => same(doing.key, one.doing))?.key ?? one.doing;
	for (const { line, name, whole, part } of dialUses) {
		const dial = doc.dials.find((one) => same(one.name, name));
		if (!dial) wrong(line, 'dial', name);
		// {Tips} of 45% would be 45 coins.
		else if (whole && (dial.unit?.startsWith('%') || (paced.has(dial) && !part?.every))) wrong(line, 'word', `{${name}}`);
		else if (whole && ![dial.value, dial.min, dial.max, dial.step].every(Number.isInteger)) {
			wrong(dialLines.get(dial)!, 'whole', dial.name);
			Object.assign(dial, { value: Math.round(dial.value), min: Math.floor(dial.min), max: Math.ceil(dial.max), step: Math.max(1, Math.round(dial.step)) });
		}
	}
	for (const { line, measure } of players) {
		const player = doc.players.find((one) => same(one.name, measure.as!));
		if (player) measure.as = player.name;
		else {
			wrong(line, 'player', measure.as);
			delete measure.as;
		}
	}
	const starts = timed.find((one) => one.head === 'start as');
	if (starts) {
		const player = doc.players.find((one) => same(one.name, bare(starts.rest)));
		if (player) doc.starts = player.name;
		else wrong(starts.line, 'player', starts.rest);
	}
	// Without a clock every time is a round, and that is only wrong when two different ones are used.
	const odd = times.filter(({ unit }) => unit !== 'round' && unit !== 'cycle').find(({ unit }, _i, all) => unit !== all[0].unit);
	if (odd && !secondsInRound(doc) && !timed.some((one) => one.head === 'round')) wrong(odd.line, 'clock', odd.what);
	const placed = list.filter((part) => part.at && parts.has(part.name.toLowerCase()));
	if (placed.length && placed.length < doc.parts.length) wrong(linesOf.get(placed[placed.length - 1]) ?? 1, 'place', doc.parts.find((part) => !part.at)!.name);
	for (const spots of [placed, doc.loop?.steps.filter((step) => step.at) ?? []]) {
		const taken = new Set<string>();
		for (const spot of spots) {
			const at = spot.at!.join(' ');
			if (taken.has(at)) wrong(linesOf.get(spot) ?? 1, 'same', spot.name);
			taken.add(at);
		}
	}
	for (const part of doc.parts) {
		if (part.kind !== 'chance') continue;
		const shares = (outOf.get(part.id) ?? []).filter((link) => typeof link.share === 'number');
		if (shares.reduce((sum, link) => sum + (link.share as number), 0) > 100.01) wrong(linesOf.get(shares[shares.length - 1])!, 'share', part.name);
	}
	if (!doc.links.length && !doc.loop && !doc.rows.length && !doc.players.length) wrong(1, 'empty');
	return { doc, mistakes: mistakes.sort((a, b) => a.line - b.line) };

	function readMeasure(line: number, name: string, rest: string): Measure | null {
		const [what, ...extra] = cut(rest, ',');
		const measure: Partial<Measure> = { name };
		for (const prop of extra) {
			const as = prop.match(/^as\s+(.+)$/i);
			if (as) measure.as = bare(as[1]);
			else wrong(line, 'word', prop);
		}
		let found: RegExpMatchArray | null;
		if ((found = what.match(new RegExp(String.raw`^(\S+)\s+(?:to|until)\s+(${VALUE})\s+(.+)$`, 'i'))) && (UNIT_WORDS[found[1].toLowerCase()] || /^time$/i.test(found[1]) || cycleWord(found[1]))) {
			const unit = cycleWord(found[1]) ? 'cycle' : UNIT_WORDS[found[1].toLowerCase()];
			Object.assign(measure, { kind: 'time', count: useOf(line, num(found[2])), part: called(found[3]), ...(unit ? { unit } : {}) });
		}
		else if ((found = what.match(new RegExp(String.raw`^chance\s+(?:of|to get)\s+(?:(${VALUE})\s+)?(.+)$`, 'i')))) Object.assign(measure, { kind: 'chance', count: found[1] ? useOf(line, num(found[1])) : 1, part: called(found[2]) });
		else if ((found = what.match(/^(.+?)\s+(?:at the end|in the end)$/i))) Object.assign(measure, { kind: 'end', part: called(found[1]) });
		else if ((found = what.match(/^(.+)\s+(?:per|a|an|each)\s+(.+)$/i))) {
			const unit = cycleWord(found[2]) ? 'cycle' : UNIT_WORDS[found[2].toLowerCase()];
			if (!unit) return null;
			Object.assign(measure, { kind: 'per', part: called(found[1]), unit });
		} else return null;
		nameChecks.push({ line, names: [measure.part!] });
		if (measure.as) players.push({ line, measure: measure as Measure });
		if (measure.unit && measure.unit !== 'cycle') times.push({ line, unit: measure.unit, what });
		return measure as Measure;
	}

	function readRule(text: string, use: (value: Num) => Num, part: Part, ask: (what: string) => void): Rule | string {
		// Notes, places and "planned" come last and are not names of parts.
		const props = cut(text, ',').filter(Boolean);
		while (props.length) {
			const last = props[props.length - 1];
			// A part whose name has to stand in quotes, not a note.
			if (/^".*"$/.test(last) && parts.has(called(last).toLowerCase())) break;
			if (!common(part, last)) break;
			props.pop();
		}
		const found = (props[0] ?? '').match(/^when\s+("[^"]*"|.+?)\s+(?:(has\s+|is\s+|gets\s+)?(over|above|more than|under|below|less than|at least)\s+|(has|reaches|gets)\s+)(.+)$/i);
		if (!found || props.length < 2) return '';
		const than = readSource(found[5], unitOf, true);
		if (than.gives === undefined || than.wrong || than.times !== undefined) return found[5];
		// "gets 18 a day" starts over with every day. No other stretch of time is counted.
		const per = than.every;
		if (per && (per.from !== 1 || per.to !== 1 || (per.unit !== 'cycle' && per.unit !== UNIT_WORDS[doc.cycle.name.toLowerCase()]))) return found[5];
		// A day of one round is over before anything could gather, so there "gets 12" is how many are in it.
		const today = !!per || (doc.cycle.rounds > 1 && /^gets$/i.test((found[4] ?? found[2] ?? '').trim()));
		const word = (found[3] ?? '').toLowerCase();
		const when: Rule['when'] = /over|above|more/.test(word) ? 'over' : /under|below|less/.test(word) ? 'under' : 'has';
		// "gets 100": in a day, or altogether?
		if (today && !per) ask(`gets ${found[5]}`);
		// Nothing is always there. Empty is "under 1".
		if (than.gives === 0 && when !== 'over') return found[5];
		const act = props.slice(1).join(', ').match(/^(?:then\s+)?(slow|stop|open)\s+(.+)$/i);
		if (!act) return props[1];
		let names = act[2];
		let speed: Num = act[1].toLowerCase() === 'stop' ? 0 : 100;
		if (act[1].toLowerCase() === 'slow') {
			const to = names.match(/^(.*)\s+to\s+(\S.*)$/i);
			const share = to && percent(to[2]);
			if (share === null) return act[2];
			names = to[1];
			speed = use(share);
		}
		return { of: called(found[1]), when, ...(today ? { today } : {}), than: use(than.gives), then: act[1].toLowerCase() as Rule['then'], speed, on: unique(cut(names, ',').map(called).filter(Boolean)) };
	}
}

function readDial(name: string, rest: string, wrong: (what: string) => void): Dial | null {
	const [first, ...others] = cut(rest, ',');
	const guess = unclear(rest);
	if (guess) wrong(guess);
	const value = first?.match(new RegExp(String.raw`^(${NUMBER})\s*(.*)$`));
	if (!name || !value) return null;
	// "20-200 coins", "70 coins (20-200)", "1 in 6" and "5 thousand" are no unit.
	const unit = value[2].replace(/[\u00b0\u00b2\u00b3]/g, 'o');
	if (unit && !/^"[^"]*"$/.test(unit) && (/^(?:hundred|thousand|million|billion|dozen|k|m|b|bn|and|or|to|in|out|of)\b|\p{N}|\{/iu.test(unit) || !/^[%/\p{L}\p{Sc}\p{Extended_Pictographic}]/u.test(unit))) wrong(first);
	let range: RegExpMatchArray | null = null;
	let steps = 0;
	for (const other of others.filter(Boolean)) {
		const step = other.match(new RegExp(String.raw`(?:^|\s)(?:in )?steps?(?: of)? (${NUMBER})$`, 'i'));
		const left = step ? other.slice(0, step.index).trim() : other;
		const found = left.match(new RegExp(String.raw`^(?:between |from )?(${NUMBER}) ?%? ?(?:-|–|to|and) ?(${NUMBER})(?: ?%| \D+)?$`, 'i'));
		if (step) steps = Number(step[1]);
		if (found) range ??= found;
		else if (left) wrong(other);
	}
	const now = Number(value[1]);
	const min = Math.min(now, range ? Number(range[1]) : 0);
	const max = Math.max(now, range ? Number(range[2]) : Math.max(1, now * 3));
	const step = steps || (Number.isInteger(now) && Number.isInteger(min) ? 1 : 0.1);
	return { name, value: now, min, max, step, ...(value[2] ? { unit: bare(value[2]).slice(0, 24) } : {}) };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

const quote = (text: string) => `"${text.replace(/["\u201c\u201d]/g, "'").replace(/\s+/g, ' ')}"`;
/** In quotes when the reader would take a piece of it for something else. "#" and "//" start a remark. */
const name = (text: string) => (/[,:;"{}()=\u201c\u201d\u2192]|->|\.\.>|^#|^\/\/|^\s|\s$|^[\d\s.]*$/.test(text) || ARROW_REST.test(text) || NO_COLON.test(text) ? quote(text) : text);
const neat = (n: number) => String(Math.round(n * 1e6) / 1e6);
const value = (n: Num) => (typeof n === 'string' ? `{${n}}` : neat(n));

function odds(n: Num): string {
	if (typeof n === 'string') return `{${n}}%`;
	if (Math.abs(n * 10 - Math.round(n * 10)) < 1e-9) return `${neat(n)}%`;
	for (let d = 2; d <= 60; d++) {
		const top = Math.round((n * d) / 100);
		if (Math.abs((top / d) * 100 - n) < 1e-9) return `${top} in ${d}`;
	}
	return `${n.toFixed(12).replace(/\.?0+$/, '')}%`;
}
const UNIT_NAMES: Record<Exclude<TimeUnit, 'cycle'>, string> = { s: 's', min: 'min', h: 'h', day: 'days', week: 'weeks', month: 'months', year: 'years', round: 'rounds' };

export function writeFlowText(doc: FlowDoc): string {
	const out: string[] = [];
	const names = new Map(doc.parts.map((part) => [part.id, part.id]));
	// On a board two parts may have the same name. In text the name is all there is.
	const taken = new Set<string>();
	for (const part of doc.parts) {
		const base = part.name.replace(/["\u201c\u201d]/g, "'").replace(/\s+/g, ' ').trim().slice(0, 80).trim() || part.kind;
		let one = base;
		for (let n = 2; taken.has(one.toLowerCase()); n++) one = `${base.slice(0, 76).trim()} ${n}`;
		taken.add(one.toLowerCase());
		names.set(part.id, one);
	}
	const of = (id: string) => name(names.get(id) ?? id);
	const clocked = doc.round > 0;
	const unitName = (unit: TimeUnit) => (unit === 'cycle' ? doc.cycle.name : UNIT_NAMES[unit]);
	const spanText = (one: Span) => `${neat(one.from)}${one.to > one.from ? `-${neat(one.to)}` : ''} ${unitName(one.unit)}`;
	const clock = (rounds: number): string => {
		if (!clocked) return String(rounds);
		const minutes = Math.round((wrap(rounds + doc.opens, roundsInDay(doc)) * doc.round) / 60);
		return `${Math.floor(minutes / 60) % 24}:${String(minutes % 60).padStart(2, '0')}`;
	};
	const long = (rounds: number): string => {
		if (!clocked) return `${neat(rounds)} rounds`;
		const seconds = rounds * doc.round;
		for (const unit of ['day', 'h', 'min'] as const) if (seconds >= SECONDS[unit] && seconds % SECONDS[unit] === 0) return `${seconds / SECONDS[unit]} ${UNIT_NAMES[unit]}`;
		return `${neat(seconds)} s`;
	};
	const section = (lines: string[]) => {
		if (!lines.length) return;
		if (out.length) out.push('');
		out.push(...lines);
	};

	const unitOf = (word: string): TimeUnit | undefined => (same(word, doc.cycle.name) || same(word, `${doc.cycle.name}s`) ? 'cycle' : UNIT_WORDS[word.toLowerCase()]);
	/** A number and what it is of, in quotes when the reader would hear something else: "20 of 3 kinds" is a chance. */
	const carries = (number: string, thing?: string): string => {
		if (!thing) return number;
		const plain = number ? `${number} ${thing}` : thing;
		const back: Carries = name(thing) === thing && tidy(plain) === plain && !/^(?:first|then|\+)/i.test(plain) ? readCarries(plain, unitOf) : { wrong: true };
		const before = number ? readCarries(number, unitOf) : {};
		return !back.wrong && back.thing === thing && back.amount === before.amount && back.share === before.share && back.all === before.all ? plain : `${number || 'all'} ${quote(thing)}`;
	};

	const head: string[] = [];
	if (doc.title) head.push(`title: ${doc.title}`);
	if (doc.about) head.push(`about: ${doc.about}`);
	if (clocked) head.push(`round: ${long(1)}`);
	if (clocked && doc.opens) head.push(`day starts: ${clock(0)}`);
	const days = clocked && doc.round <= SECONDS.day;
	const plainCycle = days ? doc.cycle.name === 'day' && doc.cycle.rounds === Math.round(SECONDS.day / doc.round) : doc.cycle.name === 'round' && doc.cycle.rounds === 1;
	if (!plainCycle) head.push(`cycle: ${name(doc.cycle.name)}, ${doc.cycle.rounds} rounds`);
	// Part of a day is written in rounds, or it would come back a little longer or shorter.
	head.push(`length: ${Number.isInteger(doc.length) ? `${doc.length} ${plainCycle ? (days ? 'days' : 'rounds') : doc.cycle.name}` : `${Math.round(doc.length * doc.cycle.rounds)} rounds`}`);
	if (doc.seed !== 1) head.push(`seed: ${doc.seed}`);
	if (doc.starts) head.push(`start as: ${doc.starts}`);
	if (doc.show) head.push(`show: ${doc.show.join(', ')}`);
	section(head);

	section(doc.dials.map((dial) => `dial ${name(dial.name)}: ${neat(dial.value)}${dial.unit ? ` ${dial.unit}` : ''}, ${neat(dial.min)}-${neat(dial.max)} step ${neat(dial.step)}`));
	section([
		...doc.doings.map((doing) => `doing ${name(doing.key)}: ${doing.says}`),
		...doc.players.map((player) => `player ${name(player.name)}: ${player.visits.map((visit) => `${clock(visit.at)}${visit.name ? ` ${name(visit.name)}` : ''} = ${visit.does.map((one) => `${name(one.doing)} ${clocked ? `${neat((one.rounds * doc.round) / 60)}` : one.rounds}`).join(', ')}`).join('; ')}`)
	]);

	const extras = (part: Pick<Part, 'note' | 'planned' | 'at'>) => [...(part.planned ? ['planned'] : []), ...(part.at ? [`at ${neat(part.at[0])} ${neat(part.at[1])}`] : []), ...(part.note ? [quote(part.note)] : [])];
	section(
		doc.parts.map((part) => {
			const props: string[] = [];
			if (part.kind === 'source') {
				if (part.every) props.push(`${value(part.gives ?? 1)} every ${spanText(part.every)}`);
				else if (part.gives !== undefined) props.push(value(part.gives));
				if (part.odds !== undefined) props.push(`chance ${odds(part.odds)}`);
				if (part.hours) props.push(`between ${clock(part.hours[0])} and ${clock(part.hours[1])}`);
			} else if (part.kind === 'store') {
				if (part.start !== undefined) props.push(`start ${value(part.start)}`);
				if (part.limit !== undefined) props.push(`limit ${value(part.limit)}`);
				if (part.kinds) props.push(`${part.kinds} kinds`);
			} else if (part.kind === 'step' && part.takes) props.push(`takes ${spanText(part.takes)}`);
			else if (part.kind === 'rule' && part.rule) {
				const { of: watched, when, today, than, then, speed, on } = part.rule;
				const test = `${when !== 'has' ? when : today ? 'gets' : 'has'} ${value(than)}${today ? ` a ${doc.cycle.name}` : ''}`;
				props.push(`when ${of(watched)} ${test}`, `${then} ${on.map(of).join(', ')}${then === 'slow' ? ` to ${odds(speed)}` : ''}`);
			}
			if (part.during?.length) props.push(`while ${part.during.map(name).join(' or ')}`);
			props.push(...extras(part));
			// "Shop 2" beside "Shop", and nothing about it anywhere else.
			const alone = !props.length && /\s\d+$/.test(names.get(part.id)!) && !doc.links.some((link) => link.from === part.id || link.to === part.id);
			return `${part.kind} ${alone ? quote(names.get(part.id)!) : of(part.id)}${props.length ? `: ${props.join(', ')}` : ''}`;
		})
	);
	const kinds = new Map(doc.parts.map((part) => [part.id, part.kind]));
	section(
		doc.links.map((link) => {
			const props: string[] = [];
			if (!link.remark) {
				if (link.share !== undefined) props.push(carries(odds(link.share), link.amount === 1 ? link.thing : undefined));
				// Out of a source, no number means all of it.
				if (link.all) props.push(...(link.thing ? [carries('', link.thing)] : []));
				else if (link.amount !== 1 || link.first !== undefined || link.more !== undefined || (link.share === undefined && (link.thing || (kinds.get(link.from) === 'source' && kinds.get(link.to) !== 'step')))) props.push(carries(value(link.amount), link.thing));
				if (link.first !== undefined) props.push(`first ${value(link.first)}`);
				if (link.more !== undefined) props.push(`then +${value(link.more)}`);
			}
			if (link.label) props.push(quote(link.label));
			return `${of(link.from)} ${link.remark ? '..>' : '->'} ${of(link.to)}${props.length ? `: ${props.join(', ')}` : ''}`;
		})
	);
	section(
		doc.numbers.map((one) => {
			const what =
				one.kind === 'time' ? `${!one.unit ? 'time' : one.unit === 'cycle' ? `${doc.cycle.name}s` : unitName(one.unit)} to ${value(one.count ?? 1)} ${of(one.part)}` : one.kind === 'chance' ? `chance of ${value(one.count ?? 1)} ${of(one.part)}` : one.kind === 'end' ? `${of(one.part)} at the end` : `${of(one.part)} per ${one.unit === 'cycle' || !one.unit ? doc.cycle.name : one.unit}`;
			return `number ${name(one.name)}: ${what}${one.as ? `, as ${one.as}` : ''}`;
		})
	);
	if (doc.chart) section([`chart${doc.chart.name ? ` ${name(doc.chart.name)}` : ''}: ${doc.chart.parts.map(of).join(', ')}${doc.chart.marks.length ? `, marks ${doc.chart.marks.map(of).join(', ')}` : ''}`]);
	section(doc.rows.map((row) => `row ${name(row.name)}: ${row.of ? of(row.of) : row.every ? `every ${long(row.every)}` : row.bars.map((bar) => `${clock(bar.from)}-${clock(bar.to)} ${bar.name}`).join('; ')}`));
	if (doc.loop) {
		const seen = new Set<string>();
		const step = (id: string) => {
			const one = doc.loop!.steps.find((other) => other.name === id);
			if (!one || seen.has(id)) return name(id);
			seen.add(id);
			const props = [...(one.when ? [name(one.when)] : []), ...extras({ planned: one.planned, at: one.at })];
			return `${name(id)}${props.length ? ` (${props.join(', ')})` : ''}${one.note ? ` ${quote(one.note)}` : ''}`;
		};
		section([
			`loop${doc.loop.name ? ` ${name(doc.loop.name)}` : ''}:`,
			...doc.loop.links.map((link) => `- ${step(link.from)} ${link.remark ? '..>' : '->'} ${step(link.to)}${link.label ? `: ${link.label}` : ''}`),
			...doc.loop.steps.filter((one) => !seen.has(one.name)).map((one) => `- ${step(one.name)}`)
		]);
	}
	return `${out.join('\n')}\n`;
}
