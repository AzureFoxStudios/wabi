// The set-up of a new server, from nothing to the first channel: nine pages in every language at 320 pixels and
// on a desktop, a reload in the middle, and the building itself with a line that drops answers, somebody who was
// faster, a browser that was closed halfway, and the same server from another device. It starts empty servers of its
// own. WABI_SMOKE_SCREENSHOTS names a folder for pictures, WABI_SMOKE_ONLY some of the parts below.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForState } from './office-state-wait.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const pictures = process.env.WABI_SMOKE_SCREENSHOTS;
if (pictures) await mkdir(pictures, { recursive: true });
const PASSWORD = 'lantern-hill-7';
const only = process.env.WABI_SMOKE_ONLY && process.env.WABI_SMOKE_ONLY.split(',');
// An address in a home network, so that there is something to invite people to.
const browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--host-resolver-rules=MAP 10.0.0.5 127.0.0.1'] });
process.env.VITE_WABI_LOCAL_MOCK = '0';
process.env.VITE_ALLOW_REMOTE_DEV = 'true';

/** One part that fails doesn't hide the next. */
const failed = [];
async function part(name, { size = [1180, 700], at, locale = 'en-US' }, run) {
	if (only && !only.includes(name)) return;
	const server = await emptyServer();
	let vite;
	try {
		process.env.VITE_SOCKET_URL = at ? server.origin.replace('127.0.0.1', at) : server.origin;
		vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
		await vite.listen();
		const address = `http://127.0.0.1:${vite.httpServer.address().port}`;
		const context = await browser.newContext({ viewport: { width: size[0], height: size[1] }, reducedMotion: 'reduce', locale, permissions: ['clipboard-read', 'clipboard-write'] });
		const errors = [];
		const open = async () => { const page = await context.newPage(); page.setDefaultTimeout(30_000); page.setDefaultNavigationTimeout(90_000); page.on('pageerror', (error) => errors.push(error.stack)); return page; };
		const kit = { server, context, open, address, ...over(await open(), address, name) };
		kit.ask = async (path, { method = 'GET', body, token } = {}) => {
			const response = await fetch(`${server.origin}/api${path}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) });
			return response.json().catch(() => null);
		};
		kit.owner = async () => (await kit.ask('/auth/login', { method: 'POST', body: { username: 'miastone', password: PASSWORD } })).accessToken;
		kit.channels = async (token) => { const found = await kit.ask('/channels', { token }); return (found.channels ?? found).map((one) => one.name).sort(); };
		try { await run(kit); }
		catch (error) { await kit.picture('failed').catch(() => {}); throw new Error(`${name}: ${error.message}`, { cause: error }); }
		assert.deepEqual(errors, [], `${name}: no uncaught errors`);
		await context.close();
		console.log(`${name}: good`);
	} catch (error) { failed.push(name); console.error(error); }
	finally { await vite?.close(); await server.stop(); }
}
const signIn = async (page) => { await page.locator('input[autocomplete=username]').fill('miastone'); await page.locator('input[type=password]').fill(PASSWORD); await page.keyboard.press('Enter'); };
/** What somebody does on the pages. */
function over(page, address, name) {
	const steps = page.locator('.first-steps');
	const next = () => steps.locator('.bar [type=submit]').click();
	const back = () => steps.locator('.bar [type=button]').first().click();
	const pick = (value) => steps.locator(`label:has(> input[value="${value}"])`).click();
	const title = (words) => steps.getByRole('heading', { level: 1, name: words }).waitFor({ timeout: 60_000 });
	const picture = async (what, of = page) => { if (pictures) { await of.waitForTimeout(300); await of.screenshot({ path: `${pictures}/${name}-${what}.png` }); } };
	const start = async () => { await page.goto(address); await steps.waitFor({ timeout: 90_000 }); };
	/** Everything up to the check, quickly. */
	const answer = async ({ purpose = 'friends', door = 'invite', guests, rules } = {}) => {
		await start(); await next0(); await steps.locator('input.first').fill('Mia Stone'); await next();
		for (const box of await steps.locator('input[autocomplete=new-password]').all()) await box.fill(PASSWORD);
		await next(); await steps.locator('.sign input').fill('The Long Boat Club');
		await page.locator('input[type=file]').setInputFiles(`${root}static/icon-192.png`); await steps.locator('.picture img').waitFor();
		await next(); await pick(purpose); await next(); await title('Your channels'); await next(); await pick(door);
		if (guests) await steps.getByText('Let guests in').click();
		await next(); await pick('7d'); await next();
		if (rules) { await steps.getByText('Paste my own').click(); await steps.locator('textarea').fill(rules); await next(); await steps.getByText('Nobody posts before').click(); }
		await next(); await title('All good?');
	};
	const next0 = () => steps.locator('.begin [type=submit]').click();
	return { page, steps, next, next0, back, pick, title, picture, start, answer };
}

for (const [locale, size] of [['en-US', [320, 568]], ['es-ES', [320, 568]], ['th-TH', [320, 568]], ['en-US', [1180, 700]]]) {
	await part(`pages-${locale.slice(0, 2)}-${size[0]}`, { size, locale }, async ({ page, steps, next, next0, back, pick, picture, start }) => {
		const writes = [];
		page.on('request', (request) => { if (request.method() !== 'GET' && request.url().includes('/api/')) writes.push(request.url()); });
		const at = (number) => page.waitForFunction((number) => document.querySelector('.first-steps h1 .sr-only')?.textContent.includes(`${number}`) && document.activeElement?.tagName === 'H1', number);
		const fits = async (what) => {
			// A page slides in from the side, which takes longer on a busy computer.
			await page.evaluate(() => Promise.allSettled(document.querySelector('.leaf').getAnimations().map((one) => one.finished)));
			await picture(what);
			const wide = await page.evaluate(() => { const edge = document.querySelector('.page').getBoundingClientRect().right + 0.5; return [...document.querySelectorAll('.page *:not(.sr-only)')].filter((one) => !one.matches('input[type=radio]') && one.getBoundingClientRect().right > edge).map((one) => one.outerHTML.slice(0, 120)); });
			assert.deepEqual(wide, [], `${what} fits`);
			assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${what}: nothing to push sideways`);
		};
		await start(); await fits('0-hello'); await next0(); await at(1);
		await next(); await page.locator('#fs-wrong').waitFor();
		assert.equal(await page.evaluate(() => document.activeElement?.getAttribute('aria-invalid')), 'true', 'it goes to what is missing');
		await page.locator('.first-steps h1').focus(); await page.keyboard.type('Mia Stone');
		assert.equal(await steps.locator('input.first').inputValue(), 'Mia Stone', 'typing from the heading lands in the field');
		await fits('1-name'); await page.keyboard.press('Enter'); await at(2);
		const [one, two] = await steps.locator('input[autocomplete=new-password]').all();
		await one.fill('short'); await next(); await page.locator('#fs-wrong').waitFor(); await one.fill('ก'.repeat(25)); await page.locator('#fs-wrong').waitFor(); await one.fill(PASSWORD); await two.fill(PASSWORD); await fits('2-password'); await next(); await at(3);
		await steps.locator('.sign input').fill('The Long Boat Club'); await fits('3-place'); await next(); await at(4);
		await pick('school'); await fits('4-purpose'); await next(); await at(5);
		// The second channel goes up with an arrow key, and stays there after Back.
		const names = () => steps.locator('[data-row] input').evaluateAll((all) => all.map((input) => input.value));
		const before = await names();
		await steps.locator('.grip').nth(1).focus(); await page.keyboard.press('ArrowUp');
		assert.deepEqual((await names()).slice(0, 2), [before[1], before[0]]);
		await fits('5-channels'); await back(); await at(4); await next(); await at(5);
		assert.deepEqual((await names()).slice(0, 2), [before[1], before[0]], 'Back loses nothing');
		await next(); await at(6); await pick('open'); await fits('6-door'); await next(); await at(7); await fits('7-keep'); await next(); await at(8);
		await steps.locator('.chip').first().click(); await steps.locator('.chip').nth(1).click(); await fits('8-rules'); await next(); await at(9); await fits('9-check');
		// Changing one thing comes back here, and Cancel takes it back.
		await steps.locator('.sum .link').nth(4).click(); await at(6); await pick('closed'); await back(); await at(9);
		await page.reload(); await at(9);
		const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
		assert.ok(!kept.includes(PASSWORD), 'the password is never written down');
		assert.ok(kept.includes('The Long Boat Club') && /door\W+open/.test(kept), 'the answers are');
		await next(); await at(2); // asked again after a reload
		assert.deepEqual(writes, [], 'nothing was made');
	});
}

