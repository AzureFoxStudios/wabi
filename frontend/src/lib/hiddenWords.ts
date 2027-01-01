/**
 * Where a message hides words between ||marks||. markdown.ts draws a cover over each piece, and what
 * hangs below a message (the card of a link, of a linked page) asks here which words are still
 * covered. Both read the message in this one way, so the third cover is the third piece.
 */
import type { MessageEntity } from './socket-types';

/**
 * In the name of everything that stands in for something here. It is another one each time the page is
 * loaded, so nobody who writes a message can know it: what they type is never taken for one of ours.
 */
export const OURS = Array.from(crypto.getRandomValues(new Uint8Array(8)), (one) => String.fromCharCode(65 + (one % 26))).join('');

/** Something whose || is no mark, with a word standing in for it until the marks are read. */
export interface TakenOut { token: string; original: string }
export interface Chip extends TakenOut { entity: MessageEntity }
export interface Formula extends TakenOut { tex: string; displayMode: boolean }

/** What was picked from a list: a person, a page, a place. */
export function takeChips(text: string, entities: MessageEntity[] = []): { text: string; chips: Chip[] } {
	let cursor = 0;
	let out = '';
	const chips: Chip[] = [];
	const sorted = [...entities].sort((a, b) => a.start - b.start || a.end - b.end);
	sorted.forEach((entity, index) => {
		if (entity.start < cursor || entity.start < 0 || entity.end <= entity.start || entity.end > text.length) return;
		const token = `WABI_ENTITY_${index}_${OURS}`;
		out += text.slice(cursor, entity.start) + token;
		chips.push({ token, original: text.slice(entity.start, entity.end), entity });
		cursor = entity.end;
	});
	return { text: out + text.slice(cursor), chips };
}

/** How the word for a block of code ends: in a line of its own, so that what ends with its line does not reach over it. */
const BLOCK_END = `\n_${OURS}`;
/** A word that stands for a block of code. */
export const BLOCK = `WABI_CODE_\\d+${BLOCK_END}`;
/** The marks and the word where a hidden block of code begins. */
const HIDDEN_BLOCK = `\\|\\|[\\s>]*${BLOCK}`;

/** A command that hides a message puts marks around every line, those of a block of code too. */
const withoutLineMarks = (code: string): string =>
	(/^`{3,}[^\n]*\|\|\n(?:.*\n)*\|\|`{3,}$/.test(code) ? code.replace(/^\|\||\|\|$/gm, '') : code);

/** Where the blanks, and the > of a quote, in front of `at` begin. */
function beforeBlanks(text: string, at: number): number {
	let from = at;
	while (/[\s>]/.test(text.charAt(from - 1))) from--;
	return from;
}

