import { corners, type Form, type LabelSide, type Shape, type Turn, type Wire } from './layout';
import type { FlowDoc, Part } from './types';
import { deriveRoles, hueGap } from '$lib/theme/roles';
import type { Theme } from '$lib/theme/themeTypes';

// ---------------------------------------------------------------------------
// What the parts look like: one sign for each thing a part can do, drawn with a
// thin line and filled with the paper behind it. A triangle that points up gives,
// one that points down takes away, one with a line across it turns something into
// something else, a diamond decides, and a circle collects.
// ---------------------------------------------------------------------------

export const FORM_OF: Record<Part['kind'], Form> = { source: 'source', store: 'store', step: 'step', chance: 'diamond', choice: 'diamond', rule: 'box', exit: 'exit', goal: 'goal' };

/** The colour of the second thing that travels: green, or amber where the first one, the accent, is green itself. */
export function secondColor(theme: Theme | null): 'online' | 'warn' {
	if (!theme) return 'online';
	const roles = deriveRoles(theme);
	const [green, amber] = ['--w-online', '--w-warn'].map((role) => hueGap(roles['--w-accent'], roles[role]));
	return green < 45 && amber > green ? 'warn' : 'online';
}

const n = (value: number) => Math.round(value * 10) / 10;

/** The edge of a sign around 0,0. */
export function outline(form: Form, w: number, h: number, turn?: Turn): string {
	if (form === 'box') {
		const r = Math.min(6, h / 2);
		return `M${n(r - w)} ${n(-h)}H${n(w - r)}A${r} ${r} 0 0 1 ${n(w)} ${n(r - h)}V${n(h - r)}A${r} ${r} 0 0 1 ${n(w - r)} ${n(h)}H${n(r - w)}A${r} ${r} 0 0 1 ${n(-w)} ${n(h - r)}V${n(r - h)}A${r} ${r} 0 0 1 ${n(r - w)} ${n(-h)}Z`;
	}
	const points = corners(form, w, h, turn);
	return points ? `M${points.map(([x, y]) => `${n(x)} ${n(y)}`).join('L')}Z` : `M0 ${n(-h)}A${n(w)} ${n(h)} 0 0 1 0 ${n(h)}A${n(w)} ${n(h)} 0 0 1 0 ${n(-h)}Z`;
}

/** The line across a step. */
export function bar(w: number, h: number, turn: Turn = 'down'): string {
	if (turn === 'right' || turn === 'left') return `M0 ${n(-h)}V${n(h)}`;
	const y = n(turn === 'down' ? -h * 0.1 : h * 0.1);
	return `M${n(-w)} ${y}H${n(w)}`;
}

/** What moves: each thing has its own colour and its own form, so it can be told apart without colour. */
export const TOKENS = ['dot', 'square', 'triangle', 'kite'] as const;
export type Token = (typeof TOKENS)[number] | 'plain';

export function tokenPath(token: Token, r = 6): string {
	const s = Math.round(r * 100) / 120;
	if (token === 'square') return `M${n(-s)} ${n(-s)}H${n(s)}V${n(s)}H${n(-s)}Z`;
	if (token === 'triangle') return `M0 ${n(-r)}L${n(r)} ${n(r * 0.75)}H${n(-r)}Z`;
	if (token === 'kite') return `M0 ${n(-r * 1.15)}L${n(r)} 0L0 ${n(r * 1.15)}L${n(-r)} 0Z`;
	const o = token === 'plain' ? r * 0.72 : r;
	return `M0 ${n(-o)}A${n(o)} ${n(o)} 0 0 1 0 ${n(o)}A${n(o)} ${n(o)} 0 0 1 0 ${n(-o)}Z`;
}

export interface Thing {
	name: string;
	token: Token;
}

/** The things that travel, in the order the map names them. More than four share the plain dot. */
export function thingsOf(doc: Pick<FlowDoc, 'links'>): Thing[] {
	const names = [...new Set(doc.links.filter((link) => link.thing && !link.remark).map((link) => link.thing!.toLowerCase()))];
	return names.slice(0, TOKENS.length).map((name, i) => ({ name, token: TOKENS[i] }));
}

/** The store everything runs through: the one with the most lines, if it stands out. */
export function mainPart(doc: Pick<FlowDoc, 'parts' | 'links'>): string | null {
	const lines = new Map<string, number>();
	for (const link of doc.links) if (!link.remark) for (const id of [link.from, link.to]) lines.set(id, (lines.get(id) ?? 0) + 1);
	const stores = doc.parts.filter((part) => part.kind === 'store' && !part.kinds).sort((a, b) => (lines.get(b.id) ?? 0) - (lines.get(a.id) ?? 0));
	return stores.length && (lines.get(stores[0].id) ?? 0) >= 3 ? stores[0].id : null;
}

const makesOneGoal = (doc: FlowDoc, id: string): boolean => {
	const made = doc.links.filter((link) => link.from === id && !link.remark);
	return made.length === 1 && doc.parts.some((part) => part.id === made[0].to && part.kind === 'goal');
};

/** The map as shapes and lines. Words come from outside, because they depend on the language. */
export function drawingOf(doc: FlowDoc, words: { note: (part: Part) => string; wire: (index: number) => string }): { shapes: Shape[]; wires: Wire[] } {
	const main = mainPart(doc);
	const shapes: Shape[] = doc.parts.map((part) => {
		const form = FORM_OF[part.kind];
		const note = words.note(part);
		// Beside a chance or a choice stand its odds, not its name. A step says what it costs, and the goal under it what comes of it.
		const silent = form === 'diamond' ? !!note : form === 'step' && !!note && makesOneGoal(doc, part.id);
		return { id: part.id, form, name: silent ? '' : part.name, ...(form === 'diamond' || form === 'step' ? { quiet: true } : {}), note: note || undefined, ...(part.at ? { at: part.at } : {}), ...(part.id === main ? { big: true } : {}) };
	});
	const wires: Wire[] = doc.links.map((link, i) => ({ id: link.id, from: link.from, to: link.to, kind: link.remark ? 'hint' : 'flow', label: words.wire(i) || undefined }));
	for (const part of doc.parts) {
		if (!part.rule) continue;
		// No name has a line break in it, so none of these is ever the name of a link.
		wires.push({ id: `${part.id}\n<`, from: part.rule.of, to: part.id, kind: 'rule' });
		for (const on of part.rule.on) if (on !== part.id) wires.push({ id: `${part.id}\n>${on}`, from: part.id, to: on, kind: 'rule' });
	}
	return { shapes, wires };
}

export type { Form, LabelSide };
