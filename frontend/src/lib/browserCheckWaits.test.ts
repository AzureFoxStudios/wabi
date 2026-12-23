import { expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

// Playwright's waitForFunction asks "is what the check returned a yes?" and does not wait for a
// promise. A promise always counts as a yes, so `waitForFunction(async () => false)` goes on at once
// and the browser check checks nothing. 16 scripts did that until December 2026.
// For a check that needs `await`, use waitForState from frontend/scripts/office-state-wait.mjs.

const root = join(import.meta.dir, '../../..');
const SKIP = new Set(['node_modules', 'target', 'build', 'dist', '.git', '.svelte-kit', 'archive', 'output']);
const PROMISES = /^(?:fetch|import)$|^(?:Promise|navigator\.serviceWorker\.ready|document\.fonts\.ready)$|\.(?:then|catch|finally|getStats|estimate|persisted|arrayBuffer|json|play|decode|databases|enumerateDevices)$/;

function scripts(folder: string): string[] {
	return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
		if (entry.isDirectory()) return SKIP.has(entry.name) ? [] : scripts(join(folder, entry.name));
		return /\.(?:mjs|cjs|js|ts)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [join(folder, entry.name)] : [];
	});
}

/** Why this check returns a promise, or null. Looks at what it returns, not at functions inside it. */
function promised(check: ts.Node, named: (name: string) => ts.Node | undefined, seen = new Set<ts.Node>()): string | null {
	if (seen.has(check)) return null;
	seen.add(check);
	const again = (node: ts.Node | undefined) => (node ? promised(node, named, seen) : null);
	if (ts.isIdentifier(check)) return again(named(check.text));
	if (ts.isStringLiteralLike(check) || ts.isTemplateExpression(check)) {
		const text = check.getText().slice(1, -1).replace(/\$\{[^}]*\}/g, '0');
		const inner = ts.createSourceFile('text.js', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS).statements[0];
		if (!inner || !ts.isExpressionStatement(inner)) return null;
		const value = unwrap(inner.expression);
		return isFunction(value) ? again(value) : returned(value, again);
	}
	if (!isFunction(check)) return null;
	if (check.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) return 'it is async';
	if (!check.body) return null;
	if (!ts.isBlock(check.body)) return returned(check.body, again);
	let why: string | null = null;
	const visit = (node: ts.Node) => {
		if (why || isFunction(node)) return;
		if (ts.isReturnStatement(node) && node.expression) why = returned(node.expression, again);
		ts.forEachChild(node, visit);
	};
	visit(check.body);
	return why;
}

type Check = ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration;
const isFunction = (node: ts.Node): node is Check => ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node);
function unwrap(node: ts.Expression): ts.Expression {
	return ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) ? unwrap(node.expression) : node;
}

function returned(value: ts.Expression, again: (node: ts.Node) => string | null): string | null {
	const node = unwrap(value);
	if (ts.isConditionalExpression(node)) return returned(node.whenTrue, again) ?? returned(node.whenFalse, again);
	if (ts.isBinaryExpression(node)) {
		// A comparison gives a yes or a no whatever is compared; `a && promise` gives the promise.
		return [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)
			? returned(node.left, again) ?? returned(node.right, again) : null;
	}
	if (ts.isPrefixUnaryExpression(node) && ts.isCallExpression(unwrap(node.operand))) return returned(node.operand, again) && 'it asks whether a promise is false';
	if (ts.isNewExpression(node) && node.expression.getText() === 'Promise') return 'it returns a new Promise';
	if (ts.isPropertyAccessExpression(node) && PROMISES.test(node.getText())) return `it returns ${node.getText()}`;
	if (ts.isCallExpression(node)) {
		const called = unwrap(node.expression);
		if (isFunction(called) || ts.isIdentifier(called)) { const why = again(called); if (why) return why; }
		const name = called.getText();
		if (called.kind === ts.SyntaxKind.ImportKeyword || PROMISES.test(name) || /^Promise\./.test(name)) return `it returns ${name.split('\n')[0].slice(0, 60)}(…)`;
	}
	return null;
}

