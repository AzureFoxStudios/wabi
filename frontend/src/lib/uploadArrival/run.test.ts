import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { get } from 'svelte/store';
import { readdirSync, readFileSync } from 'node:fs';
import { ARRIVAL_KEY } from './choice';
import { createArrivalRun } from './run';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const imports = (source: string) => [...source.matchAll(/^\s*import\s+(?!type\b)(?:[\w{},\s*]+from\s+)?'([^']+)'/gm)].map((match) => match[1]);
const files = [new File(['a'], 'a.png', { type: 'image/png' }), new File(['b'], 'b.pdf', { type: 'application/pdf' })];
const views = {} as NonNullable<Awaited<ReturnType<NonNullable<Parameters<typeof createArrivalRun>[0]>>>>;
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

const before = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
let chosen: string | null = null;
beforeEach(() => {
	chosen = null;
	Object.defineProperty(globalThis, 'localStorage', { value: { getItem: (key: string) => (key === ARRIVAL_KEY ? chosen : null), setItem() {} }, configurable: true, writable: true });
});
afterEach(() => { if (before) Object.defineProperty(globalThis, 'localStorage', before); else delete (globalThis as { localStorage?: unknown }).localStorage; });

describe('an upload and its pictures', () => {
	test('it follows the upload and lands only when the message was handed over', async () => {
		const run = createArrivalRun(async () => views);
		run.start(files);
		await settled();
		expect(get(run)).toMatchObject({ stage: 'sending', kind: 'flood', overall: 0, views });
		run.progress(37.5);
		expect(get(run).overall).toBe(37.5);
		run.accept(178);
		expect(get(run)).toMatchObject({ stage: 'landing', overall: 100, height: 178 });
		run.over();
		expect(get(run).stage).toBe('landing');
		run.drop();
		expect(get(run)).toMatchObject({ stage: 'idle', files: [] });
	});

	test('an upload that failed or was stopped is gone at once and never lands', async () => {
		const run = createArrivalRun(async () => views);
		const stages: string[] = [];
		run.subscribe((state) => stages.push(state.stage));
		run.start(files);
		await settled();
		run.progress(80);
		run.stopping();
		run.progress(90);
		expect(get(run)).toMatchObject({ stage: 'stopping', overall: 80 });
		run.over();
		expect(get(run).stage).toBe('idle');
		expect(stages).not.toContain('landing');
	});

	test('handing the message over never waits: no call returns a promise, even while the pictures are still being fetched', () => {
		const run = createArrivalRun(() => new Promise(() => {}));
		const answers = [run.warm(), run.start(files), run.progress(50), run.accept(120), run.over()] as unknown[];
		expect(answers.every((answer) => answer === undefined)).toBe(true);
		expect(get(run).stage).toBe('idle');
	});

	test('pictures that cannot be fetched leave the plain bar and break nothing', async () => {
		const run = createArrivalRun(async () => null);
		run.start(files);
		await settled();
		expect(get(run)).toMatchObject({ stage: 'sending', views: null });
		run.accept(44);
		expect(get(run).stage).toBe('idle');
	});

	test('pictures that come too late do not come back for a finished upload', async () => {
		let deliver: (value: typeof views) => void = () => {};
		const run = createArrivalRun(() => new Promise((resolve) => { deliver = resolve; }));
		run.start(files);
		run.over();
		deliver(views);
		await settled();
		expect(get(run)).toMatchObject({ stage: 'idle', views: null });
	});

	test('the plain bar fetches and shows nothing', () => {
		chosen = 'plain';
		let asked = 0;
		const run = createArrivalRun(async () => { asked += 1; return views; });
		run.warm();
		run.start(files);
		expect([asked, get(run).stage]).toEqual([0, 'idle']);
	});
});

