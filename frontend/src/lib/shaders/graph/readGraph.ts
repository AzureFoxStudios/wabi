/**
 * A Godot file with a shader in it: a graph of boxes, text, or a material that holds one of them.
 * Out comes the graph as it is drawn, and the shader as text, which readGodot takes like any other.
 * Older Godots keep the finished text beside the boxes. Then that is played.
 */
import type { Drawn, Trouble } from '../plan';
import { tokensOf } from '../tokens';
import type { Graph, GraphNode, GraphPart, Kind, Lines, Wire } from './graph';
import { drawn } from './drawn';
import { endsOf, full, KINDS, literal, makeBox, plainly, shortly, type Around, type Box, type Hung, type In } from './nodes';
import { fileOf, lastName, NoTres, numbers, pieceOf, readTres, type Piece, type Tres, type Value } from './readTres';

/** What hangs at a place for a picture: drawn from the file, or a file that somebody has beside it. */
export interface Hanging { title: string; drawn?: Drawn; noise?: boolean; file?: string }
export interface GraphReading {
	graph: Graph | null;
	/** The shader in Godot's own language. Nothing if one of the boxes can't be written. */
	text: string | null;
	lines: Lines;
	pictures: Map<string, Hanging>;
	/** What a material turned its shader to. */
	starts: Map<string, number[]>;
	trouble?: Trouble;
}

const WORLDS = ['spatial', 'canvas_item', 'particles', 'sky', 'fog', 'texture_blit'];
const MODES: Record<string, string[]> = {
	blend: ['', 'blend_add', 'blend_sub', 'blend_mul', 'blend_premul_alpha', 'blend_disabled'], depth_draw: ['', 'depth_draw_always', 'depth_draw_never'], depth_test: ['', 'depth_test_disabled', 'depth_test_inverted'],
	cull: ['', 'cull_front', 'cull_disabled'], diffuse: ['', 'diffuse_lambert_wrap', 'diffuse_burley', 'diffuse_toon'], specular: ['', 'specular_toon', 'specular_disabled']
};
/** The picture is made in the first one, so that comes first. */
const FIRST = ['fragment', 'vertex', 'light'];
const MOST_BOXES = 2000, MOST_WIRES = 10_000;

/** One kind of value where another one is wanted, as Godot does it. */
function as(what: string, from: Kind, to: Kind): string {
	if (from === to) return what;
	const size = Number(/^vec(\d)$/.exec(from)?.[1] ?? 0), wide = Number(/^vec(\d)$/.exec(to)?.[1] ?? 0);
	if (from.startsWith('sampler') || to.startsWith('sampler') || from === 'mat4' || to === 'mat4') return literal(null, to);
	if (wide) {
		if (size > wide) return `${to}(${what}.${'xyzw'.slice(0, wide)})`;
		if (size) return `${to}(${what}${', 0.0'.repeat(wide - size)})`;
		return `${to}(${from === 'bool' ? `${what} ? 1.0 : 0.0` : from === 'float' ? what : `float(${what})`})`;
	}
	if (to === 'bool') return size ? `all(bvec${size}(${what}))` : `(${what} > ${from === 'float' ? '0.0' : from === 'uint' ? '0u' : '0'})`;
	const one = size ? `${what}.x` : what;
	if (from === 'bool') return to === 'float' ? `(${what} ? 1.0 : 0.0)` : to === 'int' ? `(${what} ? 1 : 0)` : `(${what} ? 1u : 0u)`;
	return to === 'float' ? (size ? one : `float(${one})`) : `${to}(${one})`;
}

interface Placed { id: string; number: number; stage: string; piece: Piece | null; has: (name: string) => Value | undefined; box: Box; at: [number, number]; outs: [string, Kind][]; open: boolean }

/** Names from Godot 3, where the same boxes were called differently. */
const older = (type: string): string => type.replace('NodeScalar', 'NodeFloat').replace(/Uniform$/, 'Parameter').replace('NodeTextureParameter', type.endsWith('Uniform') ? 'NodeTexture2DParameter' : 'NodeTextureParameter').replace('CubeMap', 'Cubemap');

