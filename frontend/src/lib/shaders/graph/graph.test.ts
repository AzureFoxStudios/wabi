import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import type { Knob, PictureKnob } from '../plan';
import { readWork } from '../play';
import { around, FINGER, firstView, layWires, placeBoxes, TURN } from './place';
import { readGraph } from './readGraph';
import { NoTres, numbers, readTres } from './readTres';

const fixture = (name: string) => readFileSync(new URL(`../../../../scripts/fixtures/shaders/${name}`, import.meta.url), 'utf8');
const KINDS = { spatial: 0, canvas_item: 1, particles: 2 };
/** A graph out of a few boxes: `number: [type, what it holds]`, and the wires as Godot writes them. */
function tres(boxes: Record<number, [type: string, has?: string]>, wires: number[], kind: keyof typeof KINDS = 'canvas_item', stage = 'fragment', more = ''): string {
	const all = Object.entries(boxes);
	return [
		'[gd_resource type="VisualShader" format=3]', more,
		...all.map(([number, [type, has = '']]) => `[sub_resource type="VisualShaderNode${type}" id="n${number}"]\n${has}`),
		`[resource]\nmode = ${KINDS[kind]}`,
		...all.map(([number]) => `nodes/${stage}/${number}/node = SubResource("n${number}")\nnodes/${stage}/${number}/position = Vector2(${Number(number) * -200}, 40)`),
		`nodes/${stage}/connections = PackedInt32Array(${wires.join(', ')})`
	].join('\n');
}
const SLIDER = 'parameter_name = "glow"\nhint = 1\nmin = 0.2\nmax = 3.0\ndefault_value_enabled = true\ndefault_value = 0.7';

describe('the file', () => {
	test('values of every kind', () => {
		const { root } = readTres('[gd_resource type="X" format=3]\n; a note\n[resource]\na = -1.5e-3\nb = "two \\"words\\"\nand a line"\nc = { "k": [1, &"name", null] }\nd/e = Array[Vector2]([Vector2(1, 2)])\nf = inf');
		expect(root.get('a')).toBe(-0.0015);
		expect(root.get('b')).toBe('two "words"\nand a line');
		expect((root.get('c') as Map<string, unknown>).get('k')).toEqual([1, 'name', null]);
		expect(numbers((root.get('d/e') as unknown as { given: [[{ made: string; given: number[] }]] }).given[0][0])).toEqual([1, 2]);
		expect(root.get('f')).toBe(Infinity);
	});
	test('a broken one ends with its line, however it is broken', () => {
		const whole = fixture('lava-lamp.tres');
		for (let at = 1; at < whole.length; at += 97) { try { readTres(whole.slice(0, at)); } catch (wrong) { expect(wrong).toBeInstanceOf(NoTres); } }
		expect(readGraph('[gd_resource type="VisualShader"]\n[resource]\na = (').trouble).toEqual({ why: 'unreadable', line: 3 });
		expect(readGraph(`[resource]\na = ${'['.repeat(50_000)}`).trouble?.why).toBe('unreadable');
	});
	test('one without a shader says so', () => {
		expect(readGraph('[gd_resource type="Theme" format=3]\n[resource]\n').trouble).toEqual({ why: 'no_shader' });
		expect(readGraph('[gd_resource type="ShaderMaterial" format=3]\n[ext_resource type="Shader" path="res://fx/glow.gdshader" id="1"]\n[resource]\nshader = ExtResource("1")').trouble).toEqual({ why: 'shader_away', word: 'glow.gdshader' });
	});
});