await part('everything', {}, async ({ page, steps, next, title, answer, picture, ask, owner, channels }) => {
	await answer({ purpose: 'school', door: 'open', guests: true, rules: '1. Be kind: no insults.\n2. No spam' });
	await next(); await title('is ready'); await picture('ready');
	await steps.getByText('only works on this computer').waitFor();
	await steps.getByRole('button', { name: 'Show my codes' }).click(); await steps.locator('ol code').nth(4).waitFor();
	assert.equal(await steps.locator('ol code').count(), 5);
	const token = await owner();
	const { config: door } = await ask('/admin/policies/auth_policy', { token });
	assert.deepEqual([door.mode, door.allowRegister, door.allowGuest], ['open', true, true]);
	const { config: look } = await ask('/admin/policies/frontend_app_metadata', { token });
	assert.equal(look.displayName, 'The Long Boat Club'); assert.ok(look.iconUrl, 'the picture hangs');
	assert.deepEqual(await channels(token), ['Teachers', 'class notes', 'general', 'homework', 'news', 'staff room']);
	// The folder for the teachers is closed to everybody else, and so is what stands in it.
	const pupil = (await ask('/auth/register', { method: 'POST', body: { username: 'Pupil', password: PASSWORD } })).accessToken;
	assert.deepEqual(await channels(pupil), ['class notes', 'general', 'homework', 'news']);
	const { rules } = await ask('/server-center/rules', { token });
	assert.deepEqual([rules.text, rules.requireAckBeforePosting], ['1. **Be kind**  \n   no insults.\n2. No spam', true]);
	await next(); await waitForAppShell(page, { timeout: 90_000 }); await page.locator('.composer__input').waitFor(); await page.waitForTimeout(2000);
	assert.equal(await page.getByRole('dialog').count(), 0, 'nothing jumps up, not even their own rules'); await picture('in');
	assert.equal((await ask('/server-center/reception', { token })).ownerSetupPending, false, 'Admin does not offer a set-up any more');
	const kept = await page.evaluate(() => [{ ...localStorage }, { ...sessionStorage }]);
	assert.ok(!JSON.stringify(kept).includes(PASSWORD)); assert.ok(!Object.keys({ ...kept[0], ...kept[1] }).some((key) => key.startsWith('wabi.firstSteps')), 'the answers are put away');
});

