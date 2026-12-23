// The owner's recovery codes in the real app, at desktop and phone width: made in Admin › People, shown
// once, saved as a file, and one of them used on the sign-in page by an owner who lost the password.
// It starts an empty server of its own: see disposable-server.mjs. Set WABI_SMOKE_SHOTS to a folder to
// keep pictures; the codes on them are of that server, which is gone afterwards.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { runInPage, waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const lost = 'Local-fixture-only-3200!', chosen = 'Local-fixture-anew-3201!';
const server = await emptyServer();
const backend = server.origin;
let browser, vite;

async function ask(token, method, path, body) {
	const response = await fetch(`${backend}/api${path}`, {
		method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	return { status: response.status, data: await response.json().catch(() => ({})) };
}
const shot = async (page, name) => {
	if (process.env.WABI_SMOKE_SHOTS) await page.screenshot({ path: join(process.env.WABI_SMOKE_SHOTS, `${name}.png`) });
};
const desktop = { width: 1440, height: 900 }, phone = { width: 390, height: 780 };

try {
	const register = async (username) => {
		const { status, data } = await ask(null, 'POST', '/auth/register', { username, password: lost });
		assert.equal(status, 200, `register ${username}`);
		await ask(data.accessToken, 'POST', '/server-center/reception/complete', {});
		return data;
	};
	const owner = await register('keeper_fixture'), member = await register('member_fixture');
	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	async function visit(account, viewport = desktop) {
		const context = await browser.newContext({ viewport, deviceScaleFactor: 2, acceptDownloads: true });
		const page = await context.newPage();
		page.setDefaultTimeout(15_000);
		page.setDefaultNavigationTimeout(90_000);
		if (account) await page.addInitScript(({ backend, account }) => {
			const scope = encodeURIComponent(backend);
			sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
			localStorage.setItem(`wabi_username:${scope}`, account.user.username);
			localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
		}, { backend, account });
		await page.goto(address, { waitUntil: 'networkidle' });
		if (account) await waitForAppShell(page);
		return page;
	}
	const language = (page, code) => runInPage(page, (code) => import('/src/lib/i18n/index.ts').then((i18n) => i18n.setAppLocale(code)), code);
	const people = (page) => runInPage(page, () => import('/src/lib/adminNavigationState.ts').then((admin) => admin.openAdminSection('users')));
	const fits = async (page, where, selector) => assert.deepEqual(await page.evaluate((selector) => [
		document.documentElement.scrollWidth > innerWidth + 1,
		[...document.querySelectorAll(`${selector}, ${selector} *`)].filter((part) => part.getBoundingClientRect().right > innerWidth + 1).length
	], selector), [false, 0], `${where} runs off the side`);
	const everyLanguage = async (page, name, selector) => {
		await page.setViewportSize(phone);
		for (const [code, title] of [['es', /ódigo/], ['th', /รหัสกู้คืน/], ['en', /ecovery code/]]) {
			await language(page, code);
			await page.locator(selector).filter({ hasText: title }).first().waitFor();
			await fits(page, `${name} in ${code}`, selector);
			assert.doesNotMatch(await page.locator(selector).first().innerText(), /(recovery_codes|owner_recovery)\./, `a text is missing in ${code}`);
			await page.locator(selector).first().scrollIntoViewIfNeeded();
			await shot(page, `${name}-phone-${code}`);
		}
		await page.setViewportSize(desktop);
	};

	// ---- Making them ----------------------------------------------------------------------
	const ownerPage = await visit(owner);
	await people(ownerPage);
	const panel = ownerPage.locator('.recovery-codes');
	await panel.getByText('You have no recovery codes.').waitFor();
	await shot(ownerPage, 'none');
	const make = async (button, password) => {
		await panel.getByRole('button', { name: button }).click();
		const question = ownerPage.locator('dialog, [role=dialog], [role=alertdialog]').filter({ hasText: 'Make recovery codes?' }).last();
		await question.locator('input[type=password]').fill(password);
		await question.getByRole('button', { name: 'Make recovery codes' }).click();
		return question;
	};
	const again = await make('Make recovery codes', 'not the password');
	await ownerPage.getByText('That password is not right.', { exact: false }).first().waitFor();
	const field = ownerPage.locator('dialog, [role=dialog], [role=alertdialog]').filter({ hasText: 'That password is not right.' }).last();
	await field.locator('input[type=password]').fill(lost);
	await field.getByRole('button', { name: 'Make recovery codes' }).click();
	await again.waitFor({ state: 'detached' });
	await panel.locator('ol li').nth(4).waitFor();
	const read = () => panel.locator('ol code').allInnerTexts();
	const first = await read();
	assert.equal(new Set(first).size, 5);
	assert.ok(first.every((code) => /^([0-9a-f]{4}-){7}[0-9a-f]{4}$/.test(code)), 'a code is not in groups of four');
	await shot(ownerPage, 'codes');
	await everyLanguage(ownerPage, 'codes', '.recovery-codes');
	const [file] = await Promise.all([ownerPage.waitForEvent('download'), panel.getByRole('button', { name: 'Save as a text file' }).click()]);
	assert.equal(file.suggestedFilename(), 'wabi-recovery-codes.txt');
	const saved = await readFile(await file.path(), 'utf8');
	assert.ok(first.every((code) => saved.includes(code)), 'a code is missing in the file');
	assert.ok(saved.includes('I run this server and lost my password') && !saved.includes('keeper_fixture'), 'the file says how, and not the name');
	await panel.getByText('Move it somewhere else and delete it here.', { exact: false }).waitFor();
	await panel.getByRole('button', { name: 'I have put them away' }).click();
	await panel.locator('ol').waitFor({ state: 'detached' });
	await panel.getByText('You have 5 unused codes.').waitFor();
	assert.ok(!(await ownerPage.content()).includes(first[0]), 'a code is still in the page');
	const kept = await ownerPage.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
	assert.ok(first.every((code) => !kept.includes(code) && !kept.includes(code.replaceAll('-', ''))), 'the browser keeps a code');
	await shot(ownerPage, 'put-away');
	await make('Make new codes', lost);
	await panel.locator('ol li').nth(4).waitFor();
	const second = await read();
	assert.ok(second.every((code) => !first.includes(code)));

	// Gone from the page without a word that they are kept: the next visit says so.
	await runInPage(ownerPage, () => import('/src/lib/adminNavigationState.ts').then((admin) => admin.openAdminSection('ai')));
	await panel.waitFor({ state: 'detached' });
	await people(ownerPage);
	await panel.getByText('the page was closed before you said that you have them', { exact: false }).waitFor();
	assert.equal(await panel.locator('ol').count(), 0);
	await shot(ownerPage, 'unseen');

	// ---- A member sees none of it ----------------------------------------------------------
	assert.equal((await ask(member.accessToken, 'GET', '/admin/recovery-codes')).status, 403);
	assert.equal((await ask(member.accessToken, 'POST', '/admin/recovery-codes', {})).status, 403);

	// ---- The sign-in page -------------------------------------------------------------------
	const stranger = await visit(null);
	await stranger.getByRole('button', { name: 'I run this server and lost my password' }).waitFor();
	await shot(stranger, 'sign-in');
	await stranger.getByRole('button', { name: 'I run this server and lost my password' }).click();
	const form = stranger.locator('.login-auth-panel');
	await form.getByRole('heading', { name: 'Back in with a recovery code' }).waitFor();
	await everyLanguage(stranger, 'recover', '.login-auth-panel');
	const use = async (code, password) => {
		await form.getByLabel('Recovery code', { exact: false }).fill(code);
		await form.getByLabel('New password', { exact: false }).first().fill(password);
		await form.getByLabel('New password again').fill(password);
		await form.getByRole('button', { name: 'Set the new password' }).click();
	};
	// Made up, and ended by the newer set: the same answer.
	for (const code of ['0000-0000-0000-0000-0000-0000-0000-0000', first[0]]) {
		await use(code, chosen);
		await form.getByText('That code does not work here.', { exact: false }).waitFor();
		assert.ok(!(await form.innerText()).includes('keeper_fixture'), 'the page names the owner');
		await form.getByRole('button', { name: 'Back to sign in' }).click();
		await stranger.getByRole('button', { name: 'I run this server and lost my password' }).click();
	}
	await use(second[0].toUpperCase().replaceAll('-', ' '), chosen);
	await form.getByText('Your new password is set.', { exact: false }).waitFor();
	assert.equal(await form.locator('input[autocomplete=username]').inputValue(), 'keeper_fixture');
	await shot(stranger, 'recovered');
	await form.getByRole('button', { name: 'Sign in', exact: true }).click();
	await waitForAppShell(stranger);
	await people(stranger);
	await stranger.locator('.recovery-codes').getByText('You have 4 unused codes.').waitFor();

	// ---- What it did ------------------------------------------------------------------------
	assert.equal((await ask(null, 'POST', '/auth/login', { username: 'keeper_fixture', password: lost })).status, 401, 'the old password still works');
	assert.equal((await ask(owner.accessToken, 'GET', '/admin/recovery-codes')).status, 401, 'an old sign-in still works');
	assert.equal((await ask(member.accessToken, 'GET', '/channels')).status, 401, 'everybody is signed out');
	assert.equal((await ask(null, 'POST', '/auth/login', { username: 'member_fixture', password: lost })).status, 200, 'a member signs in as before');
	assert.equal((await ask(null, 'POST', '/auth/recover', { code: second[0], newPassword: lost })).status, 401, 'a code works twice');
	console.log('Recovery codes: made with the password, shown once, saved as a file; an old or made-up one opens nothing, and a right one gives the owner a new password.');
} catch (error) {
	for (const [index, page] of (browser?.contexts() ?? []).flatMap((context) => context.pages()).entries()) await shot(page, `failed-${index}`).catch(() => {});
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