/** The piece with the shader in it, whatever the file as a whole is. */
function shaderIn(tres: Tres): { piece: Piece; starts: Map<string, number[]> } | { away: string } | null {
	const root: Piece = { type: tres.type, id: '', has: tres.root }, all = [root, ...tres.pieces.values()], of = (type: string) => all.find((one) => one.type === type);
	const material = of('ShaderMaterial'), starts = new Map<string, number[]>();
	if (material) {
		for (const [name, value] of material.has) { const turned = /^shader_param(?:eter)?\/(.+)$/.exec(name), all = numbers(value); if (turned && all) starts.set(turned[1], all); }
		const piece = pieceOf(tres, material.has.get('shader')), away = fileOf(tres, material.has.get('shader'));
		if (piece) return { piece, starts };
		if (away) return { away: lastName(away) };
	}
	const piece = of('VisualShader') ?? of('Shader');
	return piece ? { piece, starts } : null;
}

export function readGraph(from: string): GraphReading {
	const out: GraphReading = { graph: null, text: null, lines: [], pictures: new Map(), starts: new Map() };
	let tres: Tres;
	try { tres = readTres(from); } catch (wrong) {
		if (!(wrong instanceof NoTres)) throw wrong;
		return { ...out, trouble: { why: 'unreadable', line: wrong.line } };
	}
	const found = shaderIn(tres);
	if (!found) return { ...out, trouble: { why: 'no_shader' } };
	if ('away' in found) return { ...out, trouble: { why: 'shader_away', word: found.away } };
	const { piece, starts } = found, code = piece.has.get('code'), finished = typeof code === 'string' && code.trim() ? code : null;
	out.starts = starts;
	if (piece.type === 'Shader') return finished ? { ...out, text: finished } : { ...out, trouble: { why: 'empty' } };
	return { ...out, ...graphOf(tres, piece, finished) };
}

