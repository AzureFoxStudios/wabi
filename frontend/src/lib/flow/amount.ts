import type { Num, Span, TimeUnit } from './types';

// ---------------------------------------------------------------------------
// How people write how many, and how often: "5 coins", "1,500", "a dozen eggs",
// "900 euros once a month", "2 pills twice a day", "1 in 6, 10 gems".
//
// Only these few forms are known. Whatever else stands beside a number has to be
// a plain name, and a word that could change the number is none: "5 or less",
// "the rest", "5 coins twice", "5 (monthly)". Such a piece is named below the map.
// A number that stands by itself still counts, one with something stuck to it
// ("3M", "~5") does not. So when somebody writes it in a new way, please
// don't teach it here: a wrong number that nobody hears of is the worst thing a
// map can do, and every new way of saying it brought some of those.
// ---------------------------------------------------------------------------

/** Nobody's word finds what every object has anyway, such as "constructor". */
export const wordList = <T>(words: Record<string, T>): Record<string, T | undefined> => Object.assign(Object.create(null), words);
const all = <T>(words: string, value: T): Record<string, T> => Object.fromEntries(words.split(' ').map((word) => [word, value]));

export const UNIT_WORDS = wordList<TimeUnit>({
	...all('s sec secs second seconds', 's'), ...all('min mins minute minutes', 'min'), ...all('h hr hrs hour hours', 'h'), ...all('day days', 'day'),
	...all('week weeks', 'week'), ...all('month months', 'month'), ...all('year years', 'year'), ...all('round rounds', 'round')
});
const ADVERBS = wordList<string>({ hourly: 'hour', daily: 'day', weekly: 'week', monthly: 'month', yearly: 'year', annually: 'year', everyday: 'day' });
const SMALL = wordList<number>(Object.fromEntries('one two three four five six seven eight nine ten eleven twelve'.split(' ').map((word, i) => [word, i + 1])));
/** Words that say how many, how often or when. A name with one of them in it goes in quotes. */
const COUNTING = wordList<boolean>(
	all(
		'a an the and or but not no nor none nothing any all every everything each both either neither one two three four five six seven eight nine ten eleven twelve ' +
			'thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty thirty forty fifty sixty seventy eighty ninety zero hundred hundreds thousand thousands million millions billion billions trillion trillions ' +
			'dozen dozens k m b bn mio mln half halves quarter quarters third thirds fourth fourths fifth fifths sixth sixths eighth eighths tenth tenths few couple several some many most much more less fewer max maximum minimum least total altogether only just left leftover leftovers excess surplus rest remaining remainder ' +
			'free unlimited infinite infinity endless once twice thrice times time double triple x per for from to until till up at in on by than without within before after during while when if unless except between ' +
			'about around roughly approximately almost nearly over under above below minus plus then ago always never sometimes often usually occasionally rarely maybe perhaps starting since today tomorrow yesterday is are was has have gets hourly daily weekly monthly yearly annually everyday nightly ' +
			'biweekly bimonthly fortnightly quarterly bi semi night nights evening evenings morning mornings afternoon afternoons noon midnight weekend weekends weekday weekdays fortnight fortnights shift shifts season seasons payday paydays ' +
			'monday mondays tuesday tuesdays wednesday wednesdays thursday thursdays friday fridays saturday saturdays sunday sundays ' +
			// The other languages of the app: the words of a map are English, but nobody has to know that.
			'cada por al y o d\u00eda d\u00edas dia dias semana semanas mes meses a\u00f1o a\u00f1os hora horas minuto minutos veces vez mitad medio media tercio resto mil cien ciento cientos mill\u00f3n millones docena docenas diario diaria diarios diarias semanal semanales mensual mensuales anual anuales',
		true
	)
);
const COUNTING_THAI = /^(?:\u0e2a\u0e34\u0e1a|\u0e23\u0e49\u0e2d\u0e22|\u0e1e\u0e31\u0e19|\u0e2b\u0e21\u0e37\u0e48\u0e19|\u0e41\u0e2a\u0e19|\u0e25\u0e49\u0e32\u0e19|\u0e42\u0e2b\u0e25|\u0e04\u0e23\u0e36\u0e48\u0e07)|\u0e17\u0e38\u0e01|\u0e15\u0e48\u0e2d|\u0e41\u0e25\u0e30|(?:\u0e27\u0e31\u0e19|\u0e04\u0e23\u0e31\u0e49\u0e07|\u0e0a\u0e31\u0e48\u0e27\u0e42\u0e21\u0e07|\u0e2a\u0e31\u0e1b\u0e14\u0e32\u0e2b\u0e4c|\u0e40\u0e14\u0e37\u0e2d\u0e19|\u0e1b\u0e35)\u0e25\u0e30/;
/** Behind no number, or behind "a", nobody knows how many these are: "a bit of coal", but "2 bits" are two. */
const VAGUE = wordList<boolean>(all('lot lots bit bits bunch pair little part parts share percentage', true));
/** "500g" is 500 g. No "5m": that is five metres to some and five million to others. */
const MEASURES = 'mg|g|kg|ml|mL|cl|dl|l|L|mm|cm|km|inch|ft|lb|lbs|oz|W|kW|KB|MB|GB';
const MONEY = '$\u20ac\u00a3\u00a5\u0e3f\u20b9';
/** Letters and pictures, with nothing in them that could be a sum, a range or a remark. */
const PLAIN = /^[\p{L}\p{Sc}\p{Extended_Pictographic}\p{RI}][\p{L}\p{M}\p{Extended_Pictographic}\p{Emoji_Modifier}\p{RI}\d\u200d\ufe0f'\u2019-]*[.!?]?$/u;

/** `"0" coins` is not one thing called 0. */
const CALLED = /[\p{L}\p{Extended_Pictographic}\p{RI}]/u;

export const NUMBER = String.raw`\d+(?:\.\d+)?`;
export const VALUE = String.raw`(?:${NUMBER}|\{[^{}]+\})`;

/** Changes what stands outside quotes and braces. */
const outside = (text: string, change: (piece: string) => string) => text.split(/("[^"]*"|\{[^{}]*\})/).map((piece, i) => (i % 2 ? piece : change(piece))).join('');

const THOUSANDS = new RegExp(String.raw`(?<![\p{L}\d.]|\d,)(?:(\d{1,3}(?:,\d{3})+)(?![\d\p{L}]|,\d)|([1-9]\d{0,2}(?: \d{3})+)(?![\d\p{L}]|-\p{L}))`, 'gu');
/** "2 200 g bags" are two bags, but "2 500 g" and "12 000 l water" are one number. */
const PACKS = new RegExp(String.raw`^ (?:${MEASURES}|m) (?!(?:every|each|per|an?|once|twice) )\p{L}`, 'u');
/** "1,500" and "1 500" are one number. What stands in quotes is left alone. */
export const asNumbers = (text: string): string =>
	outside(text, (piece) => piece.replace(THOUSANDS, (found, _commas, spaces, at: number) => (spaces && !/ .* | 000$/.test(found) && PACKS.test(piece.slice(at + found.length)) ? found : found.replace(/[, ]/g, ''))));
/** "33,3%", "0,5" and "1.500" mean one number to some and another one, or two, to others. */
export const unclear = (text: string): string | undefined => {
	let found: string | undefined;
	outside(asNumbers(text), (piece) => ((found ??= piece.match(/(?<![\p{L}\d.,])[\d.,]*(?:\d,\d|(?<![\d.])[1-9]\d{0,2}(?:\.\d{3})+(?![\d%]))[\d.,]*%?/u)?.[0]), piece));
	return found;
};
/** The same number however it is written: "$5" is 5 $, and "40 percent" is 40%, "500g" is 500 g. */
export const tidy = (text: string): string =>
	outside(asNumbers(text), (piece) =>
		piece
			.replace(new RegExp(String.raw`([${MONEY}]) ?(${NUMBER})`, 'g'), '$2 $1')
			.replace(new RegExp(String.raw`(\d)([${MONEY}])`, 'g'), '$1 $2')
			.replace(new RegExp(String.raw`(?<![\p{L}\d.,-])(${NUMBER})(${MEASURES})(?![\p{L}\d])`, 'gu'), '$1 $2')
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

/** Whether these words can only be what something is called. `counted`: there is a number before them. */
function isName(words: readonly Word[], counted: boolean): boolean {
	return words.every(({ low, text }, i) => {
		if (/^"[^"]*"$/.test(text)) return counted || CALLED.test(text);
		const pieces = low.replace(/[.!?]$/, '').split('-');
		return PLAIN.test(text) && !COUNTING_THAI.test(text) && !/^x\d+$/.test(low) && !(i === 0 && !counted && VAGUE[pieces[0]]) && !pieces.some((piece) => COUNTING[piece]);
	});
}

/** "5", "{Price}", "ten", "a dozen", "2 dozen": the number at `i`, and where it ends. */
function numberAt(words: readonly Word[], i: number): { n: Num; next: number } | null {
	const word = words[i];
	if (!word) return null;
	if (word.text[0] === '{') return { n: word.text.slice(1, -1).replace(/\s+/g, ' ').trim().slice(0, 80).trim(), next: i + 1 };
	const dozen = words[i + 1]?.low === 'dozen' ? 12 : 0;
	const n = /^\d+(?:\.\d+)?$/.test(word.text) ? Number(word.text) : (SMALL[word.low] ?? (dozen && /^an?$/.test(word.low) ? 1 : undefined));
	return n === undefined ? null : { n: n * (dozen || 1), next: i + (dozen ? 2 : 1) };
}

/** "a coin" is one, and nobody knows how many "a few" are. */
const oneOf = (words: readonly Word[]) => (words.length > 1 && /^an?$/.test(words[0].low) && isName(words.slice(1), false) ? { n: 1, next: 1 } : null);

export type UnitOf = (word: string) => TimeUnit | undefined;
const plainUnit: UnitOf = (word) => UNIT_WORDS[word.toLowerCase()];

/** "10 s", "1-3 min", "a week", "half an hour", "two days"; behind "every" also "other day" and "2nd day". */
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
	const other = every && words.length > 1 ? { other: 2, second: 2, third: 3 }[words[0].low] : undefined;
	return (other && of(other, other, text.slice(words[1].from))) || of(1, 1, text.replace(/^an? /i, ''));
}

/** Takes "every 3 days", "a day", "/ h" or "daily" off the end. */
function takeTime(text: string, words: Word[], unitOf: UnitOf): { left: Word[]; every?: Span; when?: string } {
	for (let i = 0; i + 1 < words.length; i++) {
		if (!/^(?:every|each|per|an?|\/)$/.test(words[i].low)) continue;
		const when = text.slice(words[i + 1].from);
		const every = readSpan(when, unitOf, words[i].low === 'every');
		if (every) return { left: words.slice(0, i), every, when };
	}
	const last = words[words.length - 1];
	const unit = last && ADVERBS[last.low] && unitOf(ADVERBS[last.low]!);
	return unit ? { left: words.slice(0, -1), every: { from: 1, to: 1, unit }, when: last.text } : { left: words };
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

/** What a source gives, and when: one piece between two commas. Which thing it is, is up to the links. `exact`: "about 5" is not 5. */
export function readSource(text: string, unitOf: UnitOf = plainUnit, exact = false): HowOften {
	const said: HowOften = {};
	const time = takeTime(text, wordsOf(text), unitOf);
	let left = time.left;
	if (time.every) Object.assign(said, { every: time.every, when: time.when });
	if (!exact && left.length > 1 && /^(?:only|just|about|around|roughly)$/.test(left[0].low)) left = left.slice(1);
	if (said.every) {
		// "once a day", "3 times a day", "5x a day": before the thing or behind it.
		const timesAt = (i: number): { times: number; next: number } | null => {
			const low = left[i]?.low ?? '';
			if (low === 'once' || low === 'twice') return { times: low === 'once' ? 1 : 2, next: i + 1 };
			if (/^\d+x$/.test(low)) return { times: parseInt(low, 10), next: i + 1 };
			const count = numberAt(left, i);
			return count && typeof count.n === 'number' && /^(?:times|x)$/.test(left[count.next]?.low ?? '') ? { times: count.n, next: count.next + 1 } : null;
		};
		const first = timesAt(0);
		const from = first ? 0 : Math.max(0, left.length - 3);
		const last = first ? null : left.slice(from).map((_, i) => ({ at: from + i, found: timesAt(from + i) })).find(({ found }) => found?.next === left.length);
		if (first) [said.times, left] = [first.times, left.slice(first.next)];
		else if (last) [said.times, left] = [last.found!.times, left.slice(0, last.at)];
	}
	const count = numberAt(left, 0) ?? oneOf(left);
	if (count) said.gives = count.n;
	const name = left.slice(count?.next ?? 0);
	// "every payday", "/ visit", "a day at noon", "5 days": a time, but which?
	const isTime = ({ low }: Word, i: number) => /^(?:every|each|per|\/)$/.test(low) || (!!unitOf(low) && (i === name.length - 1 || /^an?$/.test(name[i - 1]?.low ?? '')));
	if (name.some(isTime)) said.wrong = 'time';
	else if ((left.length && !count) || !isName(name, !!count)) said.wrong = 'word';
	return said;
}

/** "4 in 10", "1/12", "one in six", "1 out of 6", "40%": in percent, and where it ends. */
function shareAt(words: readonly Word[]): { share: Num; next: number } | null {
	const top = numberAt(words, 0);
	if (!top) return null;
	const [a, b] = [words[top.next]?.low, words[top.next + 1]?.low];
	if (a === '%') return { share: top.n, next: top.next + 1 };
	const long = (a === 'out' && b === 'of') || (a === 'in' && b === 'every');
	if (typeof top.n !== 'number' || (!long && !/^(?:in|of|\/)$/.test(a ?? ''))) return null;
	const most = numberAt(words, top.next + (long ? 2 : 1));
	return typeof most?.n === 'number' && most.n > 0 ? { share: Math.min(100, (top.n / most.n) * 100), next: most.next } : null;
}

/** "4 in 10", "40%", "{Tips}%", "{Tips}": in percent. */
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
	/** "5 coins a day": a time that has to be one round long. */
	every?: Span;
	/** Something in it that could not be read. What could is there anyway. */
	wrong?: boolean;
}

/** What goes along a link: one piece between two commas. `isRound`: a time that is one round long needs no telling. */
export function readCarries(piece: string, unitOf: UnitOf = plainUnit, isRound: (span: Span) => boolean = ({ from, to, unit }) => unit === 'round' && from === 1 && to === 1): Carries {
	const said: Carries = {};
	// "3x swords" and "swords x3", the way games write it.
	const text = piece.replace(/^(\d+) ?x (?=\p{L})/iu, '$1 ').replace(/^(\p{L}[^"{}]*) x ?(\d+)$/iu, '$2 $1');
	/** The rest of the words are what it is called. In quotes that can be anything. */
	const name = (words: readonly Word[], counted: boolean) => {
		if (!words.length) return;
		const thing = slice(text, words);
		const quoted = /^"[^"]*"$/.test(thing);
		said.thing = (quoted ? thing.slice(1, -1) : thing).replace(/\s+/g, ' ').trim().slice(0, 40).trim();
		// "5 min" of what?
		if (quoted ? !counted && !said.all && !CALLED.test(thing) : !isName(words, counted) || unitOf(words[words.length - 1].low)) said.wrong = true;
	};
	const words = wordsOf(text);
	const share = shareAt(words);
	if (share) {
		said.share = share.share;
		name(words.slice(share.next), true);
		return said;
	}
	const { left, every } = takeTime(text, words, unitOf);
	if (every) said.every = every;
	if (every && !isRound(every)) said.wrong = true;
	const count = numberAt(left, 0) ?? oneOf(left);
	if (count) said.amount = count.n;
	else if (/^(?:all|everything)$/.test(left[0]?.low ?? '')) said.all = true;
	name(left.slice(count ? count.next : said.all ? 1 : 0), !!count);
	return said;
}
