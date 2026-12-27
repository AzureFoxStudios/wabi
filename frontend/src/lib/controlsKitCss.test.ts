import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Contract: design spec §7.1-§7.17, §7.25, §8.7-§8.8 (the control, overlay/state and prose kits)
// and critique foundation#9 (one selection grammar) / foundation#14 (no shadows on small tools).
// The stylesheets are read as text, so a regression fails without a browser. The dev specimen
// at /__kit_review renders every class checked here.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

const controls = read('../styles/controls-kit.css');
const overlays = read('../styles/kit-overlays.css');
const prose = read('../styles/kit-prose.css');
const kits: Record<string, string> = {
	'controls-kit.css': controls,
	'kit-overlays.css': overlays,
	'kit-prose.css': prose
};

interface Rule {
	selectors: string[];
	body: string;
	/** Enclosing at-rule preludes, outermost first. */
	context: string[];
}

/** The stylesheet without comments. */
const code = (source: string) => source.replace(/\/\*[\s\S]*?\*\//g, '');

/** Split a selector list on top-level commas (not the ones inside :where(), :is() or :not()). */
function splitSelectors(list: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let current = '';
	for (const ch of list) {
		if (ch === '(') depth++;
		if (ch === ')') depth--;
		if (ch === ',' && depth === 0) {
			parts.push(current.trim());
			current = '';
		} else {
			current += ch;
		}
	}
	parts.push(current.trim());
	return parts.filter(Boolean);
}

/** A small CSS rule reader: follows nested at-rule blocks, skips keyframe steps and @import. */
function rules(source: string): Rule[] {
	const css = code(source);
	const out: Rule[] = [];
	const stack: string[] = [];
	let buffer = '';
	for (let i = 0; i < css.length; i++) {
		const ch = css[i];
		if (ch === '{') {
			const prelude = buffer.trim().replace(/\s+/g, ' ');
			buffer = '';
			if (prelude.startsWith('@')) {
				stack.push(prelude);
				continue;
			}
			const end = css.indexOf('}', i);
			const body = css.slice(i + 1, end);
			if (!/^(from|to|[\d.]+%)/.test(prelude)) {
				out.push({ selectors: splitSelectors(prelude), body, context: [...stack] });
			}
			i = end;
		} else if (ch === '}') {
			stack.pop();
			buffer = '';
		} else if (ch === ';' && buffer.trim().startsWith('@')) {
			buffer = '';
		} else {
			buffer += ch;
		}
	}
	return out;
}

/** Every declaration of a rule body as [property, value]. */
function decls(body: string): Array<[string, string]> {
	return body
		.split(';')
		.map((d) => d.trim())
		.filter((d) => d.includes(':'))
		.map((d) => {
			const at = d.indexOf(':');
			return [d.slice(0, at).trim(), d.slice(at + 1).trim().replace(/\s+/g, ' ')] as [string, string];
		});
}

function decl(body: string, property: string): string | undefined {
	return decls(body).find(([p]) => p === property)?.[1];
}

const allRules = Object.entries(kits).flatMap(([name, source]) => rules(source).map((rule) => ({ name, ...rule })));

// ---------- a small cascade: selector matching and specificity over a synthetic tree ----------
// Enough of CSS to answer "which rule wins on this element" for the kit's own selectors: type,
// universal, class, attribute, :is/:where/:not, :first-child and the four combinators. Every
// other pseudo-class (:hover, :empty, :has, :checked, …) is treated as not matching, which is
// right for non-empty, unhovered content. Rules that style a pseudo-element never match.

interface El {
	tag: string;
	cls: string[];
	children: El[];
	parent?: El;
}

function el(tag: string, cls: string[] = [], children: El[] = []): El {
	const node: El = { tag, cls, children };
	for (const child of children) child.parent = node;
	return node;
}

const prevSibling = (node: El) => {
	const siblings = node.parent?.children ?? [];
	const at = siblings.indexOf(node);
	return at > 0 ? siblings[at - 1] : undefined;
};

/** Split a complex selector into compounds and the combinators between them. */
function complex(selector: string): { compounds: string[]; combinators: string[] } {
	const compounds: string[] = [];
	const combinators: string[] = [];
	let depth = 0;
	let current = '';
	let pending: string | null = null;
	for (const ch of selector.trim()) {
		if (ch === '(' || ch === '[') depth++;
		if (ch === ')' || ch === ']') depth--;
		if (depth === 0 && (ch === ' ' || ch === '>' || ch === '+' || ch === '~')) {
			if (current) {
				compounds.push(current);
				current = '';
				pending = ' ';
			}
			if (ch !== ' ') pending = ch;
			continue;
		}
		if (pending !== null) {
			combinators.push(pending);
			pending = null;
		}
		current += ch;
	}
	if (current) compounds.push(current);
	return { compounds, combinators };
}

/** The simple selectors of one compound: `li.a[x]:is(p)` → ['li', '.a', '[x]', ':is(p)']. */
function simples(compound: string): string[] {
	const parts: string[] = [];
	const lead = compound.match(/^(\*|[a-zA-Z][\w-]*)/);
	let i = 0;
	if (lead) {
		parts.push(lead[0]);
		i = lead[0].length;
	}
	while (i < compound.length) {
		const start = i;
		if (compound[i] === '[') {
			i = compound.indexOf(']', i) + 1;
		} else if (compound[i] === '.' || compound[i] === '#') {
			i++;
			while (i < compound.length && /[\w-]/.test(compound[i])) i++;
		} else if (compound[i] === ':') {
			i++;
			if (compound[i] === ':') i++;
			while (i < compound.length && /[\w-]/.test(compound[i])) i++;
			if (compound[i] === '(') {
				let depth = 0;
				do {
					if (compound[i] === '(') depth++;
					if (compound[i] === ')') depth--;
					i++;
				} while (depth > 0 && i < compound.length);
			}
		} else {
			throw new Error(`cannot read selector part "${compound.slice(i)}"`);
		}
		parts.push(compound.slice(start, i));
	}
	return parts;
}

const pseudoName = (part: string) => part.match(/^::?([\w-]+)/)?.[1] ?? '';
const pseudoArg = (part: string) => (part.includes('(') ? part.slice(part.indexOf('(') + 1, -1) : '');
const legacyPseudoElements = ['before', 'after', 'marker', 'placeholder', 'selection'];

type Specificity = [number, number, number];
const higher = (a: Specificity, b: Specificity) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

function specificity(selector: string): Specificity {
	const total: Specificity = [0, 0, 0];
	for (const compound of complex(selector).compounds) {
		for (const part of simples(compound)) {
			let s: Specificity = [0, 0, 0];
			if (part.startsWith('#')) s = [1, 0, 0];
			else if (part.startsWith('.') || part.startsWith('[')) s = [0, 1, 0];
			else if (part.startsWith('::') || legacyPseudoElements.includes(pseudoName(part))) s = [0, 0, 1];
			else if (part.startsWith(':')) {
				const name = pseudoName(part);
				if (name === 'where') s = [0, 0, 0];
				else if (['is', 'not', 'has'].includes(name)) s = splitSelectors(pseudoArg(part)).map(specificity).sort(higher).at(-1)!;
				else s = [0, 1, 0];
			} else if (part !== '*') s = [0, 0, 1];
			total[0] += s[0];
			total[1] += s[1];
			total[2] += s[2];
		}
	}
	return total;
}

function matchesCompound(node: El, compound: string): boolean {
	for (const part of simples(compound)) {
		if (part === '*') continue;
		if (part.startsWith('::') || legacyPseudoElements.includes(pseudoName(part))) return false;
		if (part.startsWith('.')) {
			if (!node.cls.includes(part.slice(1))) return false;
		} else if (part.startsWith('[') || part.startsWith('#')) {
			return false;
		} else if (part.startsWith(':')) {
			const name = pseudoName(part);
			const args = splitSelectors(pseudoArg(part));
			if (name === 'is' || name === 'where') {
				if (!args.some((s) => matches(node, s))) return false;
			} else if (name === 'not') {
				if (args.some((s) => matches(node, s))) return false;
			} else if (name === 'first-child') {
				if (prevSibling(node)) return false;
			} else {
				return false;
			}
		} else if (part !== node.tag) {
			return false;
		}
	}
	return true;
}

function matches(node: El, selector: string): boolean {
	const { compounds, combinators } = complex(selector);
	const from = (at: El | undefined, index: number): boolean => {
		if (!at || !matchesCompound(at, compounds[index])) return false;
		if (index === 0) return true;
		const combinator = combinators[index - 1];
		if (combinator === '>') return from(at.parent, index - 1);
		if (combinator === '+') return from(prevSibling(at), index - 1);
		if (combinator === '~') {
			for (let s = prevSibling(at); s; s = prevSibling(s)) if (from(s, index - 1)) return true;
			return false;
		}
		for (let a = at.parent; a; a = a.parent) if (from(a, index - 1)) return true;
		return false;
	};
	return from(node, compounds.length - 1);
}

/** The longhand a declaration sets for `property`, if any (margin and font shorthands expanded). */
function longhand(property: string, value: string, wanted: string): string | undefined {
	if (property === wanted) return value;
	const parts = value.split(/\s+(?![^(]*\))/);
	if (property === 'margin' && wanted === 'margin-top') return parts[0];
	if (property === 'margin' && wanted === 'margin-bottom') return parts[parts.length > 2 ? 2 : 0];
	if (property === 'margin-block' && wanted === 'margin-top') return parts[0];
	if (property === 'margin-block' && wanted === 'margin-bottom') return parts[1] ?? parts[0];
	if (property === 'font' && wanted === 'line-height') return value === 'inherit' ? 'inherit' : value.match(/\/\s*(calc\([^)]*\)|\S+)/)?.[1] ?? 'normal';
	return undefined;
}

