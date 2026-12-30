import type { Form, LabelSide, Shape, Wire } from './layout';
import type { FlowNet } from './engine';
import type { FlowDoc, Part } from './types';
import { deriveRoles, hueGap } from '$lib/theme/roles';
import type { Theme } from '$lib/theme/themeTypes';

// ---------------------------------------------------------------------------
// What the parts look like. One rule for all of them: the edge fills up, and
// when it is full something happens. A drop falls, a store is full, a step is
// done, a price is saved up, a rule kicks in.
// ---------------------------------------------------------------------------

export const FORM_OF: Record<Part['kind'], Form> = { source: 'drop', store: 'round', step: 'hex', chance: 'diamond', choice: 'diamond', rule: 'box', exit: 'drain', goal: 'badge' };

/** The colour of the second thing that travels: green, or amber where the first one, the accent, is green itself. */
export function secondColor(theme: Theme | null): 'online' | 'warn' {
	if (!theme) return 'online';
	const roles = deriveRoles(theme);
	const [green, amber] = ['--w-online', '--w-warn'].map((role) => hueGap(roles['--w-accent'], roles[role]));
	return green < 45 && amber > green ? 'warn' : 'online';
}

const n = (value: number) => Math.round(value * 10) / 10;

/** The edge of a shape around 0,0, starting at the top and going clockwise. */
export function outline(form: Form, w: number, h: number): string {
	switch (form) {
		case 'drop':
			return `M0 ${n(-h)}C${n(w * 0.42)} ${n(-h * 0.5)} ${n(w)} ${n(-h * 0.12)} ${n(w)} ${n(h * 0.28)}A${n(w)} ${n(h * 0.72)} 0 0 1 ${n(-w)} ${n(h * 0.28)}C${n(-w)} ${n(-h * 0.12)} ${n(-w * 0.42)} ${n(-h * 0.5)} 0 ${n(-h)}Z`;
		case 'hex':
			return `M0 ${n(-h)}L${n(w * 0.52)} ${n(-h)}L${n(w)} 0L${n(w * 0.52)} ${n(h)}L${n(-w * 0.52)} ${n(h)}L${n(-w)} 0L${n(-w * 0.52)} ${n(-h)}Z`;
		case 'diamond': {
			const r = 0.13;
			return `M0 ${n(-h)}Q${n(w * r * 0.5)} ${n(-h)} ${n(w * r)} ${n(-h * (1 - r))}L${n(w * (1 - r))} ${n(-h * r)}Q${n(w * 1.02)} 0 ${n(w * (1 - r))} ${n(h * r)}L${n(w * r)} ${n(h * (1 - r))}Q0 ${n(h * 1.02)} ${n(-w * r)} ${n(h * (1 - r))}L${n(-w * (1 - r))} ${n(h * r)}Q${n(-w * 1.02)} 0 ${n(-w * (1 - r))} ${n(-h * r)}L${n(-w * r)} ${n(-h * (1 - r))}Q${n(-w * r * 0.5)} ${n(-h)} 0 ${n(-h)}Z`;
		}
		case 'badge':
		case 'box': {
			const r = Math.min(form === 'box' ? 9 : Infinity, Math.min(w, h) * 0.38);
			return `M0 ${n(-h)}L${n(w - r)} ${n(-h)}Q${n(w)} ${n(-h)} ${n(w)} ${n(r - h)}L${n(w)} ${n(h - r)}Q${n(w)} ${n(h)} ${n(w - r)} ${n(h)}L${n(r - w)} ${n(h)}Q${n(-w)} ${n(h)} ${n(-w)} ${n(h - r)}L${n(-w)} ${n(r - h)}Q${n(-w)} ${n(-h)} ${n(r - w)} ${n(-h)}Z`;
		}
		default:
			return `M0 ${n(-h)}A${n(w)} ${n(h)} 0 0 1 0 ${n(h)}A${n(w)} ${n(h)} 0 0 1 0 ${n(-h)}Z`;
	}
}

/** What moves: each thing has its own colour and its own form, so it can be told apart without colour. */
export const TOKENS = ['dot', 'square', 'triangle', 'kite'] as const;
export type Token = (typeof TOKENS)[number] | 'plain';

export function tokenPath(token: Token, r = 5): string {
	if (token === 'square') return `M${-r * 0.92} ${-r * 0.92}H${r * 0.92}V${r * 0.92}H${-r * 0.92}Z`;
	if (token === 'triangle') return `M0 ${-r * 1.15}L${r * 1.1} ${r * 0.85}H${-r * 1.1}Z`;
	if (token === 'kite') return `M0 ${-r * 1.3}L${r * 1.05} 0L0 ${r * 1.3}L${-r * 1.05} 0Z`;
	const s = token === 'plain' ? r * 0.72 : r;
	return `M0 ${-s}A${s} ${s} 0 0 1 0 ${s}A${s} ${s} 0 0 1 0 ${-s}Z`;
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

/** The map as shapes and lines. Words come from outside, because they depend on the language. */
export function drawingOf(doc: FlowDoc, words: { note: (part: Part) => string; wire: (index: number) => string }): { shapes: Shape[]; wires: Wire[] } {
	const main = mainPart(doc);
	const shapes: Shape[] = doc.parts.map((part) => ({ id: part.id, form: FORM_OF[part.kind], name: part.name, note: words.note(part) || undefined, ...(part.at ? { at: part.at } : {}), ...(part.id === main ? { big: true } : {}) }));
	const wires: Wire[] = doc.links.map((link, i) => ({ id: link.id, from: link.from, to: link.to, kind: link.remark ? 'hint' : 'flow', label: words.wire(i) || undefined }));
	for (const part of doc.parts) {
		if (!part.rule) continue;
		// No name has a line break in it, so none of these is ever the name of a link.
		wires.push({ id: `${part.id}\n<`, from: part.rule.of, to: part.id, kind: 'rule' });
		for (const on of part.rule.on) if (on !== part.id) wires.push({ id: `${part.id}\n>${on}`, from: part.id, to: on, kind: 'rule' });
	}
	return { shapes, wires };
}

/** Where along the outline a pie for "4 in 10" is cut. */
export function pie(shares: readonly number[], r: number): { d: string; slot: number }[] {
	let from = 0;
	const slices: { d: string; slot: number }[] = [];
	shares.forEach((share, slot) => {
		const part = Math.min(1 - from, share / 100);
		if (part <= 0.001) return;
		const point = (at: number) => `${n(Math.sin(at * 2 * Math.PI) * r)} ${n(-Math.cos(at * 2 * Math.PI) * r)}`;
		slices.push({ slot, d: part > 0.999 ? `M0 ${-r}A${r} ${r} 0 1 1 0 ${r}A${r} ${r} 0 1 1 0 ${-r}Z` : `M0 0L${point(from)}A${r} ${r} 0 ${part > 0.5 ? 1 : 0} 1 ${point(from + part)}Z` });
		from += part;
	});
	return slices;
}

export const shareOf = (net: FlowNet, link: string): number => net.share[net.linkIndex.get(link) ?? -1] ?? 0;
export type { Form, LabelSide };
