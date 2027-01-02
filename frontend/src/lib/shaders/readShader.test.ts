import { describe, expect, test } from 'bun:test';
import { knobLabel, colorOf, hexOf, placesOf, valuesAsText } from './knobWords';
import { roundStep, troubleFrom, type Knob, type ShaderPlan } from './plan';
import { LONGEST, readShader } from './readShader';
import { isShaderFile, shaderExtension } from './shaderFile';
import { tokensOf } from './tokens';

const planOf = (text: string, name = 'a.gdshader'): ShaderPlan => {
	const read = readShader(text, name);
	if (!read.plan) throw new Error(JSON.stringify(read.trouble));
	return read.plan;
};
const knobs = (uniforms: string) => planOf(`shader_type canvas_item;\n${uniforms}\nvoid fragment() { COLOR = vec4(1.0); }`).knobs;
const one = (uniform: string) => knobs(uniform)[0] as Knob & { min: number; max: number; step: number; start: number[] };

describe('which files are shaders', () => {
	test('by the end of their names', () => {
		for (const name of ['a.glsl', 'B.FRAG', 'c.fs', 'my.flag.gdshader', 'lamp.tres', ' d.glsl ']) expect(isShaderFile(name)).toBe(true);
		for (const name of ['a.gdshaderinc', 'glsl', 'a.glsl.txt', 'a.js', '', null, undefined]) expect(isShaderFile(name)).toBe(false);
		expect(shaderExtension('A.GdShader')).toBe('gdshader');
	});
});

describe('sliders of a Godot file', () => {
	test('a range brings its ends, its step and its start', () => {
		expect(one('uniform float speed : hint_range(0.0, 5.0, 0.1) = 1.0;')).toEqual({ kind: 'number', name: 'speed', type: 'float', parts: 1, whole: false, min: 0, max: 5, step: 0.1, start: [1] });
		expect(one('uniform float a : hint_range(-1, 1);')).toMatchObject({ min: -1, max: 1, step: 0.02, start: [0] });
		expect(one('uniform int many : hint_range(1, 9) = 4;')).toMatchObject({ whole: true, min: 1, max: 9, step: 1, start: [4] });
		expect(one('global uniform lowp float b : instance_index(2), hint_range(0.0, 2.0 * 2.0) = 1.5;')).toMatchObject({ max: 4, start: [1.5] });
	});
	test('without a range it goes well past its start', () => {
		expect(one('uniform float a = 30.0;')).toMatchObject({ min: 0, max: 60 });
		expect(one('uniform vec2 drift = vec2(-0.2, 3);')).toMatchObject({ parts: 2, min: -6, max: 6, start: [-0.2, 3] });
		expect(one('uniform float a;')).toMatchObject({ min: 0, max: 1, start: [0] });
		// Ends that make no sense are as good as none.
		expect(one('uniform float a : hint_range(2.0, 1.0) = 1.0;')).toMatchObject({ min: 0, max: 2 });
	});
	test('a colour, a switch, a choice and a picture', () => {
		expect(one('uniform vec4 c : source_color = vec4(vec3(0.5), 1.0);')).toMatchObject({ kind: 'color', parts: 4, start: [0.5, 0.5, 0.5, 1] });
		expect(one('uniform vec3 c : hint_color = vec3(1.0);')).toMatchObject({ kind: 'color', parts: 3, start: [1, 1, 1] });
		expect(one('uniform bool on = true;')).toMatchObject({ kind: 'switch', name: 'on', start: [1] });
		expect(one('uniform int mode : hint_enum("Calm", "Wild:5", "Storm") = 5;')).toMatchObject({ kind: 'choice', options: [{ value: 0, label: 'Calm' }, { value: 5, label: 'Wild' }, { value: 6, label: 'Storm' }], start: [5] });
		expect(one('uniform sampler2D a : hint_default_white, repeat_disable, filter_nearest_mipmap;')).toMatchObject({ kind: 'picture', own: 'white', clamp: true, sharp: true });
		expect(one('uniform sampler2D a : hint_normal;')).toMatchObject({ own: 'flat' });
	});
	test('numbers that the file gave a name', () => {
		expect(knobs('#define MOST 5.0\nconst float HALF = MOST / 2.0;\nconst vec2 A = vec2(HALF);\nuniform float a : hint_range(0.0, MOST) = HALF;\nuniform vec2 b = A;')).toMatchObject([{ min: 0, max: 5, start: [2.5] }, { start: [2.5, 2.5] }]);
	});
	test('names that every object knows', () => {
		const plan = planOf('shader_type canvas_item;\nuniform float constructor = 0.5;\nuniform float __proto__ = 0.5;\nvoid fragment() { COLOR = vec4(constructor); }');
		expect(valuesAsText(plan.knobs, {})).toBe('constructor = 0.5\n__proto__ = 0.5');
		expect(plan.programName.__proto__ as unknown).toBe('own__proto_');
		expect(Boolean(readShader('shader_type canvas_item; uniform constructor a; const toString b = toString(1.0); void fragment() {}', 'a.gdshader'))).toBe(true);
	});
	test('lists and turns have no slider, and the screen is no picture to choose', () => {
		const plan = planOf('shader_type canvas_item;\nuniform float all[3];\nuniform mat3 m;\nuniform sampler2D s : hint_screen_texture;\nvoid fragment() { COLOR = texture(s, SCREEN_UV); }');
		expect(plan.knobs).toEqual([]);
		expect(plan.given).toEqual([{ name: 'all', type: 'float', length: 3, value: [0, 0, 0] }, { name: 'm', type: 'mat3', length: undefined, value: [1, 0, 0, 0, 1, 0, 0, 0, 1] }]);
		expect(plan.behind).toEqual(['s']);
	});
});