/** The global element rules from base.css load before the kits. */
const base = read('../styles/base.css');
const cascadeRules = [...rules(base), ...rules(prose)].filter((r) => r.context.length === 0);

/** The winning value of `property` on `node` among base.css and the prose kit (top level only). */
function cascaded(node: El, property: string): string | undefined {
	let winner: { value: string; spec: Specificity; order: number } | undefined;
	cascadeRules.forEach((rule, order) => {
		for (const selector of rule.selectors) {
			if (!matches(node, selector)) continue;
			for (const [p, v] of decls(rule.body)) {
				const value = longhand(p, v, property);
				if (value === undefined) continue;
				const spec = specificity(selector);
				if (!winner || higher(spec, winner.spec) > 0 || (higher(spec, winner.spec) === 0 && order >= winner.order)) {
					winner = { value, spec, order };
				}
			}
		}
	});
	return winner?.value;
}

describe('kits paint only with roles', () => {
	test('no raw hex, rgb(), hsl() or named colours (color-mix of roles is the only mixing)', () => {
		for (const [name, source] of Object.entries(kits)) {
			const css = code(source);
			expect(`${name}: ${css.match(/#[0-9a-f]{3,8}\b/i)?.[0] ?? 'ok'}`).toBe(`${name}: ok`);
			expect(`${name}: ${css.match(/\b(rgba?|hsla?|oklch|lab|lch)\(/)?.[0] ?? 'ok'}`).toBe(`${name}: ok`);
		}
		const named = /(^|[\s,(])(white|black|red|green|blue|gray|grey|orange|yellow|purple|pink|silver|gold)(?=$|[\s,)])/i;
		for (const rule of allRules) {
			for (const [property, value] of decls(rule.body)) {
				expect(`${rule.name} ${rule.selectors[0]} ${property}: ${named.test(value) ? value : 'ok'}`).toBe(
					`${rule.name} ${rule.selectors[0]} ${property}: ok`
				);
			}
		}
	});

	test('no legacy colour tokens', () => {
		for (const [name, source] of Object.entries(kits)) {
			const legacy = code(source).match(/--(surface-|accent-primary|accent-secondary|text-(?!decoration)|color-|border-subtle)[\w-]*/);
			expect(`${name}: ${legacy?.[0] ?? 'ok'}`).toBe(`${name}: ok`);
		}
	});

	test('no !important and no transition: all', () => {
		for (const [name, source] of Object.entries(kits)) {
			expect(`${name}: ${code(source).includes('!important') ? '!important' : 'ok'}`).toBe(`${name}: ok`);
		}
		for (const rule of allRules) {
			for (const [property, value] of decls(rule.body)) {
				if (property !== 'transition' && property !== 'transition-property') continue;
				expect(`${rule.selectors[0]}: ${/(^|,\s*)all\b/.test(value) ? value : 'ok'}`).toBe(`${rule.selectors[0]}: ok`);
			}
		}
	});
});

