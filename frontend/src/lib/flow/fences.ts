// ---------------------------------------------------------------------------
// Where a flow map stands in a text, and how it reads where none can be drawn.
// No imports: message lists and previews use this before anything else of the
// flow maps is loaded, and most people never load the rest.
// ---------------------------------------------------------------------------

/** So many maps of one message are played. More than that is a wall, and stays what it is: lines. */
export const MOST_MAPS = 5;

export const hasFlow = (text: string): boolean => /(?:`{3}|~{3})[ \t]*flow(?:\s|$)/i.test(text);

const escape = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * For a Markdown renderer: the code block of a flow map, marked so that show.ts finds it. False for
 * any other language.
 */
export const flowBlock = (lang: string | undefined, code: string): string | false =>
	/^flow(?:\s|$)/i.test(lang ?? '') ? `<pre class="language-flow"><code>${escape(code)}</code></pre>` : false;

/** For a page that allows no classes: takes away every one but the mark of a flow map. */
export function onlyFlowClasses(root: ParentNode): void {
	for (const node of root.querySelectorAll('[class]')) if (node.tagName !== 'PRE' || node.className !== 'language-flow') node.removeAttribute('class');
}

export interface FlowSketch {
	title: string;
	about: string;
	/** The longest way through the map, for the small picture that stands there until it plays. */
	way: string[];
	/** Does it have big numbers, and more than one view? Then it is higher. */
	numbers: boolean;
	views: boolean;
}

/** The little that can be told without reading the whole map. */
export function sketchOf(whole: string): FlowSketch {
	// No map is longer than this (FLOW_LIMITS.text), so nobody has to look further.
	const source = whole.slice(0, 12_000);
	const head = (word: string) => source.match(new RegExp(`^[ \\t]*${word}:[ \\t]*(.+)$`, 'im'))?.[1].trim() ?? '';
	const next = new Map<string, Set<string>>();
	let lines = 0;
	for (const long of source.split('\n')) {
		// Names stand at the start. A line without an end must not hold anybody up.
		const line = long.slice(0, 400);
		if (!line.includes('->') || /^\s*[-*]\s/.test(line) || ++lines > 200) continue;
		const names = line.split(/:(?=(?:[^"]*"[^"]*")*[^"]*$)/)[0].split('->').map((name) => name.trim().replace(/^"(.*)"$/, '$1').slice(0, 40));
		for (let i = 0; i + 1 < names.length; i++) if (names[i] && names[i + 1]) next.set(names[i], (next.get(names[i]) ?? new Set()).add(names[i + 1]));
	}
	// How far it goes on from each part. Back at one that is still being asked for is a circle: that adds nothing.
	const on = new Map<string, string[]>();
	const from = (name: string, deep: number): string[] => {
		const known = on.get(name);
		if (known) return known;
		on.set(name, []);
		let best: string[] = [];
		if (deep < 40) for (const to of next.get(name) ?? []) {
			const way = from(to, deep + 1);
			if (way.length > best.length) best = way;
		}
		const way = [name, ...best].slice(0, 12);
		on.set(name, way);
		return way;
	};
	let way: string[] = [];
	for (const name of next.keys()) {
		const found = from(name, 0);
		if (found.length > way.length) way = found;
	}
	const has = (words: string) => new RegExp(`^[ \\t]*(?:${words})\\b`, 'im').test(source);
	return { title: head('title').slice(0, 120), about: head('about').slice(0, 300), way, numbers: has('number'), views: has('chart|row|loop|player') };
}

export interface FlowSpot {
	/** Where the fence starts and ends. */
	from: number;
	to: number;
	source: string;
	/** What stands in front of it: nothing, or the marks of a quote or a list. */
	lead: string;
}

/** The start of a line that may open a fence. No more than that, so that a line of ten thousand ~ is looked at once. */
const FENCE = /^((?:[ \t]|>|[-*+](?=[ \t])|\d{1,9}[.)](?=[ \t]))*)(`{3,}|~{3,})/;

/** A line without the marks of the quote or the list it stands in. Null when it stands outside. */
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