describe('from boxes to a shader', () => {
	test('a slider, a sum and the end', async () => {
		const { reading, graph, text } = await readWork(tres({ 2: ['FloatParameter', SLIDER], 3: ['FloatOp', 'default_input_values = [0, 0.0, 1, 0.25]\noperator = 2'] }, [2, 0, 3, 0, 3, 0, 0, 1]), 'a.tres');
		expect(reading.trouble).toBeUndefined();
		expect(reading.plan!.knobs).toMatchObject([{ kind: 'number', name: 'glow', min: 0.2, max: 3, start: [0.7] }]);
		expect(text).toContain('shader_type canvas_item;');
		expect(text.replace(/\s+/g, ' ')).toMatch(/float n_out2p0 = glow; float n_in3p1 = 0\.25\d*; float n_out3p0 = n_out2p0 \* n_in3p1; COLOR\.a = n_out3p0;/);
		const [part] = graph!.parts;
		expect(part.wires).toHaveLength(2);
		expect(part.nodes.find(({ id }) => id === 'fragment/2')).toMatchObject({ knob: 'glow', at: [-400, 40] });
		expect(part.nodes.find(({ id }) => id === 'fragment/3')!.ins.map(({ stands }) => stands)).toEqual([undefined, '0.25']);
		expect(part.nodes.find(({ end }) => end)?.title).toBe('Output');
	});
	test('a box that nobody knows is named, and keeps its wires', () => {
		const { graph, text, trouble } = readGraph(tres({ 2: ['GrowMoss'] }, [2, 1, 0, 0]));
		expect(text).toBeNull();
		expect(trouble).toEqual({ why: 'box', word: 'Grow Moss' });
		expect(graph!.parts[0].nodes.find(({ id }) => id === 'fragment/2')).toMatchObject({ strange: true, outs: [{ name: '' }, { name: '' }] });
		// One that leads nowhere is in nobody's way.
		expect(readGraph(tres({ 2: ['GrowMoss'], 3: ['FloatConstant', 'constant = 1.0'] }, [3, 0, 0, 1])).trouble).toBeUndefined();
	});
	test('a ring of wires, wires to nowhere and ports far out end well', () => {
		expect(readGraph(tres({ 2: ['FloatOp'], 3: ['FloatOp'] }, [2, 0, 3, 0, 3, 0, 2, 0, 3, 0, 0, 1])).trouble).toEqual({ why: 'unreadable' });
		const { graph } = readGraph(tres({ 2: ['FloatOp'] }, [2, 0, 99, 0, 2, 4e9, 0, 0, 2, 0, 0, 1, 7]));
		expect(graph!.parts[0].wires).toHaveLength(1);
	});
	test('a row of as many boxes as there may be plays, and more than that says so', async () => {
		const row = (long: number) => tres(Object.fromEntries(Array.from({ length: long }, (_, n) => [n + 2, ['FloatOp', 'default_input_values = [0, 0.0, 1, 0.25]'] as [string, string]])), [...Array.from({ length: long - 1 }, (_, n) => [n + 2, 0, n + 3, 0]).flat(), long + 1, 0, 0, 1]);
		const { reading } = await readWork(row(1990), 'a.tres');
		expect(reading.trouble).toBeUndefined();
		expect((await readWork(row(2100), 'a.tres')).reading.trouble?.why).toBe('too_long');
	});
	test('into a port goes one wire, however many are written', () => {
		const wires = Array.from({ length: 150_000 }, () => [2, 0, 0, 1]).flat();
		expect(readGraph(tres({ 2: ['FloatOp'] }, wires)).graph!.parts[0].wires).toHaveLength(1);
		const many = Object.fromEntries(Array.from({ length: 200 }, (_, n) => [n + 2, ['GrowMoss'] as [string]]));
		expect(readGraph(tres(many, Array.from({ length: 200 * 64 }, (_, n) => [2, 0, Math.floor(n / 64) + 2, n % 64]).flat())).trouble).toEqual({ why: 'too_long' });
	});
	test('what Godot saved finished is played as it is', () => {
		const code = 'shader_type canvas_item;\nvoid fragment() { COLOR = vec4(1.0); }';
		const { text, graph } = readGraph(tres({ 2: ['GrowMoss'] }, [2, 0, 0, 0]).replace('[resource]', `[resource]\ncode = "${code}"`));
		expect(text).toBe(code);
		expect(graph!.parts[0].nodes.some(({ strange }) => strange)).toBe(false);
	});
	test('sparks show and do not play', async () => {
		const { graph, reading } = await readWork(tres({ 2: ['FloatConstant'] }, [2, 0, 0, 0], 'particles', 'start'), 'a.tres');
		expect(reading.trouble).toMatchObject({ why: 'other_kind', word: 'particles' });
		expect(graph!.parts[0].name).toBe('start');
	});
	test('a material brings what it was turned to', async () => {
		const inner = tres({ 2: ['FloatParameter', SLIDER] }, [2, 0, 0, 1]).replace('[gd_resource type="VisualShader" format=3]', '[gd_resource type="ShaderMaterial" format=3]').replace('[resource]', '[sub_resource type="VisualShader" id="s"]');
		const { reading } = await readWork(`${inner}\n[resource]\nshader = SubResource("s")\nshader_parameter/glow = 1.5`, 'a.tres');
		expect(reading.plan!.knobs).toMatchObject([{ name: 'glow', start: [1.5] }]);
	});
	test('lines of the text know their box', async () => {
		const { lines, text } = await readWork(fixture('lava-lamp.tres'), 'lava-lamp.tres');
		const at = text.split('\n').findIndex((line) => line.includes('= heat;')) + 1;
		expect(lines.filter(({ from }) => from <= at).at(-1)).toMatchObject({ id: 'fragment/13', title: 'heat' });
	});
});

