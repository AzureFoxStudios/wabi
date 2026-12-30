// ---------------------------------------------------------------------------
// Where a flow map stands in a text, and how it reads where none can be drawn.
// No imports: message lists and previews use this before anything else of the
// flow maps is loaded, and most people never load the rest.
// ---------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*flow(?:[ \t][^\n]*)?\n([\s\S]*?)(?:\n? {0,3}\1[ \t]*(?=\n|$(?![\s\S]))|$(?![\s\S]))/gim;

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
export function sketchOf(source: string): FlowSketch {
	const head = (word: string) => source.match(new RegExp(`^[ \\t]*${word}:[ \\t]*(.+)$`, 'im'))?.[1].trim() ?? '';
	const next = new Map<string, Set<string>>();
	let lines = 0;
	for (const line of source.split('\n')) {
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

/** For previews of one line: the title of the map in place of its lines. */
export function flowsAsWords(text: string): string {
	if (!hasFlow(text)) return text;
	return text.replace(FENCE, (_, __, source: string) => {
		const { title, way } = sketchOf(source);
		return title || way.slice(0, 5).join(' → ') || 'Flow map';
	});
}

/** The words around the maps. A map is looked at, not read, so it does not make a message long. */
export const outsideFlows = (text: string): string => (hasFlow(text) ? text.replace(FENCE, '') : text);

export interface FlowSpot {
	from: number;
	to: number;
	source: string;
}
const blocks = (text: string): FlowSpot[] => (hasFlow(text) ? [...text.matchAll(FENCE)].map((found) => ({ from: found.index, to: found.index + found[0].length, source: found[2] })) : []);

/** The map somebody's cursor is in, or stands right behind. */
export const flowAt = (text: string, cursor: number): FlowSpot | null => blocks(text).find((one) => cursor >= one.from && cursor <= one.to) ?? null;

/** The map with this title in a longer text. */
export const flowNamed = (text: string, title: string): FlowSpot | null => blocks(text).find((one) => title !== '' && sketchOf(one.source).title.toLowerCase() === title.toLowerCase()) ?? null;

/** A map as it is written into a message or a page. */
export const asBlock = (source: string): string => `\`\`\`flow\n${source.trim()}\n\`\`\``;

/** Puts a map into a text: over the one at the cursor, or on lines of its own. */
export function putFlow(text: string, from: number, to: number, source: string): { text: string; cursor: number } {
	const here = from === to ? flowAt(text, from) : null;
	const before = text.slice(0, here?.from ?? from);
	const after = text.slice(here?.to ?? to);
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
