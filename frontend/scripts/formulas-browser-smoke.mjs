// What draws formulas (KaTeX) comes with the first formula somebody sees, not with the app. With the production build
// that the server itself serves, and a line between browser and server that keeps files back or loses them:
// - a room without a formula never asks for it;
// - while it is on its way the formula stands there as written, with a sign that it goes on;
// - when the script or the styles get lost, that one is asked for again without anybody doing anything, and no alarm;
// - drawn, a formula looks like one, and the newest message is still in view;
// - after that, the next formula is there at once;
// - the colors of code come the same way, with the first block that needs them, and not under a selection;
// - a formula also keeps its shape under the rules of the desktop app, which drop styles written into the page as text.
// Needs `STATIC_BUILD=1 npm run build` before the server is built. Made-up accounts only.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { chromium } from 'playwright';
import { emptyServer } from './disposable-server.mjs';
import { apiOf } from './signed-in-page.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const build = new URL('../build/', import.meta.url);
const { chunks } = JSON.parse(readFileSync(new URL('wabi-workspace-bundle.json', build), 'utf8'));
const filesWith = (module) => chunks.filter((chunk) => chunk.modules.some((id) => module.test(id))).map((chunk) => `/${chunk.file}`);
const SCRIPTS = filesWith(/\/katex\/dist\/katex\.(?:mjs|js)$/), COLORS = filesWith(/\/src\/lib\/prismGrammars\.ts$/);
const STYLES = readdirSync(new URL('_app/immutable/assets/', build)).filter((name) => /^katex.*\.css$/.test(name)).map((name) => `/_app/immutable/assets/${name}`);
assert.ok(SCRIPTS.length === 1 && STYLES.length >= 1, `the build has a file for KaTeX and one for its styles: ${[...SCRIPTS, ...STYLES]}`);
assert.equal(COLORS.length, 1, `the build has one file for the languages of code: ${COLORS}`);
const isScript = (path) => SCRIPTS.includes(path), isStyle = (path) => STYLES.includes(path), isColors = (path) => COLORS.includes(path);

const server = await emptyServer({ env: { WABI_RATE_LIMIT_RPS: '200' } });
/** 'hold' keeps a file back until `letGo`, 'cut' breaks the connection. */
let trouble = () => undefined;
const held = [];
let rules = {};
const letGo = () => { trouble = () => undefined; for (const go of held.splice(0)) go(); };
const line = http.createServer(async (request, response) => {
	const { hostname, port, pathname } = new URL(request.url, server.origin);
	const kind = trouble(pathname);
	if (kind === 'cut') return void request.socket.destroy();
	if (kind === 'hold') await new Promise((go) => held.push(go));
	const on = http.request({ hostname, port, path: request.url, method: request.method, headers: request.headers }, (answer) => { response.writeHead(answer.statusCode, { ...answer.headers, ...(answer.headers['content-type']?.startsWith('text/html') ? rules : {}) }); answer.pipe(response); });
	on.on('error', () => response.destroy());
	request.pipe(on);
});
line.on('upgrade', (request, socket, head) => {
	const { hostname, port } = new URL(server.origin);
	const on = net.connect(Number(port), hostname, () => {
		on.write(`${request.method} ${request.url} HTTP/1.1\r\n${Object.entries(request.headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')}\r\n\r\n`);
		on.write(head);
		socket.pipe(on).pipe(socket);
	});
	on.on('error', () => socket.destroy());
	socket.on('error', () => on.destroy());
});
await new Promise((resolve) => line.listen(0, '127.0.0.1', resolve));

// Plain http in a home network: no service worker that fetches everything ahead.
const home = `http://192.168.1.23:${line.address().port}`;
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/proxy/i.test(name)));
const browser = await chromium.launch({ env, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined, args: ['--no-proxy-server', '--host-resolver-rules=MAP 192.168.1.23 127.0.0.1'] });
const until = async (what, holds) => { for (let wait = 0; !await holds(); wait++) { assert.ok(wait < 300, what); await new Promise((resolve) => setTimeout(resolve, 100)); } };
const PICTURES = process.env.WABI_SMOKE_SCREENSHOTS;
let page;
const picture = async (name) => { if (PICTURES) await page.screenshot({ path: `${PICTURES}/formulas-${name}.png` }); };

const INLINE = String.raw`The root of $x^2 = a$ for short.`;
const LONG = String.raw`$$\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}$$`;
const PROGRAM = 'fn main() {\n    println!("1 < 2");\n}';

