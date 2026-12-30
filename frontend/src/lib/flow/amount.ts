import type { Num, Span, TimeUnit } from './types';

// ---------------------------------------------------------------------------
// How people write how many, and how often: "5 coins", "1,500", "a dozen eggs",
// "900 euros once a month", "2 pills twice a day", "1 in 6, 10 gems".
//
// It goes word by word. What it cannot be sure of it says, and keeps the number:
// a wrong number that nobody hears of is the worst thing a map can do.
// ---------------------------------------------------------------------------

/** Nobody's word finds what every object has anyway, such as "constructor". */
export const wordList = <T>(words: Record<string, T>): Record<string, T | undefined> => Object.assign(Object.create(null), words);
const all = <T>(words: string, value: T): Record<string, T> => Object.fromEntries(words.split(' ').map((word) => [word, value]));

export const UNIT_WORDS = wordList<TimeUnit>({
	...all('s sec secs second seconds', 's'), ...all('min mins minute minutes', 'min'), ...all('h hr hrs hour hours', 'h'), ...all('day days', 'day'),
	...all('week weeks', 'week'), ...all('month months', 'month'), ...all('year years', 'year'), ...all('round rounds', 'round')
});
const ADVERBS = wordList<string>({ hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year', annually: 'year', everyday: 'day' });
const SMALL = wordList<number>(Object.fromEntries('one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ').map((word, i) => [word, i + 1])));
const TENS = wordList<number>(Object.fromEntries('twenty thirty forty fifty sixty seventy eighty ninety'.split(' ').map((word, i) => [word, 20 + 10 * i])));
const BIG = wordList<number>({ hundred: 100, thousand: 1000, million: 1_000_000, dozen: 12 });
const ORDINALS = wordList<number>(Object.fromEntries('other second third fourth fifth sixth seventh eighth ninth tenth'.split(' ').map((word, i) => [word, Math.max(2, i + 1)])));
/** "two thirds", "a quarter". */
const FRACTIONS = wordList<number>({ half: 2, halves: 2, ...all('third thirds', 3), ...all('quarter quarters fourth fourths', 4), ...all('fifth fifths', 5), ...all('sixth sixths', 6), ...all('eighth eighths', 8), ...all('tenth tenths', 10) });
/** So many that nobody knows how many. */
const VAGUE = wordList<boolean>(all('few couple several some many most much lot lots bit bunch pair pairs little part share percentage percent times double triple', true));
/** Times that no map knows. */
const SOMETIME = wordList<boolean>(all('night nights nightly evening evenings morning mornings afternoon afternoons weekend weekends weekday weekdays fortnight fortnights fortnightly biweekly bimonthly quarterly shift shifts season seasons payday paydays', true));
/** "500g" is 500 g. */
const MEASURES = 'mg|g|kg|ml|cl|dl|l|mm|cm|m|km|inch|ft|lb|lbs|oz|w|kw|kb|mb|gb|cc';
const MONEY = '$\u20ac\u00a3\u00a5\u0e3f\u20b9';

export const NUMBER = String.raw`\d+(?:\.\d+)?`;
export const VALUE = String.raw`(?:${NUMBER}|\{[^{}]+\})`;

/** Changes what stands outside quotes and braces. */
const outside = (text: string, change: (piece: string) => string) => text.split(/("[^"]*"|\{[^{}]*\})/).map((piece, i) => (i % 2 ? piece : change(piece))).join('');

const THOUSANDS = new RegExp(String.raw`(?<![\p{L}\d.]|\d,)(?:(\d{1,3}(?:,\d{3})+)(?![\d\p{L}]|,\d)|([1-9]\d{0,2}(?: \d{3})+)(?![\d\p{L}]|-\p{L}))`, 'gu');
/** "2 200 g bags" are two bags, but "2 500 g" and "12 000 l water" are one number. */
const PACKS = new RegExp(String.raw`^ (?:${MEASURES}) \p{L}`, 'iu');
/** "1,500" and "1 500" are one number. What stands in quotes is left alone. */
export const asNumbers = (text: string): string =>
	outside(text, (piece) => piece.replace(THOUSANDS, (found, _commas, spaces, at: number) => (spaces && !/ .* | 000$/.test(found) && PACKS.test(piece.slice(at + found.length)) ? found : found.replace(/[, ]/g, ''))));
/** "33,3%", "0,5" and "1.000" mean one number to some and another one, or two, to others. */
export const unclear = (text: string): string | undefined => {
	let found: string | undefined;
	outside(asNumbers(text), (piece) => ((found ??= piece.match(/(?<![\p{L}\d.,])[\d.,]*(?:\d,\d|[1-9]\d{0,2}(?:\.\d{3})*\.000(?!\d))[\d.,]*%?/u)?.[0]), piece));
	return found;
};
/** The same number however it is written: "$5" is 5 $, and "40 percent" is 40%, "500g" is 500 g. */
export const tidy = (text: string): string =>
	outside(asNumbers(text), (piece) =>
		piece
			.replace(new RegExp(String.raw`([${MONEY}]) ?(${NUMBER})`, 'g'), '$2 $1')
			.replace(new RegExp(String.raw`(\d)([${MONEY}])`, 'g'), '$1 $2')
			.replace(new RegExp(String.raw`(?<![\p{L}\d.,-])(${NUMBER})(${MEASURES})(?![\p{L}\d])`, 'giu'), '$1 $2')
			.replace(/(\d|^) ?(?:percent|per cent)(?!\p{L})/giu, '$1%')
	);

interface Word {
	text: string;
	low: string;
	from: number;
	to: number;
}
const wordsOf = (text: string): Word[] => [...text.matchAll(/"[^"]*"|\{[^{}]*\}|[/%"{}]|[^\s"{}/%]+/g)].map((found) => ({ text: found[0], low: found[0].toLowerCase(), from: found.index, to: found.index + found[0].length }));
const slice = (text: string, words: readonly Word[]) => (words.length ? text.slice(words[0].from, words[words.length - 1].to) : '');

/** "5", "{Price}", "ten", "twenty-five", "a dozen", "two hundred and fifty": the number at `i`, and where it ends. */
function numberAt(words: readonly Word[], i: number): { n: Num; next: number } | null {
	const word = words[i];
	if (!word) return null;
	if (word.text[0] === '{') return { n: word.text.slice(1, -1).replace(/\s+/g, ' ').trim().slice(0, 80).trim(), next: i + 1 };
	const small = (at: number): { n: number; next: number } | null => {
		const { low = '' } = words[at] ?? {};
		const [ten, one] = low.split('-');
		if (TENS[ten]) {
			if (one !== undefined) return SMALL[one]! < 10 ? { n: TENS[ten]! + SMALL[one]!, next: at + 1 } : null;
			const after = SMALL[words[at + 1]?.low ?? ''] ?? 10;
			return after < 10 ? { n: TENS[ten]! + after, next: at + 2 } : { n: TENS[ten]!, next: at + 1 };
		}
		return SMALL[low] ? { n: SMALL[low]!, next: at + 1 } : null;
	};
	const first = /^\d+(?:\.\d+)?$/.test(word.text) ? { n: Number(word.text), next: i + 1 } : /^an?$/.test(word.low) && BIG[words[i + 1]?.low ?? ''] ? { n: 1, next: i + 1 } : small(i);
	if (!first) return null;
	let { n, next } = first;
	let sum = 0;
	for (let big = BIG[words[next]?.low ?? '']; big; big = BIG[words[next]?.low ?? '']) {
		n *= big;
		next++;
		const more = big < 100 ? null : small(words[next]?.low === 'and' ? next + 1 : next);
		if (!more) continue;
		if (big >= 1000) {
			sum += n;
			n = more.n;
		} else n += more.n;
		next = more.next;
	}
	return { n: sum + n, next };
}

export type UnitOf = (word: string) => TimeUnit | undefined;
const plainUnit: UnitOf = (word) => UNIT_WORDS[word.toLowerCase()];

/** "10 s", "1-3 min", "a week", "half an hour", "two days"; behind "every" also "other day" and "third round". */
export function readSpan(text: string, unitOf: UnitOf = plainUnit, every = false): Span | null {
	// Longer than any name of a time.
	if (text.length > 90) return null;
	const of = (from: number, to: number, unit: string): Span | null => {
		const known = unitOf(unit.trim());
		return known ? { from: Math.min(from, to), to: Math.max(from, to), unit: known } : null;
	};
	const plain = text.match(new RegExp(String.raw`^(${NUMBER})(?: ?(?:-|\u2013|to) ?(${NUMBER}))? ?([^\d\s-].*)$`, 'i'));
	const nth = every && text.match(/^(\d+)(?:st|nd|rd|th) (.+)$/i);
	if (nth || plain) return nth ? of(Number(nth[1]), Number(nth[1]), nth[2]) : of(Number(plain![1]), Number(plain![2] ?? plain![1]), plain![3]);
	const piece = text.match(/^(half|(?:a )?quarter)(?: of)?(?: an?)? (.+)$/i);
	if (piece) return /^half/i.test(piece[1]) ? of(0.5, 0.5, piece[2]) : of(0.25, 0.25, piece[2]);
	const words = wordsOf(text);
	const count = numberAt(words, 0);
	const known = count && typeof count.n === 'number' ? of(count.n, count.n, text.slice(words[count.next]?.from ?? text.length)) : null;
	if (known) return known;
	const other = every && words.length > 1 ? ORDINALS[words[0].low] : undefined;
	return (other && of(other, other, text.slice(words[1].from))) || of(1, 1, text.replace(/^an? /i, ''));
}

/** Takes "every 3 days", "a day", "/ h" or "daily" off the end. `anywhere`: "900 monthly salary" is a time too. */
function takeTime(text: string, words: Word[], unitOf: UnitOf, anywhere: boolean): { left: Word[]; every?: Span; when?: string } {
	for (let i = 0; i + 1 < words.length; i++) {
		if (!/^(?:every|each|per|an?|\/)$/.test(words[i].low)) continue;
		const when = text.slice(words[i + 1].from);
		const every = readSpan(when, unitOf, words[i].low === 'every');
		if (every) return { left: words.slice(0, i), every, when };
	}
	const adverb = anywhere ? words.findIndex((word) => ADVERBS[word.low]) : ADVERBS[words[words.length - 1]?.low ?? ''] ? words.length - 1 : -1;
	const unit = adverb >= 0 && unitOf(ADVERBS[words[adverb].low]!);
	return unit ? { left: words.filter((_, i) => i !== adverb), every: { from: 1, to: 1, unit }, when: words[adverb].text } : { left: words };
}

/**
 * Whether a name has something in it that is no name: a number, in digits or in words, a share, or how
 * much nobody knows. Rather one name too many asked about than a number that nobody hears of.
 */
function isOdd(words: readonly Word[]): boolean {
	const [first] = words;
	return (
		!!first &&
		(first.text[0] === '%' || !!FRACTIONS[first.low] || !!VAGUE[first.low] || /^\d+(?:\.\d+)?[a-z]+$/.test(first.low) ||
			words.some(({ low, text }) => /^[^\p{L}"]*\d[^\p{L}"]*$/u.test(text) || /^(?:x\d+|\d+x|times)$/.test(low) || /^(?:[{}]|"$)/.test(text) || (low !== 'one' && !!(SMALL[low] || TENS[low] || BIG[low]))))
	);
}

export interface HowOften {
	gives?: Num;
	/** "twice a day". */
	times?: number;
	every?: Span;
	/** `every` in the words it came in. */
	when?: string;
	/** Something in it that could not be read. What could is there anyway. */
	wrong?: 'time' | 'word';
}

/** What a source gives, and when: one piece between two commas. Which thing it is, is up to the links. */
export function readSource(text: string, unitOf: UnitOf = plainUnit): HowOften {
	const said: HowOften = {};
	const time = takeTime(text, wordsOf(text), unitOf, true);
	let left = time.left;
	if (time.every) Object.assign(said, { every: time.every, when: time.when });
	while (left.length > 1 && /^(?:only|about|around|roughly|maybe|just|exactly|another)$/.test(left[0].low)) left = left.slice(1);
	const often = (word?: Word) => (word?.low === 'once' ? 1 : word?.low === 'twice' ? 2 : undefined);
	const isTimes = (word?: Word) => word?.low === 'times' || word?.low === 'x';
	const start = numberAt(left, 0);
	const last = left[left.length - 1];
	if (said.every) {
		if (often(left[0])) [said.times, left] = [often(left[0]), left.slice(1)];
		else if (often(last)) [said.times, left] = [often(last), left.slice(0, -1)];
		else if (start && typeof start.n === 'number' && isTimes(left[start.next])) [said.times, left] = [start.n, left.slice(start.next + 1)];
		else if (isTimes(last)) {
			for (let i = Math.max(0, left.length - 6); i < left.length - 1; i++) {
				const count = numberAt(left, i);
				if (count?.next !== left.length - 1 || typeof count.n !== 'number') continue;
				[said.times, left] = [count.n, left.slice(0, i)];
				break;
			}
		} else if (/^\d+x$/.test(last?.low ?? '')) [said.times, left] = [parseInt(last.low, 10), left.slice(0, -1)];
	}
	const count = numberAt(left, 0);
	if (count) said.gives = count.n;
	else if (left.length && /^an?$/.test(left[0].low)) said.gives = 1;
	else if (left.length) said.wrong = 'word';
	const words = left.slice(count ? count.next : 1);
	if (isOdd(words) || words.some(({ low }) => /^(?:on|at|until|till|between|before|after|during|while|when|if|once|twice|chance)$/.test(low))) said.wrong = 'word';
	// "every payday", "/ visit", "2 a night", "a quarter of" an hour: a time, but which?
	const end = left.length - 1;
	const odd = ({ low }: Word, i: number) =>
		low === 'every' || low === 'per' || low === '/' || !!SOMETIME[low] || (low === 'each' && i < end) || (i > 0 && /^an?$/.test(low) && ((i === end - 1 && !/^(?:of|with|in|for|from|like)$/.test(left[i - 1].low)) || !!unitOf(left[i + 1]?.low ?? '')));
	if (left.some(odd) || (end >= 0 && (/^(?:and|or|of|to|an?)$/.test(left[end].low) || (end > 0 && !!unitOf(left[end].low))))) said.wrong = 'time';
	return said;
}

/** "4 in 10", "1/12", "one in six", "1 out of 6", "40%", "ten percent", "two thirds of them": in percent, and where it ends. */
function shareAt(words: readonly Word[]): { share: Num; next: number } | null {
	const top = numberAt(words, 0) ?? (/^an?$/.test(words[0]?.low ?? '') ? { n: 1, next: 1 } : FRACTIONS[words[0]?.low ?? ''] === 2 ? { n: 1, next: 0 } : null);
	if (!top) return null;
	const [a, b] = [words[top.next]?.low, words[top.next + 1]?.low];
	if (a === '%' || a === 'percent') return { share: top.n, next: top.next + 1 };
	if (a === 'per' && b === 'cent') return { share: top.n, next: top.next + 2 };
	if (typeof top.n !== 'number') return null;
	const of = FRACTIONS[a ?? ''];
	if (of) {
		// "half", "half the time", "a third of them". "Half a coin" is something else.
		const rest = words.slice(top.next + 1).map(({ low }) => low).join(' ');
		return /^(?:the time|of (?:them|it|all|the time))?$/.test(rest) ? { share: Math.min(100, (top.n / of) * 100), next: words.length } : null;
	}
	const long = (a === 'out' && b === 'of') || (a === 'in' && b === 'every');
	if (!long && !/^(?:in|of|\/)$/.test(a ?? '')) return null;
	const most = numberAt(words, top.next + (long ? 2 : 1));
	return typeof most?.n === 'number' && most.n > 0 ? { share: Math.min(100, (top.n / most.n) * 100), next: most.next } : null;
}

/** "4 in 10", "40%", "{Tips}%", "{Tips}", "half": in percent. */
export function percent(text: string): Num | null {
	const words = wordsOf(text);
	const found = shareAt(words);
	if (found) return found.next === words.length ? found.share : null;
	return /^\{[^{}]+\}$/.test(text) ? numberAt(words, 0)!.n : null;
}

export interface Carries {
	share?: Num;
	amount?: Num;
	/** "all coins". */
	all?: boolean;
	thing?: string;
	/** Something in it that could not be read. What could is there anyway. */
	wrong?: boolean;
}

/** What goes along a link: one piece between two commas. `isRound`: a time that is one round long needs no telling. */
export function readCarries(piece: string, unitOf: UnitOf = plainUnit, isRound: (span: Span) => boolean = ({ from, to, unit }) => unit === 'round' && from === 1 && to === 1): Carries {
	const said: Carries = {};
	// "3x swords" and "swords x3", the way games write it.
	const text = piece.replace(/^(\d+) ?x (?=\p{L})/iu, '$1 ').replace(/^(\p{L}[^"{}]*) x ?(\d+)$/iu, '$2 $1');
	/** The rest of the words are what it is called. In quotes that can be anything. */
	const name = (thing: string) => {
		if (!thing) return;
		const quoted = /^"[^"]*"$/.test(thing);
		said.thing = (quoted ? thing.slice(1, -1) : thing).replace(/\s+/g, ' ').trim().slice(0, 40).trim();
		if (!quoted && isOdd(wordsOf(thing))) said.wrong = true;
	};
	const words = wordsOf(text);
	const share = shareAt(words);
	if (share) {
		said.share = share.share;
		name(text.slice(words[share.next]?.from ?? text.length));
		return said;
	}
	const { left, every } = takeTime(text, words, unitOf, false);
	const [before, last] = left.slice(-2);
	if ((every && !isRound(every)) || (last && SOMETIME[last.low] && /^(?:every|each|per|an?|\/)$/.test(before.low))) said.wrong = true;
	const count = numberAt(left, 0) ?? (left.length > 1 && /^an?$/.test(left[0].low) ? { n: 1, next: 1 } : null);
	if (count) said.amount = count.n;
	else if (/^(?:all|everything)$/.test(left[0]?.low ?? '')) said.all = true;
	name(slice(text, left.slice(count ? count.next : said.all ? 1 : 0)));
	return said;
}
