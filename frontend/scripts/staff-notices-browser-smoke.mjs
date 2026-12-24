// What people are told about each other's work: a member learns at sign-in that staff reset their
// password, the form that does it says so first, the owner reads the list, an admin sees how
// many files Admin › Storage does not list, and a report about the reader's own message stays
// closed. The resets are real; the hidden files and the own report are put into the server's
// answer, because a server that lists such a report is an older one.
// WABI_SMOKE_SCREENSHOTS names a folder for pictures.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { startApp } from './signed-in-page.mjs';
import { openAdmin } from './smoke-shell.mjs';

const app = await startApp(chromium);
const { api } = app;
const NEW = 'Set-by-staff-3200!';

async function goTo(pages, label) {
	const labels = (await pages.allInnerTexts()).map((text) => text.trim().split('\n')[0].trim());
	const index = labels.indexOf(label);
	assert.notEqual(index, -1, `no ${label} page: ${labels}`);
	await pages.nth(index).click();
	return index;
}
/** Every width and language: nothing sticks out, and no text key shows. */
async function everywhere(page, part, name) {
	for (const [width, height] of [[1280, 900], [390, 844], [320, 740]]) {
		await page.setViewportSize({ width, height });
		for (const language of await app.languages(page)) {
			await app.setLanguage(page, language);
			await page.waitForTimeout(200);
			const seen = await part.evaluate((node) => ({ over: node.scrollWidth - node.clientWidth, right: Math.round(node.getBoundingClientRect().right - window.innerWidth), text: node.innerText }));
			assert.ok(seen.over <= 1 && seen.right <= 1, `${name} at ${width}px in ${language}: ${JSON.stringify(seen)}`);
			assert.doesNotMatch(seen.text, /\b(staff_resets|storage_center|mod|app_page|apr)\.[a-z_]+/, `${name} in ${language}`);
			await part.scrollIntoViewIfNeeded();
			await app.picture(page, `${name}-${width}-${language}`);
		}
	}
	await app.setLanguage(page, 'en');
	await page.setViewportSize({ width: 1280, height: 900 });
}

