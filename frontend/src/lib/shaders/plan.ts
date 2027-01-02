/** What is known of a shader once its text is read: two programs for the graphics card, and what can be turned. */
export interface NumberKnob { kind: 'number'; name: string; label?: string; type: string; parts: 1 | 2 | 3 | 4; whole: boolean; min: number; max: number; step: number; start: number[] }
export interface SwitchKnob { kind: 'switch'; name: string; label?: string; type: string; start: number[] }
export interface ColorKnob { kind: 'color'; name: string; label?: string; type: string; parts: 3 | 4; start: number[] }
export interface ChoiceKnob { kind: 'choice'; name: string; label?: string; type: string; options: { value: number; label: string }[]; start: number[] }
/** What a picture is without one of the post: `noise` and the others are drawn here. */
export type OwnPicture = 'noise' | 'white' | 'black' | 'clear' | 'flat' | 'sprite' | 'scene' | 'drawn';
/** Rows from the top, four numbers for each point. */
export interface Drawn { width: number; height: number; data: Uint8ClampedArray<ArrayBuffer> | Float32Array<ArrayBuffer> }
export interface PictureKnob { kind: 'picture'; name: string; label?: string; own: OwnPicture; clamp: boolean; sharp: boolean;
	/** A picture of the post goes here by itself. */
	open: boolean;
	/** It holds colours, and not heights or directions. */
	colors: boolean;
	/** What the file itself has for it, such as a run of colours: then `own` is `drawn`. */
	drawn?: Drawn;
	/** The file it is called after. A picture of the post with that name goes here. */
	file?: string }
export type Knob = NumberKnob | SwitchKnob | ColorKnob | ChoiceKnob | PictureKnob;

/** What the player feeds by itself. */
export type Feed = 'time' | 'size' | 'pointer' | 'pointer01' | 'press' | 'delta' | 'frame' | 'rate' | 'date' | 'active' | 'accent' | 'picture-sizes';

/** A value the program wants and nobody turns. Without numbers the player feeds it. */
export interface Given { name: string; type: string; feed?: Feed; value?: number[]; length?: number }

export interface ShaderPlan {
	language: 'godot' | 'glsl';
	vertex: string;
	fragment: string;
	/** Lines of ours in front of the file's own, in each program. */
	before: { vertex: number; fragment: number };
	knobs: Knob[];
	given: Given[];
	/** The name that the program has for a knob, where the file's own one is no good in it. */
	programName: Record<string, string>;
	/** Godot: whether it paints over a picture, and which names stand for that and for what lies behind. */
	sprite: boolean;
	behind: string[];
	/** Wide like a screen, or square like a sprite. A sprite takes the shape of its picture. */
	wide: boolean;
	/** It moves its corners, so it gets room around it. */
	roomy: boolean;
	/** The first row of a picture is the top one in Godot and the bottom one elsewhere. */
	topDown: boolean;
	/** For things with a front and a back, and how it is laid over them. */
	solid: Solid | null;
	/** Names for how far away everything is, which here is nothing but the end of the world. */
	depth: string[];
	/** Pictures of a kind that nobody can give: they stay empty, each under its own number. */
	blanks: { name: string; type: string; length?: number }[];
	/** What the file does that is not shown here. */
	leftOut: ('light' | 'behind')[];
}

/** `see`: whether something shows through it. `writes`: whether it hides what comes after it. `cull`: which side is left out. */
export interface Solid { see: boolean; writes: boolean; mix: 'mix' | 'add' | 'sub' | 'mul' | 'ready'; cull: 'back' | 'front' | 'none'; over: boolean }

/** Why a file can't be played. The words for each are in the language files. */
export interface Trouble {
	why: 'empty' | 'bracket' | 'no_start' | 'other_file' | 'passes' | 'other_kind' | 'corners_only' | 'unknown_word' | 'wrong_type' | 'unreadable' | 'heavy' | 'taken' | 'no_drawing' | 'not_loaded' | 'too_long' | 'model_unreadable' | 'model_big' | 'no_shader' | 'shader_away' | 'box';
	line?: number;
	word?: string;
	/** The box of a graph that it is about. */
	box?: { id: string; title: string };
}
export type Reading = { plan: ShaderPlan; trouble?: undefined } | { trouble: Trouble; plan?: undefined };

/** Words that the browser's shader language keeps for itself. A file may use them for its own things. */
const KEPT = new Set(
	('attribute varying coherent volatile restrict readonly writeonly resource atomic_uint noperspective patch sample subroutine common partition active asm class union enum typedef ' +
	'template this goto inline noinline public static extern external interface long short double half fixed unsigned superp input output hvec2 hvec3 hvec4 dvec2 dvec3 dvec4 ' +
	'fvec2 fvec3 fvec4 sampler3DRect filter sizeof cast namespace using main texture2D textureCube').split(' ')
);

/** A name of the file's own that the browser takes. */
export function safeName(word: string): string {
	return KEPT.has(word) || word.startsWith('gl_') || word.includes('__') || word.startsWith('wabi_') || word.startsWith('webgl_')
		? `own_${word.replace(/_{2,}/g, '_')}`
		: word;
}
/** The name as it stands in the file, for a message about it. */
export const fileName = (word: string): string => word.replace(/^(own|wabi)_/, '');

export const lineCount = (text: string): number => text.split('\n').length - 1;

const FOUND: [RegExp, Trouble['why']][] = [
	[/undeclared identifier|no matching overloaded function/, 'unknown_word'],
	[/cannot convert|wrong operand types|dimension mismatch|no matching constructor|constructor|type mismatch|incompatible/, 'wrong_type']
];
/** What the browser says about a program, as the line of the file that it means. */
export function troubleFrom(log: string | null, before: number): Trouble {
	const found = /ERROR:\s*\d+:(\d+):\s*'([^']*)'\s*:?\s*(.*)/.exec(log ?? '');
	if (!found) return { why: 'unreadable' };
	const line = Number(found[1]) - before, why = FOUND.find(([words]) => words.test(found[3]))?.[1] ?? 'unreadable';
	return { why, line: line > 0 ? line : undefined, word: fileName(found[2]) || undefined };
}

/** A step that people can read: about a hundred of them, and each 1, 2 or 5 of something. */
export function roundStep(range: number): number {
	const rough = Math.abs(range || 1) / 100, ten = 10 ** Math.floor(Math.log10(rough)), part = rough / ten;
	return Number(((part >= 5 ? 5 : part >= 2 ? 2 : 1) * ten).toPrecision(1));
}
