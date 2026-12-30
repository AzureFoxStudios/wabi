// The owner sets up a project's Git backup in the project's settings; an admin does not see it.
// In the real app with an empty server and made-up accounts and tokens. The other site does not
// exist (`.invalid`), so the server's own answer is that it could not be reached; how a finished
// one looks is shown with a pretended answer. A real Git server takes the files in
// core/addons/lore/backend/src/git_backup_tests.rs.
// It needs a server built with `--features addons`; without Lore there is nothing to check.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

const TOKEN = 'made-up-backup-token';
const folder = await mkdtemp(join(tmpdir(), 'wabi-lore-stand-in-'));
const program = join(folder, 'lore');
await writeFile(program, `#!/bin/sh
if [ "$1" = "--offline" ] && [ "$2" = "--local" ]; then shift 2; fi
case "$1" in
 commit) printf 'Revision  : 1\\nSignature : abcdef0123456789abcdef0123456789\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' ;;
 branch) [ "$2" = list ] && echo '* main' ; exit 0 ;;
 *) exit 0 ;;
esac
`);
await chmod(program, 0o755);
const app = await startApp(chromium, { WABI_LORE_ENABLED: 'true', WABI_LORE_MODE: 'embedded', WABI_LORE_BINARY_PATH: program, WABI_LORE_DATA_DIR: join(folder, 'data') });
const { api } = app;
const ok = (what) => console.log(`ok  ${what}`);

async function settings(person) {
	const page = await app.tab(await app.device({ viewport: { width: 1440, height: 900 } }), person);
	await page.getByRole('button', { name: /garden/ }).first().click();
	await page.getByRole('tab', { name: 'Files' }).or(page.getByRole('button', { name: 'Files', exact: true })).or(page.getByRole('link', { name: 'Files', exact: true })).first().click();
	const project = page.locator('.lore-workbench');
	await project.locator('.lw-side-item', { hasText: 'Settings' }).first().click();
	await project.getByText('Review policy').first().waitFor();
	return { page, card: project.getByTestId('lore-git-backup') };
}