await part('weak line', { size: [390, 760] }, async ({ page, context, steps, next, title, answer, picture, ask, owner, channels }) => {
	await answer();
	// The account and the channels are made, and nobody hears of it.
	const lost = async (route) => { await route.fetch().catch(() => {}); await route.abort(); };
	await context.route('**/auth/register', lost, { times: 1 });
	await context.route('**/community-setup/apply', lost, { times: 2 });
	await next(); await steps.getByRole('button', { name: 'Try again' }).waitFor({ timeout: 60_000 }); await picture('stuck');
	await steps.getByText('No answer came').waitFor(); await next(); await title('is ready'); await picture('ready');
	const token = await owner();
	assert.deepEqual(await channels(token), ['Talk', 'couch', 'games', 'general', 'pictures'], 'none twice');
	assert.equal((await ask('/admin/policies/auth_policy', { token })).config.mode, 'invite');
	// A stranger reads that they need an invitation, and is offered no form that can't work.
	const stranger = await (await context.browser().newContext({ viewport: { width: 390, height: 760 } })).newPage();
	await stranger.goto(page.url()); await stranger.getByText('You need an invitation link').waitFor({ timeout: 90_000 }); await picture('stranger', stranger);
	assert.equal(await stranger.getByRole('button', { name: /create/i }).count(), 0); await stranger.context().close();
});

await part('one channel', {}, async ({ page, context, steps, next, next0, back, pick, title, start, picture, owner, channels }) => {
	await start(); await next0(); await steps.locator('input.first').fill('Mia Stone'); await next();
	for (const box of await steps.locator('input[autocomplete=new-password]').all()) await box.fill(PASSWORD);
	await next(); await steps.locator('.sign input').fill('The Long Boat Club'); await next(); await pick('empty'); await next(); await title('Your channels');
	// Somewhere to write has to be, and a text of their own loses no line without them knowing.
	await steps.locator('.out').click(); await next(); await steps.getByText('Keep at least one channel').waitFor(); await back(); await pick('friends'); await next(); await next();
	await next(); await next(); await steps.getByText('Paste my own').click(); await steps.locator('.house-rules textarea').fill('Welcome to the boat\n\n1. Be kind\n2. No spam'); await next();
	await steps.locator('.left').waitFor(); await next(); await steps.getByText('Some lines aren’t sorted yet').waitFor(); assert.ok(await steps.locator('#fs-wrong').evaluate((words) => words.getBoundingClientRect().bottom <= document.querySelector('.stage .bar').getBoundingClientRect().top + 1), 'the sentence is in sight'); await picture('lines'); await steps.locator('.left > button').click(); await next(); await title('All good?');
	await context.route('**/community-setup/apply', (route) => route.fulfill({ status: 400, json: { error: 'Something only a program understands.' } }));
	await next(); const one = steps.getByRole('button', { name: 'Start with one channel' }); await one.waitFor({ timeout: 60_000 });
	assert.equal(await steps.getByText('only a program').count(), 0); assert.equal(await steps.getByRole('button', { name: 'Go on without it' }).count(), 0); await picture('stuck');
	await one.click(); await title('Something’s still missing'); await steps.getByText('there’s just one for now').waitFor(); await picture('ready');
	assert.deepEqual(await channels(await owner()), ['general']);
	// The last page comes back until it was really seen.
	await page.reload(); await title('Something’s still missing'); await next(); await steps.waitFor({ state: 'detached' });
	await page.reload(); await waitForAppShell(page, { timeout: 90_000 }); await page.waitForTimeout(3000); assert.equal(await steps.count(), 0);
});

