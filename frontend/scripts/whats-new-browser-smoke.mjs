// What's new, in both places. Settings › About shows the change notes this build was made with, and a
// dot leads there once after an update. A Lore project shows who changed what since your last visit,
// its own change notes in plain words, and opens the exact change.
// In the real app with an empty server and made-up accounts. The Lore part needs a server built with
// `--features addons`. WABI_SMOKE_LORE names a real Lore program; without it a stand-in makes the
// revisions, and then there is no line-by-line difference to look at.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openSettings } from './smoke-shell.mjs';

const folder = await mkdtemp(join(tmpdir(), 'wabi-whats-new-'));
const real = process.env.WABI_SMOKE_LORE;
const program = join(folder, 'lore');
await mkdir(join(folder, 'home'));
// The server gives Lore one fixed home folder; on a machine that also runs a real server that is a shared one.
await writeFile(program, real ? `#!/bin/sh\nHOME='${join(folder, 'home')}' exec '${real}' "$@"\n` : `#!/bin/sh
if [ "$1" = "--offline" ] && [ "$2" = "--local" ]; then shift 2; fi
case "$1" in
 commit) printf 'Revision  : 1\\nSignature : %s\\nDate      : Mon, 07 Sep 2026 00:00:00 +0000\\n    fixture\\nCommit succeeded\\n' "$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')" ;;
 branch) [ "$2" = list ] && echo '* main' ; exit 0 ;;
 *) exit 0 ;;
esac
`);
await chmod(program, 0o755);
const app = await startApp(chromium, { WABI_LORE_ENABLED: 'true', WABI_LORE_MODE: 'embedded', WABI_LORE_BINARY_PATH: program, WABI_LORE_DATA_DIR: join(folder, 'data') });
const { api } = app;
const ok = (what) => console.log(`ok  ${what}`);
const errors = [];

