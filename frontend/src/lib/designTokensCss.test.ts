import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

// Foundation tokens (design contract §4.1-§4.5, §4.7, §11): the type scale, the ellipsis face,
// radii and lift, motion, shell metrics, and the bridge that points legacy names at roles.
const read = (path: string) => readFileSync(new URL(`../styles/${path}`, import.meta.url), 'utf8');
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '');

const tokens = stripComments(read('tokens.css'));

interface Block {
	selector: string;
	decls: Map<string, string>;
	body: string;
}

/** Flat rule blocks (selector + declarations); nested @media blocks are flattened to their rules. */
function blocks(css: string): Block[] {
	const out: Block[] = [];
	const re = /([^{}]+)\{([^{}]*)\}/g;
	for (const match of css.matchAll(re)) {
		// Text before the brace, minus any statements (@import …;) that precede the rule.
		// `.w-wears` is a profile wearing a theme: it shares these rules with <html> and is left out here.
		const selector = (match[1].split(';').pop() ?? '').split(',').map((part) => part.trim().replace(/\s+/g, ' ')).filter((part) => !part.startsWith('.w-wears')).join(', ');
		const decls = new Map<string, string>();
		for (const decl of match[2].split(';')) {
			const colon = decl.indexOf(':');
			if (colon < 0) continue;
			decls.set(decl.slice(0, colon).trim(), decl.slice(colon + 1).trim().replace(/\s+/g, ' '));
		}
		out.push({ selector, decls, body: match[2] });
	}
	return out;
}

/** The first rule with this selector (optionally: the first that declares `name`). */
function block(css: string, selector: string, name?: string): Block {
	const found = blocks(css).find((candidate) => candidate.selector === selector && (!name || candidate.decls.has(name)));
	expect(found, `missing CSS rule: ${selector}`).toBeDefined();
	return found as Block;
}

describe('scales and shell metrics (§4.2, §4.3, §4.7)', () => {
	test('no token is declared twice in one block (the old semantic/legacy precedence trap)', () => {
		for (const candidate of blocks(tokens)) {
			const names = [...candidate.body.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]);
			const dupes = names.filter((name, index) => names.indexOf(name) !== index);
			expect(dupes, `duplicates in ${candidate.selector}`).toEqual([]);
		}
	});
});

describe('legacy bridge (§11)', () => {
	const bridge = block(tokens, 'body').decls;
	const BRIDGED = [
		'--surface-app', '--surface-base', '--surface-raised', '--surface-sunken', '--surface-hover', '--surface-selected',
		'--surface-card', '--surface-popover', '--surface-input', '--surface-modal', '--surface-panel', '--surface-overlay',
		'--surface-modal-overlay', '--text-heading', '--text-body', '--text-secondary', '--text-muted', '--text-placeholder',
		'--text-link', '--text-on-accent', '--accent-primary', '--accent-primary-color', '--accent-secondary',
		'--accent-secondary-color', '--accent-color', '--border-subtle', '--border-default', '--border-strong',
		'--border-focus', '--border-error', '--shadow-focus-ring', '--font-family-sans', '--font-family-mono',
	];

	test('every legacy color, border, focus and face name resolves through a --w-* role', () => {
		for (const name of BRIDGED) {
			const value = bridge.get(name);
			expect(value, `${name} is not bridged`).toBeDefined();
			expect(value, name).toMatch(/var\(--w-[\w-]+/);
		}
	});

	test('the bridge carries no raw colors, gradients or indigo fallbacks', () => {
		for (const [name, value] of bridge) {
			expect(value, name).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(|gradient\(/i);
		}
		// The bridged names are not also defined on :root, where the inline palette would shadow them.
		const root = block(tokens, ':root').decls;
		for (const name of BRIDGED) expect(root.has(name), `${name} also on :root`).toBe(false);
	});

	test('--w-on-accent only ever labels an accent fill', () => {
		// It is chosen against --w-accent, so on the page or a tinted band (the pinned bar is 18%
		// warning over the page) it can be white on pale amber. Text there is --w-text.
		const onAccent = [...bridge].filter(([, value]) => value.includes('--w-on-accent')).map(([name]) => name);
		expect(onAccent).toEqual(['--text-on-accent']);
	});
});
