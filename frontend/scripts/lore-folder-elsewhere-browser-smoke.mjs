// A folder on this computer that is linked to the same project at another address: the server moved.
// The page asks before it goes on with it, says what speaks for it, and leaves it alone otherwise.
// In the real app with an empty server and a made-up person. The desktop app's side and the Lore
// routes come from this script; src-tauri/src/lore_local.rs has the tests of the real folder.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
const { api } = app;
const WIDE = { width: 1280, height: 860 }, NARROW = { width: 480, height: 860 };
const ok = (what) => console.log(`ok  ${what}`);
const OLD = 'https://old.example.org/';
const FILES = { 'scenes/arena.tscn': 'v1', 'scenes/menu.tscn': 'v2', 'art/boss.png': 'v3' };

/** The desktop app: one folder, linked to the old address, with one ticked change in it. */
function desktop({ old, seen, remembered, origin }) {
	sessionStorage.setItem('wabi.serverUrlSession', origin);
	const calls = (window.nativeCalls = []);
	let id = 0, mine = false;
	const baselines = Object.fromEntries(Object.entries(seen).map(([path, etag]) => [path, { localHash: etag, remoteEtag: etag }]));
	const staged = { 'art/boss.png': { path: 'art/boss.png', localHash: 'redrawn', remoteEtag: 'v3' } };
	const answer = (identity, extra = {}) => ({ handle: 'folder', folder: '/mnt/games/Harvest', identity, state: { version: 1, identity: mine ? identity : 'old', baselines, staged }, ...extra });
	window.__TAURI_INTERNALS__ = {
		metadata: { currentWindow: { label: 'main' }, currentWebview: { windowLabel: 'main', label: 'main' } },
		transformCallback: () => ++id, unregisterCallback() {}, convertFileSrc: (path) => path,
		async invoke(command, args) {
			if (command.startsWith('lore_local_')) calls.push([command, args]);
			if (command === 'lore_local_restore') return mine ? answer('here') : remembered ? answer('here', { linkedAt: old }) : null;
			if (command === 'lore_local_choose') return mine ? answer('here') : answer('here', { linkedAt: old });
			if (command === 'lore_local_adopt') { mine = true; return answer('here'); }
			if (command === 'lore_local_scan') {
				if (!mine) throw new Error('This folder is still linked to another address');
				return { files: [...Object.entries(seen).filter(([path]) => path !== 'art/boss.png').map(([path, hash]) => ({ path, hash, size: 2000 })), { path: 'art/boss.png', hash: 'redrawn', size: 64000 }], ignore: '' };
			}
			if (command === 'lore_local_watch_poll') return { subscription: 'watch', revision: '1', quietForMs: 1000, error: null };
			if (command === 'get_platform') return 'linux';
			if (command === 'plugin:window|is_focused') return true;
			if (command.startsWith('plugin:window|is_')) return false;
			if (command === 'plugin:event|listen') return ++id;
			return null;
		}
	};
	window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener() {} };
}

