import type { Reading } from './plan';
import { readGlsl } from './readGlsl';
import { readGodot } from './readGodot';
import { shaderExtension } from './shaderFile';
import { counts, tokensOf } from './tokens';

/** Longer than this nobody writes a shader, and a made-up one would only keep the page busy. */
export const LONGEST = 200_000;

/** What a file says, whatever it is called: Godot's shaders begin with their own word. */
export function readShader(written: string, name: string, longest = LONGEST): Reading {
	const text = written.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
	if (text.length > longest) return { trouble: { why: 'too_long' } };
	if (!text.trim() || text.includes('\0')) return { trouble: { why: text.trim() ? 'unreadable' : 'empty' } };
	const godot = shaderExtension(name) === 'gdshader' || tokensOf(text).find(counts)?.text === 'shader_type';
	return godot ? readGodot(text) : readGlsl(text);
}
