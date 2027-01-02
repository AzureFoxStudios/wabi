// A table in a chat message shows as a table, and one copied from a web page or a spreadsheet turns
// into one when it is pasted, on a computer and on a phone. A wide picture among the words is no wider
// than they are. The app of this folder in a real browser, on an empty server.
//
//   node scripts/chat-tables-browser-smoke.mjs
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright';
import { createServer } from './browser-check-setup.mjs';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const shots = await mkdtemp(`${process.env.WABI_E2E_SHOTS ?? tmpdir()}/wabi-chat-tables-shots-`);
const server = await emptyServer();
const proxy = Object.fromEntries(['/api', '/socket.io', '/uploads', '/health', '/readyz'].map((path) => [path, { target: server.origin, ws: path === '/socket.io' }]));
const vite = await createServer({ server: { host: '127.0.0.1', port: 0, proxy } });
await vite.listen();
const base = vite.resolvedUrls.local[0].replace(/\/$/, '');
const failed = [];
/** One part of the check. When it fails the others still run, so one run tells all. */
const part = async (what, run) => {
	try { await run(); console.log(`ok  ${what}`); } catch (error) {
		failed.push(what);
		console.log(`not ok  ${what}\n${error.stack}`);
		await page.screenshot({ path: `${shots}/failed-${failed.length}.png` }).catch(() => {});
	}
};
const api = async (path, token, body) => {
	const response = await fetch(server.origin + path, { method: 'POST', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
	const data = await response.json().catch(() => null);
	assert(response.ok, `${path}: ${response.status} ${JSON.stringify(data)}`);
	return data;
};
const password = randomUUID();
const owner = await api('/api/auth/register', null, { username: 'gardener', handle: 'gardener', password });
const idOf = (made) => made.channelId ?? made.channel_id ?? made.id ?? made.channel?.id;
const room = idOf(await api('/api/channels', owner.accessToken, { name: 'garden', channel_type: 'text' }));
const forum = idOf(await api('/api/channels', owner.accessToken, { name: 'almanac', channel_type: 'forum' }));
const say = (content) => api('/api/messages', owner.accessToken, { channel_id: room, content });

const PLAN = `I want us on this:
| Feature | For people | For AI |
|---|---|---|
| **Workroom** | See who is working on what right now | Find running sessions, free capacity, blockers and handoffs |
| **Decision ledger** | Know what was agreed on and why | Tell approved decisions from suggestions |
| **Review queue** | Compare changes, artwork and builds; approve or ask for more | Hand in evidence and review the work of another |
| **Project briefing** | Catch up after a day away | Go on without reading thousands of messages again |
What should come first?`;
const WIDE = `| ${Array.from({ length: 9 }, (_, i) => `Column ${i + 1}`).join(' | ')} |\n|${'---|'.repeat(9)}\n${`| ${Array.from({ length: 9 }, (_, i) => i * 1234).join(' | ')} |\n`.repeat(3)}`;
const SHEET_TEXT = 'Item\tPrice\tLeft\nGreen tea\t40\t12\nMango | sticky rice\t85\t3';
const SHEET_HTML = `<google-sheets-html-origin><style>td{border:1px solid #ccc}</style><table><colgroup><col><col><col></colgroup><tbody>${SHEET_TEXT.split('\n').map((line, row) => `<tr style="height:21px">${line.split('\t').map((cell) => `<td${row ? '' : ' style="font-weight:bold"'}>${cell}</td>`).join('')}</tr>`).join('')}</tbody></table>`;
const SHEET = '| Item | Price | Left |\n| --- | --- | --- |\n| Green tea | 40 | 12 |\n| Mango \\| sticky rice | 85 | 3 |';

const LAKE = 'https://pictures.example/lake.svg';
const browser = await chromium.launch({ executablePath: process.env.WABI_BROWSER_EXECUTABLE || undefined });
const open = async (options) => {
	const context = await browser.newContext(options);
	await context.route(LAKE, (route) => route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="2400" height="600"><rect width="2400" height="600" fill="#a46"/></svg>' }));
	await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: base });
	const page = await context.newPage();
	page.setDefaultTimeout(20_000);
	return page;
};
let page = await open({ viewport: { width: 1200, height: 900 }, deviceScaleFactor: 2 });
const signIn = async () => {
	await page.goto(base);
	await page.locator('input[autocomplete="username"]').first().fill('gardener');
	await page.locator('input[type="password"]').first().fill(password);
	await page.keyboard.press('Enter');
	await waitForAppShell(page);
};
const go = (id) => page.evaluate(async (id) => (await import('/src/lib/channelNavigation.ts')).openChannel(id), id);
const copy = (html, text) => page.evaluate(async ({ html, text }) => {
	const parts = { 'text/plain': new Blob([text], { type: 'text/plain' }), ...(html ? { 'text/html': new Blob([html], { type: 'text/html' }) } : {}) };
	await navigator.clipboard.write([new ClipboardItem(parts)]);
}, { html, text });
/** What the drawn tables of the room are like. */
const drawn = () => page.locator('.chat-container .md-table').evaluateAll((boxes) => boxes.map((box) => ({
	head: [...box.querySelectorAll('th')].map((cell) => cell.textContent),
	rows: box.querySelectorAll('tbody tr').length,
	scrolls: box.scrollWidth > box.clientWidth + 1,
	inside: box.getBoundingClientRect().right <= innerWidth && box.closest('.markdown-content').scrollWidth <= box.closest('.markdown-content').clientWidth + 1,
	narrowest: Math.round(Math.min(...[...box.querySelectorAll('.md-words')].map((cell) => cell.getBoundingClientRect().width), 999))
})));
try {
	await signIn();
	await go(room);
	const composer = page.locator('.chat-container .composer__input');
	const messages = page.locator('.chat-container');
	await composer.waitFor();

	// The text of a table, pasted and sent.
	await part('a table pasted as text shows as a table, and the words around it stay words', async () => {
		await copy('', PLAN);
		await composer.focus();
		await page.keyboard.press('Control+V');
		assert.equal(await composer.inputValue(), PLAN);
		await composer.press('Enter');
		await messages.locator('.md-table').first().waitFor();
		const [plan] = await drawn();
		assert.deepEqual(plan.head, ['Feature', 'For people', 'For AI']);
		assert.equal(plan.rows, 4);
		await messages.locator('.markdown-content p', { hasText: 'What should come first?' }).waitFor();
	});

	// A spreadsheet, with the clipboard and the keys of a person.
	await part('cells of a spreadsheet turn into a table, and back into plain text on request', async () => {
		await copy(SHEET_HTML, SHEET_TEXT);
		await page.keyboard.press('Control+V');
		assert.equal(await composer.inputValue(), SHEET);
		await page.getByText('Pasted as a table.').waitFor();
		await page.screenshot({ path: `${shots}/1-pasted.png` });
		await page.keyboard.press('Control+Z');
		assert.equal(await composer.inputValue(), SHEET_TEXT, 'Ctrl Z brings back the plain text');
		await composer.fill('');
		await page.keyboard.press('Control+V');
		assert.equal(await composer.inputValue(), SHEET);
		await page.waitForTimeout(500);
		await page.getByRole('button', { name: 'Use plain text' }).click();
		assert.equal(await composer.inputValue(), SHEET_TEXT, 'the note brings back the plain text');
		await composer.fill('');
		await page.keyboard.press('Control+Shift+V');
		assert.equal(await composer.inputValue(), SHEET_TEXT, 'Ctrl Shift V pastes plain text');
		await composer.fill('Prices for Saturday:');
		await page.keyboard.press('Control+V');
		assert.equal(await composer.inputValue(), `Prices for Saturday:\n\n${SHEET}`);
		await composer.press('Enter');
		await messages.getByText('Mango | sticky rice').waitFor();
	});

	// What people see can be copied and pasted again.
	await part('a table copied out of a message is a table again', async () => {
		await composer.fill('');
		await messages.locator('.md-table').last().evaluate((box) => { const range = document.createRange(); range.selectNode(box); document.activeElement?.blur(); getSelection().removeAllRanges(); getSelection().addRange(range); });
		await page.keyboard.press('Control+C');
		await composer.focus();
		await page.keyboard.press('Control+V');
		assert.equal(await composer.inputValue(), SHEET);
		await composer.fill('');
	});

	// Excel puts a picture beside the cells; tabs without any markup; ordinary text.
	const paste = (html, text, picture) => composer.evaluate((field, { html, text, picture }) => {
		field.focus();
		const data = new DataTransfer();
		if (html) data.setData('text/html', html);
		data.setData('text/plain', text);
		if (picture) data.items.add(new File([new Uint8Array(4)], 'image.png', { type: 'image/png' }));
		return field.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
	}, { html, text, picture });
	await part('Excel gives cells and no picture, and ordinary text is left alone', async () => {
		await composer.fill('');
		assert.equal(await paste(SHEET_HTML, SHEET_TEXT, true), false);
		assert.equal(await composer.inputValue(), SHEET);
		assert.equal(await page.locator('.chat-container [class*="file-preview"]').count(), 0, 'no picture is added');
		await composer.fill('');
		assert.equal(await paste('', SHEET_TEXT), false);
		assert.equal(await composer.inputValue(), SHEET);
		await composer.fill('');
		for (const [html, text] of [['', 'this | that\nor | so'], ['', 'one\ttwo'], ['', '\tif x\n\tgo'], ['<p>a <b>b</b></p>', 'a b'], ['<table role="presentation"><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>', 'a b c d']]) {
			assert.equal(await paste(html, text), true, `left to the browser: ${text}`);
		}
		await composer.fill('```\n');
		await composer.press('End');
		assert.equal(await paste(SHEET_HTML, SHEET_TEXT), true, 'a code block takes it as it is');
		await composer.fill('');
	});

	// Editing shows what was written, and a preview reads as words.
	await part('editing brings the text back, and a reply quotes words in place of pipes', async () => {
		await composer.fill('');
		await composer.press('ArrowUp');
		assert.equal(await composer.inputValue(), `Prices for Saturday:\n\n${SHEET}`);
		await composer.press('Escape');
		const row = messages.locator('.message', { hasText: 'What should come first?' }).last();
		await row.hover();
		await row.getByRole('button', { name: 'Reply', exact: true }).first().click();
		assert.match(await page.locator('.reply-bar .reply-preview').innerText(), /^I want us on this:\s*Feature · For people/);
		await composer.fill('the workroom');
		await composer.press('Enter');
		const quote = messages.locator('.message .reply-text').first();
		await quote.waitFor();
		assert.match(await quote.innerText(), /Feature · For people · For AI/);
	});

	await part('a nickname shows on the old messages at once', async () => {
		await messages.locator('.message .username').first().waitFor();
		await page.evaluate(async () => {
			const { currentUser } = await import('/src/lib/socket.ts');
			const { setLocalNicknameForUser } = await import('/src/lib/localNicknames.ts');
			let me = null;
			currentUser.subscribe((user) => { me = user; })();
			setLocalNicknameForUser(me, 'Garden nick');
		});
		await messages.locator('.message .username', { hasText: 'Garden nick' }).first().waitFor();
	});

	await part('an edited quote shows the new words', async () => {
		const made = await say('the quoted words before the edit');
		const id = made.id ?? made.message?.id ?? made.messageId;
		assert.ok(id, `the quoted message has an id: ${JSON.stringify(made)}`);
		const row = messages.locator('.message', { hasText: 'the quoted words before the edit' }).last();
		await row.waitFor();
		// The message is still sliding in when it arrives, and a press can land beside the button: press until the quote stands over the box.
		const quoted = page.locator('.reply-bar .reply-preview', { hasText: 'the quoted words before the edit' });
		for (let tries = 0; !await quoted.isVisible(); tries++) {
			assert.ok(tries < 10, 'Reply puts the quote over the message box');
			await row.hover({ timeout: 3_000 }).catch(() => {});
			await row.getByRole('button', { name: 'Reply', exact: true }).first().click({ timeout: 3_000 }).catch(() => {});
			await quoted.waitFor({ timeout: 2_000 }).catch(() => {});
		}
		await composer.fill('a reply to the quote');
		await composer.press('Enter');
		const reply = messages.locator('.message', { hasText: 'a reply to the quote' });
		await reply.locator('.reply-text').waitFor();
		await page.evaluate(async ({ room, id }) => {
			const { editMessage } = await import('/src/lib/messageEdits.ts');
			await editMessage(room, id, 'the quoted words after the edit');
		}, { room, id });
		await reply.locator('.reply-text', { hasText: 'the quoted words after the edit' }).waitFor();
	});

	// Large, long and hostile ones.
	await part('a long table folds, and a hostile one does no harm', async () => {
		await say(WIDE);
		await say(`| Day | Tea |\n|---|---|\n${Array.from({ length: 120 }, (_, i) => `| Day ${i + 1} of the long season | a pot of green tea |\n`).join('')}`);
		const long = messages.locator('.message', { hasText: 'Day 120 of the long season' }).last();
		await long.locator('.message-more').waitFor();
		assert.equal(await long.locator('.md-table').count(), 1, 'a long table is folded, not turned into text');
		await say(`${'a|'.repeat(2000)}b\n${'-|'.repeat(2000)}-\n${'|\n'.repeat(3000)}`);
		await say('last <table><tr><td onclick="alert(1)">x</td></tr></table>\n\n| a | b |\n|---|---|\n| <img src=x onerror=alert(1)> <script>alert(1)</script> | [x](javascript:alert(1)) |');
		const last = messages.locator('.message', { hasText: 'last' }).last();
		await last.locator('.md-table').waitFor();
		assert.equal(await last.evaluate((node) => [...node.querySelectorAll('.markdown-content *')].filter((part) => /^(script|iframe)$/i.test(part.tagName) || [...part.attributes].some(({ name, value }) => /^on/i.test(name) || /javascript:/i.test(value))).length), 0);
		assert.ok(await page.locator('.chat-container :is(td, th)').count() < 500, 'a few characters do not ask for a million cells');
	});

	// The forum's box takes the same paste.
	await part('the forum takes the same paste', async () => {
		await go(forum);
		await page.getByRole('button', { name: 'New thread', exact: true }).click();
		const post = page.locator('.forum-composer-textarea');
		await copy(SHEET_HTML, SHEET_TEXT);
		await post.focus();
		await page.keyboard.press('Control+V');
		assert.equal(await post.inputValue(), SHEET);
		await post.fill('');
	});

	// The looks, dark and light, on a computer and a phone.
	await part('tables fit a computer and a phone, and a wide one scrolls sideways', async () => {
		await say(`Two of the lake: ![wide](${LAKE}) [![wide](${LAKE})](${LAKE})`);
		const look = async (where) => {
			await page.locator('.chat-container .md-table').first().waitFor();
			const lake = page.locator('.chat-container .message', { hasText: 'Two of the lake' }).last().locator('.markdown-content img');
			await lake.nth(1).waitFor();
			assert.deepEqual(await lake.evaluateAll((pictures) => Promise.all(pictures.map(async (picture) => {
				await picture.decode();
				const { right, width, height } = picture.getBoundingClientRect();
				return { whole: picture.naturalWidth, fits: right <= picture.closest('.markdown-content').getBoundingClientRect().right + 1, shape: Math.round(width / height) };
			}))), Array(2).fill({ whole: 2400, fits: true, shape: 4 }), `${where}: a wide picture is as wide as its message`);
			for (const theme of ['wabi-ink', 'light']) {
				await page.evaluate(async (id) => {
					const { applyTheme } = await import('/src/lib/theme/themeManager.ts');
					applyTheme((await import('/src/lib/theme/themes.ts')).getThemeById(id));
				}, theme);
				for (const [name, text] of [['words', 'What should come first?'], ['prices', 'Prices for Saturday:'], ['wide', 'Column 9']]) {
					await page.locator('.chat-container .message', { hasText: text }).last().scrollIntoViewIfNeeded();
					await page.waitForTimeout(300);
					await page.screenshot({ path: `${shots}/2-${where}-${theme}-${name}.png` });
				}
			}
			const tables = await drawn();
			console.log(where, JSON.stringify(tables.map(({ head, ...rest }) => ({ columns: head.length, ...rest }))));
			for (const table of tables) assert.ok(table.inside, `${where}: the page stays as wide as the screen`);
			assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), true, where);
			return tables;
		};
		await go(room);
		await look('computer');
		await page.context().close();
		page = await open({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
		await signIn();
		await go(room);
		const phone = await look('phone');
		const wide = phone.find(({ head }) => head.length === 9);
		assert.ok(wide.scrolls, 'a wide table scrolls in its own box');
		const words = phone.find(({ head }) => head[0] === 'Feature');
		assert.ok(words.narrowest >= 120, `sentences keep a width that can be read: ${words.narrowest}`);
	});

	assert.deepEqual(failed, [], 'every part passes');
	console.log(JSON.stringify({ shots }));
} catch (error) {
	await page.screenshot({ path: `${shots}/failed.png` }).catch(() => {});
	console.log(shots);
	throw error;
} finally {
	await browser.close();
	await vite.close();
	await server.stop();
}
