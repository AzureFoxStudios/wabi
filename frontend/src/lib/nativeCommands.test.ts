/**
 * The desktop app answers only the commands it was built with. A call to another
 * one fails quietly, and the button behind it does nothing.
 */
import { expect, test } from 'bun:test';
import { Glob } from 'bun';

const SRC = new URL('../', import.meta.url).pathname;
const NATIVE = new URL('../../../src-tauri/', import.meta.url).pathname;
/** Functions that pass a command name on, with the only files that may hold a name in a variable. */
const CALLERS = ['invoke', 'hostCommand', 'command', 'native'];
const PASS_ON = [
	'lib/components/settings/TailcatConnectionCard.svelte',
	'lib/desktopHosting.ts',
	'lib/loreLocalWorkspace.ts'
];

/** What stands behind `name<…>(`: the first argument, up to a comma or the end. */
export function firstArguments(text: string, name: string): string[] {
	const found: string[] = [];
	// `core.invoke(…)` counts; `this.native(…)` is somebody else's.
	const before = name === 'invoke' ? `[\\w$'"-]` : `[\\w.$'"-]`;
	for (const match of text.matchAll(new RegExp(`(?<!${before})${name}(?=\\s*[<(])`, 'g'))) {
		if (/\bfunction\s+$/.test(text.slice(0, match.index))) continue;
		let at = match.index + name.length;
		while (/\s/.test(text[at])) at += 1;
		if (text[at] === '<') {
			for (let depth = 0; at < text.length; at += 1) {
				if (text[at] === '<') depth += 1;
				else if (text[at] === '>' && text[at - 1] !== '=' && (depth -= 1) === 0) break;
			}
			at += 1;
		}
		const argument = /^\s*\(\s*('[^']*'|"[^"]*"|`[^`]*`|[^,)]*)/.exec(text.slice(at));
		if (argument) found.push(argument[1].trim());
	}
	return found;
}

async function calls(): Promise<{ path: string; argument: string }[]> {
	const found: { path: string; argument: string }[] = [];
	for await (const path of new Glob('**/*.{ts,svelte,js}').scan(SRC)) {
		if (/\.test\.ts$/.test(path)) continue;
		const text = await Bun.file(SRC + path).text();
		if (!/@tauri-apps\/api\/core|__TAURI_INTERNALS__|hostCommand|HostCommand/.test(text)) continue;
		for (const caller of CALLERS) for (const argument of firstArguments(text, caller)) found.push({ path, argument });
	}
	return found;
}

test('the reader of calls sees through types and line breaks', () => {
	const text = `await invoke<Record<string, () => number[]>>(\n\t'one', { a });\ninvoke("two");\nreturn invoke<T>(name, args);\nasync function invoke<T>(x: string) {}\nthis.native('no');\ncore.invoke('three')`;
	expect(firstArguments(text, 'invoke')).toEqual(["'one'", '"two"', 'name', "'three'"]);
	expect(firstArguments(text, 'native')).toEqual([]);
});

test('the app calls no native command that does not exist', async () => {
	const library = await Bun.file(`${NATIVE}src/lib.rs`).text();
	const commands = new Set(library.match(/generate_handler!\[([^\]]+)\]/)![1].split(',').map((name) => name.trim().split('::').pop()).filter(Boolean));
	const allowed = new Set<string>(JSON.parse(await Bun.file(`${NATIVE}capabilities/default.json`).text()).permissions);
	const all = await calls();
	const named = all.filter(({ argument }) => /^['"`]/.test(argument)).map(({ path, argument }) => ({ path, name: argument.slice(1, -1) }));
	expect(named.length).toBeGreaterThan(50);

	const unknown = named.filter(({ name }) => {
		// A plugin's command also needs the permission that lets the page use it.
		const plugin = /^plugin:([\w-]+)\|(\w+)$/.exec(name);
		return plugin ? !allowed.has(`${plugin[1]}:allow-${plugin[2].replaceAll('_', '-')}`) : !commands.has(name);
	});
	expect(unknown).toEqual([]);
	// A name in a variable cannot be checked here, so only the known go-betweens may do it.
	expect([...new Set(all.filter(({ argument }) => !/^['"`]/.test(argument)).map(({ path }) => path))].sort()).toEqual(PASS_ON);
});

test('windows are made in one place, by the one window that may, and named so that they get few rights', async () => {
	const users: string[] = [];
	const makers: string[] = [];
	for await (const path of new Glob('**/*.{ts,svelte,js}').scan(SRC)) {
		if (/\.test\.ts$/.test(path)) continue;
		const text = await Bun.file(SRC + path).text();
		if (/@tauri-apps\/api\/webview(Window)?['"]/.test(text)) users.push(path);
		for (const _ of text.matchAll(/\bnew\s+Webview(Window)?\s*\(/g)) makers.push(path);
	}
	expect(users.sort()).toEqual(['lib/windowing/panelWindows.ts', 'lib/windowing/windowLink.ts']);
	expect(makers).toEqual(['lib/windowing/panelWindows.ts']);

	const capability = async (name: string): Promise<{ windows: string[]; permissions: string[] }> =>
		JSON.parse(await Bun.file(`${NATIVE}capabilities/${name}.json`).text());
	const makes = (permission: string) => /create-webview/.test(permission);
	// Without this the menu entry would do nothing.
	const main = await capability('default');
	expect(main.windows).toEqual(['main']);
	expect(main.permissions.filter(makes)).toEqual(['core:webview:allow-create-webview-window']);
	// A window made here can talk to the main one and close itself, and that is all.
	const detached = await capability('detached');
	expect(detached.windows).toEqual(['detached-*']);
	expect(detached.permissions).toEqual(['core:event:default', 'core:window:allow-close']);
	expect(await Bun.file(`${SRC}lib/windowing/panelWindows.ts`).text()).toContain('const id = `detached-${crypto.randomUUID()}`;');
	expect((await capability('mobile')).permissions.filter(makes)).toEqual([]);
});