await part('door stuck', { at: '10.0.0.5' }, async ({ context, steps, next, title, answer, picture, owner, ask }) => {
	await answer({ door: 'invite', purpose: 'empty' });
	// A server from before this set-up lets everybody in until the second step.
	await context.route('**/auth/register', (route) => { const { whoCanJoin: _not, ...body } = route.request().postDataJSON(); return route.continue({ postData: JSON.stringify(body) }); });
	await context.route('**/policies/auth_policy', (route) => route.abort());
	await next(); await steps.getByText('Who gets in isn’t certain yet').waitFor({ timeout: 60_000 }); await picture('no line');
	assert.equal(await steps.getByRole('button', { name: 'Go on without it' }).count(), 0, 'nobody walks past an open door because of a bad line');
	await context.unroute('**/policies/auth_policy');
	await context.route('**/policies/auth_policy', (route) => route.fulfill({ status: 400, json: { error: 'No.' } }));
	await next(); await steps.getByRole('button', { name: 'Go on without it' }).click(); await title('Something’s still missing'); await steps.getByText('that wasn’t saved').waitFor();
	await steps.getByText('Whoever opens it can make an account').waitFor(); await steps.locator('.copy code', { hasText: /:\d+$/ }).waitFor(); await picture('ready');
	assert.notEqual((await ask('/admin/policies/auth_policy', { token: await owner() })).config?.mode, 'invite');
});

await part('faster', {}, async ({ page, steps, next, title, answer, picture, ask }) => {
	await answer(); await ask('/auth/register', { method: 'POST', body: { username: 'Somebody', password: PASSWORD } });
	await next(); await title('Somebody was faster'); await picture('said'); await next();
	await page.locator('.login-auth-panel input').first().waitFor(); await page.waitForTimeout(1000); assert.equal(await steps.count(), 0);
});

await part('browser closed', {}, async ({ page, context, open, address, steps, next, answer, picture, ask, owner, channels }) => {
	await answer({ door: 'closed', rules: '1. Be kind\n2. No spam' });
	await context.route('**/community-setup/**', (route) => route.abort());
	await next(); await steps.getByRole('button', { name: 'Try again' }).waitFor({ timeout: 60_000 }); await page.close(); await context.unroute('**/community-setup/**');
	const later = await open(); await later.goto(address);
	await signIn(later);
	// Nothing goes on by itself.
	const pages = later.locator('.first-steps'), writes = []; later.on('request', (request) => { if (/community-setup|policies|rules/.test(request.url()) && !['GET', 'OPTIONS'].includes(request.method())) writes.push(request.url()); });
	await pages.getByRole('button', { name: 'Leave it as it is' }).waitFor({ timeout: 90_000 }); await picture('stopped', later); await later.waitForTimeout(1500); assert.deepEqual(writes, []);
	await pages.getByRole('button', { name: 'Go on' }).click();
	await pages.getByRole('heading', { name: 'is ready' }).waitFor({ timeout: 90_000 }); await picture('went on', later);
	await later.locator('.first-steps .bar [type=submit]').click(); await later.locator('.first-steps').waitFor({ state: 'detached' });
	await later.waitForTimeout(1000); assert.equal(await later.getByRole('dialog').count(), 0);
	const token = await owner(); assert.equal((await channels(token)).length, 5); assert.equal((await ask('/server-center/reception', { token })).ownerSetupPending, false);
});

