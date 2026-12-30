/**
 * Where a message hides words between ||marks||. markdown.ts draws a cover over each piece, and what
 * hangs below a message (the card of a link, of a linked page) asks here which words are still
 * covered. Both read the message in this one way, so the third cover is the third piece.
 */
import type { MessageEntity } from './socket-types';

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
		const token = `WABI_ENTITY_${index}_${entity.targetId.toUpperCase()}`;
		out += text.slice(cursor, entity.start) + token;
		chips.push({ token, original: text.slice(entity.start, entity.end), entity });
		cursor = entity.end;
	});
	return { text: out + text.slice(cursor), chips };
}

/** A command that hides a message puts marks around every line, those of a block of code too. */
const withoutLineMarks = (code: string): string =>
	(/^`{3,}[^\n]*\|\|\n(?:.*\n)*\|\|`{3,}$/.test(code) ? code.replace(/^\|\||\|\|$/gm, '') : code);

/** Where the blanks, and the > of a quote, in front of `at` begin. */
function beforeBlanks(text: string, at: number): number {
	let from = at;
	while (/[\s>]/.test(text.charAt(from - 1))) from--;
	return from;
}

/** Whether the ``` at `at` stand behind marks that begin something hidden. In "||a||" the second marks end it, and so do those behind a hidden block. */
function isHidden(text: string, at: number): boolean {
	const marks = beforeBlanks(text, at) - 2;
	if (!text.startsWith('||', marks)) return false;
	const before = beforeBlanks(text, marks);
	if (text.endsWith('\n_X', before)) return !text.startsWith('||', beforeBlanks(text, text.lastIndexOf('WABI_CODE_', before)) - 2);
	return text.slice(text.lastIndexOf('\n', marks - 1) + 1, marks).replace(/`[^`\n]+`/g, '').split('||').length % 2 === 1;
}

/** Whether the ``` at `at` end a block above them: its last line may end with ||, as in "if (a ||". */
function endsBlock(text: string, at: number): boolean {
	const line = text.slice(text.lastIndexOf('\n', beforeBlanks(text, at) - 1) + 1, at);
	return /\p{L}.*\n/u.test(line) && text.slice(0, at).split('```').length % 2 === 0;
}

/** Blocks of code (``` ... ```) first, then `code` in a line, as they are drawn. */
export function takeCode(text: string): { text: string; code: TakenOut[] } {
	const code: TakenOut[] = [];
	const take = (original: string): string => {
		// A block of several lines keeps a line end, so that what ends with its line does not reach over it.
		const token = `WABI_CODE_${code.length}${original.includes('\n') ? '\n' : ''}_X`;
		code.push({ token, original: withoutLineMarks(original) });
		return token;
	};
	if (!text.includes('`')) return { text, code };
	const out = text
		// `` ``` `` in a line is somebody writing about blocks
		.replace(/(?<!`)``(?!`)[^\n]*?[^`\n]``(?!`)/g, take)
		// A block of ```` may hold the ``` of another one. First the hidden ones: a block above them that has no
		// end would end where they begin, and leave them there to read.
		.replace(/(?=````)(?<=\|\|[\s>]*)(`{4,})(?!`|[\s>]*\|\|)(?:(?:(?!\1)[\s\S])+\1`*|(?:(?!\1)[\s\S])+?`{3,})(?=[\s>]*\|\|)/g, (block: string, _signs: string, at: number, all: string) =>
			(isHidden(all, at) ? take(block) : block))
		.replace(/(?<!`)(`{4,})(?!`)(?:(?!\|\|[\s>]*WABI_CODE_\d+\n)[\s\S])*?\1`*/g, (block: string, _signs: string, at: number, all: string) =>
			(isHidden(all, at) ? block : take(block)))
		// the same with ```
		.replace(/(?=```)(?<=\|\|[\s>]*)`{3,}(?!`|[\s>]*\|\|)(?:(?!```)[\s\S])+`{3,}(?=[\s>]*\|\|)/g, (block: string, at: number, all: string) =>
			(isHidden(all, at) ? take(block) : block))
		// A hidden one that nobody ended goes as far as its marks: the last ones, or with more code below the first that end a line.
		.replace(/(?=```)(?<=\|\|[\s>]*)`{3,}(?!`|[\s>]*\|\|)(?:(?!```)[\s\S])+/g, (rest: string, at: number, all: string) => {
			const end = at + rest.length < all.length ? rest.search(/\|\|[ \t\r]*$/m) : rest.lastIndexOf('||');
			return end > 0 && isHidden(all, at) && !endsBlock(all, at) ? take(rest.slice(0, end)) + rest.slice(end) : rest;
		})
		.replace(/`{3,}(?:(?!\|\|[\s>]*WABI_CODE_\d+\n)[\s\S])*?`{3,}/g, take)
		.replace(/`[^`\n]+`/g, take);
	return { text: out, code };
}

/**
 * TeX, before Markdown mangles its _, * and \\: $$...$$, $...$, \\[...\\], \\(...\\) and
 * \\begin{env}...\\end{env}. Code comes first.
 */
export function takeMath(text: string): { text: string; math: Formula[] } {
	const math: Formula[] = [];
	const take = (displayMode: boolean) => (original: string, tex: string): string => {
		const token = `WABIMATH${math.length}X`;
		math.push({ token, original, tex, displayMode });
		return token;
	};
	const out = text
		// $$...$$ over several lines, not greedy
		.replace(/\$\$([\s\S]+?)\$\$/g, take(true))
		.replace(/\\\[([\s\S]+?)\\\]/g, take(true))
		.replace(/\\begin\{([a-zA-Z*]+)\}([\s\S]*?)\\end\{\1\}/g, (whole) => take(true)(whole, whole))
		.replace(/\\\(([\s\S]+?)\\\)/g, take(false))
		// $...$ in one line, with no blank inside its signs, so that $5 and $6 stay prices
		.replace(/(?<![\\$])\$([^\s$][^$\n]*?[^\s$])\$(?!\$)/g, take(false))
		.replace(/(?<![\\$])\$([^\s$])\$(?!\$)/g, take(false));
	return { text: out, math };
}

/** The last one first, so that a token inside another one is found. */
export const putBack = (text: string, taken: readonly TakenOut[]): string =>
	(text.includes('WABI') ? taken.reduceRight((out, { token, original }) => out.split(token).join(original), text) : text);

/** One line of words, or a block of code alone between the marks. In a quote its > may stand between them. */
const PIECE = /\|\|[\s>]*(WABI_CODE_\d+\n_X)[\s>]*\|\||\|\|(.+?)\|\|/g;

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
	const { text: withoutChips, chips } = takeChips(text, entities);
	const { text: withoutCode, code } = takeCode(withoutChips);
	const { text: plain, math } = takeMath(withoutCode);
	let count = 0;
	mapPieces(plain, () => { count++; return ''; });
	const shown = mapPieces(plain, ({ words, index }) => (isOpen(index, count) ? words : instead));
	return {
		text: putBack(putBack(putBack(shown, math), code), chips),
		entities: chips.filter(({ token }) => shown.includes(token)).map(({ entity }) => entity)
	};
}

/** A text for a quote, a list or a search, with ••• for what it hides. */
export const veiled = (text: string): string => shownWords(text, [], () => false, '•••').text;

/** `text` without its code and formulas, and the way back. */
function takeSigns(text: string): { plain: string; asTyped: (part: string) => string } {
	const { text: withoutCode, code } = takeCode(text);
	const { text: plain, math } = takeMath(withoutCode);
	return { plain, asTyped: (part) => putBack(putBack(part, math), code) };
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
	return pieces.length === 0 ? { held: text, whole: (part) => part }
		: { held: asTyped(held), whole: (part) => part.replace(/<wabi-hidden (\d+)>/g, (place, piece) => pieces[piece] ?? place) };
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
export const placeOf = (piece: number): string => `<wabi-hidden ${piece}>`;
export const holdsPlace = (text: string): boolean => text.includes('<wabi-hidden ');
/** The place of a block of code, as the lines of a block that says nothing else: it stands where the block would, and ends the same lines above it. */
export const placeOfBlock = (piece: number): string[] => [`\`\`\`${placeOf(piece)}`, '```'];
/**
 * What hidden words may hold: only what stands in a line, and no link in a link. The browser moves
 * anything else out of the paragraph or the link around it, and so out of its cover.
 */
export const tagsInPiece = (inLink: boolean): string[] =>
	['br', 'strong', 'em', 'u', 's', 'del', 'code', 'img', 'span', 'small', ...(inLink ? [] : ['a'])];
/** A tag as a cleaned page writes it, or a place, with the ``` of `placeOfBlock` where Markdown took them for words. */
const TAG_OR_PLACE = /<\/?([a-z][^\s>]*)(?: [^\s=>]+="[^"]*")*>|(```)?&lt;wabi-hidden (\d+)&gt;(\s*```)?/gi;

/**
 * Puts each piece under its cover. `html` is drawn and cleaned, and `draw` draws and cleans a piece on
 * its own: a star, a link or a tag that begins before a piece and ends in it would close the cover
 * early, and the rest of the piece would stand there to read. In a tag, as the words of a picture or
 * a tooltip, nothing can be covered.
 */
export function putPieces(html: string, draw: (piece: number, inLink: boolean) => string | undefined): string {
	let inLink = false;
	let inParagraph = false;
	return html.replace(TAG_OR_PLACE, (found: string, tag?: string, before = '', piece?: string, behind = '') => {
		if (tag) {
			const begins = !found.startsWith('</');
			if (/^a$/i.test(tag)) inLink = begins;
			if (/^p$/i.test(tag)) inParagraph = begins;
			return found.replace(/(?:<|&lt;)wabi-hidden \d+(?:>|&gt;)/g, '•••');
		}
		const words = draw(Number(piece), inLink);
		if (words === undefined) return found;
		const covered = `${COVER}${words}</span>`;
		if (!/^<p(?:re)?\b/i.test(words)) return before + covered + behind;
		// A block ends the paragraph it begins in, and every cover that began there: this one has to begin after it.
		return inParagraph ? `</p>${covered}<p>` : covered;
	});
}

/** How many covers a drawn message has. */
export const coversIn = (html: string): number => html.split(COVER).length - 1;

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
	let piece = 0;
	return html.replaceAll(COVER, () => {
		const state = stateOf(piece);
		const covers = `data-spoiler="true" data-covers="${inAttribute(pieceKey(messageId, piece++))}"`;
		if (state === 'shown') return '<span class="spoiler revealed" data-spoiler="false">';
		if (state === 'open') return `<span class="spoiler revealed" ${covers} tabindex="-1">`;
		if (state === 'covered') return `<span class="spoiler" ${covers}>`;
		return `<span class="spoiler" ${covers} role="button" tabindex="0" title="${inAttribute(label)}" aria-label="${inAttribute(label)}">`;
	});
}