describe('pictures of the file', () => {
	const GRADIENT = '[sub_resource type="Gradient" id="g"]\noffsets = PackedFloat32Array(0, 1)\ncolors = PackedColorArray(1, 0, 0, 1, 0, 0, 1, 1)\n[sub_resource type="GradientTexture1D" id="t"]\ngradient = SubResource("g")';
	const picture = async (type: string, has: string, kind: 'canvas_item' | 'spatial' = 'canvas_item') => (await readWork(tres({ 2: [type, has] }, [2, 0, 0, 0], kind, 'fragment', GRADIENT), 'a.tres')).reading.plan!.knobs.find((knob): knob is PictureKnob => knob.kind === 'picture')!;
	test('a run of colours is painted, and stops at the edge of a flat picture', async () => {
		const flat = await picture('Texture', 'texture = SubResource("t")');
		expect(flat).toMatchObject({ own: 'drawn', clamp: true, drawn: { height: 1 } });
		expect([...flat.drawn!.data.slice(0, 4)]).toEqual([255, 0, 0, 255]);
		expect([...flat.drawn!.data.slice(-4)]).toEqual([0, 0, 255, 255]);
		expect((await picture('Texture', 'texture = SubResource("t")', 'spatial')).clamp).toBe(false);
	});
});

describe('where it lies', () => {
	let part: NonNullable<ReturnType<typeof readGraph>['graph']>['parts'][0], knobs: Map<string, Knob>;
	beforeAll(async () => {
		const { graph, reading } = await readWork(fixture('lava-lamp.tres'), 'lava-lamp.tres');
		part = graph!.parts[0];
		knobs = new Map(reading.plan!.knobs.map((knob) => [knob.name, knob]));
	});
	test('a wire ends at its ports, and a finger gets more room', () => {
		const boxes = placeBoxes(part, knobs), roomy = placeBoxes(part, knobs, FINGER), heat = (all: typeof boxes) => all.find(({ node }) => node.knob === 'heat')!;
		expect(heat(roomy).height - heat(boxes).height).toBe(FINGER - TURN);
		const wires = layWires(part, boxes), from = heat(boxes), one = wires.find(({ wire }) => wire.from === from.node.id)!;
		expect(wires).toHaveLength(part.wires.length);
		expect(one.path.startsWith(`M${from.x + from.width} ${from.y + from.rows + 11}C`)).toBe(true);
	});
	test('a small graph is there as a whole, a big one starts at its end and can be read', () => {
		expect(firstView({ left: 0, top: 0, right: 400, bottom: 200 }, 1000, 600)).toEqual({ scale: 1, x: 300, y: 200 });
		const area = around(placeBoxes(part, knobs), part.frames), view = firstView(area, 390, 300);
		expect(view.scale).toBe(0.6);
		expect(area.right * view.scale + view.x).toBeCloseTo(390 - 24);
		expect(around([], [])).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });
	});
});
