// Every Admin page fits a 320px phone in every language Wabi ships, also with wider letters.
// Labels are longer in some languages, and a machine without Wabi's fonts draws wider letters, so
// a page that fits in English on one computer can still run off the right edge on another.
// It starts an empty server of its own: see disposable-server.mjs.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { emptyServer } from './disposable-server.mjs';
import { waitForAppShell } from './smoke-shell.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const server = await emptyServer();
const backend = server.origin;
let browser, vite;
try {
	const registered = await fetch(`${backend}/api/auth/register`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'width_fixture', password: 'Local-fixture-only-3200!' })
	});
	assert.equal(registered.status, 200);
	const account = await registered.json();

	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, logLevel: 'error', cacheDir: process.env.WABI_SMOKE_VITE_CACHE || undefined, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	browser = await chromium.launch({ executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH || undefined });
	const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(15_000);
	page.setDefaultNavigationTimeout(90_000);
	await page.addInitScript(({ backend, account }) => {
		const scope = encodeURIComponent(backend);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, account.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
	}, { backend, account });
	await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}`, { waitUntil: 'networkidle' });
	await waitForAppShell(page);
	await page.getByRole('button', { name: 'Settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	await settings.getByRole('tab', { name: 'Admin', exact: true }).click();
	await settings.locator('.admin-launcher .admin-destination').first().click();
	const pages = page.locator('.admin-center-stage nav button');
	await pages.first().waitFor();
	await page.setViewportSize({ width: 320, height: 740 });

	const languages = await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).getAvailableLocales().map(({ code }) => code));
	assert.ok(languages.includes('en') && languages.length > 1, `languages: ${languages}`);
	const count = await pages.count();
	assert.ok(count >= 12, `the owner sees every Admin page (saw ${count})`);
	const tooWide = [];
	for (const language of languages) {
		await page.evaluate(async (code) => (await import('/src/lib/i18n/index.ts')).setAppLocale(code), language);
		for (let index = 0; index < count; index++) {
			await pages.nth(index).click();
			assert.equal(await pages.nth(index).getAttribute('aria-current'), 'page');
			await page.waitForTimeout(350); // the page's own first requests fill it in
			for (const letters of ['usual', 'wide']) {
				const found = await page.evaluate((letters) => {
					let style = document.getElementById('width-check');
					if (!style) document.head.append(style = Object.assign(document.createElement('style'), { id: 'width-check' }));
					style.textContent = letters === 'wide' ? '* { letter-spacing: .06em !important; }' : '';
					const content = document.querySelector('.admin-content-inner');
					if (content.scrollWidth <= content.clientWidth + 1) return null;
					const edge = content.getBoundingClientRect().right;
					const outside = [...content.querySelectorAll('*')].filter((node) => node.getBoundingClientRect().right > edge + 1);
					return `${content.scrollWidth}px in ${content.clientWidth}px: ${outside.filter((node) => !outside.some((other) => other !== node && node.contains(other)))
						.slice(0, 4).map((node) => `<${node.localName} class="${node.getAttribute('class') ?? ''}"> "${node.textContent.trim().slice(0, 40)}"`).join(', ')}`;
				}, letters);
				if (found) tooWide.push(`${language}, ${letters} letters, ${(await page.locator('.admin-center-stage h1').first().textContent()).trim()}: ${found}`);
			}
		}
	}
	assert.deepEqual(tooWide, [], 'no Admin page is wider than a 320px phone');
	console.log(`PASS: ${count} Admin pages fit 320px in ${languages.join(', ')}, with usual and wide letters`);
} finally {
	await browser?.close();
	await vite?.close();
	await server.stop();
}