try {
	const owner = await api.register('owner_fixture'), hana = await api.register('hana_fixture');
	for (const person of [owner, hana]) await api('/server-center/reception/complete', { token: person.token, body: {} });
	const room = (await api('/channels', { token: owner.token, body: { name: 'garden', channel_type: 'lore' } })).body.id;
	await api(`/channels/${room}/join`, { token: hana.token, body: {} });
	const project = Number.parseInt(room.slice(3), 16);
	const made = await api('/addons/lore/repos', { token: owner.token, body: { channelId: project, repoName: 'garden' } });
	if (made.status === 404) {
		console.log('This server has no Lore: nothing to check.');
	} else {
		assert.ok(made.status < 300, JSON.stringify(made));
		const { page, card } = await settings(owner);
		const errors = [];
		page.on('pageerror', (error) => errors.push(error.message));

		// The Board used to request and draw this history as a second submenu.
		// A nonempty response makes the duplicate visible before the fix.
		const historyRoute = `**/api/addons/lore/repos/${project}/history`;
		let historyReads = 0;
		await page.route(historyRoute, route => {
			historyReads++;
			return route.fulfill({ json: [{ hash: 'abcdef0123456789', message: 'Fixture commit for project navigation', authorId: 1, timestamp: 1790000000 }] });
		});
		const tabs = page.locator('.project-tabs');
		await tabs.getByRole('button', { name: 'Board', exact: true }).click();
		await page.locator('.board-summary').waitFor();
		assert.equal(await page.locator('.lore-workbench').count(), 0);
		assert.equal(await page.getByRole('region', { name: 'All commits', exact: true }).count(), 0);
		await tabs.getByRole('button', { name: 'Files', exact: true }).click();
		await page.locator('.lore-workbench').getByRole('button', { name: 'All commits', exact: true }).click();
		await page.locator('.lore-workbench').getByText('Fixture commit for project navigation', { exact: true }).first().waitFor();
		assert.ok(historyReads > 0, 'Files still retrieves real history');
		await tabs.getByRole('button', { name: 'Board', exact: true }).click();
		await page.locator('.board-summary').waitFor();
		assert.equal(await page.locator('.lore-workbench').count(), 0);
		assert.equal(await page.getByRole('region', { name: 'All commits', exact: true }).count(), 0);
		await page.unroute(historyRoute);
		await tabs.getByRole('button', { name: 'Files', exact: true }).click();
		await page.locator('.lore-workbench .lw-side-item', { hasText: 'Settings' }).first().click();
		await page.locator('.lore-workbench').getByText('Review policy').first().waitFor();
		ok('Board is free of duplicate repository history; Files still opens history and settings');

		await card.getByRole('button', { name: 'Set up a backup' }).click();
		await app.picture(page, 'git-backup-form');
		await card.getByLabel('Repository address').fill('https://git.invalid/garden/copy.git');
		await card.getByLabel('Access token').fill(TOKEN);
		await card.getByRole('button', { name: 'Save and back up' }).click();
		await card.getByText('That site could not be reached', { exact: false }).waitFor();
		await card.getByText('None yet').waitFor();
		await app.picture(page, 'git-backup-failed');
		ok('the owner sets it up, and reads why the first one failed');

		assert.ok(!(await page.content()).includes(TOKEN), 'the token is not on the page');
		assert.match(await readFile(join(app.server.data, 'lore_backups.json'), 'utf8'), /made-up-backup-token/);
		await card.getByRole('button', { name: 'Change', exact: true }).click();
		assert.equal(await card.getByLabel('Access token').inputValue(), '');
		assert.equal(await card.getByLabel('Access token').getAttribute('required'), null, 'the saved one stays');
		await card.getByLabel('Repository address').fill('https://elsewhere.invalid/copy.git');
		assert.notEqual(await card.getByLabel('Access token').getAttribute('required'), null, 'another address needs a token of its own');
		await card.getByRole('button', { name: 'Cancel' }).click();
		ok('the saved token is never shown and goes to no other address');

		await page.route('**/backup/run', (route) => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ backup: {
			address: 'https://git.invalid/garden/copy.git', automatic: true, branch: 'wabi-backup', madeAt: Math.floor(Date.now() / 1000), files: 148,
			leftOut: 1, leftOutNames: ['film/garden.mov'], problem: null, problemAt: null, running: false } }) }));
		await card.getByRole('button', { name: 'Back up now' }).click();
		await card.getByText('148 files').waitFor();
		await card.getByText('film/garden.mov').waitFor();
		await app.picture(page, 'git-backup-made');
		ok('a finished one says when, how many files and what was left out');

		// An empty project with a backup that holds files: they can come back.
		const at = Math.floor(Date.now() / 1000), said = { address: 'https://git.invalid/garden/copy.git', automatic: true, branch: 'wabi-backup', madeAt: null, files: 0, leftOut: 0, leftOutNames: [], problem: 'empty', problemAt: at, restoredAt: null, running: false };
		const back = { ...said, madeAt: at, files: 148, problem: null, problemAt: null, restoredAt: at };
		let asked = null;
		await page.unroute('**/backup/run');
		await page.route('**/backup/run', (route) => route.fulfill({ json: { backup: said } }));
		await page.route('**/backup/versions', (route) => route.fulfill({ json: { versions: [{ commit: 'b'.repeat(40), at }, { commit: 'a'.repeat(40), at: at - 86400 }] } }));
		await page.route('**/backup/restore', async (route) => {
			asked = route.request().postDataJSON();
			await page.route('**/backup', (next) => next.request().method() === 'GET' ? next.fulfill({ json: { backup: back } }) : next.continue());
			await route.fulfill({ json: { backup: { ...said, running: true } } });
		});
		await card.getByRole('button', { name: 'Back up now' }).click();
		await card.getByText('This project is empty, and the backup holds files').waitFor();
		await card.getByLabel('Version').selectOption('a'.repeat(40));
		await app.picture(page, 'git-backup-restore');
		await card.getByRole('button', { name: 'Bring the files back' }).click();
		await card.getByText('Bringing the files back…').waitFor();
		await card.getByText('Files brought back on').waitFor();
		assert.deepEqual(asked, { commit: 'a'.repeat(40) });
		assert.equal(await card.getByLabel('Version').count(), 0);
		await app.picture(page, 'git-backup-restored');
		ok('an empty project offers the versions of the backup and brings one back');

		await page.unroute('**/backup');
		await card.getByRole('button', { name: 'Remove', exact: true }).click();
		await page.getByRole('alertdialog').getByRole('button', { name: 'Remove', exact: true }).click();
		await card.getByRole('button', { name: 'Set up a backup' }).waitFor();
		assert.doesNotMatch(await readFile(join(app.server.data, 'lore_backups.json'), 'utf8'), /made-up-backup-token/);
		ok('removing it takes the token off the server');

		await page.setViewportSize({ width: 390, height: 844 });
		await card.getByRole('button', { name: 'Set up a backup' }).click();
		await card.getByLabel('Access token').scrollIntoViewIfNeeded();
		assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'it fits a phone');
		await app.picture(page, 'git-backup-phone');

		const other = await settings(hana);
		assert.equal(await other.card.count(), 0);
		ok('a member does not see it');
		assert.deepEqual(errors, []);
	}
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
	await rm(folder, { recursive: true, force: true });
}
