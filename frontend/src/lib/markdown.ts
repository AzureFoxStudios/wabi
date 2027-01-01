import { shownUrl } from './fileLinks/uploadLinkStore';
import { marked, Marked, Renderer, Tokenizer, type TokenizerAndRendererExtension, type Tokens } from 'marked';
// Prism grammar components are loaded by $lib/prism (see that module for why
// they must not be statically imported here).
import Prism from '$lib/prism';
import DOMPurify from 'dompurify';
import { neutralizeRemoteMediaHtml } from '$lib/privacy/remoteMedia';
import katex from 'katex';
// Phase 4 boot optimization: these stylesheets ship with THIS module (off the
// login boot path) instead of +layout.svelte's eager graph.
import 'katex/dist/katex.min.css';
import '$lib/prism-theme.css';
import { emojis } from './emoji-store';
import { builtInEmojiUrl } from './builtInEmoji';
import type { MessageEntity } from './socket-types';
import { standardEmoji } from './emojiShortcodes';
import { readableCodeReferences } from './codeReferences';
import { readTable } from './messageTables';
import { BLOCK, holdsPlace, holdUnderCovers, mapPieces, placeOf, placeOfBlock, putBack, putPieces, STAND_IN, tagsInPiece, takeChips, takeCode, takeMath, type Chip, type Formula } from './hiddenWords';

// Emote store (will be populated from server)
export const emotes = new Map<string, {
  name: string;
  url: string;
  type: 'static' | 'animated';
  uploadedBy: string;
  timestamp: number;
}>();

const MARKDOWN_RENDER_CACHE_LIMIT = 1500;
const markdownRenderCache = new Map<string, string>();
let emojiCacheVersion = 0;
let emoteCacheVersion = 0;
let emojiByName = new Map<string, { name: string; url: string }>();

function clearMarkdownRenderCache(): void {
	markdownRenderCache.clear();
}

function pruneMarkdownRenderCache(): void {
	while (markdownRenderCache.size > MARKDOWN_RENDER_CACHE_LIMIT) {
		const oldestKey = markdownRenderCache.keys().next().value;
		if (!oldestKey) break;
		markdownRenderCache.delete(oldestKey);
	}
}

emojis.subscribe((list) => {
	emojiCacheVersion += 1;
	clearMarkdownRenderCache();
	const next = new Map<string, { name: string; url: string }>();
	for (const e of list) {
		// A sticker does not take the name of an emoji away.
		if (e.type === 'sticker' && next.has(e.name)) continue;
		next.set(e.name, e);
	}
	emojiByName = next;
});

// Configure marked
marked.setOptions({
  breaks: true,
  gfm: true,
});

// Language aliases for common abbreviations
const languageAliases: Record<string, string> = {
  'js': 'javascript',
  'ts': 'typescript',
  'py': 'python',
  'rb': 'ruby',
  'sh': 'bash',
  'yml': 'yaml',
  'md': 'markdown',
  'c++': 'cpp',
  'csharp': 'csharp',
  'c#': 'csharp',
  'golang': 'go',
  'rs': 'rust',
};

/** Every element name of HTML, and `image`, which browsers read as `img`. A person who writes <name> or List<String> means the words. */
const HTML_ELEMENTS = new Set(('a abbr address area article aside audio b base bdi bdo big blockquote body br button canvas caption center cite code col colgroup '
	+ 'data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure font footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html '
	+ 'i iframe image img input ins kbd label legend li link main map mark math menu meta meter nav noscript object ol optgroup option output p param picture pre progress '
	+ 'q rp rt ruby s samp script search section select slot small source span strike strong style sub summary sup svg table tbody td template textarea tfoot th thead '
	+ 'time title tr track tt u ul var video wbr').split(' '));

/**
 * What looks like a tag and is none stays readable. A name is taken whole, and a tag ends before the
 * next one begins: otherwise a message of very many `<` stops the page of everybody who sees it.
 */
export const unknownTagsAsText = (html: string): string => html.replace(/<\/?(?=([a-z][\w-]*))\1[^<>]*>/gi,
	(tag, name) => (HTML_ELEMENTS.has(name.toLowerCase()) ? tag : escapeHtml(tag)));

