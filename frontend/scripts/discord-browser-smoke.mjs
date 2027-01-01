// Discord in Wabi, the whole way, in a browser against a server of its own: the tile, connecting, saying no, a sign-in
// that belongs to somebody else, another device, too late, refreshing, disconnecting, two people on one server, a call
// meanwhile, the way back to where one was, a phone, and no line. Discord is `discord-stand-in.mjs`.
// Run from frontend: node scripts/discord-browser-smoke.mjs        WABI_SMOKE_SCREENSHOTS=<folder> keeps pictures.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { io } from 'socket.io-client';
import { emptyServer } from './disposable-server.mjs';
import { discordInBrowser, discordStandIn, GENERAL, JAM, QUIET, RAFT } from './discord-stand-in.mjs';
import { openDmConversation, openWorkspace, waitForAppShell, WORKSPACES } from './smoke-shell.mjs';

const PASSWORD = 'Disposable-Discord-2027!';
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
const discord = await discordStandIn();
const env = { WABI_DISCORD_STAND_IN: discord.address };
const server = await emptyServer({ env });
const { origin } = server;
const setUp = { WABI_DISCORD_CLIENT_ID: discord.client, WABI_DISCORD_CLIENT_SECRET: discord.secret, WABI_DISCORD_REDIRECT_URI: `${origin}/api/discord/link/callback` };