/** Every waitForFunction in this text that goes on without waiting. */
function mistakes(text: string, name = 'script.mjs'): string[] {
	const file = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true, name.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS);
	const names = new Map<string, ts.Node>();
	const found: string[] = [];
	const collect = (node: ts.Node) => {
		if (ts.isFunctionDeclaration(node) && node.name) names.set(node.name.text, node);
		if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) names.set(node.name.text, node.initializer);
		ts.forEachChild(node, collect);
	};
	const look = (node: ts.Node) => {
		if (ts.isCallExpression(node) && /(?:^|\.)waitForFunction$/.test(node.expression.getText().replace(/\s/g, '')) && node.arguments[0]) {
			const line = `${name}:${file.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
			const why = promised(unwrap(node.arguments[0]), (id) => names.get(id));
			if (why) found.push(`${line} does not wait: ${why}. Use waitForState from frontend/scripts/office-state-wait.mjs.`);
			const second = node.arguments[1];
			if (node.arguments.length === 2 && ts.isObjectLiteralExpression(second) && second.properties.length > 0
				&& second.properties.every((property) => ['timeout', 'polling'].includes(property.name?.getText() ?? ''))) {
				found.push(`${line} hands its time limit to the check as the argument. Write null before it.`);
			}
		}
		ts.forEachChild(node, look);
	};
	collect(file);
	look(file);
	return found;
}

test('every wait in the browser checks and the other scripts really waits', () => {
	const files = [...new Set(['frontend/scripts', 'frontend/test', 'scripts', 'tests', '.agents/skills', 'core', 'integrations', 'plugins'].map((folder) => join(root, folder))
		.flatMap((folder) => { try { return scripts(folder); } catch { return []; } })), ...readdirSync(join(root, 'frontend')).filter((name) => /\.m?js$/.test(name)).map((name) => join(root, 'frontend', name))];
	const using = files.map((file) => ({ file, text: readFileSync(file, 'utf8') })).filter(({ text }) => text.includes('waitForFunction'));
	expect(using.length).toBeGreaterThan(40);
	expect(using.flatMap(({ file, text }) => mistakes(text, relative(root, file)))).toEqual([]);
});

test.each([
	['async', 'await page.waitForFunction(async () => (await import("/a.ts")).ready);'],
	['async with a time limit', 'await frame.waitForFunction(async (id) => false, id, { timeout: 5 });'],
	['a promise chain', 'await page.waitForFunction(() => import("/a.ts").then((a) => a.ready));'],
	['a new promise in a longer check', 'await page.waitForFunction(() => { const a = 1; return new Promise((done) => done(false)); });'],
	['behind &&', 'await page.waitForFunction(() => window.app && window.app.pc.getStats());'],
	['the opposite of a promise', 'await page.waitForFunction(() => !fetch("/a"));'],
	['a named check', 'const ready = async () => false;\nawait page.waitForFunction(ready);'],
	['a named function', 'async function ready() {}\nawait page.waitForFunction(ready, null, { timeout: 5 });'],
	['text', 'await page.waitForFunction("(async () => false)()");'],
	['text with a value in it', 'await page.waitForFunction(`fetch("${url}").then((r) => r.ok)`);'],
	['optional page', 'await pages[0]?.waitForFunction(async () => false);'],
	['a time limit in the wrong place', 'await page.waitForFunction(() => window.ready, { timeout: 5 });']
])('finds the mistake: %s', (_what, script) => {
	expect(mistakes(script)).toHaveLength(1);
});

test.each([
	['a plain check', 'await page.waitForFunction(() => document.title === "a");'],
	['an async function inside a plain check', 'await page.waitForFunction(() => { window.go = async () => 1; return window.done; });'],
	['a named plain check', 'const ready = () => window.ready;\nawait page.waitForFunction(ready);'],
	['an argument that is an object', 'await page.waitForFunction(({ a }) => window.a === a, { a: 1 });'],
	['the helper', 'await waitForState(page, async () => false);']
])('leaves alone: %s', (_what, script) => {
	expect(mistakes(script)).toEqual([]);
});
