/**
 * Older components (no runes) redraw an expression only when a name that stands
 * in it changes. A helper that reads a store or a changing value the expression
 * does not name leaves the screen old. This walks every older component and
 * fails for a drawn place that still does that, unless the place is listed
 * below with the reason it is left alone.
 */
import { expect, test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'svelte/compiler';

const SRC = new URL('../', import.meta.url).pathname;
const DRAWN = new Set(['shown', 'const', 'if', 'class', 'each', 'KeyBlock', 'AwaitBlock']);
const BORING = new Set(['$_', '$currentLocale', '$locale', '$t']);

/** Drawn places that stay as they are, each with why. */
const HARMLESS: { file: string; call: string; why: string }[] = [
	{ file: 'lib/components/LoreChannel.svelte', call: 'ensureThumb', why: 'It starts a download while the picture is drawn. Handing more over can make it run in a circle.' }
];

const isNode = (v: unknown): v is { type: string; [k: string]: unknown } => !!v && typeof v === 'object' && typeof (v as { type?: unknown }).type === 'string';
function* kids(node: { type: string; [k: string]: unknown }): Generator<[string, { type: string; [k: string]: unknown }]> {
	for (const [k, v] of Object.entries(node)) {
		if (k === 'loc' || k === 'metadata' || k === 'parent' || k === 'typeAnnotation' || k === 'returnType' || k === 'typeParameters' || k === 'typeArguments') continue;
		if (Array.isArray(v)) { for (const x of v) if (isNode(x)) yield [k, x]; }
		else if (isNode(v)) yield [k, v];
	}
}
const names = (pattern: any, out = new Set<string>()): Set<string> => {
	if (!pattern) return out;
	if (pattern.type === 'Identifier') out.add(pattern.name);
	else if (pattern.type === 'Property') names(pattern.value, out);
	else if (pattern.type === 'RestElement') names(pattern.argument, out);
	else if (pattern.type === 'AssignmentPattern') names(pattern.left, out);
	else if (pattern.type === 'ObjectPattern') pattern.properties.forEach((p: any) => names(p, out));
	else if (pattern.type === 'ArrayPattern') pattern.elements.forEach((p: any) => names(p, out));
	return out;
};
const isFn = (n: any) => n?.type === 'ArrowFunctionExpression' || n?.type === 'FunctionExpression' || n?.type === 'FunctionDeclaration';
const AT_ONCE = new Set(['map', 'filter', 'find', 'findIndex', 'findLast', 'some', 'every', 'sort', 'toSorted', 'reduce', 'flatMap', 'forEach', 'from']);

function reads(node: any, shadow = new Set<string>(), out = { names: new Set<string>(), calls: new Set<string>() }, now = false) {
	if (node.type === 'Identifier') { if (!shadow.has(node.name)) out.names.add(node.name); return out; }
	if (now && node.type === 'CallExpression') {
		const method = node.callee.type === 'MemberExpression' && !node.callee.computed ? node.callee.property.name : '';
		if (node.callee.type === 'Identifier' && !shadow.has(node.callee.name)) out.calls.add(node.callee.name);
		reads(node.callee, shadow, out, now);
		for (const argument of node.arguments) {
			if (isFn(argument) && AT_ONCE.has(method)) { const inner = new Set(shadow); argument.params.forEach((p: any) => names(p, inner)); locals(argument.body, inner); reads(argument.body, inner, out, now); }
			else reads(argument, shadow, out, now);
		}
		return out;
	}
	if (now && isFn(node)) { const r = reads(node, shadow); for (const n of r.names) out.names.add(n); return out; }
	if (isFn(node)) { const inner = new Set(shadow); node.params.forEach((p: any) => names(p, inner)); locals(node.body, inner); reads(node.body, inner, out); return out; }
	if (node.type === 'CallExpression' && node.callee.type === 'Identifier' && !shadow.has(node.callee.name)) out.calls.add(node.callee.name);
	for (const [k, child] of kids(node)) {
		if (node.type === 'MemberExpression' && k === 'property' && !node.computed) continue;
		if (node.type === 'Property' && k === 'key' && !node.computed && !node.shorthand) continue;
		if (/^TS/.test(child.type) && !['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression'].includes(child.type)) continue;
		if (node.type === 'AssignmentExpression' && k === 'left' && child.type === 'Identifier' && node.operator === '=') continue;
		reads(child, shadow, out, now);
	}
	return out;
}
function locals(node: any, into: Set<string>) {
	if (!isNode(node)) return;
	if (node.type === 'VariableDeclaration') (node.declarations as any[]).forEach((d: any) => names(d.id, into));
	if (isFn(node)) { if (node.id) into.add((node.id as { name: string }).name); return; }
	for (const [, c] of kids(node)) locals(c, into);
}

function walk(dir: string, files: string[]) {
	for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
		const p = path.join(dir, e.name);
		if (e.isDirectory()) walk(p, files);
		else if (p.endsWith('.svelte')) files.push(p);
	}
}