function graphOf(tres: Tres, shader: Piece, finished: string | null): Partial<GraphReading> {
	const kind = WORLDS[Number(shader.has.get('mode') ?? 0)] ?? 'spatial', pictures = new Map<string, Hanging>();
	const found = new Map<string, Map<number, Map<string, Value>>>(), connections = new Map<string, number[]>(), travels = new Map<string, Kind>(), ways = new Map<string, number>();
	for (const [name, value] of shader.has) {
		const [first, second, third, fourth] = name.split('/');
		if (first === 'varyings' && typeof value === 'string') { const [way, type] = value.split(',').map(Number); travels.set(second, KINDS[type] ?? 'float'); ways.set(second, way); }
		if (first !== 'nodes' || !second) continue;
		if (third === 'connections') { connections.set(second, numbers(value) ?? []); continue; }
		const number = Number(third);
		if (!fourth || !Number.isInteger(number)) continue;
		const stage = found.get(second) ?? new Map<number, Map<string, Value>>();
		found.set(second, stage.set(number, (stage.get(number) ?? new Map<string, Value>()).set(fourth, value)));
	}
	if ([...found.values()].reduce((sum, { size }) => sum + size, 0) > MOST_BOXES) return { trouble: { why: 'too_long' } };
	for (const stage of connections.keys()) if (!found.has(stage)) found.set(stage, new Map());

	const typeOf = (piece: Piece) => older(piece.type), knobs = new Map<string, Piece>();
	const valueOf = (piece: Piece | null) => (name: string): Value | undefined => piece?.has.get(name) ?? (name === 'parameter_name' ? piece?.has.get('uniform_name') : undefined);
	const own = new Map<string, Map<string, Value>>();
	for (const [stage, all] of found) for (const [number, has] of all) {
		own.set(`${stage}/${number}`, has);
		const piece = pieceOf(tres, has.get('node')), name = valueOf(piece)('parameter_name');
		if (piece && typeof name === 'string' && /Parameter(Triplanar)?$/.test(typeOf(piece))) knobs.set(name, { ...piece, type: typeOf(piece) });
	}

	const boxes = new Map<string, Placed>(), parts: GraphPart[] = [], wires = new Map<string, Wire[]>();
	for (const stage of [...found.keys()].sort((a, b) => (FIRST.indexOf(a) + 9) % 9 - (FIRST.indexOf(b) + 9) % 9)) {
		const part: GraphPart = { name: stage, nodes: [], wires: [], frames: [] }, all = found.get(stage)!;
		if (!all.has(0)) all.set(0, new Map());
		for (const [number, has] of [...all].sort(([a], [b]) => a - b)) {
			const id = `${stage}/${number}`, place = numbers(has.get('position')) ?? (number ? [0, 0] : [400, 150]), at: [number, number] = [place[0] ?? 0, place[1] ?? 0];
			if (number === 0) {
				const box: Box = { title: 'Output', ins: endsOf(kind, stage), outs: [], sets: true };
				boxes.set(id, { id, number, stage, piece: null, has: () => undefined, box, at, outs: [], open: false });
				continue;
			}
			const piece = pieceOf(tres, has.get('node'));
			if (!piece) continue;
			const value = valueOf(piece), type = typeOf(piece);
			if (/Node(Comment|Frame)$/.test(type)) {
				const size = numbers(has.get('size') ?? value('size')) ?? [0, 0], tint = value('tint_color_enabled') === true ? numbers(value('tint_color')) : null;
				part.frames.push({ title: String(value('title') ?? ''), at, size: [size[0], size[1]], tint: tint ? `rgb(${tint.slice(0, 3).map((one) => Math.round(one * 255)).join(' ')} / ${tint[3] ?? 1})` : undefined });
				continue;
			}
			const around: Around = { tres, kind, stage, number, knobs, travels, own: (name) => has.get(name), hang: (one) => pictures.set(one.place, hanging(tres, one)) };
			const box = makeBox(type, value, around), [first] = box.outs;
			const open = !box.whole && box.outs.length === 1 && first[1].startsWith('vec') && (numbers(value('expanded_output_ports')) ?? []).includes(0);
			const outs: [string, Kind][] = open ? [first, ...['r', 'g', 'b', 'a'].slice(0, Number(first[1][3])).map((name): [string, Kind] => [name, 'float'])] : box.outs;
			boxes.set(id, { id, number, stage, piece, has: value, box, at, outs, open });
		}
		// Into a port goes one wire. Of several, the last one counts.
		const given = connections.get(stage) ?? [], into = new Map<string, Wire>();
		for (let n = 0; n + 3 < given.length; n += 4) {
			const wire = { from: `${stage}/${given[n]}`, out: given[n + 1], to: `${stage}/${given[n + 2]}`, into: given[n + 3] };
			// A port with a number far out would make a box of endless length.
			if (boxes.has(wire.from) && boxes.has(wire.to) && wire.out >= 0 && wire.out < 64 && wire.into >= 0 && wire.into < 64) into.set(`${wire.to}:${wire.into}`, wire);
		}
		const lines = [...into.values()], ends = new Map<string, Wire[]>();
		if (lines.length > MOST_WIRES) return { trouble: { why: 'too_long' } };
		for (const wire of lines) for (const id of new Set([wire.from, wire.to])) { const own = ends.get(id); if (own) own.push(wire); else ends.set(id, [wire]); }
		wires.set(stage, lines);
		part.wires = lines;
		for (const placed of boxes.values()) if (placed.stage === stage) part.nodes.push(shownAs(placed, ends.get(placed.id) ?? [], finished !== null));
		// Where only the end stands and nothing leads to it, there is nothing to see.
		if (part.nodes.length > 1 || part.frames.length) parts.push(part);
	}
	const graph: Graph = { parts };
	if (finished) return { graph, text: finished, pictures };
	if (!WORLDS.slice(0, 2).includes(kind)) return { graph, pictures, trouble: { why: 'other_kind', word: kind } };
	return { graph, pictures, ...write(shader, kind, boxes, wires, travels, ways) };
}