/** Whether what stands in `front` of a block of code ends with marks that begin something hidden. In "||a||" the second marks end it, and so do those behind a hidden block. */
function beginsHidden(front: string): boolean {
	const marks = beforeBlanks(front, front.length) - 2;
	if (!front.startsWith('||', marks)) return false;
	// Marks count in their line, and from behind a hidden block that ends there.
	const block = front.lastIndexOf(BLOCK_END, marks - BLOCK_END.length), end = block + BLOCK_END.length;
	const hidden = block >= 0 && front.startsWith('||', beforeBlanks(front, front.lastIndexOf('WABI_CODE_', block)) - 2);
	const from = Math.max(front.lastIndexOf('\n', marks - 1) + 1, hidden ? end + (/^[\s>]*\|\|/.exec(front.slice(end))?.[0].length ?? 0) : 0);
	return from <= marks && front.slice(from, marks).replace(/`[^`\n]+`/g, '').split('||').length % 2 === 1;
}

/** Whether ``` behind `front` would end a block above: its last line may end with ||, as in "if (a ||". */
function endsBlock(front: string): boolean {
	const marks = beforeBlanks(front, front.length);
	return front.includes('\n', marks) && /\p{L}/u.test(front.slice(front.lastIndexOf('\n', marks - 1) + 1, marks)) && front.split('```').length % 2 === 0;
}

/** Marks that can end a block: right behind words and in front of none, or alone in their line. In code || mostly stands otherwise. */
const CLOSING = /\|\|(?:(?<=[^\s([{,=&|]\|\|)(?=[\s.,;:?)]|\|\||$)|(?<=^[ \t>]*\|\|)(?=[ \t\r]*$))/m;

/**
 * How far a hidden block goes that nobody ended: to the last marks above the next block of code, which
 * `behind` begins with. Marks right in front of that one hide it if this one can end before them, but
 * not behind a word at the end of a line.
 */
function endOfHidden(block: string, behind: string): number {
	const first = block.search(CLOSING);
	const next = first > 0 && behind.includes('||') && !/[^\s>|]\|\|[ \t>]*\n[\s>]*$/.test(block) && beginsHidden(`||WABI_CODE_${BLOCK_END}${block.slice(first)}`);
	return (next ? block.slice(0, beforeBlanks(block, block.length) - 2) : block).lastIndexOf('||');
}

/** Like `text.replace`, but what stands in `front` of a find has the ones before it replaced already. `instead` may take some of what stands `behind` it, too, and says how much. */
function inTurn(text: string, what: RegExp, instead: (found: string, front: string, behind: string) => [put: string, more?: number]): string {
	let front = '';
	let from = 0;
	for (let found: RegExpExecArray | null; (found = what.exec(text)); from = what.lastIndex) {
		front += text.slice(from, found.index);
		const [put, more = 0] = instead(found[0], front, text.slice(what.lastIndex));
		front += put;
		what.lastIndex += more;
	}
	return front + text.slice(from);
}

/** A block of ```` or more, and one of ```: neither reaches over a hidden block. */
const LONG_BLOCKS = new RegExp(`(?<!\`)(\`{4,})(?!\`)(?:(?!${HIDDEN_BLOCK})[\\s\\S])*?\\1\`*`, 'g');
const BLOCKS = new RegExp(`\`{3,}(?:(?!${HIDDEN_BLOCK})[\\s\\S])*?\`{3,}`, 'g');

/** Blocks of code (``` ... ```) first, then `code` in a line, as they are drawn. */
export function takeCode(text: string): { text: string; code: TakenOut[] } {
	const code: TakenOut[] = [];
	const take = (original: string): string => {
		const token = `WABI_CODE_${code.length}${original.includes('\n') ? BLOCK_END : `_${OURS}`}`;
		code.push({ token, original: withoutLineMarks(original) });
		return token;
	};
	if (!text.includes('`')) return { text, code };
	// `` ``` `` in a line is somebody writing about blocks
	let out = text.replace(/(?<!`)``(?!`)[^\n]*?[^`\n]``(?!`)/g, take);
	// A block of ```` may hold the ``` of another one. First the hidden ones: a block above them that has no
	// end would end where they begin, and leave them there to read.
	out = inTurn(out, /(?=````)(?<=\|\|[\s>]*)(`{4,})(?!`|[\s>]*\|\|)(?:(?:(?!\1)[\s\S])+\1`*|(?:(?!\1)[\s\S])+?`{3,})(?:(?=[ \t>]*\|\|)|(?<!\|\|[ \t>]*`{4,})(?=[\s>]*\|\|))/g,
		(block, front) => [beginsHidden(front) ? take(block) : block]);
	out = inTurn(out, LONG_BLOCKS, (block, front) => [beginsHidden(front) ? block : take(block)]);
	// The same with ```, and here the last marks may stand in front of the closing signs, or these are missing.
	out = inTurn(out, /(?=```)(?<=\|\|[\s>]*)`{3,}(?!`|[\s>]*\|\|)(?:(?!```)[\s\S])+/g, (block, front, behind) => {
		if (!beginsHidden(front)) return [block];
		const signs = /^`+(?![`\p{L}\p{N}])/u.exec(behind)?.[0] ?? '';
		const before = /\|\|[ \t>]*$/.test(block);
		if ((before ? /^`+[ \t>]*\|\|/ : /^`+[\s>]*\|\|/).test(behind)) return [take(block + signs), signs.length];
		const end = endsBlock(front) ? -1 : endOfHidden(block, behind);
		if (end < 0) return [block];
		return before && signs && end === block.lastIndexOf('||') ? [`${take(block.slice(0, end) + signs)}||`, signs.length] : [take(block.slice(0, end)) + block.slice(end)];
	});
	out = out.replace(BLOCKS, take);
	const spans = [...out.matchAll(/`[^`\n]+`/g)].map((one) => ({ start: one.index!, end: one.index! + one[0].length }));
	// A ` typed for an apostrophe, twice in a line, would take the marks between them for code, and what they hide would stand there to read.
	return { text: takeAll(out, spans, (one, around) => !around.closesBegun(one), ({ start, end }) => take(out.slice(start, end))), code };
}

/** A part of a text that is code or a formula. */
interface Found { start: number; end: number }

/** The || of a text that stand in none of the parts `found` in it: how many are in front of a place, and how many behind it, in its line. */
function marksAround(text: string, found: readonly Found[]) {
	const blank = (part: string) => part.replace(/\|/g, ' ');
	let outside = '', from = 0;
	for (const { start, end } of found) { outside += text.slice(from, start) + blank(text.slice(start, end)); from = end; }
	outside = (outside + text.slice(from)).replace(new RegExp(`${HIDDEN_BLOCK}[\\s>]*\\|\\|`, 'g'), blank);
	const count = new Uint32Array(text.length + 1);
	/** Whether words follow right behind the last marks in front of a place, as in "||so". */
	const begun = new Uint8Array(text.length + 1);
	for (let at = 0, marks = 0, leans = 0; at <= text.length; at++) {
		count[at] = marks;
		begun[at] = leans;
		if (outside[at] === '\n') marks = 0;
		else if (outside.startsWith('||', at)) {
			count[++at] = marks++;
			leans = Number(/\S/.test(outside.charAt(at + 1)));
		}
	}
	const before = ({ start }: Found) => count[start];
	const behind = ({ end }: Found) => { const line = text.indexOf('\n', end); return count[line < 0 ? text.length : line] - count[end]; };
	return {
		before, behind,
		/** Whether the marks in this part end what "||so" began in front of it, and nothing behind it does. */
		closesBegun: (one: Found) => before(one) % 2 === 1 && begun[one.start] === 1 && behind(one) === 0
	};
}

/** `text` with a word for each part `found` in it. Of a part with || in it `fits` says first whether those are its own. */
function takeAll<T extends Found>(text: string, found: readonly T[], fits: (one: T, around: ReturnType<typeof marksAround>) => boolean, take: (one: T) => string): string {
	let around: ReturnType<typeof marksAround> | undefined;
	let out = '', from = 0;
	for (const one of found) {
		if (text.slice(one.start, one.end).includes('||') && !fits(one, around ??= marksAround(text, found))) continue;
		out += text.slice(from, one.start) + take(one);
		from = one.end;
	}
	return out + text.slice(from);
}

type Tex = Found & { tex: string };

/** What stands between two signs. The second one is looked for once if it never comes, however often the first one is there. */
function between(text: string, opening: RegExp, closing: (opened: RegExpExecArray) => string, whole = false): Tex[] {
	const found: Tex[] = [];
	const missing = new Set<string>();
	for (let opened: RegExpExecArray | null; (opened = opening.exec(text)); ) {
		const sign = closing(opened), inside = opened.index + opened[0].length;
		const at = missing.has(sign) ? -1 : text.indexOf(sign, whole ? inside : inside + 1);
		if (at < 0) { missing.add(sign); continue; }
		const end = opening.lastIndex = at + sign.length;
		found.push({ start: opened.index, end, tex: whole ? text.slice(opened.index, end) : text.slice(inside, at) });
	}
	return found;
}

const inLine = (text: string, formula: RegExp): Tex[] => [...text.matchAll(formula)].map((one) => ({ start: one.index!, end: one.index! + one[0].length, tex: one[1] }));

/** Marks as they stand around hidden words, "||so" or "so||", and not between two sides, as in "a || b". */
const LEANS = /(?:^|\s)\|\|(?!\s)|\S\|\|(?=\s|$)/;

/**
 * Whether the || in a formula are its own. Marks that hide something never are, or "||it cost 5$|| and
 * this one 6$" would show what it cost. `money`: its signs may stand for dollars, so that a hidden piece
 * between two of them is no formula either.
 */
function ownMarks(formula: Tex, around: ReturnType<typeof marksAround>, money: boolean): boolean {
	const before = around.before(formula) % 2 === 1, behind = around.behind(formula);
	const marks = formula.tex.split('\n').map((line) => line.split('||').length - 1);
	if (marks.length > 1) return !(before && marks[0]) && !(behind % 2 && marks[marks.length - 1]) && (!money || marks.every((count) => count < 2));
	// Hidden together with what stands around it.
	if (before) return behind > 0;
	return behind % 2 === 0 && (!money || (marks[0] === 1 && !LEANS.test(formula.tex)));
}

/**
 * TeX, before Markdown mangles its _, * and \\: $$...$$, $...$, \\[...\\], \\(...\\) and
 * \\begin{env}...\\end{env}. Code comes first.
 */
export function takeMath(text: string): { text: string; math: Formula[] } {
	const math: Formula[] = [];
	const take = (displayMode: boolean, found: Tex[], money = false) => {
		text = takeAll(text, found, (one, around) => ownMarks(one, around, money && !/^[ \t]*\n[^]*\n[ \t]*$/.test(one.tex)), ({ start, end, tex }) => {
			const token = `WABIMATH${math.length}${OURS}`;
			math.push({ token, original: text.slice(start, end), tex, displayMode });
			return token;
		});
	};
	if (text.includes('$$')) take(true, between(text, /\$\$/g, () => '$$'), true);
	if (text.includes('\\')) {
		take(true, between(text, /\\\[/g, () => '\\]'));
		take(true, between(text, /\\begin\{([a-zA-Z*]+)\}/g, ([, name]) => `\\end{${name}}`, true));
		take(false, between(text, /\\\(/g, () => '\\)'));
	}
	if (text.includes('$')) {
		// $...$ in one line, with no blank inside its signs, so that $5 and $6 stay prices
		take(false, inLine(text, /(?<![\\$])\$([^\s$][^$\n]*?[^\s$])\$(?!\$)/g), true);
		take(false, inLine(text, /(?<![\\$])\$([^\s$])\$(?!\$)/g));
	}
	return { text, math };
}

/** Any of the words that stand in for something. */
export const STAND_IN = new RegExp(`WABI(?:MATH\\d+|_(?:ENTITY|CODE)_\\d+\\n?_)${OURS}`, 'g');

/** The way back from the words that stand in for something to what was typed, also for one inside another. */
export function putBack(taken: readonly TakenOut[]): (text: string) => string {
	const typed = new Map(taken.map(({ token, original }) => [token, original]));
	const back = (text: string): string => (typed.size > 0 && text.includes(OURS)
		? text.replace(STAND_IN, (token) => { const original = typed.get(token); return original === undefined ? token : back(original); }) : text);
	return back;
}

/** One line of words, or a block of code alone between the marks. In a quote its > may stand between them. */
const PIECE = new RegExp(`\\|\\|[\\s>]*(${BLOCK})[\\s>]*\\|\\||\\|\\|(.+?)\\|\\|`, 'g');

/** `text` with code and formulas already taken out: each hidden piece through `hidden`, what stands around them through `shown`. `typed` is the piece with its marks. */
export function mapPieces(
	text: string,
	hidden: (piece: { words: string; index: number; block: boolean; typed: string }) => string,
	shown: (words: string) => string = (words) => words
): string {
	let out = '';
	let from = 0;
	let index = 0;
	for (const { 0: typed, 1: block, 2: line, index: start } of text.matchAll(PIECE)) {
		out += shown(text.slice(from, start)) + hidden({ words: block ?? line, index: index++, block: block !== undefined, typed });
		from = start + typed.length;
	}
	return out + shown(text.slice(from));
}

/** `text` without what was picked, its code and its formulas, and the way back. */
function takeSigns(text: string, entities: MessageEntity[] = []): { plain: string; chips: Chip[]; asTyped: (part: string) => string } {
	const { text: withoutChips, chips } = takeChips(text, entities);
	// Without marks nothing is hidden, and most words have none: a list asks for them again and again.
	if (!withoutChips.includes('||')) return { plain: withoutChips, chips, asTyped: putBack(chips) };
	const { text: withoutCode, code } = takeCode(withoutChips);
	const { text: plain, math } = takeMath(withoutCode);
	return { plain, chips, asTyped: putBack([...chips, ...code, ...math]) };
}

/** How many hidden pieces a text has. */
export function countPieces(text: string, entities: MessageEntity[] = []): number {
	let count = 0;
	mapPieces(takeSigns(text, entities).plain, () => { count++; return ''; });
	return count;
}

/**
 * The words of a message that somebody can read now: `isOpen(piece, count)` says which of its `count`
 * pieces they opened, and `instead` stands where the others are.
 */
export function shownWords(
	text: string,
	entities: MessageEntity[],
	isOpen: (piece: number, count: number) => boolean,
	instead = ' '
): { text: string; entities: MessageEntity[] } {
	const { plain, chips, asTyped } = takeSigns(text, entities);
	let count = 0;
	mapPieces(plain, () => { count++; return ''; });
	const shown = mapPieces(plain, ({ words, index }) => (isOpen(index, count) ? words : instead));
	return {
		text: asTyped(shown),
		entities: chips.filter(({ token }) => shown.includes(token)).map(({ entity }) => entity)
	};
}

/** A text for a quote, a list or a search, with ••• for what it hides. */
export const veiled = (text: string): string => shownWords(text, [], () => false, '•••').text;

/**
 * Words that are copied out of a message that was covered as a whole: every line keeps a cover, as when
 * a command hides them, and so does a block of code.
 */
export function coverLines(text: string): string {
	const { text: withoutCode, code } = takeCode(text);
	const { text: plain, math } = takeMath(withoutCode);
	const lines = plain.replaceAll('||', '').replace(new RegExp(`[ \\t>]*\\n?[ \\t>]*(${BLOCK})[ \\t]*\\n?`, 'g'), '\n$1\n');
	return putBack([...code, ...math])(lines.replace(new RegExp(`${BLOCK}|[^\\n]+`, 'g'), (line) => (line.trim() ? `||${line.trim()}||` : '')).trim());
}

/**
 * For a text that is read in parts, a title, a label, a line: `held` has a place for each hidden piece,
 * so that no part ends in the middle of one and shows the rest, and `whole` makes a part what was typed.
 */
export function holdPieces(text: string): { held: string; whole: (part: string) => string } {
	const { plain, asTyped } = takeSigns(text);
	const pieces: string[] = [];
	const held = mapPieces(plain, ({ typed, index }) => {
		pieces[index] = asTyped(typed);
		return placeOf(index);
	});
	if (pieces.length === 0) return { held: text, whole: (part) => part };
	const put = (part: string, instead: (piece: string) => string) =>
		part.replace(new RegExp(placeOf('(\\d+)'), 'g'), (place, piece) => (pieces[piece] === undefined ? place : instead(pieces[piece])));
	return { held: asTyped(held), whole: (part) => {
		const typed = put(part, (piece) => piece);
		const covered = put(part, () => '•••');
		// A part may read otherwise than the whole, as "a || b" in a title that lost its `. Then the hidden words stay out of it.
		return veiled(typed) === covered ? typed : covered;
	} };
}

/** The lines of a text as typed, for a list of what changed: each in turns what stands open and what is hidden, open first. */
export function pieceLines(text: string): string[][] {
	const { plain, asTyped } = takeSigns(text);
	const lines = [['']];
	const add = (words: string, hidden: boolean): string => {
		asTyped(words).split('\n').forEach((part, index) => {
			if (index > 0) lines.push(['']);
			const line = lines[lines.length - 1];
			if (hidden) line.push(part, '');
			else line[line.length - 1] += part;
		});
		return '';
	};
	mapPieces(plain, ({ typed }) => add(typed, true), (words) => add(words, false));
	return lines;
}

/**
 * For a page that is put together from the words of a message, as in the Reader: `text` with a place
 * for each hidden piece, and the pieces as they were typed. A block of code has a paragraph for itself.
 */
export function takePieces(text: string): { text: string; pieces: { words: string; block: boolean }[] } {
	const { plain, asTyped } = takeSigns(text);
	const pieces: { words: string; block: boolean }[] = [];
	const around = mapPieces(plain, ({ words, index, block }) => {
		// The closing ``` gets a line of its own.
		pieces.push({ words: block ? asTyped(words).replace(/([^\n`])(`{3,})$/, '$1\n$2') : asTyped(words), block });
		return block ? `\n\n${placeOf(index)}\n\n` : placeOf(index);
	});
	return { text: asTyped(around), pieces };
}

/** The cover that parseMessage draws. emoteSize.ts knows it too. */
export const COVER = '<span class="spoiler" data-spoiler="true">';

/** Where a hidden piece goes once what stands around it is drawn. A link ends in front of it, and no star reaches over it. */
export const placeOf = (piece: number | string): string => `<wabi-${OURS} ${piece}>`;
/** The same in HTML. `piece` may be the sign for any number. */
export const drawnPlace = (piece: number | string): string => `&lt;wabi-${OURS} ${piece}&gt;`;
export const holdsPlace = (text: string): boolean => text.includes(`<wabi-${OURS} `);
/** The place of a block of code, as the lines of a block that says nothing else: it stands where the block would, and ends the same lines above it. */
export const placeOfBlock = (piece: number): string[] => [`\`\`\`${placeOf(piece)}`, '```'];
/**
 * What hidden words may hold: only what stands in a line, and no link in a link. The browser moves
 * anything else out of the paragraph or the link around it, and so out of its cover.
 */
export const tagsInPiece = (inLink: boolean): string[] =>
	['br', 'strong', 'em', 'u', 's', 'del', 'code', 'img', 'span', 'small', ...(inLink ? [] : ['a'])];
/** A tag as a cleaned page writes it, or a place, with the ``` of `placeOfBlock` where Markdown took them for words. */
const TAG_OR_PLACE = new RegExp(`</?([a-z][^\\s>]*)(?: [^\\s=>]+="[^"]*")*>|(\`\`\`)?${drawnPlace('(\\d+)')}(\\s*\`\`\`)?`, 'gi');
const PLACE_IN_TAG = new RegExp(`(?:<|&lt;)wabi-${OURS} \\d+(?:>|&gt;)`, 'g');

/**
 * Puts each piece under its cover. `html` is drawn and cleaned, and `draw` draws and cleans a piece on
 * its own: a star, a link or a tag that begins before a piece and ends in it would close the cover
 * early, and the rest of the piece would stand there to read. In a tag, as the words of a picture or
 * a tooltip, nothing can be covered.
 */
export function putPieces(html: string, draw: (piece: number, inLink: boolean) => string | undefined): string {
	// How many are open: a cleaned page may have a paragraph or a link in a table that stands in another one.
	const open = { a: 0, p: 0 };
	return html.replace(TAG_OR_PLACE, (found: string, tag?: string, before = '', piece?: string, behind = '') => {
		if (tag) {
			const name = tag.toLowerCase();
			if (name === 'a' || name === 'p') open[name] = Math.max(0, open[name] + (found.startsWith('</') ? -1 : 1));
			return found.replace(PLACE_IN_TAG, '•••');
		}
		const words = draw(Number(piece), open.a > 0);
		if (words === undefined) return found;
		const covered = `${COVER}${holdPictures(words)}</span>`;
		if (!/^<p(?:re)?\b/i.test(words)) return before + covered + behind;
		// A block ends the paragraph it begins in, and every cover that began there: this one has to begin after it.
		return open.p > 0 ? `</p>${covered}<p>` : covered;
	});
}

/** Where a picture in hidden words keeps its address, so that the browser does not load it before they are open. */
export const HELD_SRC = 'data-held-src';
const PICTURE_TAG = /<img\b(?:[^>"]|"[^"]*")*>/gi;
const ATTRIBUTE = /\s([^\s=>"]+)="[^"]*"/g;
const moveAddress = (html: string, from: string, to: string): string => html.replace(PICTURE_TAG, (tag) =>
	tag.replace(ATTRIBUTE, (found, name: string) => (name === from ? ` ${to}${found.slice(1 + from.length)}` : found)));

/** Cleaned words as they stand under a cover, and as they stand once they are open. */
export const holdPictures = (html: string): string => moveAddress(html, 'src', HELD_SRC);
const showPictures = (html: string): string => moveAddress(html, HELD_SRC, 'src');

/** The same on a page that opens its hidden words where they stand. */
export function loadHeld(opened: Element): void {
	for (const picture of opened.querySelectorAll(`img[${HELD_SRC}]`)) {
		picture.setAttribute('src', picture.getAttribute(HELD_SRC)!);
		picture.removeAttribute(HELD_SRC);
	}
}

/** How many covers a drawn message has. */
export const coversIn = (html: string): number => html.split(COVER).length - 1;

/** Plain words as HTML, with a cover over each hidden piece. */
export function coveredText(text: string): string {
	const { plain, asTyped } = takeSigns(text);
	const html = (words: string) => plainHtml(asTyped(words));
	return mapPieces(plain, ({ words }) => coveredHtml(html(words)), html);
}
export const plainHtml = (words: string): string => words.replace(/&/g, '&amp;').replace(/</g, '&lt;');
export const coveredHtml = (html: string): string => `${COVER}${html}</span>`;

/** The name of a message for its covers. Its words are part of it, so that an edit covers all of them again. */
export function coverName(messageId: string, words: string): string {
	let sum = 0;
	for (let at = 0; at < words.length; at++) sum = (Math.imul(sum, 31) + words.charCodeAt(at)) | 0;
	return `${messageId}/${(sum >>> 0).toString(36)}`;
}

/** Under which name spoilers.ts remembers that a piece is open. */
export const pieceKey = (messageId: string, piece: number): string => `${messageId}/${piece}`;

const inAttribute = (value: string): string => value.replace(/[&"<>]/g, (sign) => `&#${sign.charCodeAt(0)};`);

/**
 * closed: a button that opens this piece. open: a press beside its links closes it again.
 * covered: the whole message has a cover, and that one is the button. shown: nothing left to press,
 * because the whole message was opened or this person sees everything.
 */
export type PieceState = 'closed' | 'open' | 'covered' | 'shown';

/**
 * A drawn message with its covers as they stand now, so that the list opens the one that was pressed
 * (MessageList.svelte) and the keyboard reaches it. An open piece is no button: its links take their
 * own press.
 */
export function dressCovers(html: string, messageId: string, stateOf: (piece: number) => PieceState, label: string): string {
	const [before, ...pieces] = html.split(COVER);
	return before + pieces.map((words, piece) => {
		const state = stateOf(piece);
		const covers = `data-spoiler="true" data-covers="${inAttribute(pieceKey(messageId, piece))}"`;
		// Only pictures of this piece are held back here: those behind it, outside any cover, never were.
		if (state === 'shown') return `<span class="spoiler revealed" data-spoiler="false">${showPictures(words)}`;
		if (state === 'open') return `<span class="spoiler revealed" ${covers} tabindex="-1">${showPictures(words)}`;
		if (state === 'covered') return `<span class="spoiler" ${covers}>${words}`;
		return `<span class="spoiler" ${covers} role="button" tabindex="0" title="${inAttribute(label)}" aria-label="${inAttribute(label)}">${words}`;
	}).join('');
}
