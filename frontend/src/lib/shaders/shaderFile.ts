/** Which files are shaders. This is all that the first page knows of them; reading and drawing one loads when somebody presses play. */
export const SHADER_EXTENSIONS: ReadonlySet<string> = new Set(['glsl', 'frag', 'fs', 'gdshader', 'tres']);

export function shaderExtension(name: string | null | undefined): string | null {
	const ext = /\.([a-z0-9]+)$/i.exec((name ?? '').trim())?.[1].toLowerCase();
	return ext && SHADER_EXTENSIONS.has(ext) ? ext : null;
}

export const isShaderFile = (name: string | null | undefined): boolean => shaderExtension(name) !== null;

/** A file beside a shader: a picture it can paint with, or a model it can lie on. */
export interface Beside { src: string; name: string }

/** What a knob stands at: numbers, a switch as 0 or 1. Pictures are kept apart. */
export type KnobValues = Record<string, number[]>;
/** A knob may be called `constructor`, which every object has something for. */
export const valueIn = (values: KnobValues, name: string): number[] | undefined => (Object.hasOwn(values, name) ? values[name] : undefined);
