// Moving in from Discord with the link of a server template, in the real app against a server of its own: wrong links,
// no line, the plan, "which role did everybody have?", building, what a member then sees, the text for the old
// place, and the same link a second time. Discord is discord-template-fixture.mjs; nothing goes to Discord.
// Run from frontend: node scripts/community-from-discord-browser-smoke.mjs     WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { discordTemplates, TEMPLATE_CODE, TEMPLATE_LINK } from './discord-template-fixture.mjs';
import { emptyServer } from './disposable-server.mjs';
import { openAdmin, waitForAppShell } from './smoke-shell.mjs';

const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
if (pictures) await mkdir(pictures, { recursive: true });
const server = await emptyServer();
let browser, vite;
const api = async (path, person, body) => {
	const response = await fetch(`${server.origin}/api${path}`, { method: body ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}) }, body: body && JSON.stringify(body) });
	assert.ok(response.ok, `${path}: ${response.status}`);
	return response.json().catch(() => null);
};
const register = (username) => api('/auth/register', null, { username, password: 'Local-fixture-only-3200!' });

try {
	const owner = await register('mira'), robin = await register('robin');
	await api('/server-center/owner-setup/done', owner, {});
	process.env.VITE_SOCKET_URL = server.origin;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root: fileURLToPath(new URL('../', import.meta.url)), server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: 'en-US' });
	const asked = await discordTemplates(context);
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	page.on('pageerror', (error) => { throw error; });
	await page.addInitScript(({ origin, person }) => {
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
	}, { origin: server.origin, person: owner });
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { timeout: 90_000 });
	await waitForAppShell(page, { timeout: 90_000 });
	await (await openAdmin(page)).filter({ hasText: 'Channels' }).first().click();

	const panel = page.locator('.community-setup');
	const button = (name) => panel.getByRole('button', { name, exact: true });
	const link = panel.getByLabel('Link of your server template');
	const picture = async (name) => { if (pictures) await page.screenshot({ path: join(pictures, `template-${name}.png`), animations: 'disabled' }); };
	const look = async (text) => { await link.fill(text); await button('Show me what it makes').click(); };
	const told = (text) => panel.getByRole('alert').getByText(text, { exact: false }).waitFor();
	/** Who opens a room, as the plan shows it now. */
	const opens = async (name) => {
		const group = panel.getByRole('group', { name: `Who can open ${name}`, exact: true });
		const chips = await group.locator('.pick-chip__name').allTextContents();
		if (chips.length > 1) return chips.join(' or ');
		if (chips.length === 1) return chips[0];
		return ((await group.locator('.pick__all').textContent()) ?? '').trim();
	};
	const step = async (name, run) => { await run(); console.log(`ok    ${name}`); };
	/** The server was asked again and answered. */
	const again = async (act) => { await Promise.all([page.waitForResponse((answer) => answer.url().endsWith('/community-setup/preview') && answer.ok()), act()]); await panel.locator('.row').first().waitFor(); };

	await step('wrong links are named, and only a template is asked for', async () => {
		await button('Move in from Discord').click();
		await picture('1-empty');
		await look('https://discord.gg/abcdef');
		await told("That's an invitation");
		await look('https://example.org/template/abc');
		await told("That's not the link of a server template");
		assert.equal(asked.length, 0);
		await look('https://discord.new/gone');
		await told("Discord doesn't know this template");
		assert.equal(await panel.locator('.preview').count(), 0);
	});

	await step('without a line it says so', async () => {
		await page.route('https://discord.com/**', (route) => route.abort('internetdisconnected'));
		await look(TEMPLATE_LINK);
		await told("Discord didn't answer");
		await page.unroute('https://discord.com/**');
	});

	await step('the plan: same folders and rooms, closed ones closed, doubts named', async () => {
		asked.length = 0;
		await look(TEMPLATE_LINK);
		await panel.getByRole('heading', { name: 'Raft crew', exact: false }).waitFor();
		assert.equal(asked.length, 1);
		assert.equal(new URL(asked[0].url).pathname, `/api/guilds/templates/${TEMPLATE_CODE}`);
		for (const name of ['authorization', 'cookie', 'referer']) assert.equal(asked[0].headers[name], undefined, name);
		assert.equal(await panel.locator('.row').count(), 14);
		assert.equal(await opens('say-hello'), 'Members');
		assert.equal(await opens('general'), 'Member');
		assert.equal(await opens('plans'), 'Member or Builder');
		await panel.getByText('Member or Builder: one of these is enough', { exact: false }).waitFor();
		assert.match(await opens('tools'), /Builder/);
		assert.match(await opens('keys'), /admin/i);
		assert.equal(await panel.getByText('Several roles could see these', { exact: false }).count(), 0);
		await picture('2-plan');
	});

	await step('a change by hand stays when a question is answered afterwards', async () => {
		await panel.locator('.row').nth(2).getByLabel('Room name').fill('hello');
		await panel.locator('.row').nth(2).getByLabel('Room name').blur();
		await panel.getByRole('button', { name: 'Leave out keys', exact: true }).click();
		await panel.getByRole('button', { name: 'Check my changes', exact: true }).waitFor();
		// The same link again is the same plan, with what was changed in it.
		await again(() => button('Show me what it makes').click());
		assert.equal(await opens('hello'), 'Members');
		assert.equal(await opens('plans'), 'Member or Builder');
		assert.equal(await panel.locator('.row').count(), 13);
	});

	await step('when the server cannot be asked, the plan stays on the screen and nothing can be built', async () => {
		const everybody = panel.getByLabel('Did everybody get the same role when they came in?');
		await page.route('**/community-roles', (route) => route.fulfill({ status: 500, json: {} }));
		await everybody.selectOption('Member');
		await panel.getByRole('alert').waitFor();
		assert.equal(await everybody.locator('option:checked').textContent(), 'No', 'the answer that changed nothing is not shown');
		assert.equal(await panel.locator('.row').count(), 13);
		await page.unroute('**/community-roles');
		await page.route('**/community-setup/preview', (route) => route.fulfill({ status: 500, json: {} }));
		await panel.getByLabel(/^Take along/).uncheck();
		await panel.getByRole('button', { name: 'Check my changes', exact: true }).waitFor();
		assert.equal(await panel.locator('.row').count(), 13);
		assert.equal(await panel.getByRole('button', { name: /^Make these/ }).count(), 0);
		await page.unroute('**/community-setup/preview');
		await again(() => panel.getByLabel(/^Take along/).check());
	});

	await step('another plan asks before it takes the place of a changed one', async () => {
		await button('Use an AI or a file').click();
		await panel.locator('textarea.code').fill(JSON.stringify({ version: 1, name: 'Other', roles: [], rooms: [{ key: 'a', kind: 'text', name: 'a', access: { who: 'members' } }] }));
		await button('Show me what it makes').click();
		await page.getByRole('alertdialog').getByRole('button', { name: 'Keep this plan', exact: true }).click();
		assert.equal(await panel.locator('.row').count(), 13);
		await button('Move in from Discord').click();
	});

	await step('the role everybody got: its rooms are for members, and the role is not needed', async () => {
		await again(() => panel.getByLabel('Did everybody get the same role when they came in?').selectOption('Member'));
		for (const name of ['general', 'plans', 'ideas', 'Deck']) assert.equal(await opens(name), 'Members', name);
		assert.equal(await opens('hello'), 'Members');
		assert.equal(await panel.locator('.row').count(), 13);
		assert.match(await opens('tools'), /Builder/);
		assert.equal(asked.length, 2, 'a question answered does not ask Discord again');
		await again(() => panel.getByLabel(/^Take along/).uncheck());
		await picture('3-everybody');
	});

	await step('built: the same rooms, and a member sees what is meant for members', async () => {
		await panel.getByRole('button', { name: /^Make these/ }).click();
		const note = panel.getByLabel('For your old server');
		await note.waitFor({ timeout: 60_000 });
		assert.equal(await note.inputValue(), `We're over here now: ${server.origin}`);
		await picture('4-built');
		const names = async (person) => { const answer = await api('/channels', person); return (Array.isArray(answer) ? answer : answer.channels).map((room) => room.name); };
		const all = await names(owner), hers = await names(robin);
		for (const name of ['Start here', 'rules', 'hello', 'The raft', 'general', 'plans', 'ideas', 'Deck', 'Workshop', 'tools', 'Show and tell', 'Crew only', 'mod-talk']) assert.ok(all.includes(name), `${name} is there`);
		for (const name of ['rules', 'hello', 'plans', 'ideas', 'Deck']) assert.ok(hers.includes(name), `a member sees ${name}`);
		for (const name of ['tools', 'Show and tell', 'mod-talk', 'Workshop', 'Crew only']) assert.ok(!hers.includes(name), `a member does not see ${name}`);
		const { roles } = await api('/server-center/community-roles', owner);
		assert.deepEqual(roles.map((role) => role.name), ['Builder']);
	});

	await step('the same link again adds beside it, with a role of another name', async () => {
		await look(TEMPLATE_LINK);
		await panel.getByText('Builder → Builder 2', { exact: false }).waitFor();
		await panel.locator('.row').first().waitFor();
		assert.match(await opens('tools'), /Builder 2/);
	});

	if (pictures) {
		await page.setViewportSize({ width: 390, height: 844 });
		for (const code of ['en', 'es', 'th']) {
			await page.evaluate(async (code) => (await import('/src/lib/i18n/index.ts')).setAppLocale(code), code);
			await panel.locator('.ways').scrollIntoViewIfNeeded();
			await panel.locator('.ways').evaluate((element) => element.scrollIntoView());
			await picture(`5-phone-${code}`);
			assert.ok(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth + 1), `${code}: nothing sticks out on a phone`);
		}
		await panel.locator('.preview').evaluate((element) => element.scrollIntoView());
		await picture('6-phone-plan');
	}
	console.log('Moving in from Discord: all steps pass');
} catch (error) {
	if (pictures) for (const page of browser?.contexts().flatMap((one) => one.pages()) ?? []) await page.screenshot({ path: join(pictures, 'template-failed.png') }).catch(() => {});
	throw error;
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