test('a mistake is told in the line of the file, whatever stands before it', () => {
	const text = 'shader_type canvas_item;\n/* two\nlines */ uniform float a : hint_range(0.0,\n\t1.0) = 0.5;\nvarying vec2 v; uniform vec2 b;\nfloat unused() { return\n0.0; }\nvoid vertex() { v = UV; }\nvoid fragment() {\n\tCOLOR = vec4(MARK);\n}\n';
	const plan = planOf(text);
	expect(plan.fragment.split('\n').findIndex((line) => line.includes('MARK')) - plan.before.fragment).toBe(text.split('\n').findIndex((line) => line.includes('MARK')));
	expect(plan.vertex.split('\n').findIndex((line) => line.includes('v = wabi_UV')) - plan.before.vertex).toBe(7);
	const glsl = planOf('#version 330\nuniform float a = 1.0, b;\nvarying vec2 v;\n\nvoid main() {\n\tgl_FragColor = vec4(MARK);\n}', 'a.glsl');
	expect(glsl.fragment.split('\n').findIndex((line) => line.includes('MARK')) - glsl.before.fragment).toBe(5);
	expect(troubleFrom("ERROR: 0:57: 'wabi_bounce' : undeclared identifier\n", 50)).toEqual({ why: 'unknown_word', line: 7, word: 'bounce' });
	expect(troubleFrom("ERROR: 0:3: '' : syntax error", 50)).toEqual({ why: 'unreadable', line: undefined, word: undefined });
	expect(troubleFrom(null, 0)).toEqual({ why: 'unreadable' });
});

test('a text comes back whole from its words', () => {
	for (const text of ['a.b += .5e-3f; // note\n#define A(x) \\\n  x\n/* open', '"', '1.0.x', '#', 'é = 0x1Fu;']) expect(tokensOf(text).map((token) => token.text).join('')).toBe(text);
});

test('odd files end with a word about them and never hang', () => {
	const shady = ['{', '}', ')(', 'shader_type', 'shader_type canvas_item', 'shader_type canvas_item; uniform', 'shader_type canvas_item; uniform float; void fragment() {}', 'shader_type canvas_item; varying; void fragment() {}', 'uniform', 'void main', 'void main()', '#', '/*{}*/', '/*{"INPUTS":[null,{"NAME":"a b"},{"NAME":"x","TYPE":"long","VALUES":"no"}]}*/ void main() {}', 'shader_type canvas_item; uniform float a : hint_range( = ; void fragment() {}',
		`shader_type canvas_item;\n#define a0 {1,1}\n${Array.from({ length: 60 }, (_, n) => `#define a${n + 1} {a${n},a${n}}`).join('\n')}\nvoid fragment() {}`];
	for (const text of shady) for (const name of ['a.glsl', 'a.gdshader']) { const read = readShader(text, name); expect(Boolean(read.plan) || Boolean(read.trouble?.why)).toBe(true); }
	const from = performance.now();
	for (const piece of ['/*', '{', '(', '#define a \\\n', '"', 'uniform float a;', 'void f() {}', ' ', 'a::', '/**/', '/**/ ', '}', 'void f(){} #define f f\n', 'a = {', 'COLOR.a = COLOR.a ', 'varying vec2 a;', 'max(1,', 'f(((1)))', '#define a(x) max(x, 1)\n', '// a\n', '#define a {a,a}\n']) for (const start of ['shader_type canvas_item;', '', '/*{']) readShader(start + piece.repeat(Math.floor(190_000 / piece.length)), 'a.glsl');
	expect(performance.now() - from).toBeLessThan(8000);
	expect(readShader('a'.repeat(LONGEST + 1), 'a.glsl').trouble?.why).toBe('too_long');
});

describe('words and numbers beside a slider', () => {
	test('a name reads like words', () => {
		expect([{ name: 'wave_speed' }, { name: 'waveSpeed' }, { name: 'u_wave_speed' }, { name: 'u_' }, { name: 'a', label: 'How much' }].map(knobLabel)).toEqual(['Wave speed', 'Wave speed', 'Wave speed', 'U', 'How much']);
	});
	test('steps are round', () => {
		expect([1, 5, 3, 0.1, 60, 1000, 0].map(roundStep)).toEqual([0.01, 0.05, 0.02, 0.001, 0.5, 10, 0.01]);
		expect([1, 0.1, 0.05, 0.005, 1 / 3].map(placesOf)).toEqual([0, 1, 2, 3, 3]);
	});
	test('colours go there and back, and keep what shows through', () => {
		expect(hexOf([1, 0.5, 0, 0.3])).toBe('#ff8000');
		expect(colorOf('#ff0000', [0, 0, 0, 0.3])).toEqual([1, 0, 0, 0.3]);
	});
	test('the values are copied as a shader writes them', () => {
		const all = knobs('uniform float a = 1.0;\nuniform int n = 2;\nuniform bool on = true;\nuniform vec2 v = vec2(0.5, 1.0);\nuniform vec4 c : source_color = vec4(1.0);\nuniform sampler2D s;');
		expect(valuesAsText(all, { a: [0.30000000000000004] })).toBe('a = 0.3\nn = 2\non = true\nv = vec2(0.5, 1.0)\nc = vec4(1.0, 1.0, 1.0, 1.0)');
	});
});