await part('changed meanwhile', { size: [390, 760] }, async ({ page, context, open, address, steps, next, answer, picture, ask, owner, channels }) => {
	await answer({ door: 'invite', rules: '1. Be kind' });
	await context.route('**/community-setup/**', (route) => route.abort());
	await next(); await steps.getByRole('button', { name: 'Try again' }).waitFor({ timeout: 60_000 }); await page.close(); await context.unroute('**/community-setup/**');
	// A channel, and rules, made by hand while it stood still. Both stay.
	const token = await owner();
	await ask('/channels', { method: 'POST', token, body: { name: 'by-hand', type: 'text' } });
	await ask('/server-center/rules', { method: 'PUT', token, body: { text: 'Mine.', requireAckBeforePosting: false, materialChange: true } });
	assert.deepEqual(await channels(token), ['by-hand']);
	const later = await open(), pages = later.locator('.first-steps'); await later.goto(address);
	await signIn(later);
	await pages.getByText('There’s 1 channel already').waitFor({ timeout: 90_000 }); await pages.getByText('Changed by hand since then').waitFor(); await picture('asked', later);
	await pages.getByRole('button', { name: 'Go on' }).click(); await pages.getByRole('heading', { name: 'is ready' }).waitFor({ timeout: 60_000 });
	assert.deepEqual(await channels(token), ['by-hand'], 'theirs is enough, unless they say so');
	assert.equal((await ask('/server-center/rules', { token })).rules.text, 'Mine.');
});

await part('another device', { size: [390, 760] }, async ({ page, address, picture, ask, owner, channels }) => {
	await ask('/auth/register', { method: 'POST', body: { username: 'Mia Stone', handle: 'miastone', password: PASSWORD, communityName: 'The Long Boat Club', starterChannels: [] } });
	await page.goto(address); await signIn(page);
	await page.getByText('The set-up stopped on another device').waitFor({ timeout: 90_000 }); await picture('line');
	await page.locator('.owner-reminder').getByRole('button', { name: 'Go on' }).click(); await page.locator('.owner-reminder').waitFor({ state: 'detached' });
	const token = await owner(); assert.deepEqual(await channels(token), ['general']); assert.equal((await ask('/server-center/reception', { token })).ownerSetupPending, false);
});

await part('lost link', { at: '10.0.0.5' }, async ({ page, context, steps, next, answer, picture, ask, owner }) => {
	await answer({ purpose: 'empty' });
	await context.route('**/api/invites', async (route) => { if (route.request().method() !== 'POST') return route.fallback(); await route.fetch({ url: route.request().url().replace('10.0.0.5', '127.0.0.1') }); await route.abort(); }, { times: 1 });
	await next(); await steps.getByText('The link didn’t come').waitFor({ timeout: 60_000 }); await steps.locator('section').getByRole('button', { name: 'Try again' }).click();
	await steps.locator('.copy code').waitFor(); const { invites } = await ask('/invites', { token: await owner() });
	assert.deepEqual(invites.filter((one) => !one.revoked).length, 1, 'the one nobody saw is taken back');
	// Coming back to this page makes no second one by itself.
	await page.reload(); await steps.getByRole('button', { name: 'Make another link' }).waitFor({ timeout: 90_000 }); await picture('again');
	assert.equal((await ask('/invites', { token: await owner() })).invites.filter((one) => !one.revoked).length, 1);
});

for (const [name, door, size, link] of [['link', 'invite', [1180, 700], /^http:\/\/10\.0\.0\.5:\d+\/join#invite=[0-9a-f]{64}$/], ['address', 'open', [390, 760], /^http:\/\/10\.0\.0\.5:\d+$/]]) {
	await part(name, { size, at: '10.0.0.5' }, async ({ page, open, address, steps, next, title, answer, picture }) => {
		// A server at home on plain http: the browser keeps its clipboard from the page, and the older way copies.
		if (name === 'address') await page.addInitScript(() => Object.defineProperty(navigator, 'clipboard', { value: undefined }));
		await answer({ door, purpose: 'empty' }); await next(); await title('is ready');
		await steps.locator('.copy code', { hasText: link }).waitFor(); await steps.locator('.copy button').click(); await picture('ready');
		// A long link stays in its card, and the page doesn't move sideways to show the rest of it.
		assert.deepEqual(await steps.locator('section').evaluateAll((cards) => cards.flatMap((card) => [...card.querySelectorAll('*')].filter((one) => one.getBoundingClientRect().right > card.getBoundingClientRect().right).map((one) => one.className || one.tagName))), [], 'it all fits in its card');
		const copied = await steps.locator('.copy code').textContent(); await steps.getByRole('button', { name: 'Copied' }).waitFor();
		const reader = name === 'address' ? await open() : page; if (reader !== page) { await reader.goto(`${address}/icon-192.png`); await reader.bringToFront(); }
		await waitForState(reader, async (words) => await navigator.clipboard.readText() === words, copied);
	});
}
await browser.close();
assert.deepEqual(failed, [], 'every part is good');
console.log('The first set-up holds.');