try {
	const owner = await api.register('owner_fixture'), hana = await api.register('hana_fixture');
	for (const person of [owner, hana]) await api('/server-center/reception/complete', { token: person.token, body: {} });

	// Settings › About.
	const page = await app.tab(await app.device({ viewport: { width: 1440, height: 900 } }), hana);
	page.on('pageerror', (error) => errors.push(error.message));
	const gear = page.locator('.sb-foot-settings');
	assert.equal(await gear.locator('.w-dot').count(), 0, 'nobody who is new here has missed anything');
	await page.evaluate(() => localStorage.setItem('wabi_whats_new_seen', '2026-01-01'));
	await page.reload({ waitUntil: 'load' });
	await page.getByRole('button', { name: "Settings (something's new)" }).waitFor();
	await app.picture(page, 'whats-new-dot');
	await page.getByRole('button', { name: "Settings (something's new)" }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('tab', { name: "About What's new" }).click();
	const news = settings.locator('.whats-new');
	await news.locator('.changes').first().waitFor();
	assert.ok(await news.locator('.changes').count() > 1, 'the updates before the newest are there too');
	assert.equal(await news.getByText('For hosts').count(), 0, 'a member does not get the part for hosts');
	await app.picture(page, 'whats-new-settings');
	// An update with headlines: they stand on top with their pictures, the rest is folded.
	await news.getByRole('button', { name: /December 27, 2026/ }).click();
	const update = news.locator('.changes').last();
	await update.locator('.headlines h4', { hasText: 'Six new themes' }).waitFor();
	await update.locator('.headlines').scrollIntoViewIfNeeded();
	for (const image of await update.locator('.headlines img').all()) {
		await image.scrollIntoViewIfNeeded();
		await image.evaluate((node) => node.decode());
	}
	assert.equal(await update.locator('.headlines img').count(), 3);
	assert.equal(await update.getByText('The old monitor (CRT) works again').isVisible(), false);
	await update.locator('summary', { hasText: 'Fixed' }).click();
	await update.getByText('The old monitor (CRT) works again').waitFor();
	await app.picture(page, 'whats-new-headlines');
	await page.setViewportSize({ width: 390, height: 844 });
	await update.locator('.headlines h4', { hasText: 'Profile pages' }).scrollIntoViewIfNeeded();
	assert.equal(await update.evaluate((node) => node.scrollWidth <= node.clientWidth), true, 'the headlines fit a phone');
	await app.picture(page, 'whats-new-headlines-phone');
	await page.setViewportSize({ width: 1440, height: 900 });
	await page.keyboard.press('Escape');
	await page.getByRole('button', { name: 'Settings', exact: true }).waitFor();
	ok('a dot leads to the notes of this build, once');

	const boss = await app.tab(await app.device({ viewport: { width: 1440, height: 900 } }), owner);
	boss.on('pageerror', (error) => errors.push(error.message));
	// The newest update may have nothing for hosts; then it stands in one of the folded ones below.
	const hosting = (await openSettings(boss, 'About')).locator('.whats-new');
	const forHosts = hosting.getByText('For hosts', { exact: true }).first();
	await forHosts.waitFor({ state: 'attached' });
	if (!(await forHosts.isVisible())) await hosting.locator('.settings-fold').filter({ has: boss.getByText('For hosts', { exact: true }) }).first().getByRole('button').first().click();
	await forHosts.waitFor();
	await boss.keyboard.press('Escape');
	ok('the owner also gets what hosts have to know');

	// A Lore project.
	const room = (await api('/channels', { token: owner.token, body: { name: 'garden', channel_type: 'lore' } })).body.id;
	await api(`/channels/${room}/join`, { token: hana.token, body: {} });
	const project = Number.parseInt(room.slice(3), 16);
	const made = await api('/addons/lore/repos', { token: owner.token, body: { channelId: project, repoName: 'garden' } });
	if (made.status === 404) {
		console.log('This server has no Lore: the rest is not checked.');
	} else {
		assert.ok(made.status < 300, JSON.stringify(made));
		const publish = async (person, message, files) => {
			for (const [path, text] of Object.entries(files)) {
				const response = await fetch(`${app.server.origin}/api/addons/lore/repos/${project}/files/${encodeURIComponent(path)}?${new URLSearchParams({ message })}`,
					{ method: 'PUT', headers: { Authorization: `Bearer ${person.token}`, 'Content-Type': 'application/octet-stream' }, body: text });
				assert.ok(response.ok, `${path}: ${response.status} ${await response.text()}`);
			}
		};
		// Publishing takes a role that may, and only staff hand it out.
		await boss.evaluate(async ({ id, requestId }) => {
			const { socket } = await import('/src/lib/socket.ts');
			let current; socket.subscribe((value) => { current = value; })();
			await new Promise((resolve, reject) => {
				current.once('assign-role-success', resolve);
				current.once('assign-role-error', (answer) => reject(new Error(answer.error)));
				current.emit('assign-role', { targetUserId: id, roleName: 'artist', requestId });
			});
		}, { id: hana.id, requestId: randomUUID() });
		await publish(owner, 'Plan the beds', { 'plan.md': '# Beds\n\nTomatoes in the north bed.\n', 'seeds.csv': 'plant,packets\ntomato,2\n' });

		async function openProject(tab) {
			await tab.getByRole('button', { name: /garden/ }).first().click();
			await tab.getByRole('tab', { name: 'Files' }).or(tab.getByRole('button', { name: 'Files', exact: true })).or(tab.getByRole('link', { name: 'Files', exact: true })).first().click();
			const workbench = tab.locator('.lore-workbench');
			await workbench.locator('.lw-side-item', { hasText: 'All commits' }).first().waitFor();
			return workbench;
		}
		await boss.reload({ waitUntil: 'load' });
		const work = await openProject(boss);
		// The other pages of the project stay in the document, hidden.
		const shown = work.locator('.lw-panel:visible');
		const tab = work.locator('.lw-side-item', { hasText: "What's new" }).first();
		await tab.click();
		await shown.getByText('Plan the beds').first().waitFor();
		await shown.getByRole('button', { name: 'seeds.csv' }).waitFor();
		assert.equal(await shown.getByText(/new since/).count(), 0, 'on a first visit nothing is marked');
		await app.picture(boss, 'whats-new-lore-first');
		await work.locator('.lw-side-item', { hasText: 'All commits' }).first().click();
		ok('every publish is there with its files, and a first visit marks nothing');

		await publish(owner, 'Water the beds', { 'water.md': 'Every evening.\n' });
		await publish(hana, 'Move the tomatoes', {
			'plan.md': '# Beds\n\nTomatoes in the south bed.\nBeans in the north bed.\n',
			'changes/next/tomatoes.md': '---\nkind: better\narea: Beds\n---\nThe tomatoes get the sun now. Beans take their old place.\n'
		});
		await tab.getByText('1', { exact: true }).waitFor();
		await tab.click();
		await shown.getByText(/1 new since/).waitFor();
		const row = shown.locator('li', { hasText: 'Move the tomatoes' }).first();
		await row.getByText('Beds: The tomatoes get the sun now.').waitFor();
		assert.equal(await row.locator('.w-dot').count(), 1);
		assert.equal(await shown.locator('li', { hasText: 'Water the beds' }).first().locator('.w-dot').count(), 0, 'your own changes are not news to you');
		await shown.locator('.notes').getByText('Beans take their old place.').waitFor();
		await app.picture(boss, 'whats-new-lore');
		ok('what somebody else did is counted, marked and told in the words of its note');

		await row.getByRole('button', { name: 'plan.md' }).click();
		await shown.locator('[data-hash]').first().waitFor();
		await shown.locator('.cl-files').getByText('plan.md').waitFor();
		if (real) await shown.getByText('Beans in the north bed.').first().waitFor();
		await app.picture(boss, 'whats-new-lore-change');
		await shown.getByRole('button', { name: 'File history' }).click();
		await shown.locator('.hb').getByRole('button', { name: 'Compare', exact: true }).click();
		if (real) await shown.locator('.hb').getByText('Beans in the north bed.').first().waitFor();
		await boss.waitForTimeout(300);
		assert.equal(await tab.getByText('1', { exact: true }).count(), 0, 'looked at is no longer counted');
		ok('a file opens its exact change, and the count is gone');

		await boss.reload({ waitUntil: 'load' });
		await openProject(boss);
		await tab.waitFor();
		assert.equal(await tab.getByText('1', { exact: true }).count(), 0, 'also after a reload');
		await tab.click();
		await shown.getByText('Move the tomatoes').first().waitFor();
		assert.equal(await shown.getByText(/new since/).count(), 0);

		await boss.setViewportSize({ width: 390, height: 844 });
		await boss.waitForTimeout(500);
		assert.ok(await boss.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'it fits a phone');
		await app.picture(boss, 'whats-new-lore-phone');
		ok('it stays looked at, and fits a phone');
	}
	assert.deepEqual(errors, []);
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
	await rm(folder, { recursive: true, force: true });
}
