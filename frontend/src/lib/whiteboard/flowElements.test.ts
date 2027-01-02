import locale from '../i18n/locales/en.json';
import { beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { boardStore } from './boardStore';
import { mergeOwn, noteOwn } from './boardOwn';
import { DEFAULT_WHITEBOARD_POLICY } from './boardTypes';
import { hitTestElement, movableOf, pickElement } from './coords';
import type { BoardElement, FlowLinkElement, FlowNodeElement } from './elementTypes';
import { fitFlowLabel, flowDrawKey, flowElementToSvg, restingFigures } from './flowDraw';
import { flowCurveOf, isFlowLink, isFlowNode, leadsNowhere, placeFlowLinks, readFlowMap } from './flowMap';
import { buildStarter, FLOW_STARTERS, newFlowLink, newFlowNode } from './flowParts';
import { pilingUp, startFlow, step } from './flowSim';
import { flowRole, joinFlowNodes, placeFlowNode } from './flowTool';
import { getToolHandler, type ToolPointerEvent } from './tools';

globalThis.requestAnimationFrame ??= ((run: () => void) => { run(); return 0; }) as unknown as typeof requestAnimationFrame;
globalThis.cancelAnimationFrame ??= () => {};

const els = () => get(boardStore).elements;
const node = (label: string) => els().find((el): el is FlowNodeElement => isFlowNode(el) && el.label === label)!;
const links = () => els().filter(isFlowLink);
const at = (x: number, y: number): ToolPointerEvent => ({ boardX: x, boardY: y, screenX: x, screenY: y, pressure: 1, shiftKey: false, ctrlKey: false, altKey: false, button: 0 });

function three(): void {
	for (const [i, role] of (['source', 'store', 'goal'] as const).entries()) {
		const made = placeFlowNode(role, 100 + i * 400, 100);
		boardStore.updateElement(made.id, { label: 'abc'[i] } as Partial<BoardElement>, { recordHistory: false });
	}
	joinFlowNodes(node('a').id, node('b').id);
	joinFlowNodes(node('b').id, node('c').id);
}

beforeEach(() => {
	boardStore.setBoardId('flow-test');
	boardStore.forget('flow-test');
	three();
});

describe('parts and links on a board', () => {
	test('a deleted part takes its links along, and one step brings all of it back', () => {
		const before = els().map((el) => el.id).sort();
		boardStore.deleteElements([node('b').id]);
		expect(els().map((el) => (el as FlowNodeElement).label)).toEqual(['a', 'c']);
		boardStore.undo();
		expect(els().map((el) => el.id).sort()).toEqual(before);
	});

	test('copied links join the copied parts', () => {
		const old = new Set(els().map((el) => el.id));
		boardStore.duplicateElements([node('a').id, node('b').id, ...links().map((l) => l.id)]);
		const fresh = els().filter((el) => !old.has(el.id));
		const parts = fresh.filter(isFlowNode).map((el) => el.id);
		const copied = fresh.filter(isFlowLink);
		expect(parts.length).toBe(2);
		expect(copied.length).toBe(1);
		expect(parts).toContain(copied[0].fromId);
		expect(parts).toContain(copied[0].toId);
	});

	test('a moved part changes the drawing of its link and nothing of the link itself', () => {
		const stored = JSON.stringify(links());
		const key = () => flowDrawKey(placeFlowLinks(els()).find(isFlowLink)!, new Map());
		const before = key();
		boardStore.updateElement(node('a').id, { y: 500 });
		expect(key()).not.toBe(before);
		expect(JSON.stringify(links())).toBe(stored);
	});

	test('what somebody else moved is drawn again', () => {
		const a = node('a');
		boardStore.updateElementsSilent([{ id: a.id, partial: { x: a.x + 5 } }]);
		expect(node('a').updatedAt).toBeGreaterThan(a.updatedAt);
	});

	test('a link is hit on its line and its number, and has no box to move', () => {
		const link = links()[0];
		expect(hitTestElement(link, 300, 100, 6)).toBe(false);
		expect(pickElement(els(), 300, 100, 6)).toBe(link);
		expect(pickElement(els(), 300, 160, 6)).toBe(null);
		expect(movableOf([node('a'), link])).toEqual([node('a')]);
	});

	test('two parts are joined once in each direction', () => {
		const n = links().length;
		joinFlowNodes(node('a').id, node('b').id);
		expect(links().length).toBe(n);
		joinFlowNodes(node('c').id, node('a').id);
		joinFlowNodes(node('b').id, node('a').id);
		joinFlowNodes(node('b').id, node('b').id);
		expect(links().length).toBe(n);
	});

	test('both versions of a part changed offline are kept, and links stay on the first', () => {
		const layers = get(boardStore).layers;
		const policy = { ...DEFAULT_WHITEBOARD_POLICY };
		const before = { elements: els(), layers, policy };
		const b = node('b');
		const change = (label: string) => ({ ...before, elements: els().map((el) => (el.id === b.id ? { ...b, label } : el)) as BoardElement[] });
		const mine = change('mine');
		const merged = mergeOwn(noteOwn(new Map(), before, mine, 1), mine, change('theirs'), true, () => 'copy');
		const now = merged.elements.filter(isFlowNode).filter((el) => ['mine', 'theirs'].includes(el.label));
		expect(now.map((el) => [el.id, el.label])).toEqual([[b.id, 'theirs'], ['copy', 'mine']]);
		expect(merged.elements.filter(isFlowLink)).toEqual(links());
		expect(readFlowMap(merged.elements).links.length).toBe(2);
	});

	test('a link that lost its part offline is kept, not drawn, and does nothing', () => {
		const orphan = els().filter((el) => el.id !== node('b').id);
		expect(placeFlowLinks(orphan).filter(isFlowLink)).toEqual([]);
		expect(readFlowMap(orphan).links).toEqual([]);
	});
});

describe('the flow tool', () => {
	test('puts the chosen part on empty paper, and a drag puts nothing', () => {
		flowRole.set('exit');
		const tool = getToolHandler('flow');
		tool.onPointerDown(at(100, 600))!.onPointerUp(at(103, 602));
		const made = els().at(-1) as FlowNodeElement;
		expect([made.type, made.role]).toEqual(['flow-node', 'exit']);
		expect([...get(boardStore).selection]).toEqual([made.id]);
		const n = els().length;
		tool.onPointerDown(at(900, 900))!.onPointerUp(at(1100, 900));
		expect(els().length).toBe(n);
	});

	test('parts do not go on a paint layer, where nobody would see them', () => {
		const layer = get(boardStore).activeLayerId;
		boardStore.addRasterLayer('Paint');
		expect(get(boardStore).activeLayerId).not.toBe(layer);
		placeFlowNode('store', 0, 900);
		expect(els().at(-1)!.layerId).toBe(layer);
	});

	test('the handle pulls a link, the part itself moves', () => {
		const a = node('a');
		const c = node('c');
		const tool = getToolHandler('flow');
		const pull = tool.onPointerDown(at(a.x + a.width, a.y + a.height / 2))!;
		pull.onPointerMove(at(c.x + 50, c.y + 20));
		expect(pull.getPreview()!.type).toBe('arrow');
		pull.onPointerUp(at(c.x + 50, c.y + 20));
		expect(links().some((l) => l.fromId === a.id && l.toId === c.id)).toBe(true);
		const drag = tool.onPointerDown(at(a.x + 40, a.y + 20))!;
		drag.onPointerMove(at(a.x + 40, a.y + 120));
		drag.onPointerUp(at(a.x + 40, a.y + 120));
		expect(node('a').y).toBe(a.y + 100);
	});
});

describe('drawing', () => {
	test('labels are cut to fit', () => {
		const m = (t: string) => t.length * 10;
		expect(fitFlowLabel('In progress', 200, 1, m)).toEqual(['In progress']);
		expect(fitFlowLabel('In progress', 80, 2, m)).toEqual(['In', 'progress']);
		expect(fitFlowLabel('In progress', 80, 1, m)).toEqual(['In prog…']);
		expect(fitFlowLabel('abcdefghijkl', 40, 2, m)).toEqual(['abcd', 'efg…']);
		expect(fitFlowLabel('x', 1, 1, m)).toEqual(['x…']);
		expect(fitFlowLabel('  ', 80, 2, m)).toEqual([]);
	});

	test('the SVG escapes names and has every part', () => {
		const a = { ...newFlowNode('store', '<b>&', 0, 0, 'l', 1), start: 4, limit: 9 };
		const b = newFlowNode('goal', 'Done', 400, 0, 'l', 2);
		const list = placeFlowLinks([a, b, newFlowLink(a, b, 3)]);
		const svg = list.map((el) => flowElementToSvg(el, restingFigures(list), 0, 0)).join('');
		expect(svg).toContain('&#60;b&#62;&#38;');
		expect(svg).toContain('4 / 9');
		expect(svg).not.toContain('NaN');
	});
});

describe('ready-made maps', () => {
	const build = (name: (typeof FLOW_STARTERS)[number]) => buildStarter(name, 0, 0, 1, (k) => k, (k) => k);
	const after = (list: BoardElement[], rounds: number) => {
		const map = readFlowMap(list);
		let state = startFlow(map);
		for (let i = 0; i < rounds; i++) state = step(map, state);
		return { map, state };
	};

	test('each is one step to take back, and every link holds', () => {
		for (const name of FLOW_STARTERS) {
			const before = els().length;
			const list = build(name);
			boardStore.addFlowMap(list);
			expect(els().length).toBe(before + list.length);
			expect(readFlowMap(list).links.length).toBe(list.filter(isFlowLink).length);
			boardStore.undo();
			expect(els().length).toBe(before);
		}
	});

	test('every name and thing in them is translated', () => {
		const wb = locale.wb as Record<string, string>;
		for (const name of FLOW_STARTERS) {
			expect(wb[`flow_starter_${name}`]).toBeTruthy();
			buildStarter(name, 0, 0, 1, (key) => { expect(wb[`flow_part_${key}`]).toBeTruthy(); return ''; }, (key) => { expect(wb[`flow_thing_${key}`]).toBeTruthy(); return ''; });
		}
	});

	test('card flow piles up in progress until its last link carries 3', () => {
		const list = build('cards');
		const { map, state } = after(list, 12);
		const doing = list.find((el): el is FlowNodeElement => isFlowNode(el) && el.label === 'doing')!;
		expect([...pilingUp(state)]).toEqual([doing.id]);
		const fixed = list.map((el) => (isFlowLink(el) && el.fromId === doing.id ? { ...el, amount: 3 } as FlowLinkElement : el));
		expect([...pilingUp(step(readFlowMap(fixed), state))]).toEqual([]);
		expect(leadsNowhere(map).size).toBe(0);
	});

	test('the others show what they are for', () => {
		const label = (list: BoardElement[], id: string) => (list.find((el) => el.id === id) as FlowNodeElement).label;
		const ai = build('ai');
		expect([...pilingUp(after(ai, 30).state)].map((id) => label(ai, id))).toEqual(['waiting']);
		const game = build('game');
		const run = after(game, 30);
		expect([...leadsNowhere(run.map)].map((id) => label(game, id))).toEqual(['stones']);
		expect([...pilingUp(run.state)].map((id) => label(game, id))).toEqual(['stones']);
		const members = build('members');
		expect(pilingUp(after(members, 30).state).size).toBe(0);
	});
});