describe('kit type follows the scale', () => {
	const serifTokens = /--w-t-(display|title|heading|subhead)\b|var\(--w-serif\)/;
	const monoTokens = /--w-t-(kicker|mono|micro)\b|var\(--w-mono\)/;
	// Selectors whose element inherits a serif face set by its parent rule (the day rule's label).
	const serifContexts = [/^\.w-dayrule\b/];

	test('sans never uses 600 (labels are 500, emphasis 700); mono never 600; serif may', () => {
		for (const rule of allRules) {
			const font = decl(rule.body, 'font');
			const weight = decl(rule.body, 'font-weight') ?? font?.match(/^(\d{3})\s/)?.[1];
			if (!weight || !/^\d+$/.test(weight) || Number(weight) < 550 || Number(weight) >= 700) continue;
			const isSerif = serifTokens.test(rule.body) || rule.selectors.every((s) => serifContexts.some((re) => re.test(s)));
			const isMono = monoTokens.test(rule.body);
			expect(`${rule.name} ${rule.selectors.join(', ')}: weight ${weight} ${isSerif && !isMono ? 'serif' : 'not serif'}`).toBe(
				`${rule.name} ${rule.selectors.join(', ')}: weight ${weight} serif`
			);
		}
	});

	test('every pixel text size scales with --w-fs', () => {
		for (const rule of allRules) {
			for (const [property, value] of decls(rule.body)) {
				if (property !== 'font' && property !== 'font-size' && property !== 'line-height') continue;
				if (!/\d+px/.test(value)) continue;
				expect(`${rule.selectors[0]} ${property}: ${value.includes('var(--w-fs)') ? 'scales' : value}`).toBe(
					`${rule.selectors[0]} ${property}: scales`
				);
			}
		}
	});

	test('corners come from the radius tokens', () => {
		for (const rule of allRules) {
			for (const [property, value] of decls(rule.body)) {
				if (!/radius$/.test(property)) continue;
				const ok = value === '0' || value === 'inherit' || value.split(/\s+(?![^(]*\))/).every((v) => v === '0' || /^(var\(--(radius-(sm|inner|md|lg|xl)|w-pill|w-avr)\)|calc\(var\(--radius-\w+\) \+ \d+px\))$/.test(v));
				expect(`${rule.selectors[0]} ${property}: ${ok ? 'token' : value}`).toBe(`${rule.selectors[0]} ${property}: token`);
			}
		}
	});
});

