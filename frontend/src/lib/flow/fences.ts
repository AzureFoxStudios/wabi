// ---------------------------------------------------------------------------
// Where a flow map stands in a text, and how it reads where none can be drawn.
// No imports: message lists and previews use this before anything else of the
// flow maps is loaded, and most people never load the rest.
// ---------------------------------------------------------------------------

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*flow[ \t]*\n([\s\S]*?)(?:\n? {0,3}\1[ \t]*(?=\n|$(?![\s\S]))|$(?![\s\S]))/gim;

export const hasFlow = (text: string): boolean => /(?:`{3}|~{3})[ \t]*flow[ \t]*(?:\n|$)/i.test(text);

export interface FlowSketch {
	title: string;
	about: string;
	/** The first way through the map, for the small picture that stands there until it plays. */
	way: string[];
}

/** The little that can be told without reading the whole map. */
export function sketchOf(source: string): FlowSketch {
	const head = (word: string) => source.match(new RegExp(`^[ \\t]*${word}:[ \\t]*(.+)$`, 'im'))?.[1].trim() ?? '';
	const next = new Map<string, string>();
	const into = new Set<string>();
	let lines = 0;
	for (const line of source.split('\n')) {
		if (!line.includes('->') || /^\s*[-*]\s/.test(line) || ++lines > 200) continue;
		const names = line.split(/:(?=(?:[^"]*"[^"]*")*[^"]*$)/)[0].split('->').map((name) => name.trim().replace(/^"(.*)"$/, '$1'));
		for (let i = 0; i + 1 < names.length; i++) {
			if (!names[i] || !names[i + 1]) continue;
			if (!next.has(names[i])) next.set(names[i], names[i + 1]);
			into.add(names[i + 1]);
		}
	}
	const way: string[] = [];
	for (let at = [...next.keys()].find((name) => !into.has(name)) ?? [...next.keys()][0]; at !== undefined && way.length < 5 && !way.includes(at); at = next.get(at)!) way.push(at.slice(0, 40));
	return { title: head('title').slice(0, 120), about: head('about').slice(0, 300), way };
}

/** For previews of one line: the title of the map in place of its lines. */
export function flowsAsWords(text: string): string {
	if (!hasFlow(text)) return text;
	return text.replace(FENCE, (_, __, source: string) => {
		const { title, way } = sketchOf(source);
		return title || way.join(' → ') || 'Flow map';
	});
}

/** The words around the maps. A map is looked at, not read, so it does not make a message long. */
export const outsideFlows = (text: string): string => (hasFlow(text) ? text.replace(FENCE, '') : text);
