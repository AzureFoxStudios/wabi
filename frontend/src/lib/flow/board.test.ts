import { describe, expect, test } from 'bun:test';
import type { BoardElement, FlowLinkElement, FlowNodeElement } from '$lib/whiteboard/elementTypes';
import { isFlowNode, readFlowMap } from '$lib/whiteboard/flowMap';
import { buildStarter, FLOW_STARTERS, newFlowLink, newFlowNode } from '$lib/whiteboard/flowParts';
import { startFlow, step } from '$lib/whiteboard/flowSim';
import { boardToDoc } from './board';
import { playRound, readyToRun, startRun } from './engine';
import { readFlowText, writeFlowText } from './text';

const word = (role: string) => role;

/** Round by round: what the board shows and what the map in the message shows. */
function sameRun(elements: BoardElement[], rounds: number): void {
	const map = readFlowMap(elements);
	const { doc, mistakes } = readFlowText(writeFlowText(boardToDoc(elements, 'A map', word)));
	expect(mistakes).toEqual([]);
	const nodes = elements.filter(isFlowNode);
	const net = readyToRun(doc);
	const state = startRun(net);
	let board = startFlow(map);
	for (let round = 0; round < rounds; round++) {
		board = step(map, board);
		playRound(net, state);
		const here = nodes.filter((node) => board.have.has(node.id)).map((node) => board.have.get(node.id));
		const there = nodes.filter((node) => board.have.has(node.id)).map((node) => state.have[net.index.get(doc.parts[nodes.indexOf(node)].id)!]);
		expect(there).toEqual(here);
	}
}

/** Same numbers on every machine. */
function dice(seed: number) {
	let n = seed;
	return (most: number) => {
		n = (Math.imul(n, 1103515245) + 12345) & 0x7fffffff;
		return (n >>> 8) % most;
	};
}

describe('from the whiteboard into a message', () => {
	for (const starter of FLOW_STARTERS) test(`${starter} runs the same`, () => sameRun(buildStarter(starter, 0, 0, 1, (key) => key, (key) => key), 200));

	test('200 random maps run the same, full stores and circles included', () => {
		let played = 0;
		for (let seed = 1; seed <= 200; seed++) {
			const any = dice(seed);
			const nodes: FlowNodeElement[] = Array.from({ length: 3 + any(7) }, (_, i) => {
				const role = i === 0 ? 'source' : (['source', 'store', 'store', 'step', 'exit', 'goal'] as const)[any(6)];
				return { ...newFlowNode(role, `Part ${i}`, any(4) * 324, any(4) * 150, '', i), id: `n${i}`, ...(role === 'source' ? { rate: any(8) } : role === 'store' ? { start: any(6), limit: any(3) ? any(12) : 0 } : {}) };
			});
			const links: FlowLinkElement[] = [];
			for (let i = 0; i < nodes.length * 2; i++) {
				const from = nodes[any(nodes.length)];
				const to = nodes[any(nodes.length)];
				if (from === to || links.some((one) => one.fromId === from.id && one.toId === to.id)) continue;
				links.push({ ...newFlowLink(from, to, 50 + i, any(6)), id: `k${String(any(1000)).padStart(4, '0')}${i}` });
			}
			const all = [...nodes, ...links];
			if (!readFlowMap(all).links.length) continue;
			sameRun(all, 40);
			played++;
		}
		expect(played).toBeGreaterThan(150);
	});

	test('names stay apart, and nothing else of the board comes along', () => {
		const a = { ...newFlowNode('source', '', 0, 0, 'layer', 1), createdBy: 'somebody' };
		const b = newFlowNode('store', 'Wood', 324, 0, 'layer', 2);
		const c = newFlowNode('store', 'wood', 324, 300, 'layer', 3);
		const text = writeFlowText(boardToDoc([a, b, c, { ...newFlowLink(a, b, 4, 2), resource: 'logs, wet' }, newFlowLink(b, c, 5)], ' My  map ', () => 'Source'));
		expect(text).toContain('title: My map');
		expect(text).toContain('store wood 2');
		expect(text).toContain('Source -> Wood: 2 "logs, wet"');
		expect(text).not.toContain('somebody');
		expect(text).not.toContain(a.id);
		expect(readFlowText(text).mistakes).toEqual([]);
	});

	test('whatever a line is called on the board, it is called in the text', () => {
		for (const resource of ['CO2', 'H2O', '2x4 planks', 'logs, wet', '50% milk', '20 baht', '100 g bags', 'all', 'all sorts', 'a coin', 'a few logs', 'half a log', 'songs a day', 'vitamin B 12', 'in 5 minutes', '"quoted"', '{Price}', '1,500', '$5', 'logs: big', 'daily', 'first', '+ 5'])
			for (const rate of [1, 2]) {
				const [tree, air] = [newFlowNode('source', 'Tree', 0, 0, 'layer', 1), newFlowNode('store', 'Air', 324, 0, 'layer', 2)];
				const text = writeFlowText(boardToDoc([{ ...tree, rate }, air, { ...newFlowLink(tree, air, 3, rate), resource }], '', () => 'Source'));
				const { doc, mistakes } = readFlowText(text);
				const [link] = doc.links;
				expect({ resource, rate, mistakes, is: [link.thing, link.label, link.all || link.amount === rate] }).toEqual({ resource, rate, mistakes: [], is: [resource.replaceAll('"', resource === '"quoted"' ? "'" : ''), undefined, true] });
			}
	});

	test('only the chosen parts, and the links between them', () => {
		const all = buildStarter('game', 0, 0, 1, (key) => key, (key) => key);
		const some = new Set(all.filter(isFlowNode).filter((node) => ['forest', 'wood'].includes(node.label)).map((node) => node.id));
		const doc = boardToDoc(all, '', word, some);
		expect(doc.parts.map((part) => part.id)).toEqual(['forest', 'wood']);
		expect(doc.links).toHaveLength(1);
	});

	test('a tidy board keeps its places, a crowded one is laid out again', () => {
		const at = (x: number, y: number, i: number) => newFlowNode('store', `S${i}`, x, y, '', i);
		expect(boardToDoc([at(0, 0, 1), at(330, 0, 2), at(160, 155, 3)], '', word).parts.map((part) => part.at)).toEqual([[1, 1], [2, 1], [1.5, 2]]);
		expect(boardToDoc([at(0, 0, 1), at(40, 20, 2), at(160, 155, 3)], '', word).parts.some((part) => part.at)).toBe(false);
		expect(boardToDoc([at(0, 0, 1), at(330, 0, 2)], '', word).parts.some((part) => part.at)).toBe(false);
	});
});