// Custom renderer for code blocks with syntax highlighting
const renderer = {
  /** The sanitizer drops a tag it does not know and says nothing: what is no HTML stays readable. */
  html(token: any) {
    return unknownTagsAsText(String(token.text));
  },
  /** A form field does not pass the sanitizer, and done and open tasks would look alike. */
  checkbox(token: any) {
    return token.checked ? '☑ ' : '☐ ';
  },
  code(token: any) {
    const code = token.text;
    let lang = token.lang;
    // The block that holds the place of a hidden one is not there itself.
    if (!code && holdsPlace(lang ?? '')) return escapeHtml(lang);

    // Map common aliases to full language names
    if (lang && languageAliases[lang.toLowerCase()]) {
      lang = languageAliases[lang.toLowerCase()];
    }

    // Code with no end reaches over hidden words. Colored, their place would fall apart.
    if (lang && Prism.languages[lang] && !holdsPlace(code)) {
      try {
        const highlighted = Prism.highlight(code, Prism.languages[lang], lang);
        return `<pre class="language-${lang}"><code class="language-${lang}">${highlighted}</code></pre>`;
      } catch (e) {
        console.error('Prism highlighting failed for', lang, ':', e);
        return `<pre class="language-${lang}"><code class="language-${lang}">${escapeHtml(code)}</code></pre>`;
      }
    }
    return `<pre><code>${escapeHtml(code)}</code></pre>`;
  },
  link(this: any, token: any) {
    const href = token?.href || '';
    const title = token?.title ? ` title="${escapeHtml(String(token.title))}"` : '';
    // An address that is its own words is no Markdown.
    const text = token.autolink || !token.text ? escapeHtml(token.text || href) : this.parser.parseInline(token.tokens);
    // The words alone, as a link would show them.
    if (!isSafeUrl(href)) return text;
    return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer"${title}>${text}</a>`;
  }
};

marked.use({ renderer });

/**
 * Where a line that matches `line` ends the paragraph `src` begins with. It looks no further than that
 * paragraph: marked asks at every one, and a long page would be read to its end each time.
 */
function endsParagraphAt(src: string, line: RegExp): number | undefined {
  const blank = src.indexOf('\n\n');
  return line.exec(blank < 0 ? src : src.slice(0, blank))?.index;
}

/** `-# words` at the start of a line is small, quiet text under or between the rest. */
const subtext: TokenizerAndRendererExtension = {
  name: 'subtext',
  level: 'block',
  // Lets the line end the paragraph above it, with no blank line between.
  start: (src: string) => endsParagraphAt(src, /\n {0,3}-#[ \t]+\S/),
  tokenizer(src: string) {
    const match = /^ {0,3}-#[ \t]+(\S[^\n]*)(?:\n|$)/.exec(src);
    if (!match) return undefined;
    return { type: 'subtext', raw: match[0], tokens: this.lexer.inlineTokens(match[1].trimEnd()) };
  },
  renderer(token: Tokens.Generic) {
    return `<small class="md-subtext">${this.parser.parseInline(token.tokens ?? [])}</small>\n`;
  }
};

const TIMESTAMP_STYLES: Record<string, Intl.DateTimeFormatOptions> = {
  t: { timeStyle: 'short' },
  T: { timeStyle: 'medium' },
  d: { dateStyle: 'short' },
  D: { dateStyle: 'long' },
  f: { dateStyle: 'long', timeStyle: 'short' },
  F: { dateStyle: 'full', timeStyle: 'short' }
};

/** "in 3 days", "2 hours ago": the largest unit that fits at least once. */
function relativeTime(date: Date): string {
  const seconds = (date.getTime() - Date.now()) / 1000;
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 31_536_000], ['month', 2_592_000], ['day', 86_400], ['hour', 3600], ['minute', 60]
  ];
  const [unit, size] = units.find(([, size]) => Math.abs(seconds) >= size) ?? ['second', 1];
  return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(Math.round(seconds / size), unit);
}

