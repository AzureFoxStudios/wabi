import type { Shape, Wire } from './layout';
import { FORM_OF, TOKENS, type Token } from './signs';
import type { FlowDoc, Part } from './types';
import { deriveRoles, hueGap } from '$lib/theme/roles';
import type { Theme } from '$lib/theme/themeTypes';

/** The colour of the second thing that travels: green, or amber where the first one, the accent, is green itself. */
export function secondColor(theme: Theme | null): 'online' | 'warn' {
	if (!theme) return 'online';
	const roles = deriveRoles(theme);
	const [green, amber] = ['--w-online', '--w-warn'].map((role) => hueGap(roles['--w-accent'], roles[role]));
	return green < 45 && amber > green ? 'warn' : 'online';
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