describe('§7.1 button and §7.2 icon button', () => {
	test('hover never changes size or position', () => {
		for (const rule of allRules) {
			if (!rule.selectors.some((s) => s.includes(':hover'))) continue;
			for (const property of ['transform', 'scale', 'translate', 'width', 'height', 'padding', 'margin']) {
				expect(`${rule.selectors[0]} ${property}: ${decl(rule.body, property) ?? 'none'}`).toBe(`${rule.selectors[0]} ${property}: none`);
			}
		}
	});
});

describe('§5.2 selection grammar in the kit', () => {
	test('no left bars: no inset side shadows and no coloured border-left', () => {
		for (const rule of allRules) {
			const shadow = decl(rule.body, 'box-shadow') ?? '';
			expect(`${rule.selectors[0]}: ${/inset\s+-?\d+px\s+0\s+0/.test(shadow) ? shadow : 'ok'}`).toBe(`${rule.selectors[0]}: ok`);
			const left = decl(rule.body, 'border-left') ?? '';
			expect(`${rule.selectors[0]}: ${/--w-(accent|sig|seal|danger)/.test(left) ? left : 'ok'}`).toBe(`${rule.selectors[0]}: ok`);
		}
	});
});

describe('§7.3-§7.9 controls and marks', () => {
	test('settings rows are rules, not boxes', () => {
		// The boxed legacy .w-row had no callers left; §7.11 reserves the name for the channel row,
		// so a leftover global box rule would land on every sidebar row.
		const legacy = allRules.filter((r) => r.selectors.some((s) => /(?<![\w-])\.w-(row|title|subtitle)(?![\w-])/.test(s)));
		expect(legacy.map((r) => r.selectors.join(', '))).toEqual([]);
	});
});