try {
	const api = apiOf(server.origin), owner = await api.register('owner'), password = 'Local-fixture-only-3200!';
	const made = async (path, body) => { const answer = await api(path, { token: owner.token, body }); assert.ok(answer.status < 300, `${path}: ${answer.status}`); return answer.body; };
	const room = async (name) => { const one = await made('/channels', { name, channel_type: 'text' }); return one.channelId ?? one.channel_id ?? one.id ?? one.channel?.id; };
	const say = (channel_id, content) => made('/messages', { channel_id, content });
	const plain = await room('plain-words'), sums = await room('sums'), programs = await room('programs');
	await say(plain, 'Costs $5 and then $7, no formula here. `$x$` neither.');
	for (let line = 1; line <= 30; line++) await say(sums, `Line ${line} of the evening.`);
	await say(sums, INLINE);
	await say(sums, LONG);
	await say(programs, `Look:\n\`\`\`rust\n${PROGRAM}\n\`\`\``);

	const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, deviceScaleFactor: 2, locale: 'en-US' });
	page = await context.newPage();
	page.setDefaultTimeout(30_000);
	const asked = [], broken = [];
	page.on('request', (request) => asked.push(new URL(request.url()).pathname));
	page.on('pageerror', (error) => broken.push(error.message));
	const count = (is) => asked.filter(is).length;
	await page.goto(home);
	await page.locator('input[autocomplete="username"]').first().fill(owner.name);
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page, { timeout: 90_000 });
	const open = (name) => page.getByRole('button', { name: new RegExp(name) }).first().click();

	await open('plain-words');
	await page.getByText('Costs $5 and then $7').waitFor();
	await page.waitForTimeout(1500);
	assert.equal(count((path) => isScript(path) || isStyle(path)), 0, 'no formula on the screen, nothing asked for');
	console.log('- a room without a formula does not load what draws them');

	// ---- On its way ----
	trouble = (path) => isScript(path) || isStyle(path) ? 'hold' : undefined; // the styles too: lost later, they must not be in the browser's own store
	await open('sums');
	const formulas = page.locator('.ml-stream wabi-math');
	await until('both are on their way', () => held.length === 2);
	assert.deepEqual(await formulas.allTextContents(), ['x^2 = a', String.raw`\int_0^\infty e^{-x^2}\,dx = \frac{\sqrt{\pi}}{2}`]);
	const sign = await formulas.evaluateAll((all) => all.map((one) => [getComputedStyle(one, '::after').content, getComputedStyle(one).animationName, getComputedStyle(one).display]));
	assert.deepEqual(sign, [['" …"', 'formula-coming', 'inline'], ['" …"', 'formula-coming', 'block']]);
	await picture('coming');
	console.log('- while it is on its way the formula stands there as written, with a sign that it goes on');

	// ---- Lost, both of them, and then there ----
	const from = { script: count(isScript), style: count(isStyle) };
	trouble = (path) => isScript(path) || isStyle(path) ? 'cut' : undefined;
	held.length = 0;
	await page.reload();
	await waitForAppShell(page, { timeout: 90_000 });
	await open('sums');
	await until('both are asked for and lost', () => count(isScript) > from.script && count(isStyle) > from.style);
	const alarm = page.getByText('Part of Wabi could not be loaded');
	await page.waitForTimeout(500); // the notice goes away after 5 s, so now is the time to look for it
	assert.equal(await alarm.count(), 0, 'no alarm for something that comes again by itself');
	const lost = { script: count(isScript), style: count(isStyle) };
	trouble = (path) => isStyle(path) ? 'cut' : undefined;
	await until('both are asked for again, and the styles get lost once more', () => count(isScript) > lost.script && count(isStyle) > lost.style);
	await page.waitForTimeout(500);
	assert.equal(await page.locator('.ml-stream .katex').count(), 0, 'not drawn without its styles');
	letGo();
	await page.locator('.ml-stream .katex-display').waitFor({ timeout: 40_000 });
	assert.deepEqual([count(isScript) - lost.script, count(isStyle) - lost.style], [1, 2], 'the script was there already and is not fetched twice');
	assert.equal(await alarm.count(), 0, 'nor after the second time');
	console.log('- a script and styles that got lost come again by themselves, each only as often as it has to');

	// ---- Drawn ----
	assert.equal(await page.locator('wabi-math.is-coming').count(), 0);
	assert.equal(await page.locator('.ml-stream .katex').count(), 2);
	const look = await page.locator('.ml-stream .katex').first().evaluate((one) => [getComputedStyle(one).fontFamily, one.closest('p')?.textContent]);
	assert.match(look[0], /KaTeX_Main/, 'with its styles');
	assert.match(look[1], /^The root of .* for short\.$/);
	assert.equal(await page.locator('.ml-stream .katex-display').evaluate((one) => getComputedStyle(one).textAlign), 'center');
	await until('the newest message is in view', () => page.locator('.ml-stream .katex-display').evaluate((one) => {
		let box = one.parentElement;
		while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
		return box !== null && box.scrollHeight - box.scrollTop - box.clientHeight < 3;
	}));
	await picture('drawn');
	console.log('- drawn, they look like formulas, and the newest message is still in view');

	// ---- The next one ----
	await page.evaluate(() => {
		window.sawWaiting = 0;
		new MutationObserver((changes) => { for (const { addedNodes } of changes) for (const node of addedNodes) if (node.querySelector?.('wabi-math.is-coming') || node.matches?.('wabi-math.is-coming')) window.sawWaiting++; }).observe(document.body, { childList: true, subtree: true });
	});
	const composer = page.locator('.chat-container .composer__input');
	await composer.fill(String.raw`And $\alpha + \beta$ too`);
	await composer.press('Enter');
	await until('the third formula is drawn', async () => await page.locator('.ml-stream .katex').count() === 3);
	assert.equal(await page.evaluate(() => window.sawWaiting), 0, 'no blink');
	await open('plain-words');
	await page.getByText('Costs $5 and then $7').waitFor();
	await open('sums');
	await until('back in the room all three are drawn', async () => await page.locator('.ml-stream .katex').count() === 3);
	assert.equal(await page.evaluate(() => window.sawWaiting), 0, 'no blink');
	console.log('- the next formulas are there at once');

	// ---- Code ----
	assert.equal(count(isColors), 0, 'no code on the screen so far, nobody asked for its colors');
	trouble = (path) => isColors(path) ? 'cut' : undefined;
	await open('programs');
	const program = page.locator('.ml-stream pre.language-rust code');
	await until('the colors are asked for and lost', () => count(isColors) > 0);
	assert.equal((await program.textContent()).trim(), PROGRAM, 'the code can be read without them');
	assert.equal(await program.locator('.token').count(), 0);
	await page.waitForTimeout(500);
	assert.equal(await alarm.count(), 0, 'no alarm for something that comes again by itself');
	await picture('code-in-one-color');
	const height = (await program.boundingBox()).height;
	await open('plain-words');
	await page.getByText('Costs $5 and then $7').waitFor();
	const left = count(isColors);
	await page.waitForTimeout(3000);
	assert.equal(count(isColors), left, 'nobody looks at code any more, and nobody asks for its colors');
	await open('programs');
	await until('they are asked for again at once', () => count(isColors) > left);
	await program.evaluate((code) => { const words = code.querySelector('wabi-code').firstChild; getSelection().setBaseAndExtent(words, 3, words, 7); });
	const arrived = page.waitForResponse((answer) => isColors(new URL(answer.url()).pathname) && answer.ok(), { timeout: 40_000 });
	letGo();
	await arrived;
	await page.waitForTimeout(500);
	assert.deepEqual([await page.evaluate(() => getSelection().toString()), await program.locator('.token').count()], ['main', 0], 'what somebody has selected stays selected');
	await page.evaluate(() => getSelection().removeAllRanges());
	await program.locator('.token.keyword').first().waitFor();
	assert.equal((await program.textContent()).trim(), PROGRAM, 'the same words');
	assert.equal((await program.boundingBox()).height, height, 'nothing around it moves');
	assert.equal(await page.locator('wabi-code').count(), 0);
	await picture('code-colored');
	const fetched = count(isColors);
	await page.evaluate(() => {
		window.sawWaiting = 0;
		new MutationObserver((changes) => { for (const { addedNodes } of changes) for (const node of addedNodes) if (node.querySelector?.('wabi-code') || node.matches?.('wabi-code')) window.sawWaiting++; }).observe(document.body, { childList: true, subtree: true });
	});
	await say(programs, '```python\ndef hello():\n    return 1\n```');
	await page.locator('.ml-stream pre.language-python .token.keyword').first().waitFor();
	assert.deepEqual([await page.evaluate(() => window.sawWaiting), count(isColors)], [0, fetched], 'the next block is colored at once');
	console.log('- code can be read at once; its colors come with the first block, also when they get lost on the way');

	// ---- On the desktop ----
	rules = { 'content-security-policy': "style-src 'self' 'nonce-of-the-page'" };
	await page.reload();
	await waitForAppShell(page, { timeout: 90_000 });
	await open('sums');
	await page.locator('.ml-stream .katex-display').waitFor();
	const shape = await page.locator('.ml-stream .katex').evaluateAll((all) => all.flatMap((one) => [...one.querySelectorAll('[style]')]).map((part) => part.style.length));
	assert.ok(shape.length > 10 && shape.every((styles) => styles > 0), `every part is where KaTeX put it: ${shape}`);
	const dropped = await page.evaluate(() => { const box = document.createElement('div'); box.innerHTML = '<i style="height: 1em"></i>'; document.body.append(box); const { length } = box.firstChild.style; box.remove(); return length === 0; });
	assert.ok(dropped, 'the rules are in force');
	assert.deepEqual(broken, []);
	console.log('- under the rules of the desktop app it keeps its shape');
	console.log('PASS formulas on a weak line');
} catch (error) {
	await picture('failed').catch(() => undefined);
	throw error;
} finally {
	letGo();
	await browser.close();
	line.closeAllConnections();
	line.close();
	await server.stop();
}