describe('the composer does not wait for the pictures', () => {
	const composer = read('../components/chat/ChatComposer.svelte');
	const forum = read('../components/ForumComposer.svelte');
	test('no call to them is awaited, in chat or in the forum', () => {
		for (const source of [composer, forum]) {
			expect(source).toMatch(/arrival\.start\(/);
			expect(source).not.toMatch(/await\s+arrival\b|arrival\.\w+\([^)]*\)\s*\.then|Promise\.\w+\([^)]*arrival/);
		}
	});
	test('a small upload has the page to itself: no file is opened before its message is out, or a moment has passed', () => {
		const row = read('./UploadArrival.svelte'), begin = row.slice(row.indexOf('async function begin()'), row.indexOf('async function fillTile('));
		const held = begin.indexOf('Promise.race([handedOver,');
		expect(held).toBeGreaterThan(0);
		expect(begin.indexOf('openPicture(')).toBeGreaterThan(held);
		expect(row.slice(row.indexOf('function land()'))).toMatch(/^function land\(\)[^{]*\{\s*release\(\);/);
	});
	test('chat hands the message over first and only then lets the pictures finish', () => {
		const upload = composer.slice(composer.indexOf('async function uploadSelectedFiles'));
		const sent = upload.indexOf('await sendComposerBatch('), refused = upload.indexOf('if (result.reason)'), lands = upload.indexOf('arrival.accept(');
		expect(sent).toBeGreaterThan(0);
		expect(refused).toBeGreaterThan(sent);
		expect(lands).toBeGreaterThan(refused);
	});
});

describe('the pictures download when somebody has files to send', () => {
	test('what every visitor loads is only the small part', () => {
		expect(imports(read('./run.ts'))).toEqual(['svelte/store', '$lib/failedScreenLoad', './choice']);
		expect(imports(read('../failedScreenLoad.ts'))).toEqual([]); // the app has it anyway
		expect(imports(read('./choice.ts'))).toEqual(['svelte/store', './kinds']);
		expect(imports(read('./kinds.ts'))).toEqual([]);
	});
	test('the rest is reached by a download only', () => {
		const root = new URL('../../', import.meta.url);
		const eager: string[] = [];
		for (const path of readdirSync(root, { recursive: true, encoding: 'utf8' })) {
			if (!/\.(svelte|ts)$/.test(path) || /\.test\.ts$/.test(path) || path.startsWith('lib/uploadArrival/')) continue;
			for (const from of imports(readFileSync(new URL(path, root), 'utf8'))) if (from.includes('uploadArrival/')) eager.push(`${path}: ${from}`);
		}
		expect(eager.sort()).toEqual([
			'lib/components/ForumComposer.svelte: $lib/uploadArrival/run',
			'lib/components/chat/ChatComposer.svelte: $lib/uploadArrival/run',
			'lib/components/settings/AppearanceSettingsTab.svelte: $lib/uploadArrival/UploadArrivalSettings.svelte'
		]);
		// The row in Settings is small as well; its preview is fetched when it is opened.
		expect(imports(read('./UploadArrivalSettings.svelte')).filter((from) => from.startsWith('./'))).toEqual(['./choice', './kinds']);
		expect(read('./UploadArrivalSettings.svelte')).toContain("import('./ArrivalPreview.svelte')");
		expect(read('./run.ts')).toContain("import('./views')");
	});
	test('nothing in here talks to a server or writes to the log', () => {
		const folder = new URL('./', import.meta.url);
		for (const name of readdirSync(folder).filter((file) => /\.(svelte|ts)$/.test(file) && !file.endsWith('.test.ts'))) {
			expect([name, /\bfetch\(|console\.|sendBeacon|XMLHttpRequest|WebSocket|\/api\//.test(readFileSync(new URL(name, folder), 'utf8'))]).toEqual([name, false]);
		}
	});
	test('Settings offers every kind as a plain choice, not as an experiment', () => {
		const row = read('./UploadArrivalSettings.svelte');
		expect(row).toContain('options={ARRIVAL_KINDS.map(');
		expect(row).not.toContain('maturity.');
	});
});

test('a file without a picture is seen for a moment, also when its message left before the row was ready', () => {
	const row = readFileSync(new URL('./UploadArrival.svelte', import.meta.url), 'utf8');
	expect(Number(/const PAGE_MS = (\d+);/.exec(row)?.[1])).toBeGreaterThanOrEqual(300);
	expect(row).toContain('if (landing) setTimeout(() => landed(index), PAGE_MS);');
	expect(row).toContain('pages.has(index)) ? setTimeout(fold, PAGE_MS) : undefined;');
});