describe('forced colors keep every control state (§10)', () => {
	const forced = allRules.filter((r) => r.context.some((c) => c.includes('forced-colors: active')));
	const forcedFor = (selector: string) => forced.filter((r) => r.selectors.includes(selector));

	test('system colors appear only inside forced-colors blocks', () => {
		const system = /(^|[\s,(])(Canvas|CanvasText|Highlight|HighlightText|GrayText|ButtonFace|ButtonText|LinkText|Field|FieldText|Mark|MarkText|AccentColor|AccentColorText)(?=$|[\s,)])/;
		for (const rule of allRules) {
			if (rule.context.some((c) => c.includes('forced-colors'))) continue;
			for (const [property, value] of decls(rule.body)) {
				expect(`${rule.name} ${rule.selectors[0]} ${property}: ${system.test(value) ? value : 'ok'}`).toBe(`${rule.name} ${rule.selectors[0]} ${property}: ok`);
			}
		}
	});

	test('the selected segment key is the system selection, at least as heavy as the Daylight paper key', () => {
		const key = ":is([aria-pressed='true'], [aria-checked='true'], [aria-selected='true'], [aria-current='page'])";
		const rule = forcedFor(`.w-seg > ${key}`)[0];
		expect(decl(rule.body, 'background')).toBe('Highlight');
		expect(decl(rule.body, 'color')).toBe('HighlightText');
		const daylight = rules(controls).find((r) => r.context.length === 0 && r.selectors.includes(`:root[data-mode='light'] .w-seg > ${key}`))!;
		const heaviest = rule.selectors.map(specificity).sort(higher).at(-1)!;
		expect(higher(heaviest, specificity(daylight.selectors[0]))).toBeGreaterThanOrEqual(0);
	});
});