try {
	const owner = await api.register('owner_fixture');
	const admin = await api.register('admin_fixture');
	await api.register('member_fixture');
	const ownerPage = await app.tab(await app.device(), owner);
	await ownerPage.evaluate(async ({ id, stepupToken }) => {
		const { socket } = await import('/src/lib/socket.ts');
		let current; socket.subscribe((value) => { current = value; })();
		await new Promise((resolve, reject) => {
			current.once('assign-role-success', resolve);
			current.once('assign-role-error', (answer) => reject(new Error(answer.error)));
			current.emit('assign-role', { targetUserId: id, roleName: 'admin', requestId: 'smoke', stepupToken });
		});
	}, { id: admin.id, stepupToken: await api.stepup(owner.token) });

	await Promise.all([
		(async () => {
			// ── The owner, before anything happened ──────────────────────────────
			const pages = await openAdmin(ownerPage);
			await goTo(pages, 'People');
			await ownerPage.locator('.resets [data-state=none]').waitFor({ timeout: 60_000 });

			// ── The admin resets the member's password, warned first ─────────────
			const adminPage = await app.tab(await app.device(), await api.signIn('admin_fixture'));
			const adminPages = await openAdmin(adminPage);
			await goTo(adminPages, 'People');
			await adminPage.getByRole('button', { name: /member_fixture/ }).and(adminPage.locator('.admin-reset-password')).click();
			const form = adminPage.locator('.password-reset-form');
			await form.locator('[data-note=recorded]').waitFor();
			await everywhere(adminPage, form, 'reset-form');
			// Sent directly: hashing is slow in a debug server, and the form's own time limit is short.
			const actor = await api.signIn('admin_fixture');
			const target = (await api.signIn('member_fixture')).id;
			assert.equal((await api('/admin/users/reset-password', { token: actor.token, headers: { 'X-Stepup-Token': await api.stepup(actor.token) }, body: { targetUserId: target, newPassword: NEW } })).status, 200);
			assert.equal(await adminPage.locator('.resets').count(), 0, 'an admin is offered the owner’s list');
			assert.equal((await api('/admin/users/password-resets', { token: actor.token, method: 'GET' })).status, 403);

			// ── The owner's list ─────────────────────────────────────────────────
			// Closing the reset form looks again; the page itself stays open.
			await ownerPage.getByRole('button', { name: /admin_fixture/ }).and(ownerPage.locator('.admin-reset-password')).click();
			await ownerPage.locator('.password-reset-form').getByRole('button', { name: 'Cancel' }).click();
			const list = ownerPage.locator('.resets');
			await list.getByText('admin_fixture reset the password of member_fixture').waitFor();
			await list.getByText('they still use the password staff set').waitFor();
			await everywhere(ownerPage, list, 'resets');

			// ── The member signs in, with the keyboard ───────────────────────────
			const context = await app.device();
			const page = await context.newPage();
			page.setDefaultTimeout(20_000);
			await page.goto(app.address);
			const signIn = async (password) => {
				await page.locator('.login-container input[autocomplete=username]').first().fill('member_fixture');
				await page.locator('.login-container input[type=password]').first().fill(password);
				await page.keyboard.press('Enter');
			};
			await signIn(NEW);
			const notice = page.getByRole('alertdialog', { name: 'A staff member reset your password' });
			await notice.waitFor({ timeout: 60_000 });
			await everywhere(page, page.getByRole('alertdialog'), 'reset-notice');
			await page.keyboard.press('Escape'); // "Later"
			await notice.waitFor({ state: 'detached' });
			await page.keyboard.press('Control+Shift+O');
			await signIn(NEW);
			await notice.waitFor({ timeout: 60_000 });
			await notice.getByRole('button', { name: 'Change Password' }).click();
			await page.getByRole('dialog', { name: 'Settings', exact: true }).waitFor();
			// Their own password closes the notice for good.
			assert.equal((await api('/auth/change-password', { token: (await api.signIn('member_fixture', NEW)).token, body: { currentPassword: NEW, newPassword: app.password } })).status, 200);
			assert.equal((await api.signIn('member_fixture')).answer.staffPasswordReset, null);
			await context.close();
		})(),
		(async () => {
			// ── Files that are counted but not listed ────────────────────────────
			const page = await app.tab(await app.device(), await api.signIn('admin_fixture'));
			let storage = { totalBytes: 3000, fileCount: 3, hiddenPrivateFiles: 3, summary: [{ kind: 'attachment', count: 3, bytes: 3000 }], files: [] };
			await page.route('**/api/server-center/storage', (route) => route.fulfill({ json: storage }));
			const me = await api.signIn('admin_fixture');
			const base = { source: 'member', channelId: '', messageId: '', messageSnapshot: '', messageWasDeleted: false, authorUserId: 0, authorUsername: '', reporterUserId: 0, reporterUsername: 'SECRET-REPORTER', comment: 'SECRET-NOTE', createdAt: '2026-12-01T10:00:00Z', assignedToUserId: null, assignedToUsername: null, resolution: null, staffComments: [], actions: [] };
			await page.route('**/api/server-center/reports', (route) => route.fulfill({ json: { youMayHandleReports: true, reports: [
				{ ...base, id: 'own', aboutYou: true, status: 'open', reason: 'spam', messageSnapshot: 'SECRET-QUOTE', authorUserId: me.id, authorUsername: me.name },
				{ ...base, id: 'other', status: 'open', reason: 'rude words', messageSnapshot: 'a rude message', authorUserId: 99, authorUsername: 'somebody', reporterUsername: 'a member', comment: null }
			] } }));
			const pages = await openAdmin(page);
			await goTo(pages, 'Storage');
			const centre = page.locator('.storage-center');
			await centre.locator('[data-note=hidden_only]').waitFor({ timeout: 60_000 });
			assert.equal(await centre.getByText('No matching uploads').count(), 0);
			await everywhere(page, centre, 'storage-hidden');
			await centre.locator('.summary button').first().click();
			await centre.locator('[data-note=no_match]').waitFor();
			await centre.locator('[data-note=private-hidden]').getByText('Not listed: 3').waitFor();
			await centre.locator('.summary button').first().click();
			storage = { ...storage, fileCount: 4, files: [{ filename: 'f.png', originalName: 'plan.png', channelId: null, uploaderId: 1, kind: 'attachment', size: 10, createdAt: '2026-12-01T10:00:00Z', revoked: false, onDisk: true }] };
			await centre.locator('.sc-hero button').click();
			await centre.getByText('plan.png').waitFor();
			await centre.locator('[data-note=private-hidden]').waitFor();
			storage = { totalBytes: 0, fileCount: 0, summary: [], files: [] }; // an older server, nothing uploaded
			await centre.locator('.sc-hero button').click();
			await centre.locator('[data-note=empty]').waitFor();
			assert.equal(await centre.locator('[data-note=private-hidden]').count(), 0);

			// ── A report about the reader's own message ──────────────────────────
			await goTo(pages, 'Moderation');
			const own = page.locator('.own-case');
			await own.waitFor({ timeout: 60_000 });
			assert.match((await own.innerText()).replace(/\s+/g, ' '), /^\S.* spam This report is about your message\. Another staff member handles it/);
			assert.equal(await own.locator('button, textarea, input').count(), 0);
			assert.doesNotMatch(await page.locator('.mod-center').innerText(), /SECRET/);
			await page.getByText('a rude message').waitFor();
			assert.ok(await page.locator('.queue article:not(.own-case) .actions button').count() >= 3, 'other reports keep their buttons');
			await everywhere(page, page.locator('.mod-center .queue'), 'own-report');
		})()
	]);
	console.log('staff notices browser smoke passed');
} catch (error) {
	await app.failed();
	throw error;
} finally {
	await app.stop();
}