/** A box as it is drawn: with a port for each wire, even where we don't know what the box is. */
function shownAs({ id, box, at, outs, has, piece, number }: Placed, wires: Wire[], plays: boolean): GraphNode {
	const set = defaultsOf(has), ins = box.ins.map(([name, kind, start], n) => {
		const wired = wires.some((wire) => wire.to === id && wire.into === n), value = set.get(n) ?? (Array.isArray(start) ? start : null);
		return { name: number ? name : plainly(name), kind, stands: wired || !number ? undefined : value ? shortly(value, kind) || undefined : typeof start === 'string' ? start.replace(/^vec3\((UV), 0\.0\)$|^vec3\(.*$/, '$1') || undefined : undefined };
	}), goes = outs.map(([name, kind]) => ({ name, kind }));
	const more = (ports: { name: string; kind: Kind | null }[], most: number) => { while (ports.length <= most) ports.push({ name: '', kind: null }); };
	more(ins, Math.max(-1, ...wires.filter((wire) => wire.to === id).map(({ into }) => into)));
	more(goes, Math.max(-1, ...wires.filter((wire) => wire.from === id).map(({ out }) => out)));
	return { id, title: box.title, sort: piece ? older(piece.type).replace('VisualShaderNode', '') : 'Output', at, ins, outs: goes, holds: box.holds, color: box.color, knob: box.knob, words: box.words, end: !number || undefined, strange: (box.strange && !plays) || undefined };
}

/** What somebody wrote at the ports without a wire: `[0, 0.5, 2, Vector3(…)]`. */
function defaultsOf(has: (name: string) => Value | undefined): Map<number, number[]> {
	const given = has('default_input_values'), out = new Map<number, number[]>();
	if (Array.isArray(given)) for (let n = 0; n + 1 < given.length; n += 2) { const value = numbers(given[n + 1]); if (value && typeof given[n] === 'number') out.set(given[n] as number, value); }
	return out;
}

function hanging(tres: Tres, { title, value }: Hung): Hanging {
	const piece = pieceOf(tres, value), file = fileOf(tres, value);
	if (file) return { title, file: lastName(file) };
	if (piece?.type.startsWith('NoiseTexture')) return { title: 'Noise', noise: true };
	return { title, drawn: piece ? drawn(tres, piece) : undefined };
}

class Strange extends Error { constructor(readonly box: string) { super(box); } }

/** The whole shader as text, each box as a line or two, in the order in which they need each other. */
function write(shader: Piece, kind: string, boxes: Map<string, Placed>, wires: Map<string, Wire[]>, travels: Map<string, Kind>, ways: Map<string, number>): Partial<GraphReading> {
	const before: string[] = [], once = new Map<string, string>(), corners = new Set<string>(), bodies = new Map<string, { text: string; id: string; title: string }[]>(), set = new Set<string>();
	const uniform = new Set<string>();
	const writeStage = (stage: string) => {
		const out: { text: string; id: string; title: string }[] = [], done = new Set<string>(), open = new Set<string>(), into = new Map<string, Wire>();
		for (const wire of wires.get(stage) ?? []) into.set(`${wire.to}:${wire.into}`, wire);
		const given = (placed: Placed, port: In, n: number, lines: string[], values: Map<number, number[]>): string => {
			const [, wanted, start] = port, wire = into.get(`${placed.id}:${n}`), from = wire && boxes.get(wire.from), type = from && from.outs[wire.out]?.[1];
			if (from && type) {
				if (!wanted.startsWith('sampler')) return as(`n_out${from.number}p${wire.out}`, type, wanted);
				// A picture is not handed on. Who wants it says its name.
				return type === wanted ? from.box.knob || String(from.box.line ?? '') : '';
			}
			if (wanted.startsWith('sampler')) return '';
			const value = values.get(n) ?? (Array.isArray(start) ? start : null);
			if (!value) return typeof start === 'string' ? start : '';
			lines.push(`${wanted} n_in${placed.number}p${n} = ${literal(full(value, wanted).length && !(wanted === 'mat4' && value.length < 9) ? value : null, wanted)};`);
			return `n_in${placed.number}p${n}`;
		};
		const writeBox = (id: string) => {
			const placed = boxes.get(id)!, { box, number, outs } = placed;
			if (box.strange) throw new Strange(box.title);
			if (box.before && !uniform.has(box.before)) { uniform.add(box.before); before.push(box.before); }
			if (box.once) once.set(...box.once);
			if (box.corners) corners.add(box.corners);
			const lines: string[] = [];
			if (!number) {
				box.ins.forEach((port, n) => { if (into.has(`${id}:${n}`)) { const value = given(placed, port, n, lines, new Map()); if (value) lines.push(`${port[0]} = ${value};`); } });
			} else {
				const values = defaultsOf(placed.has), ins = box.ins.map((port, n) => given(placed, port, n, lines, values)), name = (n: number) => `n_out${number}p${n}`;
				const put = (words: Box['line']) => (typeof words === 'function' ? words(ins) : words ?? '').replace(/\$(\d)|@(\d)/g, (_all, goes?: string, comes?: string) => (goes !== undefined ? ins[Number(goes)] : name(Number(comes))));
				if (box.words !== undefined) {
					lines.unshift(...box.outs.map(([, type], n) => `${type} ${name(n)} = ${type === 'mat4' ? 'mat4(1.0)' : literal(null, type)};`));
					lines.push('{', ownLines(box, ins, name), '}');
				} else if (box.block !== undefined) {
					lines.unshift(...box.outs.map(([, type], n) => `${type} ${name(n)};`));
					lines.push(put(box.block));
				} else if (box.outs.length && !box.outs[0][1].startsWith('sampler')) lines.push(`${box.outs[0][1]} ${name(0)} = ${put(box.line)};`);
				if (placed.open) outs.slice(1).forEach(([part], n) => lines.push(`float ${name(n + 1)} = ${name(0)}.${part};`));
			}
			const said = lines.filter(Boolean).join('\n');
			if (said) out.push({ text: said, id, title: box.title });
			if (box.sets && number) set.add(`${stage} ${box.title}`);
		};
		/** First what leads to it, then the box itself. A long row of boxes must not be a deep call. */
		const reach = (end: string) => {
			const way = [{ id: end, next: 0 }];
			while (way.length) {
				const here = way.at(-1)!;
				if (done.has(here.id)) { way.pop(); continue; }
				open.add(here.id);
				if (here.next < boxes.get(here.id)!.box.ins.length) {
					const wire = into.get(`${here.id}:${here.next++}`);
					if (!wire || done.has(wire.from)) continue;
					if (open.has(wire.from)) throw new Strange('');
					way.push({ id: wire.from, next: 0 });
					continue;
				}
				open.delete(here.id);
				done.add(here.id);
				writeBox(here.id);
				way.pop();
			}
		};
		// Values that go on to the next part are read before the end changes anything.
		for (const placed of boxes.values()) if (placed.stage === stage && placed.box.sets && placed.number) reach(placed.id);
		if (boxes.has(`${stage}/0`)) reach(`${stage}/0`);
		bodies.set(stage, out);
	};
	try { for (const stage of ['vertex', 'fragment', 'light']) writeStage(stage); } catch (wrong) {
		if (!(wrong instanceof Strange)) throw wrong;
		return { trouble: wrong.box ? { why: 'box', word: wrong.box } : { why: 'unreadable' } };
	}

	const text: string[] = [], lines: Lines = [];
	let line = 1;
	const say = (said: string, by?: { id: string; title: string }) => { if (by) lines.push({ from: line, id: by.id, title: by.title }); text.push(said); line += said.split('\n').length; };
	const modes = [...shader.has].flatMap(([name, value]) => { const [first, second] = name.split('/'); return first === 'modes' ? MODES[second]?.[Number(value)] || [] : first === 'flags' && value === true && /^\w+$/.test(second) ? second : []; });
	say(`shader_type ${kind};`);
	if (modes.length) say(`render_mode ${modes.join(', ')};`);
	say('');
	for (const [name, type] of travels) say(`varying ${/^u?int$/.test(type) ? 'flat ' : ''}${type} var_${name};`);
	for (const one of before) say(one);
	for (const one of once.values()) say(`\n${one}`);
	for (const placed of boxes.values()) if (placed.box.words !== undefined && !placed.box.outs.length && !placed.box.ins.length) say(`\n${placed.box.words}`, { id: placed.id, title: placed.box.title });
	for (const [stage, body] of bodies) {
		// What nobody sets is 0, and not whatever was there.
		const unset = [...travels].filter(([name]) => (stage === 'vertex' ? ways.get(name) !== 1 : stage === 'fragment' && ways.get(name) === 1) && !set.has(`${stage} ${name}`));
		if (!body.length && !unset.length && !(stage === 'vertex' && corners.size) && stage !== 'fragment') continue;
		say(`\nvoid ${stage}() {`);
		for (const [name, type] of unset) say(`\tvar_${name} = ${literal(null, type)};`);
		if (stage === 'vertex') for (const one of corners) say(`\t{\n${inward(one, 2)}\n\t}`);
		for (const one of body) say(inward(one.text), one);
		say('}');
	}
	return { text: `${text.join('\n')}\n`, lines };
}

const inward = (text: string, by = 1): string => text.split('\n').map((line) => (line.trim() ? '\t'.repeat(by) + line : line)).join('\n');

/** Lines that somebody wrote themselves, with the names of the ports as what they are here. */
function ownLines(box: Box, ins: string[], name: (n: number) => string): string {
	const names = new Map<string, string>([...box.ins.map(([one], n): [string, string] => [one, ins[n]]), ...box.outs.map(([one], n): [string, string] => [one, name(n)])]);
	let last = '';
	return tokensOf(box.words ?? '').map((token) => {
		const is = token.kind === 'word' && last !== '.' ? names.get(token.text) : undefined;
		if (token.kind !== 'blank' && token.kind !== 'note') last = token.text;
		return is ?? token.text;
	}).join('');
}