/** Every map in a text, in order. */
function blocks(text: string): FlowSpot[] {
	if (!hasFlow(text)) return [];
	const found: FlowSpot[] = [];
	const lines = text.split('\n');
	let at = 0;
	let open: (FlowSpot & { mark: string; flow: boolean; lines: string[] }) | null = null;
	const close = () => {
		if (open?.flow) found.push({ from: open.from, to: open.to, source: open.lines.join('\n'), lead: open.lead });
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
			if (start && !says.includes('`')) open = { from: at + start[1].length, to: at + line.length, source: '', lead: start[1], mark: start[2], flow: /^[ \t]*flow(?:\s|$)/i.test(says), lines: [] };
		}
		at += whole.length + 1;
	}
	close();
	return found;
}

const instead = (text: string, spots: readonly FlowSpot[], words: (spot: FlowSpot) => string): string => {
	let out = '';
	let at = 0;
	for (const spot of spots) {
		out += text.slice(at, spot.from) + words(spot);
		at = spot.to;
	}
	return out + text.slice(at);
};

/** For previews of one line: the title of the map in place of its lines. */
export const flowsAsWords = (text: string): string =>
	instead(text, blocks(text), ({ source }) => {
		const { title, way } = sketchOf(source);
		return title || way.slice(0, 5).join(' → ') || 'Flow map';
	});

/** The words around the maps. A map is looked at, not read, so it does not make a message long. */
export const outsideFlows = (text: string): string => instead(text, blocks(text).slice(0, MOST_MAPS), () => '');

/** The map somebody's cursor is in, or stands right behind. */
export const flowAt = (text: string, cursor: number): FlowSpot | null => blocks(text).find((one) => cursor >= one.from - one.lead.length && cursor <= one.to) ?? null;

/** The map with this title in a longer text. */
export const flowNamed = (text: string, title: string): FlowSpot | null => blocks(text).find((one) => title !== '' && sketchOf(one.source).title.toLowerCase() === title.toLowerCase()) ?? null;

/** A map as it is written into a message or a page. */
export function asBlock(source: string): string {
	// Longer than anything like it inside, so the map cannot end too early.
	const fence = '`'.repeat(Math.max(2, ...[...source.matchAll(/`+/g)].map(([run]) => run.length)) + 1);
	return `${fence}flow\n${source.trim()}\n${fence}`;
}

/** The lines of a map without the fence around them, as they come when a whole block is pasted. */
export function insideFence(text: string): string {
	const [only] = blocks(text);
	return only && !text.slice(0, only.from - only.lead.length).trim() && !text.slice(only.to).trim() ? `${only.source.trim()}\n` : text;
}

/** Puts something in place of a map, and keeps it in the quote or the list that one stood in. */
export const overFlow = (text: string, { from, to, lead }: FlowSpot, words: string): string => text.slice(0, from) + words.replace(/\n/g, `\n${lead.replace(/[^>\s]/g, ' ')}`) + text.slice(to);

/** Puts a map into a text: over the one at the cursor, or on lines of its own. */
export function putFlow(text: string, from: number, to: number, source: string): { text: string; cursor: number } {
	const here = from === to ? flowAt(text, from) : null;
	const after = text.slice(here?.to ?? to);
	if (here?.lead) {
		const whole = overFlow(text, here, asBlock(source));
		return { text: whole, cursor: whole.length - after.length };
	}
	const before = text.slice(0, here?.from ?? from);
	const lead = !before.trim() || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
	const trail = !after || after.startsWith('\n\n') ? '' : after.startsWith('\n') ? '\n' : '\n\n';
	const upTo = `${before.trim() ? before : ''}${lead}${asBlock(source)}`;
	return { text: upTo + trail + after, cursor: upTo.length };
}

/** The same map under another name. */
export function withTitle(source: string, title: string): string {
	const name = title.replace(/\s+/g, ' ').trim();
	const rest = source.replace(/^[ \t]*title:.*(?:\n|$)/im, '').trim();
	return name ? `title: ${name}\n${rest}\n` : `${rest}\n`;
}
