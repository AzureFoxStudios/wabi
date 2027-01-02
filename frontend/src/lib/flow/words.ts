import { dialValues, roundsIn, valueOf } from './engine';
import type { FlowChoices, FlowDoc, Link, Num, Part, Span } from './types';

// ---------------------------------------------------------------------------
// The words on a map that come from its numbers, in the reader's language.
// What the author wrote always wins, until the reader turns that number.
// ---------------------------------------------------------------------------

export type Say = (key: string, options?: { values?: Record<string, string | number> }) => string;

export interface Words {
	say: Say;
	locale: string;
}

export function amount(n: number, locale: string): string {
	const big = Math.abs(n) >= 100_000;
	return new Intl.NumberFormat(locale, big ? { notation: 'compact', maximumFractionDigits: 1 } : { maximumFractionDigits: Math.abs(n) < 10 && n % 1 ? 1 : 0 }).format(n);
}

export const percent = (n: number, locale: string): string => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: n < 10 ? 1 : 0 }).format(n / 100);

const UNIT = { s: 'second', min: 'minute', h: 'hour', day: 'day', week: 'week', month: 'month', year: 'year' } as const;

/** `cycle`: what the map itself goes round in, in the words of who wrote it. */
export function howLong(span: Span, { say, locale }: Words, cycle = 'day'): string {
	const varies = span.to > span.from;
	const unit = span.unit === 'cycle' && Object.hasOwn(UNIT, cycle) ? (cycle as keyof typeof UNIT) : span.unit;
	if (unit === 'cycle') return varies || span.from !== 1 ? `${amount(span.from, locale)}${varies ? `–${amount(span.to, locale)}` : ''} × ${cycle}` : cycle;
	if (unit === 'round') return say('flow.rounds', { values: { n: varies ? `${amount(span.from, locale)}–${amount(span.to, locale)}` : span.from } });
	const format = new Intl.NumberFormat(locale, { style: 'unit', unit: UNIT[unit], unitDisplay: 'long', maximumFractionDigits: 1 });
	if (!varies) return format.format(span.from);
	const { formatRange } = format as unknown as { formatRange?: (from: number, to: number) => string };
	return formatRange ? formatRange.call(format, span.from, span.to) : `${amount(span.from, locale)}–${format.format(span.to)}`;
}

/** "9 minutes", and "3 hours" once minutes say little. */
export const playTime = (minutes: number, words: Words): string => {
	const long = minutes >= 100;
	const n = long ? Math.round(minutes / 30) / 2 : Math.round(minutes);
	return howLong({ from: n, to: n, unit: long ? 'h' : 'min' }, words);
};

const touched = (choices: FlowChoices, id: string) => Object.keys(choices.edits ?? {}).some((key) => key.startsWith(`${id}.`) && !key.slice(id.length + 1).includes('.'));

/** The small words of a part. `share`: what is left for a way without odds of its own, in percent. */
export function noteOf(doc: FlowDoc, part: Part, choices: FlowChoices, words: Words, share: (link: string) => number | undefined = () => undefined): string {
	const { say, locale } = words;
	const edit = (field: string, num: Num | undefined, fallback: number) => valueOf(choices.edits?.[`${part.id}.${field}`] ?? num, dialValues(doc, choices), fallback);
	if (part.kind === 'rule') return '';
	// Its odds and its prices belong to its lines, and they stand beside the sign.
	const own = part.kind === 'chance' ? doc.links.filter((link) => link.from === part.id) : part.kind === 'step' ? doc.links.filter((link) => link.to === part.id) : [];
	if (part.note !== undefined && !touched(choices, part.id) && !own.some((link) => touched(choices, link.id))) return part.note;
	if (part.kind === 'chance') return own.filter((link) => !link.remark).map((link) => link.label || oddsOf(doc, link, choices, words, share(link.id))).filter(Boolean).join(',\n');
	if (part.kind === 'source') {
		const every = choices.edits?.[`${part.id}.every`];
		const span = every !== undefined ? { from: every, to: every, unit: part.every?.unit ?? ('round' as const) } : part.every;
		const n = edit('gives', part.gives, 1);
		const lines: string[] = [];
		if (span && roundsIn(doc, span.to, span.unit) > 1) lines.push(n === 1 ? say('flow.one_every', { values: { time: howLong(span, words, doc.cycle.name) } }) : say('flow.many_every', { values: { n: amount(n, locale), time: howLong(span, words, doc.cycle.name) } }));
		else if (n !== 1) lines.push(say('flow.each_round', { values: { n: amount(n, locale) } }));
		const odds = edit('odds', part.odds, 100);
		if (odds < 100) lines.push(percent(odds, locale));
		return lines.join(', ');
	}
	if (part.kind === 'store') {
		if (part.kinds) return say('flow.kinds', { values: { n: part.kinds } });
		const limit = edit('limit', part.limit, 0);
		return limit > 0 ? say('flow.at_most', { values: { n: amount(limit, locale) } }) : '';
	}
	if (part.kind === 'step') return [...own.filter((link) => !link.remark).map((link) => link.label || priceOf(doc, link, choices, words)), part.takes ? say('flow.takes', { values: { time: howLong(part.takes, words, doc.cycle.name) } }) : ''].filter(Boolean).join('\n');
	return '';
}

