/** Everything that reading and playing one needs. It loads with the first press on play. */
import { fetchUpload } from '$lib/fileLinks/fetchSigned';
import type { Graph, Lines } from './graph/graph';
import type { Reading } from './plan';
import { LONGEST, readShader } from './readShader';
import { shaderExtension } from './shaderFile';

export { onePlays, ShaderPlayer, type Picture } from './shaderPlayer';
export { ownMesh } from './things';
export { firstLook } from './thingStage';

/** A graph says the same in far more letters, and may bring runs of colours along. */
const LONGEST_GRAPH = 2_000_000;
/** What we write for the most boxes there may be is longer than what anybody writes by hand. */
const LONGEST_WRITTEN = 3 * LONGEST;
const mostOf = (name: string) => (shaderExtension(name) === 'tres' ? LONGEST_GRAPH : LONGEST);

export interface Work {
	reading: Reading;
	graph: Graph | null;
	/** What is played, as text: of a graph that is what its boxes come to. */
	text: string;
	/** Which box each line comes from. */
	lines: Lines;
}
export async function readWork(text: string, name: string): Promise<Work> {
	if (shaderExtension(name) !== 'tres') return { reading: readShader(text, name), graph: null, text, lines: [] };
	if (text.length > LONGEST_GRAPH) return { reading: { trouble: { why: 'too_long' } }, graph: null, text: '', lines: [] };
	const { readGraph } = await import('./graph/readGraph');
	const { graph, text: written, lines, pictures, starts, trouble } = readGraph(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
	// The number of a line is of use only to who sees the file, and that is not what the card shows.
	if (trouble || !written) return { reading: { trouble: { ...(trouble ?? { why: 'unreadable' }), line: undefined } }, graph, text: '', lines };
	const reading = readShader(written, 'graph.gdshader', LONGEST_WRITTEN);
	for (const knob of reading.plan?.knobs ?? []) {
		if (knob.kind !== 'picture') {
			const start = starts.get(knob.name);
			if (!start?.length) continue;
			knob.start = knob.start.map((one, n) => start[n] ?? one);
			if (knob.kind === 'number') { knob.min = Math.min(knob.min, ...knob.start); knob.max = Math.max(knob.max, ...knob.start); }
			continue;
		}
		const hung = pictures.get(knob.name);
		if (!hung) continue;
		if (hung.title !== knob.name) knob.label = hung.title;
		knob.file = hung.file;
		// On a flat picture nothing starts over at the edge unless the file says so; on a thing it does.
		if (hung.drawn && !reading.plan!.solid && !new RegExp(`\\buniform sampler2D ${knob.name}\\b[^;]*\\brepeat_enable\\b`).test(written)) knob.clamp = true;
		if (hung.noise || hung.drawn) Object.assign(knob, { own: hung.drawn ? 'drawn' : 'noise', drawn: hung.drawn, open: false });
	}
	return { reading, graph, text: written, lines };
}

/** The file's text. What is far too long to be one is not even read to its end. */
export async function shaderText(src: string, name: string): Promise<string> {
	const response = await fetchUpload(src);
	if (!response.ok) throw new Error(`shader ${response.status}`);
	const blob = await response.blob();
	// One letter more than what is allowed, so that it is told apart.
	return blob.slice(0, mostOf(name) * 4 + 4).text();
}

/** A picture of the same post for the graphics card, no bigger than it is of use. */
export async function shaderPicture(src: string, topDown: boolean): Promise<ImageBitmap> {
	const response = await fetchUpload(src);
	if (!response.ok) throw new Error(`picture ${response.status}`);
	const blob = await response.blob(), how = { premultiplyAlpha: 'none', colorSpaceConversion: 'none', imageOrientation: topDown ? 'from-image' : 'flipY' } as const;
	const whole = await createImageBitmap(blob, how), most = Math.max(whole.width, whole.height);
	if (most <= 1024) return whole;
	const small = await createImageBitmap(whole, { resizeWidth: Math.max(1, Math.round(whole.width * 1024 / most)), resizeHeight: Math.max(1, Math.round(whole.height * 1024 / most)), resizeQuality: 'high', premultiplyAlpha: 'none' });
	whole.close();
	return small;
}

/** Any colour of the page, from 0 to 1. */
export function colorParts(color: string): number[] {
	const pen = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true })!;
	pen.fillStyle = color;
	pen.fillRect(0, 0, 1, 1);
	return [...pen.getImageData(0, 0, 1, 1).data].slice(0, 3).map((part) => part / 255);
}

/** Files that were too much for this computer. They start by hand only, until the page is opened again. */
export const tooHeavy = new Set<string>();
