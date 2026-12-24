// Each person's Lore buttons follow the Lore rights the server enforces for them, and change while
// the project is open when an admin changes the Lore roles. In the real app with an empty server and
// made-up accounts; the roles are changed over the admin's own connection.
// With a server built with `--features wabi-lore` the Lore routes are the server's own, with a small
// stand-in for the outside Lore program, and each button's answer is compared with what the server
// then does. A server without Lore (as on GitHub) has none of these routes: there the page gets them
// from this script, the rights worked out from the roles that the real server holds.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';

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
const WIDE = { width: 1440, height: 900 }, PHONE = { width: 390, height: 844 };
const ok = (what) => console.log(`ok  ${what}`);
async function done(answer, what) {
	const { status, body } = await answer;
	assert.ok(status < 300, `${what}: ${status} ${JSON.stringify(body)}`);
	return body;
}

try {
	const owner = await api.register('owner_fixture'), hana = await api.register('hana_fixture');
	for (const person of [owner, hana]) await done(api('/server-center/reception/complete', { token: person.token, body: {} }), 'welcomed');
	const room = (await done(api('/channels', { token: owner.token, body: { name: 'garden', channel_type: 'lore' } }), 'the Lore room')).id;
	await done(api(`/channels/${room}/join`, { token: hana.token, body: {} }), 'join');
	const project = Number.parseInt(room.slice(3), 16);
	const mine = await api('/addons/lore/my-access', { token: hana.token, method: 'GET' });
	const real = mine.status !== 404;
	if (real) {
		await done(api('/addons/lore/repos', { token: owner.token, body: { channelId: project, repoName: 'garden' } }), 'the repository');
		await done(fetch(`${app.server.origin}/api/addons/lore/repos/${project}/files/beans.txt`, { method: 'PUT', headers: { Authorization: `Bearer ${owner.token}` }, body: 'beans' }).then(async (answer) => ({ status: answer.status, body: await answer.json() })), 'a file');
	}
	console.log(real ? 'The Lore routes are the server\'s own.' : 'This server has no Lore: the page gets the Lore routes from this script.');

	/** The rights of a plain member, from the roles as the server last published them. */
	let member = [];
	const device = await app.device({ viewport: WIDE });
	if (!real) await device.route('**/api/addons/lore/**', (route) => {
		const path = new URL(route.request().url()).pathname.split('/addons/lore')[1];
		const send = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
		if (path === '/my-access') return send({ capabilities: member });
		if (path === '/health') return send({ status: 'ok', addon: 'lore' });
		if (path.endsWith(`/repos/${project}`)) return send({ channel_id: project, repo_name: 'garden', created_by: owner.id, created_at: 0 });
		if (path.endsWith('/files')) return send([{ path: 'beans.txt', size: 5, etag: 'one' }]);
		if (path.endsWith('/history')) return send([]);
		if (path.endsWith('/branches')) return send([{ name: 'main' }]);
		if (path.endsWith('/signed-url')) return send({ url: 'data:text/plain,beans' });
		return send({ error: 'not part of this check' }, 404);
	});

	const ownerPage = await app.tab(await app.device({ viewport: WIDE }), owner);
	/** The owner saves what a plain member may do in Lore. */
	const memberMay = async (...capabilities) => {
		const roles = await ownerPage.evaluate(async ({ capabilities, requestId }) => {
			const { socket } = await import('/src/lib/socket.ts');
			let current; socket.subscribe((value) => { current = value; })();
			return await new Promise((resolve, reject) => {
				current.once('lore-roles-updated', (state) => resolve(state.roles));
				current.once('lore-roles-error', (answer) => reject(new Error(answer.error)));
				current.emit('lore-roles-upsert', { requestId, id: 'member', name: 'Member', description: 'fixture', capabilities });
			});
		}, { capabilities, requestId: randomUUID() });
		member = roles.find((role) => role.id === 'member').capabilities;
		assert.deepEqual([...member].sort(), [...capabilities].sort());
	};
	await api('/user/me', { token: hana.token, method: 'GET' });
	await memberMay();
	// Hana is a member by role, not only by having none.
	await ownerPage.evaluate(async ({ id, requestId }) => {
		const { socket } = await import('/src/lib/socket.ts');
		let current; socket.subscribe((value) => { current = value; })();
		await new Promise((resolve, reject) => {
			current.once('assign-role-success', resolve);
			current.once('assign-role-error', (answer) => reject(new Error(answer.error)));
			current.emit('assign-role', { targetUserId: id, roleName: 'member', requestId });
		});
	}, { id: hana.id, requestId: randomUUID() });

	const page = await app.tab(device, hana);
	const errors = [];
	page.on('pageerror', (error) => errors.push(error.message));
	await page.getByRole('button', { name: /garden/ }).first().click();
	await page.getByRole('tab', { name: 'Files' }).or(page.getByRole('button', { name: 'Files', exact: true })).or(page.getByRole('link', { name: 'Files', exact: true })).first().click();
	const project_ = page.locator('.lore-workbench');
	const side = (name) => project_.locator('.lw-side-item', { hasText: name }).first();
	await side('Files').click();
	await project_.getByText('beans.txt').first().click();
	const branch = project_.getByRole('button', { name: 'New branch', exact: true }).first();
	const add = project_.locator('.lw-state').getByRole('button', { name: 'Add files' });

	/** What the open project offers Hana now. The page is never loaded again. */
	async function offers() {
		await project_.getByRole('button', { name: 'File actions' }).click();
		const menu = page.getByRole('menu').last();
		await menu.waitFor();
		const rows = await menu.getByRole('menuitem').allInnerTexts();
		await page.keyboard.press('Escape');
		await menu.waitFor({ state: 'detached' });
		return {
			stage: await add.count() === 1 && rows.some((row) => /Delete file/.test(row)),
			anyStage: await add.count() > 0 || rows.some((row) => /Delete file/.test(row)),
			lock: rows.some((row) => /Lock file|Unlock file/.test(row)),
			branch: await branch.isEnabled()
		};
	}
	async function becomes(expected, what) {
		const deadline = Date.now() + 15_000;
		let seen;
		do {
			seen = await offers();
			if (JSON.stringify(seen) === JSON.stringify(expected)) break;
			await page.waitForTimeout(200);
		} while (Date.now() < deadline);
		assert.deepEqual(seen, expected, what);
		if (!real) return;
		// And the server does just what the buttons say.
		const lock = await api(`/addons/lore/repos/${project}/lock/beans.txt`, { token: hana.token });
		if (lock.status < 300) await api(`/addons/lore/repos/${project}/lock/beans.txt`, { token: hana.token, method: 'DELETE' });
		const file = await fetch(`${app.server.origin}/api/addons/lore/repos/${project}/files/hana.txt`, { method: 'PUT', headers: { Authorization: `Bearer ${hana.token}` }, body: 'x' });
		const made = await api(`/addons/lore/repos/${project}/branches`, { token: hana.token, body: { name: `side-${randomUUID().slice(0, 6)}` } });
		assert.deepEqual([lock.status !== 403, file.status !== 403, made.status !== 403], [expected.lock, expected.stage, expected.branch], `the server, ${what}`);
	}
	const NOTHING = { stage: false, anyStage: false, lock: false, branch: false };

	await becomes(NOTHING, 'a member without rights');
	ok('a member whose role gives nothing is offered nothing that changes files');
	await memberMay('lore.lock');
	await becomes({ ...NOTHING, lock: true }, 'only Lock');
	ok('with only Lock, Lock appears in the open project and nothing else');
	await app.picture(page, 'lore-lock-1440');
	await memberMay('lore.lock', 'lore.stage');
	await becomes({ stage: true, anyStage: true, lock: true, branch: false }, 'Lock and Stage');
	await memberMay('lore.commit');
	await becomes({ ...NOTHING, branch: true }, 'only Commit');
	ok('Stage brings adding and deleting files, Commit brings branches, each without the others');

	await page.setViewportSize(PHONE);
	await memberMay('lore.lock', 'lore.stage');
	const back = project_.getByRole('button', { name: 'File actions' });
	if (!await back.isVisible()) await project_.getByText('beans.txt').first().click();
	await becomes({ stage: true, anyStage: true, lock: true, branch: false }, 'on a phone');
	assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'nothing sticks out');
	await app.picture(page, 'lore-stage-390');
	await page.setViewportSize(WIDE);
	ok('the same at phone width');

	// The Lore roles are the owner's and admins': no pane for others, whatever their role lists.
	await memberMay('lore.admin');
	await side('Settings').click();
	await project_.getByText('Danger zone').waitFor();
	assert.equal(await project_.getByRole('button', { name: 'Permissions' }).count(), 0);
	await memberMay();
	await project_.getByText('Danger zone').waitFor({ state: 'detached' });
	ok('repository settings come and go with their right, without the pane for roles');

	await project_.getByRole('button', { name: 'Command line' }).click();
	await page.getByText('Your Lore role does not let you make a token.').waitFor();
	await app.picture(page, 'lore-no-token-1440');
	assert.deepEqual(errors, []);
	console.log('Lore buttons follow the person\'s own rights, and change with the roles while the project is open.');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
	await rm(folder, { recursive: true, force: true });
}