describe('touch targets reach 44px under a coarse pointer (§10)', () => {
	const coarse = allRules.filter((r) => r.context.some((c) => c.includes('pointer: coarse')));
	const coarseFor = (selector: string) => coarse.filter((r) => r.selectors.includes(selector));

	test('buttons, fields, selects, segment keys, choices and disclosures are 44px', () => {
		// A floor, not a fixed height: a long label may wrap to two lines on a phone.
		expect(decl(coarseFor('.w-btn')[0].body, 'min-height')).toBe('44px');
		expect(decl(coarseFor('.w-ibtn')[0].body, 'height')).toBe('44px');
		expect(decl(coarseFor('.w-select')[0].body, 'height')).toBe('44px');
		expect(decl(coarseFor(".w-seg > :is(button, a, [role='radio'], [role='tab'])")[0].body, 'height')).toBe('44px');
		expect(decl(coarseFor('.w-choice')[0].body, 'min-height')).toBe('44px');
		expect(decl(coarseFor('.w-disclosure')[0].body, 'height')).toBe('44px');
		expect(decl(coarseFor(":root input[type='range'].w-range")[0].body, 'height')).toBe('44px');
	});

	test('the switch, reactions and the toast action get an invisible 44px hit area without changing their drawing', () => {
		for (const selector of ['.w-switch::before', '.w-react::before', '.w-toast__action::before']) {
			const hit = coarseFor(selector)[0];
			expect(`${selector}: ${hit ? decl(hit.body, 'height') : 'missing'}`).toBe(`${selector}: 44px`);
			expect(decl(hit.body, 'width')).toBe('max(100%, 44px)');
			expect(decl(hit.body, 'position')).toBe('absolute');
			expect(decl(hit.body, 'background')).toBeUndefined();
		}
		expect(decl(coarseFor('.w-react')[0].body, 'position')).toBe('relative');
		expect(decl(coarseFor('.w-toast__action')[0].body, 'position')).toBe('relative');
		// The drawn switch stays 36×20 everywhere.
		expect(coarse.some((r) => r.selectors.includes('.w-switch') && (decl(r.body, 'width') || decl(r.body, 'height')))).toBe(false);
	});

	test('outline entries grow to 44px (18px line + 13px above and below)', () => {
		const entry = coarseFor('.w-outline :is(a, button)')[0];
		expect(decl(entry.body, 'padding-top')).toBe('13px');
		expect(decl(entry.body, 'padding-bottom')).toBe('13px');
	});
});

describe('§8.7-§8.8 and §7.17 prose kit', () => {
	// The rhythm is checked as the cascade's outcome, with base.css's global `p` rule in play: a
	// heavier `.w-prose p { margin: 0 }` once zeroed every gap while the declarations still read 18px.
	describe('block rhythm wins the cascade', () => {
		const h2 = el('h2');
		const p1 = el('p');
		const p2 = el('p');
		const h3 = el('h3');
		const p3 = el('p');
		const ol = el('ol');
		const li = el('li', [], [el('p'), el('p')]);
		ol.children.push(li);
		li.parent = ol;
		const quote = el('blockquote', [], [el('p'), el('p')]);
		const hr = el('hr');
		const afterRule = el('p');
		el('div', ['w-prose'], [h2, p1, p2, h3, p3, ol, quote, hr, afterRule]);

		test('p + p is 18px', () => {
			expect(cascaded(p2, 'margin-top')).toBe('18px');
		});

		test('lists and quotes keep 18px above; the first block after a rule starts flush', () => {
			expect(cascaded(ol, 'margin-top')).toBe('18px');
			expect(cascaded(quote, 'margin-top')).toBe('18px');
			expect(cascaded(afterRule, 'margin-top')).toBe('0');
		});

		test('nested paragraphs lose the global margins but keep their own spacing', () => {
			expect(cascaded(li.children[0], 'margin-top')).toBe('0');
			expect(cascaded(li.children[1], 'margin-top')).toBe('6px');
			expect(cascaded(quote.children[0], 'margin-top')).toBe('0');
			expect(cascaded(quote.children[1], 'margin-top')).toBe('12px');
			for (const p of [p1, p2, p3, li.children[0], quote.children[1]]) {
				expect(cascaded(p, 'margin-bottom')).toBe('0');
			}
		});

		test('paragraphs inherit the reading line instead of the global 1.5', () => {
			for (const p of [p1, p2, li.children[0], quote.children[0]]) {
				expect(cascaded(p, 'line-height')).toBe('inherit');
			}
		});
	});
});