async function call(path, body, person, method = body ? 'POST' : 'GET') {
	const response = await fetch(`${origin}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(person ? { Authorization: `Bearer ${person.accessToken}` } : {}) }, body: body && JSON.stringify(body) });
	return { status: response.status, body: await response.json().catch(() => null) };
}
const register = async (username) => (await call('/auth/register', { username, password: PASSWORD })).body;
const [owner, robin] = [await register('mira'), await register('robin')];
await call('/server-center/reception/owner-setup/done', {}, owner);
const general = (await call('/channels', { name: 'boats', channel_type: 'text' }, owner)).body.id;
for (let line = 1; line <= 60; line++) await call('/messages', { channel_id: general, content: `Line ${line} about the raft` }, owner);

const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const errors = [];
let shots = 0;
const picture = async (page, name) => { if (pictures) await page.screenshot({ path: join(pictures, `discord-${String(++shots).padStart(2, '0')}-${name}.png`) }); };

async function device(who, options = {}) {
	const context = await browser.newContext({ viewport: { width: 1280, height: 860 }, locale: 'en-US', ...options });
	return Object.assign(context, { opened: await discordInBrowser(context, discord, who) });
}
async function signedIn(context, person) {
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	page.on('pageerror', (error) => errors.push(error.message));
	await page.addInitScript(({ origin, person }) => {
		if (location.origin !== origin || sessionStorage.getItem('fixture-seeded')) return;
		sessionStorage.setItem('fixture-seeded', '1');
		const scope = encodeURIComponent(origin);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, person.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, person.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(person.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { origin, person });
	await page.goto(origin);
	await waitForAppShell(page, { timeout: 90_000 });
	return page;
}
const tile = (page) => page.locator('.server-rail').getByRole('button', { name: 'Discord', exact: true });
const stage = (page) => page.locator('.discord-stage');
/** What the + in the rail opens, and the server's name where there is no rail. */
const openSwitcher = async (page) => {
	await page.evaluate(() => dispatchEvent(new Event('wabi:open-server-switcher')));
	await page.locator('.server-switcher').waitFor();
};
const column = (page) => page.locator('.discord-sidebar');
/** Presses Connect and gives Discord's sign-in page, in the window it opened. */
async function connect(page) {
	const [popup] = await Promise.all([page.waitForEvent('popup'), stage(page).getByRole('button', { name: /^(Connect Discord|Refresh the list)$/ }).click()]);
	await popup.waitForURL('https://discord.com/oauth2/authorize**');
	return popup;
}
const codeOn = async (popup) => (await popup.locator('code').innerText()).trim();

let failures = 0;
const step = async (name, run) => {
	const from = Date.now();
	try {
		await run();
		console.log(`ok    ${name} (${Date.now() - from} ms)`);
	} catch (error) {
		failures++;
		console.log(`FAIL  ${name}\n      ${String(error.stack ?? error).split('\n').slice(0, 12).join('\n      ')}`);
		for (const [at, page] of browser.contexts().flatMap((context) => context.pages()).entries()) if (pictures) await page.screenshot({ path: join(pictures, `failed-${failures}-${at}.png`) }).catch(() => {});
	}
};

try {
	let context = await device('mira'), page;

	await step('a server without a Discord application: no tile; the owner comes across it behind the +, nobody else does', async () => {
		page = await signedIn(context, owner);
		await page.waitForResponse((answer) => answer.url().endsWith('/api/discord/status')).catch(() => {});
		assert.equal(await tile(page).count(), 0);
		const line = (where) => where.locator('.switcher-shortcuts').getByRole('button', { name: /^Discord/ });
		await openSwitcher(page);
		await line(page).click();
		await page.locator('.admin-center-stage').getByRole('heading', { name: 'Not set up yet' }).waitFor();
		await page.locator('.admin-center-stage').getByText(`WABI_DISCORD_REDIRECT_URI=${origin}/api/discord/link/callback`, { exact: false }).waitFor();
		await picture(page, 'owner-setup');
		const elsewhere = await device('robin'), other = await signedIn(elsewhere, robin);
		await openSwitcher(other);
		await other.waitForTimeout(500);
		assert.equal(await line(other).count(), 0, 'a member reads nothing of it');
		await elsewhere.close();
		await context.close();
		Object.assign(env, setUp);
		await server.restart();
		context = await device('mira');
		page = await signedIn(context, owner);
		await tile(page).waitFor();
	});

	await step('the tile covers the page, one press on Wabi’s own tile or Back brings it back scrolled where it was', async () => {
		await page.getByRole('button', { name: /\bboats\b/ }).first().click();
		const list = page.locator('.chat-container .message').last();
		await list.waitFor();
		const box = await page.evaluateHandle(() => {
			let box = document.querySelector('.chat-container .message');
			while (box && !(box.scrollHeight > box.clientHeight + 40 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
			return box;
		});
		await box.evaluate((node) => { node.scrollTop = Math.round(node.scrollHeight / 3); });
		await page.waitForTimeout(400);
		const before = await box.evaluate((node) => node.scrollTop);
		assert.ok(before > 0);
		await tile(page).click();
		await stage(page).getByRole('heading', { name: 'Your Discord, next to Wabi' }).waitFor();
		assert.equal(await page.locator('.chat-container .composer__input').isVisible(), false, 'nothing of the page underneath can be reached');
		await picture(page, 'connect');
		await column(page).getByRole('button', { name: 'Back to Wabi' }).click();
		await stage(page).waitFor({ state: 'detached' });
		assert.equal(await box.evaluate((node) => node.scrollTop), before, 'the same place in the conversation');
		await tile(page).click();
		await page.locator('.server-rail .server-pill').first().click();
		await stage(page).waitFor({ state: 'detached' });
		assert.equal(await page.locator('.server-switcher').count(), 0);
		await tile(page).click();
	});

	await step('saying no at Discord saves nothing and says so', async () => {
		const popup = await connect(page);
		await stage(page).getByRole('heading', { name: 'Say yes at Discord' }).waitFor();
		await picture(page, 'waiting');
		await popup.locator('#no').click();
		await popup.getByText('Nothing was saved', { exact: false }).waitFor();
		await picture(popup, 'said-no-page');
		await stage(page).getByText('You said no at Discord. Nothing was saved.').waitFor();
		await stage(page).getByRole('button', { name: 'Connect Discord' }).waitFor();
		await picture(page, 'said-no');
		await popup.close();
	});

	await step('a made-up ticket ends on a page that says so, and nothing is asked of Discord', async () => {
		const asked = discord.asked.length;
		const other = await context.newPage();
		await other.goto(`${origin}/api/discord/link/callback?code=abc&state=${'a'.repeat(64)}`);
		assert.match(await other.locator('main').innerText(), /too long|used|again/i);
		assert.equal(discord.asked.length, asked);
		await other.close();
	});

	await step('Discord down: a page in words, the window hears it, and it can be tried again', async () => {
		const popup = await connect(page);
		discord.down = true;
		await popup.locator('#yes').click();
		await stage(page).getByText('Discord didn’t answer', { exact: false }).or(stage(page).getByText("Discord didn't answer", { exact: false })).waitFor();
		discord.down = false;
		await popup.close();
	});

	await step('yes: connected by itself, the key is given back, the list is there', async () => {
		const popup = await connect(page);
		assert.equal(new URL(popup.url()).searchParams.get('scope'), 'identify guilds');
		await popup.locator('#yes').click();
		await stage(page).getByRole('heading', { name: 'The Raft' }).waitFor();
		await popup.getByRole('heading').waitFor();
		await picture(popup, 'connected-page');
		assert.equal(discord.open.size, 0, 'no key to the account is left');
		await popup.close();
		const names = await column(page).locator('.name').allInnerTexts();
		assert.deepEqual(names.slice(0, 3), ['The Raft', 'AI Game Jam', 'Blender Harbour']);
		await column(page).getByRole('button', { name: /AI Game Jam/ }).click();
		await stage(page).getByText('412 online').waitFor();
		await stage(page).getByText('ana, bo').waitFor();
		assert.equal(await stage(page).getByRole('link', { name: 'Open in Discord' }).getAttribute('href'), `https://discord.com/channels/${JAM}`);
		await picture(page, 'server');
		await column(page).getByRole('button', { name: /Quiet Corner/ }).click();
		await stage(page).getByText('Switch on the server widget', { exact: false }).waitFor();
	});

	await step('a channel by its link: kept, under the server it belongs to, and it opens Discord', async () => {
		await stage(page).getByRole('button', { name: 'Add a channel' }).click();
		await stage(page).getByLabel('Link to the channel').fill('hello');
		await stage(page).getByLabel('Name', { exact: true }).fill('#general');
		await stage(page).getByRole('button', { name: 'Add', exact: true }).click();
		await stage(page).getByText("That's not a link to a Discord channel.").waitFor();
		await stage(page).getByLabel('Link to the channel').fill(`https://discord.com/channels/${RAFT}/${GENERAL}/1147291038472619099`);
		await stage(page).getByRole('button', { name: 'Add', exact: true }).click();
		await stage(page).getByRole('heading', { name: 'The Raft' }).waitFor();
		const row = stage(page).getByRole('link', { name: 'general' });
		const [popup] = await Promise.all([context.waitForEvent('page'), row.click()]);
		await popup.waitForURL(`https://discord.com/channels/${RAFT}/${GENERAL}`);
		assert.equal(await popup.evaluate(() => window.opener), null);
		await popup.close();
		await picture(page, 'channels');
	});

	await step('refreshing asks Discord again and keeps the channels', async () => {
		await column(page).getByRole('button', { name: /Discord account/ }).click();
		await picture(page, 'account');
		const popup = await connect(page);
		await popup.locator('#yes').click();
		await stage(page).getByRole('link', { name: 'general' }).waitFor();
		await popup.close();
	});

	await step('another person on the same server: another list; a stranger’s yes needs the code and says whose account it is', async () => {
		const elsewhere = await device('robin');
		const other = await signedIn(elsewhere, robin);
		await tile(other).click();
		const popup = await connect(other);
		const address = popup.url();
		await popup.close();
		// The way on another device: the yes happens in a browser that has nothing of Wabi.
		const phone = await device('robin');
		const there = await phone.newPage();
		await there.goto(address);
		await there.locator('#yes').click();
		const code = await codeOn(there);
		assert.match(await there.locator('main').innerText(), /robin/);
		await picture(there, 'code-page');
		assert.equal((await call('/discord/status', null, robin)).body.linked, false, 'nothing is kept before the code');
		await stage(other).getByLabel(/Type the code/).fill('zzzz zzzz');
		await stage(other).getByRole('button', { name: 'Use code' }).click();
		await stage(other).getByText("That's not the code", { exact: false }).waitFor();
		await stage(other).getByLabel(/Type the code/).fill(code.toLowerCase());
		await stage(other).getByRole('button', { name: 'Use code' }).click();
		await stage(other).getByRole('heading', { name: "Robin's own" }).waitFor();
		assert.deepEqual(await column(other).locator('.name').allInnerTexts(), ["Robin's own", 'AI Game Jam']);
		const [hers, theirs] = [await call('/discord/status', null, owner), await call('/discord/status', null, robin)];
		assert.equal(hers.body.account.username, 'mira.sails');
		assert.equal(theirs.body.account.username, 'robin');
		assert.equal(JSON.stringify(theirs.body).includes('The Raft'), false);
		await phone.close();
		await elsewhere.close();
	});

	await step('what is covered hears no keys: Backspace leaves a whiteboard underneath alone', async () => {
		if (await stage(page).count()) await column(page).getByRole('button', { name: 'Back to Wabi' }).click();
		await openWorkspace(page, WORKSPACES.whiteboard);
		const canvas = page.locator('.whiteboard-stage canvas').first(), undo = page.locator('.wb-rail button[aria-label^="Undo"]'), redo = page.locator('.wb-rail button[aria-label^="Redo"]');
		await canvas.waitFor();
		await page.getByText('Joining board').waitFor({ state: 'detached' });
		await page.locator('.wb-rail button[aria-label="Rect"]').click();
		const box = await canvas.boundingBox();
		await page.mouse.move(box.x + 300, box.y + 200);
		await page.mouse.down();
		await page.mouse.move(box.x + 420, box.y + 280, { steps: 5 });
		await page.mouse.up();
		await page.waitForFunction((button) => !button.disabled, await undo.elementHandle());
		await tile(page).click();
		await stage(page).waitFor();
		await page.keyboard.press('Control+z');
		await column(page).getByRole('button', { name: 'Back to Wabi' }).click();
		assert.equal(await redo.isDisabled(), true, 'nothing was taken back under Discord');
		await page.keyboard.press('Control+z');
		await page.waitForFunction((button) => !button.disabled, await redo.elementHandle());
		await openWorkspace(page, WORKSPACES.chat);
	});

	await step('a call in Wabi keeps its bar, and somebody ringing gets through', async () => {
		const elsewhere = await device('robin');
		const other = await signedIn(elsewhere, robin);
		const wire = io(origin, { reconnection: false, transports: ['websocket'], auth: { token: robin.accessToken } });
		const dm = await new Promise((resolve, reject) => {
			setTimeout(() => reject(new Error('no private chat')), 30_000).unref();
			wire.on('connect', () => wire.emit('join', 'robin'));
			wire.on('init', () => wire.emit('create-dm', { targetUserId: `user-${owner.user.id}` }));
			wire.on('dm-created', (made) => resolve(typeof made === 'string' ? made : (made.id ?? made.channelId ?? made.channel?.id)));
		});
		wire.close();
		await openDmConversation(other, dm);
		if (!(await stage(page).count())) await tile(page).click();
		await other.locator('.dm-conversation').getByRole('button', { name: 'Call mira', exact: true }).click();
		const ringing = page.locator('.incoming-call-modal').getByRole('button', { name: 'Answer' });
		await ringing.waitFor();
		await picture(page, 'ringing');
		await ringing.click();
		const bar = page.locator('.docked-bar');
		await bar.waitFor();
		assert.equal(await stage(page).count(), 1, 'answering leaves Discord where it is, the call is in the bar');
		assert.equal(await bar.evaluate((node) => Boolean(node.closest('[inert]'))), false);
		const [covers, below] = [await stage(page).boundingBox(), await bar.boundingBox()];
		assert.ok(covers.y + covers.height <= below.y + 1, 'the bar is not covered');
		await bar.locator('.docked-mic').click();
		assert.equal(await bar.locator('.docked-mic').getAttribute('aria-pressed'), 'true');
		await picture(page, 'call');
		await bar.locator('.docked-leave').click();
		await elsewhere.close();
	});

	await step('no line to Discord’s routes: after a reload the list on this device is there, and says it cannot refresh', async () => {
		await context.route('**/api/discord/**', (route) => route.abort());
		await page.reload();
		await waitForAppShell(page, { timeout: 90_000 });
		await tile(page).click();
		await column(page).getByRole('button', { name: /The Raft/ }).click();
		await stage(page).getByRole('heading', { name: 'The Raft' }).waitFor();
		await stage(page).getByText("Wabi's server doesn't answer right now.").waitFor();
		await picture(page, 'no-line');
		await context.unroute('**/api/discord/**');
	});

	await step('the narrow column', async () => {
		await column(page).getByRole('button', { name: /AI Game Jam/ }).click();
		await page.setViewportSize({ width: 900, height: 800 });
		await page.waitForTimeout(500);
		await picture(page, 'narrow');
		const box = await column(page).boundingBox();
		assert.ok(box.width <= 64, `the narrow column is ${box.width} wide`);
		assert.equal(await column(page).evaluate((node) => node.scrollWidth > node.clientWidth), false);
		await page.setViewportSize({ width: 1280, height: 860 });
	});

	await step('on a phone: from You, the rows go to Discord, Back returns', async () => {
		const pocket = await device('mira', { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
		const phone = await signedIn(pocket, owner);
		await phone.locator('.mnav-tab[data-nav="you"]').click();
		await phone.locator('.you-page').getByRole('button', { name: 'Discord' }).click();
		const row = stage(phone).getByRole('link', { name: /AI Game Jam/ });
		await row.waitFor();
		assert.equal(await row.getAttribute('href'), `https://discord.com/channels/${JAM}`);
		await picture(phone, 'phone-list');
		await stage(phone).getByRole('button', { name: /^AI Game Jam:/ }).click();
		await stage(phone).getByText('412 online').waitFor();
		await picture(phone, 'phone-server');
		assert.equal(await phone.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
		await phone.goBack();
		await row.waitFor();
		await phone.goBack();
		await stage(phone).waitFor({ state: 'detached' });
		await phone.locator('.you-page').waitFor();
		await pocket.close();
	});

	await step('a reload in the middle of connecting goes on where it was; signing out leaves nothing on the device', async () => {
		const shared = await device('robin');
		const theirs = await signedIn(shared, robin);
		await tile(theirs).click();
		await column(theirs).getByRole('button', { name: /Discord account/ }).click();
		const popup = await connect(theirs);
		await theirs.reload();
		await waitForAppShell(theirs, { timeout: 90_000 });
		await popup.locator('#yes').click();
		await popup.getByRole('heading', { name: 'Discord connected' }).waitFor();
		const kept = () => theirs.evaluate(() => [localStorage, sessionStorage].flatMap((store) => Object.keys(store)).filter((key) => key.includes('wabi:discord')));
		assert.ok((await kept()).length, 'the list is on the device');
		await theirs.locator('.channel-sidebar').getByRole('button', { name: /settings/i }).last().click();
		await theirs.getByRole('button', { name: /^(Sign out|Log out)$/ }).first().click();
		await theirs.getByText('Sign out of Wabi?').waitFor();
		await theirs.getByRole('button', { name: /^(Sign out|Log out)$/ }).last().click();
		await theirs.waitForFunction(() => !Object.keys(localStorage).some((key) => key.includes('wabi:discord')));
		assert.deepEqual(await kept(), []);
		await shared.close();
	});

	await step('the application is taken away: the list stays, disconnecting works, then the tile goes', async () => {
		delete env.WABI_DISCORD_CLIENT_SECRET;
		await server.restart();
		await page.reload();
		await waitForAppShell(page, { timeout: 90_000 });
		await tile(page).click();
		await column(page).getByRole('button', { name: /Discord account/ }).click();
		await stage(page).getByText("can't be refreshed", { exact: false }).waitFor();
		assert.equal(await stage(page).getByRole('button', { name: 'Refresh the list' }).count(), 0);
		await stage(page).getByRole('button', { name: 'Disconnect', exact: true }).click();
		await page.getByRole('alertdialog').or(page.getByRole('dialog')).getByRole('button', { name: 'Disconnect', exact: true }).click();
		await stage(page).getByRole('heading', { name: "Discord isn't set up here" }).waitFor();
		assert.equal((await call('/discord/status', null, owner)).body.linked, false);
		// Robin signed out above, so this takes a new sign-in.
		const back = (await call('/auth/login', { username: 'robin', password: PASSWORD })).body;
		assert.equal((await call('/discord/status', null, back)).body.linked, true, 'only their own');
	});

	assert.deepEqual(errors, [], 'errors in the page');
} finally {
	await browser.close();
	await server.stop();
	await discord.stop();
}
console.log(failures ? `${failures} failed` : 'all of it');
process.exit(failures ? 1 : 0);