/** "45% coins". */
function oddsOf(doc: FlowDoc, link: Link, choices: FlowChoices, { locale }: Words, rest?: number): string {
	const dials = dialValues(doc, choices);
	const thing = link.thing ? ` ${link.thing}` : '';
	const share = choices.edits?.[`${link.id}.share`] ?? (link.share === undefined ? rest : valueOf(link.share, dials, 0));
	const many = valueOf(link.amount, dials, 1);
	const wins = many === 1 ? thing : `${share === undefined ? '' : ', '}${amount(many, locale)}${thing}`;
	return share === undefined ? wins.trim() : `${percent(share, locale)}${wins}`;
}

/** "70 coins, first one 20". Nothing for a single one of nothing in particular. */
function priceOf(doc: FlowDoc, link: Link, choices: FlowChoices, { say, locale }: Words): string {
	const dials = dialValues(doc, choices);
	const n = valueOf(choices.edits?.[`${link.id}.amount`] ?? link.amount, dials, 1);
	const price = `${amount(n, locale)}${link.thing ? ` ${link.thing}` : ''}`;
	if (link.first !== undefined) return say('flow.first_one', { values: { price, n: amount(valueOf(link.first, dials, 0), locale) } });
	if (link.more !== undefined) return say('flow.then_more', { values: { price, n: amount(valueOf(link.more, dials, 0), locale) } });
	return link.amount === 1 && n === 1 ? '' : price;
}

/** The words on a line: only what doesn't stand beside one of its two signs already. */
export function wireWords(doc: FlowDoc, link: Link, choices: FlowChoices, words: Words): string {
	const from = doc.parts.find((part) => part.id === link.from);
	const to = doc.parts.find((part) => part.id === link.to);
	if (!link.remark && (from?.kind === 'chance' || (to?.kind === 'step' && to.note === undefined))) return '';
	if (link.label) return link.label;
	if (link.remark || !from || !to || to.kind === 'step') return '';
	if (from.kind === 'choice') return priceOf(doc, link, choices, words);
	// Nobody needs to know how fast a store empties.
	if (choices.edits?.[`${link.id}.amount`] === undefined && (from.note || from.kind === 'store')) return '';
	return priceOf(doc, link, choices, words);
}

/** "7 today, slows at 20". */
export function ruleWords(doc: FlowDoc, part: Part, count: number, choices: FlowChoices, { say, locale }: Words): string {
	const { rule } = part;
	if (!rule) return '';
	const than = amount(valueOf(choices.edits?.[`${part.id}.than`] ?? rule.than, dialValues(doc, choices), 0), locale);
	const now = amount(count, locale);
	const verb = say(rule.then === 'slow' ? 'flow.slows' : rule.then === 'stop' ? 'flow.stops' : 'flow.opens');
	const values = { now, verb, than, cycle: doc.cycle.name };
	if (rule.today) return say(`flow.rule_${doc.cycle.name === 'day' ? 'today' : 'cycle'}${rule.when === 'has' ? '' : `_${rule.when}`}`, { values });
	return say(`flow.rule_${rule.when}`, { values });
}

/** "Day 3, 7:32 AM", or "Round 12", or "Fight 2, round 5". A round that is longer than a day has no time of day. */
export function clockWords(doc: FlowDoc, round: number, { say, locale }: Words): string {
	const whole = Math.floor(round + 1e-6);
	const day = Math.floor(whole / doc.cycle.rounds) + 1;
	const rest = whole - (day - 1) * doc.cycle.rounds;
	if (doc.cycle.rounds <= 1 && (!doc.round || doc.round > 86400)) return say('flow.at_round', { values: { n: whole } });
	if (!doc.round) {
		return say('flow.at_cycle_round', { values: { cycle: capital(doc.cycle.name, locale), n: day, round: rest + 1 } });
	}
	const long = doc.cycle.rounds * doc.round;
	const name = doc.cycle.name === 'day' ? say('flow.day', { values: { n: day } }) : `${capital(doc.cycle.name, locale)} ${day}`;
	if (Math.abs(long - 86400) > 1) return long > 86400 ? `${name}, ${say('flow.day_small', { values: { n: Math.floor((rest * doc.round) / 86400) + 1 } })}` : name;
	return `${name}, ${timeOfDay(doc, rest, locale)}`;
}

export function timeOfDay(doc: FlowDoc, inDay: number, locale: string, short = false): string {
	const seconds = (((inDay + doc.opens) * doc.round) % 86400 + 86400) % 86400;
	return new Intl.DateTimeFormat(locale, { hour: 'numeric', ...(short && seconds % 3600 === 0 ? {} : { minute: '2-digit' }), timeZone: 'UTC' }).format(new Date(Math.floor(seconds / 60) * 60_000));
}

export const capital = (text: string, locale: string): string => text.charAt(0).toLocaleUpperCase(locale) + text.slice(1);