/** `<t:1735100000:R>` (Unix seconds) shows in each reader's own time zone. */
const timestamp: TokenizerAndRendererExtension = {
  name: 'timestamp',
  level: 'inline',
  tokenizer(src: string) {
    const match = /^<t:(-?\d{1,13})(?::([tTdDfFR]))?>/.exec(src);
    if (!match) return undefined;
    const date = new Date(Number(match[1]) * 1000);
    // Past what a Date can hold: leave it as written.
    if (Number.isNaN(date.getTime())) return undefined;
    return { type: 'timestamp', raw: match[0], date, style: match[2] ?? 'f' };
  },
  renderer(token: Tokens.Generic) {
    const full = new Intl.DateTimeFormat(undefined, TIMESTAMP_STYLES.F).format(token.date);
    const shown = token.style === 'R'
      ? relativeTime(token.date)
      : new Intl.DateTimeFormat(undefined, TIMESTAMP_STYLES[token.style]).format(token.date);
    return `<span class="md-timestamp" title="${escapeHtml(full)}">${escapeHtml(shown)}</span>`;
  }
};

/** Chat only: `__words__` is underline. In documents it stays Markdown's bold. */
const underline: TokenizerAndRendererExtension = {
  name: 'underline',
  level: 'inline',
  tokenizer(src: string, tokens) {
    const match = /^__(?!_)((?:[^\n]|\n(?!\n))+?)__(?![\p{L}\p{N}_])/u.exec(src);
    // Inside a word, as in snake__case__, the underscores are part of the name.
    if (!match || /[\p{L}\p{N}]$/u.test(tokens.at(-1)?.raw ?? '')) return undefined;
    return { type: 'underline', raw: match[0], tokens: this.lexer.inlineTokens(match[1]) };
  },
  renderer(token: Tokens.Generic) {
    return `<u>${this.parser.parseInline(token.tokens ?? [])}</u>`;
  }
};

/** Chat only: `>>> ` quotes everything to the end of the message. */
const quoteRest: TokenizerAndRendererExtension = {
  name: 'quoteRest',
  level: 'block',
  start: (src: string) => endsParagraphAt(src, /\n {0,3}>>>[ \t]/),
  tokenizer(src: string) {
    const match = /^ {0,3}>>>[ \t]+([\s\S]+)$/.exec(src);
    if (!match) return undefined;
    return { type: 'quoteRest', raw: match[0], tokens: this.lexer.blockTokens(match[1], []) };
  },
  renderer(token: Tokens.Generic) {
    return `<blockquote>\n${this.parser.parse(token.tokens ?? [])}</blockquote>\n`;
  }
};

/** The most table cells one chat message draws. A larger table is shown as it was written. */
const CHAT_TABLE_CELLS = 3000;
/** Set for one parse: how many cells may still be drawn. */
let cellsLeft = CHAT_TABLE_CELLS;

/** Chat only. A row may leave cells out, so a few characters could ask for very many of them. */
const chatTable = {
  table(this: any, src: string) {
    const found = readTable(src);
    if (!found) return undefined;
    const raw = src.slice(0, found.end);
    const cells = found.columns * (found.rows + 1);
    if (cells > cellsLeft || cells > 200 + 2 * found.pipes) {
      return { type: 'code', raw: raw.trimEnd(), text: raw.trimEnd() } as unknown as Tokens.Table;
    }
    const token = Tokenizer.prototype.table.call(this, raw);
    if (token) cellsLeft -= cells;
    return token;
  }
};

/** Chat only: the table in a box that scrolls sideways, because a phone is narrower than most tables. */
const chatTableRenderer = {
  table(this: any, token: Tokens.Table) {
    const row = (cells: Tokens.TableCell[]) => `<tr>${cells.map((cell) => this.tablecell(cell)).join('')}</tr>`;
    const body = token.rows.length ? `<tbody>${token.rows.map(row).join('')}</tbody>` : '';
    return `<span class="md-table"><table><thead>${row(token.header)}</thead>${body}</table></span>\n`;
  },
  tablecell(this: any, cell: Tokens.TableCell) {
    const tag = cell.header ? 'th' : 'td';
    const classes = [cell.align === 'right' ? 'md-end' : cell.align === 'center' ? 'md-center' : '', cell.text.length > 24 || holdsPlace(cell.text) ? 'md-words' : ''].filter(Boolean).join(' ');
    return `<${tag}${classes ? ` class="${classes}"` : ''}>${this.parser.parseInline(cell.tokens)}</${tag}>`;
  }
};