try {
	const hana = await api.register('hana_fixture');
	assert.ok((await api('/server-center/reception/complete', { token: hana.token, body: {} })).status < 300);
	const made = await api('/channels', { token: hana.token, body: { name: 'harvest', channel_type: 'lore' } });
	assert.ok(made.status < 300, JSON.stringify(made.body));
	const project = Number.parseInt(made.body.id.slice(3), 16);

	/** Her app at the project's page for this computer. `there` is what the server has. */
	async function opened({ seen = FILES, there = FILES, remembered = false } = {}) {
		const device = await app.device({ viewport: WIDE });
		await device.addInitScript(desktop, { old: OLD, seen, remembered, origin: app.server.origin });
		await device.route('**/api/addons/lore/**', (route) => {
			const path = new URL(route.request().url()).pathname.split('/addons/lore')[1];
			const files = Object.entries(there).map(([path, etag]) => ({ path, etag, size: 2000 }));
			const asked = route.request().headers();
			const open = { 'access-control-allow-origin': asked.origin ?? '*', 'access-control-allow-credentials': 'true', 'access-control-allow-headers': asked['access-control-request-headers'] ?? 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, PUT, DELETE' };
			const send = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', headers: open, body: JSON.stringify(body) });
			if (route.request().method() === 'OPTIONS') return send({});
			if (path === '/my-access') return send({ capabilities: ['lore.stage', 'lore.commit', 'lore.lock'] });
			if (path === '/health') return send({ status: 'ok', addon: 'lore' });
			if (path.endsWith(`/repos/${project}`)) return send({ channel_id: project, repo_name: 'harvest', created_by: hana.id, created_at: 0 });
			if (path.endsWith('/manifest')) return send({ files });
			if (path.endsWith('/files')) return send(files);
			if (path.endsWith('/history')) return send([]);
			if (path.endsWith('/branches')) return send([{ name: 'main' }]);
			return send({ error: 'not part of this check' }, 404);
		});
		const page = await app.tab(device, hana);
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));
		const files = page.getByRole('tab', { name: 'Files' }).or(page.getByRole('button', { name: 'Files', exact: true })).or(page.getByRole('link', { name: 'Files', exact: true })).first();
		// The very first page of a cold start can lose the click on the project.
		for (let tries = 0; tries < 4 && !await files.isVisible(); tries++) {
			await page.getByRole('button', { name: /harvest/ }).first().click();
			await files.waitFor({ timeout: 10_000 }).catch(() => undefined);
		}
		await files.click();
		await page.locator('.lore-workbench .lw-side-item', { hasText: 'Changes' }).first().click();
		const panel = page.locator('.ll');
		await panel.waitFor();
		return { page, panel, errors, calls: () => page.evaluate(() => window.nativeCalls.map(([command]) => command)), choose: () => panel.getByRole('button', { name: 'Choose a folder' }).click() };
	}
	const title = (panel) => panel.getByRole('heading', { name: /the same server as old\.example\.org\?/ });
	const yes = (panel) => panel.getByRole('button', { name: 'Yes, go on with this folder' });
	const no = (panel) => panel.getByRole('button', { name: 'No, leave it alone' });
	const wrote = (calls) => calls.filter((one) => /save_state|adopt|publish|pull|commit/.test(one));

	{
		const { page, panel, errors, calls } = await opened({ remembered: true });
		await title(panel).waitFor();
		const words = await panel.innerText();
		assert.match(words, new RegExp(new URL(app.server.origin).host.replace(/\./g, '\\.')), 'both addresses are named');
		assert.match(words, /3 of the 3 files/);
		assert.match(words, /\/mnt\/games\/Harvest/);
		assert.deepEqual(wrote(await calls()), []);
		for (const viewport of [NARROW, WIDE]) {
			await app.resize(page, viewport);
			await yes(panel).scrollIntoViewIfNeeded();
			assert.ok(await panel.evaluate((node) => node.scrollWidth <= node.clientWidth + 1), 'nothing sticks out');
			await app.picture(page, `elsewhere-${viewport.width}`);
		}
		await yes(panel).click();
		await panel.getByRole('heading', { name: '1 change to send' }).waitFor();
		await panel.getByText('boss.png').waitFor();
		assert.ok((await calls()).includes('lore_local_adopt'));
		assert.deepEqual(errors, []);
		await page.context().close();
	}
	ok('the folder from before the move is offered by itself, and yes goes on with the change in it');

	{
		const { page, panel, calls } = await opened({ remembered: true });
		await title(panel).waitFor();
		await no(panel).click();
		await panel.getByRole('button', { name: 'Choose a folder' }).waitFor();
		assert.deepEqual(wrote(await calls()), []);
		assert.equal((await calls()).at(-1), 'lore_local_forget');
		await page.context().close();
	}
	ok('no writes nothing and goes back to the choice');

	{
		const { page, panel, calls, choose } = await opened({ there: { 'scenes/arena.tscn': 'x', 'readme.md': 'y' } });
		await choose();
		await panel.getByRole('alert').getByText('have the files it knows from there').waitFor();
		assert.equal(await yes(panel).count(), 0);
		assert.match(await panel.getByRole('alert').innerText(), /everything you changed in it/);
		assert.deepEqual(wrote(await calls()), []);
		await app.picture(page, 'elsewhere-other');
		await page.context().close();
	}
	ok('another server with the same numbers is refused, and the folder stays as it is');

	{
		const { page, panel, calls, choose } = await opened({ seen: {} });
		await choose();
		await title(panel).waitFor();
		await panel.getByText("can't check whether it is the same server").waitFor();
		assert.ok(!(await yes(panel).getAttribute('class')).includes('primary'), 'yes is not the obvious answer here');
		assert.deepEqual(wrote(await calls()), []);
		await app.picture(page, 'elsewhere-unknown');
		await page.context().close();
	}
	ok('with nothing to compare the question says so');
	console.log('A folder from another address: all good.');
} catch (error) { await app.failed?.(); throw error; } finally { await app.stop(); }
