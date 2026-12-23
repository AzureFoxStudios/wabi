// An edited project file is only given up on a clear yes: when another file is opened in the Code
// panel, and when the panel is moved or closed. And after "Cancel" a control shows what is really
// chosen. The app and its server are real; the project itself (an optional service) is made up here.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const app = await startApp(chromium);
try {
	const owner = await app.api.register('owner_fixture');
	const made = await app.api('/channels', { token: owner.token, body: { name: 'kiln-code', channel_type: 'lore' } });
	assert.ok(made.status < 300, `a project channel: ${made.status}`);
	const context = await app.device();
	const files = { 'shelf.txt': 'one shelf', 'tools.txt': 'a brush' };
	await context.route('**/api/addons/lore/repos**', (route) => {
		const url = new URL(route.request().url());
		const name = decodeURIComponent(url.pathname.split('/files/')[1] ?? '');
		const json = (body) => route.fulfill({ json: body });
		if (url.pathname.endsWith('/signed-url')) return json({ url: `${url.origin}${url.pathname.replace('/signed-url', '')}/files/${url.searchParams.get('path')}` });
		if (name) return route.fulfill({ status: files[name] ? 200 : 404, contentType: 'text/plain', headers: { ETag: '"first"' }, body: files[name] ?? '' });
		if (url.pathname.endsWith('/files')) return json(Object.entries(files).map(([path, text]) => ({ path, size: text.length, status: 'clean', etag: 'first' })));
		if (/\/repos\/\d+$/.test(url.pathname)) return json({ channel_id: Number(url.pathname.split('/').pop()), repo_name: 'kiln-code', created_by: owner.id, created_at: 1, class: 'native' });
		return json([]);
	});
	const page = await app.tab(context, owner);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	const question = page.getByRole('alertdialog');
	const answer = async (name) => {
		await question.getByRole('button', { name, exact: true }).click();
		await question.waitFor({ state: 'detached' });
	};
	await page.getByRole('button', { name: /kiln-code/ }).first().click();

	// The Code panel, floating.
	await page.evaluate(async () => (await import('/src/lib/layoutStoreRightPanel.ts')).floatPanel('code'));
	const code = page.locator('.float[data-panel-id="code"]');
	const edited = code.locator('.cm-content').getByText('two shelves');
	await code.getByText('shelf.txt').first().click();
	await code.getByRole('button', { name: /^Edit/ }).first().click();
	await code.locator('.cm-content').click();
	await page.keyboard.type('two shelves, ');
	await edited.waitFor();
	await app.picture(page, 'code-panel-edited');
	const ways = {
		'another file': () => code.getByText('tools.txt').first().click(),
		'back beside the page': () => code.locator('.w-panel__acts').getByRole('button', { name: /beside/i }).click(),
		close: () => code.locator('.w-panel__acts').getByRole('button', { name: /^Close/ }).click()
	};
	for (const [way, go] of Object.entries(ways)) {
		await go();
		await question.waitFor().catch(() => assert.fail(`${way}: nothing was asked`));
		await answer('Cancel');
		assert.equal(await edited.count(), 1, `${way}: the words are still there`);
	}
	await ways['back beside the page']();
	await answer('Discard');
	await code.waitFor({ state: 'detached' });
	const docked = page.locator('.right-panel');
	await docked.getByText('shelf.txt').first().waitFor();
	console.log('ok   the Code panel asks before an edit is lost, wherever it goes');

	// The project's own settings.
	await page.locator('.lore-channel-surface').getByRole('button', { name: 'Files', exact: true }).first().click();
	const project = page.locator('.lore-workbench').first();
	await project.locator('.lw-side-item').filter({ hasText: 'Settings' }).click();
	const pane = (name) => project.locator('.w-seg').getByRole('button', { name });
	await pane('Permissions').click();
	await project.getByRole('button', { name: /^Default access/ }).click();
	const other = project.locator('input[name="lore-policy"]:not(:checked)');
	await other.first().check();
	await project.getByText('Unsaved changes').first().waitFor();
	const shown = () => project.locator('.w-seg [aria-pressed="true"]').innerText();
	for (const time of ['once', 'and again']) {
		await pane(/General/).click();
		await answer('Cancel');
		assert.equal(await shown(), 'Permissions', `${time}: the tab that is open is the one marked`);
	}
	await pane(/General/).click();
	await answer('Discard');
	assert.match(await shown(), /General/);
	console.log('ok   after Cancel the open tab stays the marked one');

	assert.deepEqual(errors, [], 'no uncaught errors');
	console.log('PASS: unsaved code edits and settings are only given up on a clear yes');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