/**
 * The parsers for parseMessage: documents (wiki, forum, journal) and chat. Both are separate
 * from the shared `marked`, which the Word export also reads tokens from and would not know
 * these tokens.
 */
// Leave Markdown syntax, link destinations, image attributes and code to the parser.
// The renderer receives just the visible prose and still goes through the usual sanitizer.
function renderEmoteText(this: Renderer, token: Tokens.Text | Tokens.Escape | Tokens.Tag): string | false {
	if (token.type !== 'text' || token.tokens || token.escaped || !token.text.includes(':')) return false;
	const escaped = Renderer.prototype.text.call(this, token);
	let previousEnd = -1;
	return escaped.replace(/:(custom\/)?([a-zA-Z0-9_+-]+):/g, (match, explicit, emoteName, at: number) => {
		if (at !== previousEnd && /[\w:/]/.test(escaped.charAt(at - 1))) return match;
		const standard = !explicit && standardEmoji(emoteName);
		const emote = emotes.get(emoteName);
		const emojiUrl = emojiByName.get(emoteName)?.url ?? builtInEmojiUrl(emoteName);
		const url = emote?.url ?? emojiUrl;
		if (!standard && (!url || !isSafeUrl(url))) return match;
		previousEnd = at + match.length;
		if (standard) return standard;
		const style = emote ? (emote.type === 'animated' ? 'emote emote-animated' : 'emote') : 'emoji-inline';
		return '<img src="' + escapeHtml(shownUrl(url!)) + '" alt="' + match + '" class="' + style + '" title="' + match + '">';
	});
}

export const documentMarked = new Marked({ breaks: true, gfm: true });
documentMarked.use({ renderer: { ...renderer, text: renderEmoteText } }, { extensions: [subtext, timestamp] });
export const messageMarked = new Marked({ breaks: true, gfm: true });
messageMarked.use({ renderer: { ...renderer, text: renderEmoteText } }, { renderer: chatTableRenderer, tokenizer: chatTable, extensions: [subtext, timestamp, underline, quoteRest] });

/**
 * Parse markdown and replace emotes
 */