function foundPlaces() {
	const files: string[] = [];
	walk(SRC, files);
	const found: { file: string; line: number; kind: string; call: string; missing: string[]; text: string }[] = [];
	for (const file of files) {
		const code = fs.readFileSync(file, 'utf8');
		let ast: any;
		try { ast = parse(code, { modern: true, filename: file }); } catch { continue; }
		if (/\$(state|derived|props|effect|bindable)\b(\.\w+)?\s*[(<]/.test(code)) continue;
		const body = ast.instance?.content?.body ?? [];
		const fns = new Map<string, any>(), changing = new Set<string>(), assigned = new Set<string>();
		const all = { type: 'Program', body };
		(function scan(n: any) { if (n.type === 'AssignmentExpression') { let t = n.left; while (t.type === 'MemberExpression') t = t.object; names(t, assigned); } if (n.type === 'UpdateExpression') { let t = n.argument; while (t.type === 'MemberExpression') t = t.object; names(t, assigned); } for (const [, c] of kids(n)) scan(c); })(all);
		(function scanBind(n: any) { if (n.type === 'BindDirective') { let t = n.expression; while (t?.type === 'MemberExpression') t = t.object; if (t?.type === 'Identifier') assigned.add(t.name); } for (const [, c] of kids(n)) scanBind(c); })(ast.fragment);
		for (const raw of body) {
			const s = raw.type === 'ExportNamedDeclaration' && raw.declaration ? raw.declaration : raw;
			if (s.type === 'FunctionDeclaration') fns.set(s.id.name, s);
			if (s.type === 'VariableDeclaration') for (const d of s.declarations) { if (isFn(d.init) && s.kind === 'const') fns.set(d.id.name, d.init); else for (const n of names(d.id)) { if (s.kind !== 'const' && (raw.type === 'ExportNamedDeclaration' || assigned.has(n))) changing.add(n); } }
			if (s.type === 'LabeledStatement' && s.label.name === '$' && s.body.type === 'ExpressionStatement' && s.body.expression.type === 'AssignmentExpression') for (const n of names(s.body.expression.left)) changing.add(n);
		}
		const body_of = (f: any) => { const inner = new Set<string>(); f.params.forEach((p: any) => names(p, inner)); locals(f.body, inner); return reads(f.body, inner, undefined, true); };
		const direct = new Map([...fns].map(([n, f]) => [n, body_of(f)]));
		const deep = (name: string, seen = new Set<string>()): Set<string> => {
			if (seen.has(name) || !direct.has(name)) return new Set();
			seen.add(name);
			const r = direct.get(name)!;
			const out = new Set([...r.names].filter((n) => changing.has(n) || /^\$[A-Za-z_]/.test(n)));
			for (const c of r.calls) for (const n of deep(c, seen)) out.add(n);
			return out;
		};
		const line = (at: number) => code.slice(0, at).split('\n').length;
		const look = (expression: any, kind: string) => {
			const r = reads(expression, new Set(), undefined, true);
			for (const call of r.calls) {
				if (!fns.has(call)) continue;
				const missing = [...deep(call)].filter((n) => !r.names.has(n) && !BORING.has(n));
				if (missing.length) found.push({ file: path.relative(SRC, file), line: line(expression.start), kind, call, missing, text: code.slice(expression.start, expression.end).replace(/\s+/g, ' ').slice(0, 110) });
			}
		};
		(function tree(n: any) {
			if (n.type === 'OnDirective' || n.type === 'UseDirective') return;
			if (n.type === 'Attribute' && /^on[a-z:]/.test(n.name)) return;
			if (n.type === 'ExpressionTag' || n.type === 'HtmlTag') { look(n.expression, 'shown'); return; }
			if (n.type === 'ConstTag') { for (const d of n.declaration.declarations) look(d.init, 'const'); return; }
			if (n.type === 'IfBlock') look(n.test, 'if');
			if (n.type === 'EachBlock') look(n.expression, 'each');
			if (n.type === 'KeyBlock' || n.type === 'AwaitBlock') look(n.expression, n.type);
			if ((n.type === 'ClassDirective' || n.type === 'StyleDirective') && isNode(n.expression)) look(n.expression, 'class');
			for (const [k, c] of kids(n)) { if (['test', 'expression'].includes(k)) continue; tree(c); }
		})(ast.fragment);
	}
	return found;
}

test('nothing drawn on an older page stays old when a helper reads a changing value the expression does not name', () => {
	const started = Date.now();
	const drawn = foundPlaces().filter((place) => DRAWN.has(place.kind));
	const leftover = drawn.filter((place) => !HARMLESS.some((ok) => ok.file === place.file && ok.call === place.call));
	const said = leftover.map((place) => `${place.file}:${place.line} shows ${place.text}, which also reads ${place.missing.join(', ')}. Hand it over, or the screen stays old.`);
	expect(said).toEqual([]);
	expect(Date.now() - started).toBeLessThan(10_000);
	for (const ok of HARMLESS) {
		expect(drawn.some((place) => place.file === ok.file && place.call === ok.call), `${ok.file} ${ok.call} is listed as harmless but the finder no longer sees it`).toBe(true);
		expect(ok.why.length).toBeGreaterThan(10);
	}
}, { timeout: 10_000 });