function escapeHtml(value: string): string {
	return value
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

const SAFE_URL_PROTOCOLS = /^(https?:|mailto:|tel:|#|\/)/i;

function isSafeUrl(url: string): boolean {
	const trimmed = url.trim();
	if (!trimmed) return false;
	return SAFE_URL_PROTOCOLS.test(trimmed);
}

/** @everyone, @here and @all call whoever reads them. */
export const mentionsEverybody = (name: string): boolean => /^(everyone|here|all)$/i.test(name);

/** The class of a mention that calls the person reading, as Activity counts them (notificationDisplay.ts). */
function selfMention(name: string, reader?: string): string {
	return reader && (mentionsEverybody(name) || name.toLowerCase() === reader.toLowerCase()) ? ' mention-token-self' : '';
}

/** Each formula drawn where its word stands. `typed` is the way back to what somebody typed. */
function renderMath(html: string, math: Formula[], typed: (part: string) => string): string {
	const drawn = new Map(math.map(({ token, tex, displayMode }) => {
		const source = typed(tex);
		let rendered: string;
		try {
			rendered = katex.renderToString(source, {
				throwOnError: false,
				displayMode,
				output: 'html',
				strict: 'ignore'
			});
		} catch {
			rendered = `<code class="katex-error">${escapeHtml(source)}</code>`;
		}
		return [token, rendered] as const;
	}));
	// KaTeX injects AFTER DOMPurify so inline styles/spans are not stripped
	return html.replace(STAND_IN, (token) => drawn.get(token) ?? token);
}

/** A tag, also one that somebody typed. No tag holds another one, so that very many `<` are looked at once each. */
const TAG = /<\/?[a-z][^<>"]*(?:"[^"]*"[^<>"]*)*>/gi;

const OBJECT_LABELS: Record<string, string> = { gallery_work: 'Gallery', forum_post: 'Forum', wiki_page: 'Wiki', place: 'Map' };

/** What somebody picked from a list, as the chip that opens it. */
function chipHtml({ entity, original }: Chip, reader?: string): string {
	const { kind } = entity;
	const shown = OBJECT_LABELS[kind] ? `${OBJECT_LABELS[kind]} · ${entity.label}` : entity.displayText || original || entity.label;
	const place = kind === 'place'
		? `data-place-id="${escapeHtml(entity.targetId)}" ` +
			`data-place-layer-id="${escapeHtml(entity.layerId || '')}" ` +
			`data-place-poi-id="${escapeHtml(entity.poiId || '')}" ` +
			`data-place-name="${escapeHtml(entity.label)}" `
		: '';
	return `<span class="mention-token mention-token-${kind}${kind === 'user' ? selfMention(entity.targetId, reader) : ''}" ${place}` +
		`data-ref-kind="${escapeHtml(kind)}" ` +
		`data-ref-id="${escapeHtml(entity.targetId)}" ` +
		`data-ref-label="${escapeHtml(entity.label)}">` +
		`${escapeHtml(shown)}</span>`;
}

/** What a quote or a list puts in front of a line. */
const LINE_SIGNS = /^(?:[ \t]*(?:>|(?:[*+-]|\d{1,9}[.)])(?=[ \t])))*[ \t]*/;

/**
 * The lines of a block of code, from ```js to ```, without the signs of the quote or list it stands in:
 * `signs`, as far as they were typed there too. What is left in front of the code is its own.
 */
function blockLines(block: string, signs: string): string[] {
	const [first, ...lines] = block.split('\n');
	// The closing ``` stand on a line of their own, behind the code or, in a hidden block, nowhere.
	const [, last, end] = /^([\s\S]*?)(`{3,})?$/.exec(lines.pop()!)!;
	const alone = !/[^\s>]/.test(last);
	let code = !alone ? [...lines, last] : end ? [...lines, `${last}\``] : lines;
	const quoted = (line: string) => /^[ \t]*>/.test(line);
	for (let depth = signs.split('>').length; depth > 1; depth--) {
		if (!code.every((line) => !line.trim() || quoted(line)) && !(alone && quoted(last))) break;
		code = code.map((line) => line.replace(/^[ \t]*>[ \t]?/, ''));
	}
	// The blank behind a > is part of the sign.
	const room = signs.length - signs.lastIndexOf('>') - (signs.includes('>') ? 2 : 1);
	if (room > 0) {
		code = code.map((line) => line.replace(/^[ \t]+/, (blanks) => blanks.replace(/\t/g, '    ')));
		const typed = code.reduce((least, line) => (line.trim() ? Math.min(least, line.search(/\S/)) : least), room);
		code = code.map((line) => line.slice(typed));
	}
	if (alone && end) code.pop();
	return [first, ...code, /^`+/.exec(first)![0]];
}

/**
 * Puts the blocks of code back, each on lines of its own as in Discord, and its closing ``` too. Words
 * beside a block go to another line, or Markdown takes them for code, and the code for words. Every line of
 * a block gets the signs of the quote or list it stands in: a line without them would end that, and all that
 * follows would be code. Of a hidden block only its place goes there: `hide` keeps the block and says which.
 */
function putBlocksBack(text: string, typed: (part: string) => string, chat: boolean, hide: (token: string, block: string) => number | undefined): string {
	let out = '';
	let next = '';
	for (const [at, part] of text.split(new RegExp(`(${BLOCK})`)).entries()) {
		if (at % 2 === 0) {
			// marked loses the line right below a quote in a quote that ends with a block.
			if (/>.*>/.test(next) && /^\r?\n[ \t]*[^\s>]/.test(part)) out += '\n';
			out += (/^.*\S/.test(part) ? next : '') + part;
			next = '';
			continue;
		}
		const line = out.slice(out.lastIndexOf('\n') + 1);
		const [own] = LINE_SIGNS.exec(line)!;
		// The same place in the next line. In a message `>>> ` stands once for all of them.
		const signs = (chat ? own.replace(/>>>[ \t]+/, '') : own).replace(/\t/g, (_tab, at: number) => ' '.repeat(4 - (at % 4))).replace(/[^\s>]/g, ' ');
		next = `\n${signs}`;
		const lines = blockLines(typed(part), signs);
		const piece = hide(part, lines.join('\n'));
		if (piece !== undefined && line.includes('|')) {
			// A row of a table is one line.
			out += placeOf(piece);
			next = '';
		} else out += (line === own ? '' : next) + (piece === undefined ? lines : placeOfBlock(piece)).join(next);
	}
	return out;
}

/** What a message may hold once it is drawn. */
const MESSAGE_HTML = {
	ALLOWED_TAGS: [
		'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption',
		'p',
		'br',
		'strong',
		'em',
		'u',
		's',
		'del',
		'code',
		'pre',
		'a',
		'img',
		'blockquote',
		'ul',
		'ol',
		'li',
		'h1',
		'h2',
		'h3',
		'h4',
		'h5',
		'h6',
		'hr',
		'span',
		'small'
	],
	ALLOWED_ATTR: [
		'href',
		'src',
		'alt',
		'class',
		'title',
		'target',
		'rel',
		'data-spoiler',
		'data-place-id',
		'data-place-layer-id',
		'data-place-poi-id',
		'data-place-name',
		'data-ref-kind',
		'data-ref-id',
		'data-ref-label'
	],
	FORBID_TAGS: ['style', 'script'],
	FORBID_ATTR: ['style', 'onerror', 'onload']
};

export type ParseMessageOptions = {
	/** A document (wiki, forum, journal): its own Markdown, and tables that fit the page. Chat draws a table in a box that scrolls. */
	allowTables?: boolean;
	/**
	 * false: after sanitizing, every element that would fetch from a host other than this Wabi
	 * server becomes a plain link (privacy/remoteMedia.ts). Used for content that stays on the
	 * device (privacy/contentEgress.ts). Custom emoji served by this server still render.
	 */
	remoteImages?: boolean;
	/** The name of the person reading: a mention of them stands out (`mention-token-self`). */
	reader?: string;
};

export function parseMessage(text: string, entities: MessageEntity[] = [], options: ParseMessageOptions = {}): string {
	const remoteImages = options.remoteImages !== false;
	const cacheKey = `${emojiCacheVersion}:${emoteCacheVersion}:${options.allowTables ? 'tables' : 'chat'}:${remoteImages ? 'img' : 'noimg'}:${options.reader ?? ''}:${text}:${entities.length > 0 ? JSON.stringify(entities) : ''}`;
	const cached = markdownRenderCache.get(cacheKey);
	if (cached !== undefined) {
		markdownRenderCache.delete(cacheKey);
		markdownRenderCache.set(cacheKey, cached);
		return cached;
	}

	// What was picked, code and formulas step aside while the marks in the words are read: a $, a # or
	// a || in code is code.
	const { text: withoutChips, chips } = takeChips(text, entities);
	const { text: withoutCode, code } = takeCode(withoutChips);
	const { text: withoutMath, math } = takeMath(withoutCode);
	// A ` that begins no code finds no partner in Markdown either.
	const plain = putBack(code.filter(({ original }) => original === '`').map(({ token }) => ({ token, original: '\\`' })))(withoutMath);
	const codeBack = putBack(code);
	const asTyped = putBack([...chips, ...code, ...math]);

	// Clickable @name and #channel (no space after #, so not a markdown header). A name may stand right
	// after a star or a bar that has a second one behind it, as in *@mira waves*: the server reads it as a
	// mention there too. In "*@example.com" there is no name.
	// MessageList routes data-ref-kind=channel → navigateToRef; name→id resolve stays there.
	const linked = (part: string) =>
		// The path as words: no sign in it is an emphasis, a mention or a room.
		readableCodeReferences(part, (path) => `<span class="code-reference">${path.replace(/[^\p{L}\p{N} ./-]/gu, (sign) => `&#${sign.codePointAt(0)};`)}</span>`)
			.replace(
				/(^|[\s(]|\*(?=[^*\n]*[^\s*]\*)|\|(?=[^|\n]*\|))@(everyone|here|all|[a-zA-Z0-9._-]{2,32})\b/g,
				(_match, prefix: string, mention: string) =>
					`${prefix}<span class="mention-token${selfMention(mention, options.reader)}">@${mention}</span>`
			)
			.replace(
				/(^|[\s(]|\*(?=[^*\n]*[^\s*]\*)|\|(?=[^|\n]*\|))#([a-zA-Z][a-zA-Z0-9._-]{0,31})\b/g,
				(_match, prefix: string, name: string) =>
					`${prefix}<span class="mention-token mention-token-channel" ` +
					`data-ref-kind="channel" ` +
					`data-ref-id="${escapeHtml(name)}" ` +
					`data-ref-label="#${escapeHtml(name)}">#${escapeHtml(name)}</span>`
			);
	// ||words|| can be clicked to reveal them. Each piece is drawn on its own and put in at the end, so that
	// nothing in it takes the marks for its own, nothing before it ends in it, and no line around it uncovers it.
	const pieces: string[] = [];
	/** Which of them are blocks of code, by what stands in for the block. */
	const hiddenBlocks = new Map<string, number>();
	text = mapPieces(plain, ({ words, index, block }) => {
		if (block) {
			hiddenBlocks.set(words, index);
			return words;
		}
		pieces[index] = codeBack(linked(words));
		return placeOf(index);
	}, linked);
	text = codeBack(putBlocksBack(text, codeBack, !options.allowTables, (token, block) => {
		const piece = hiddenBlocks.get(token);
		if (piece !== undefined) pieces[piece] = block;
		return piece;
	}));

	const parser = options.allowTables ? documentMarked : messageMarked;
	/** Markdown to HTML that is safe to show: the message, or one hidden piece of it with fewer tags allowed. */
	const draw = (words: string, pieceTags?: string[]): string => {
		let html: string;
		try {
			html = String(pieceTags ? parser.parseInline(words, { async: false }) : parser.parse(words, { async: false }));
		} catch (e) {
			console.error('Markdown parse error:', e);
			html = words; // Fallback to plain text
		}
		// In a tag, as the address of a link, a name or a formula is what was typed. Drawn, it would end the tag.
		if (chips.length > 0 || math.length > 0) html = html.replace(TAG, (tag) => tag.replace(STAND_IN, (token) => escapeHtml(asTyped(token))));
		for (const chip of chips) html = html.split(chip.token).join(chipHtml(chip, options.reader));
		// Sanitize HTML to prevent XSS (math still opaque tokens — safe plain text)
		return DOMPurify.sanitize(html, pieceTags ? { ...MESSAGE_HTML, ALLOWED_TAGS: pieceTags } : MESSAGE_HTML);
	};
	cellsLeft = CHAT_TABLE_CELLS;
	const around = draw(text);
	const blocks = new Set(hiddenBlocks.values());
	const clean = holdUnderCovers(pieces.length === 0 ? around : putPieces(around, (piece, inLink) =>
		(pieces[piece] === undefined ? undefined : draw(pieces[piece], blocks.has(piece) ? undefined : tagsInPiece(inLink)))));

	// Content kept on the device: on the parsed, sanitized DOM, anything that would fetch from
	// another host becomes a link (a regex before sanitizing can be bypassed by the parser).
	const kept = remoteImages ? clean : neutralizeRemoteMediaHtml(clean, { noAudioVideo: true });

	// 4) Inject trusted KaTeX HTML AFTER sanitize (keeps styles; no FORBID_ATTR widen)
	const withMath = math.length > 0 ? renderMath(kept, math, asTyped) : kept;

	// "5 minutes ago" goes stale, so it is worked out again each time.
	if (!/<t:-?\d+:R>/.test(cacheKey)) {
		markdownRenderCache.set(cacheKey, withMath);
		pruneMarkdownRenderCache();
	}
	return withMath;
}

/**
 * Add emote to the store
 */
export function addEmote(emote: {
  name: string;
  url: string;
  type: 'static' | 'animated';
  uploadedBy: string;
  timestamp: number;
}) {
  emotes.set(emote.name, emote);
	emoteCacheVersion += 1;
	clearMarkdownRenderCache();
}

/**
 * Remove emote from the store
 */
export function removeEmote(emoteName: string) {
  emotes.delete(emoteName);
	emoteCacheVersion += 1;
	clearMarkdownRenderCache();
}

/**
 * Get all emotes as array
 */
export function getAllEmotes() {
  return Array.from(emotes.values());
}

/**
 * Initialize emotes from server data
 */
export function initEmotes(serverEmotes: any[]) {
  emotes.clear();
  serverEmotes.forEach(emote => {
    emotes.set(emote.name, emote);
  });
	emoteCacheVersion += 1;
	clearMarkdownRenderCache();
}
