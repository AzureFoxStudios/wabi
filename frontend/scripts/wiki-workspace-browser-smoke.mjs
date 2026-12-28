// Real application and isolated backend, rendered in headful Chromium.
// Verify Wiki editing against a disposable Authority.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { createServer } from './browser-check-setup.mjs';
import { chromium } from 'playwright';
import { waitForAppShell } from './smoke-shell.mjs';
import { checkWikiEvidence } from './wiki-evidence-browser-check.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = await mkdtemp('/tmp/wabi-wiki-ui-');
const listener = net.createServer();
await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const backend = `http://127.0.0.1:${port}`;
const server = spawn(process.env.WABI_SMOKE_SERVER_BINARY || fileURLToPath(new URL('../../target/release/wabi-server', import.meta.url)),
	['--data-dir', `${scratch}/data`, '--host', '127.0.0.1', '--port', String(port)],
	{ cwd: scratch, env: { PATH: process.env.PATH, WABI_LOG_DIR: `${scratch}/logs` }, stdio: ['ignore', 'pipe', 'pipe'] });
const log = createWriteStream(`${scratch}/server.log`, { mode: 0o600 });
server.stdout.pipe(log); server.stderr.pipe(log);
let browser, vite, page;
try {
	let ready = false;
	for (let attempt = 0; attempt < 150; attempt++) {
		if (server.exitCode !== null) throw new Error(`Isolated backend exited: ${scratch}`);
		try { ready = (await fetch(`${backend}/readyz`)).ok; } catch { /* starting */ }
		if (ready) break;
		await new Promise(resolve => setTimeout(resolve, 100));
	}
	assert.ok(ready, 'isolated backend ready');
	const registration = await fetch(`${backend}/api/auth/register`, {
		method: 'POST', headers: { 'Content-Type': 'application/json' },
		body: JSON.stringify({ username: 'Lena', password: 'Local-mobile-fixture-9825!' })
	});
	assert.equal(registration.status, 200);
	const account = await registration.json();
	process.env.VITE_SOCKET_URL = backend;
	process.env.VITE_WABI_LOCAL_MOCK = '0';
	vite = await createServer({ root, server: { host: '127.0.0.1', port: 0, open: false } });
	await vite.listen();
	const origin = `http://127.0.0.1:${vite.httpServer.address().port}`;
	browser = await chromium.launch({ headless: false, executablePath: process.env.WABI_SMOKE_CHROMIUM_PATH });
	page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
	page.setDefaultTimeout(15000); page.setDefaultNavigationTimeout(90_000);
	const errors = [];
	page.on('pageerror', error => errors.push(error.message));
	await page.addInitScript(({ backend, account }) => {
		if (sessionStorage.getItem('privacy-fixture-seeded')) return;
		sessionStorage.setItem('privacy-fixture-seeded', '1');
		const scope = encodeURIComponent(backend);
		sessionStorage.setItem(`wabi_auth_token:${scope}`, account.accessToken);
		localStorage.setItem(`wabi_username:${scope}`, account.user.username);
		localStorage.setItem(`wabi_db_user_id:${scope}`, String(account.user.id));
		localStorage.setItem('notificationsEnabled', 'false');
	}, { backend, account });
	await page.goto(origin, { waitUntil: 'networkidle' });

    await waitForAppShell(page);
    // Search, sources, history and moving a page first; then the editing journey below, on a fresh page.
    await checkWikiEvidence({ page, backend, account, scratch, origin });
    assert.deepEqual(errors, []);
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(origin, { waitUntil: 'networkidle' });
    await waitForAppShell(page);
    const created = await fetch(`${backend}/api/channels`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.accessToken}` },
        body: JSON.stringify({ name: 'wiki_journey', channel_type: 'wiki' })
    });
    assert.equal(created.status, 200);
    const channel = await created.json();
    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText('wiki_journey', { exact: true }).first().click();
    const pageTitle = wiki => wiki.getByRole('textbox', { name: 'Page title', exact: true });
    const pageText = wiki => wiki.getByRole('textbox', { name: 'Page text', exact: true });
    const textOf = async wiki => (await pageText(wiki).innerText()).trim();
    const answerDiscard = async (title, confirm) => {
        const question = page.getByRole('alertdialog', { name: title }).or(page.getByRole('dialog', { name: title }));
        await question.getByRole('button', { name: confirm, exact: true }).click();
        await question.waitFor({ state: 'hidden' });
    };
    await page.getByRole('button', { name: 'New page', exact: true }).click();
    await pageTitle(page).fill('Pilot guide');
    await pageText(page).fill('Original guide body');
    await page.screenshot({ path: `${scratch}/wiki-create-desktop.png` });
    let creates = 0;
    let releaseCreate;
    const createGate = new Promise(resolve => { releaseCreate = resolve; });
    await page.route('**/api/wiki/*/pages', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        creates += 1;
        await createGate;
        await route.continue();
    });
    await page.getByRole('button', { name: 'Create page', exact: true }).dblclick();
    await page.getByRole('button', { name: 'Creating…', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Creating…', exact: true }).isDisabled(), true);
    releaseCreate();

    await page.getByRole('button', { name: 'Edit page', exact: true }).click();
    await pageText(page).fill('Unsaved draft must survive refresh');
    // Coming back to the channel loads its pages again under the open draft.
    const reopenWiki = async () => {
        await page.getByText('general', { exact: true }).first().click();
        await pageText(page).waitFor({ state: 'hidden' });
        const loaded = page.waitForResponse(response => response.url().endsWith(`/wiki/${channel.id}/pages`));
        await page.getByText('wiki_journey', { exact: true }).first().click();
        assert.equal((await loaded).status(), 200);
    };
    await reopenWiki();
    await page.getByRole('button', { name: 'Save', exact: true }).waitFor();
    assert.equal(await textOf(page), 'Unsaved draft must survive refresh');
    await page.screenshot({ path: `${scratch}/wiki-draft-refresh.png` });
    await page.evaluate(async () => {
        const { layoutStore } = await import('/src/lib/layoutStore.ts');
        layoutStore.openRightPanel('wiki');
    });
    const panelWiki = page.locator('.right-panel-embedded .wiki-channel');
    // The narrow panel folds the page tree behind Pages; it opened on the page last read here.
    const panelTree = () => panelWiki.getByRole('button', { name: 'Pages', exact: true }).click();
    await panelWiki.locator('.wiki-article-title').filter({ hasText: 'Pilot guide' }).waitFor();
    const reloaded = page.waitForResponse(response => response.url().endsWith(`/wiki/${channel.id}/pages`));
    await panelWiki.getByRole('button', { name: 'Page actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Reload pages', exact: true }).click();
    assert.equal((await reloaded).status(), 200);
    await panelWiki.getByRole('button', { name: 'Edit page', exact: true }).click();
    await pageText(panelWiki).fill('Independent panel draft');
    const centerWiki = page.locator('.main-content .wiki-channel');
    assert.equal(await textOf(centerWiki), 'Unsaved draft must survive refresh');
    assert.equal(await textOf(panelWiki), 'Independent panel draft');
    assert.equal(await panelWiki.evaluate(node => node.scrollWidth <= node.clientWidth + 1), true, 'panel Wiki has no horizontal overflow');
    await panelTree();
    const newPage = await panelWiki.getByRole('button', { name: 'New page', exact: true }).boundingBox();
    const panelBounds = await panelWiki.boundingBox();
    assert.ok(newPage.x + newPage.width <= panelBounds.x + panelBounds.width + 1, 'New page fits inside panel');
    await panelTree();
    await page.screenshot({ path: `${scratch}/wiki-two-editors.png` });
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.closeRightPanel(); });
    await panelWiki.waitFor({ state: 'hidden' });
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.openRightPanel('wiki'); });
    await pageText(panelWiki).waitFor();
    assert.equal(await textOf(panelWiki), 'Independent panel draft', 'panel draft restores after closing');
    assert.equal(await textOf(centerWiki), 'Unsaved draft must survive refresh');
    let releasePanelSave, panelSaveStarted;
    const panelSaveGate = new Promise(resolve => { releasePanelSave = resolve; });
    const panelSaveReady = new Promise(resolve => { panelSaveStarted = resolve; });
    let panelSaveRequests = 0;
    await page.route('**/api/wiki/*/pages/*', async route => {
        if (route.request().method() !== 'PUT') return route.continue();
        panelSaveRequests += 1; panelSaveStarted(); await panelSaveGate; await route.continue();
    });
    await panelWiki.getByRole('button', { name: 'Save', exact: true }).click();
    await panelSaveReady;
    // The text waits for the save; the title can still be typed and must outlive the answer.
    assert.equal(await pageText(panelWiki).getAttribute('contenteditable'), 'false', 'the text is read-only while its save is out');
    await pageTitle(panelWiki).fill('Typing after the submitted snapshot');
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.closeRightPanel(); });
    await panelWiki.waitFor({ state: 'hidden' });
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.openRightPanel('wiki'); });
    await pageText(panelWiki).waitFor();
    assert.equal(await panelWiki.getByRole('button', { name: 'Saving…', exact: true }).isDisabled(), true);
    releasePanelSave();
    await panelWiki.getByRole('button', { name: 'Save', exact: true }).waitFor();
    assert.equal(await panelWiki.getByRole('button', { name: 'Save', exact: true }).isEnabled(), true);
    assert.equal(await pageTitle(panelWiki).inputValue(), 'Typing after the submitted snapshot', 'late acknowledgement preserves later typing');
    assert.equal(panelSaveRequests, 1);
    await page.unroute('**/api/wiki/*/pages/*');
    await panelWiki.getByRole('button', { name: 'Cancel', exact: true }).click();
    await answerDiscard('Discard your changes to this page?', 'Discard changes');
    await panelTree();
    await panelWiki.getByRole('button', { name: 'New page', exact: true }).click();
    await pageTitle(panelWiki).fill('Recovered new page');
    await pageText(panelWiki).fill('New page draft in the panel');
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.closeRightPanel(); });
    await panelWiki.waitFor({ state: 'hidden' });
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.openRightPanel('wiki'); });
    await pageText(panelWiki).waitFor();
    assert.equal(await pageTitle(panelWiki).inputValue(), 'Recovered new page');
    assert.equal(await textOf(panelWiki), 'New page draft in the panel');
    let releasePanelCreate, panelCreateStarted;
    const panelCreateGate = new Promise(resolve => { releasePanelCreate = resolve; });
    const panelCreateReady = new Promise(resolve => { panelCreateStarted = resolve; });
    let panelCreates = 0;
    await page.route('**/api/wiki/*/pages', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        panelCreates += 1; panelCreateStarted(); await panelCreateGate; await route.continue();
    });
    await panelWiki.getByRole('button', { name: 'Create page', exact: true }).click();
    await panelCreateReady;
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.closeRightPanel(); });
    await panelWiki.waitFor({ state: 'hidden' });
    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.openRightPanel('wiki'); });
    await panelWiki.getByRole('button', { name: 'Creating…', exact: true }).waitFor();
    assert.equal(await panelWiki.getByRole('button', { name: 'Creating…', exact: true }).isDisabled(), true);
    releasePanelCreate();
    await panelWiki.locator('.wiki-article-title').filter({ hasText: 'Recovered new page' }).waitFor();
    await panelWiki.locator('.wiki-prose').filter({ hasText: 'New page draft in the panel' }).waitFor();
    assert.equal(panelCreates, 1);
    await page.unroute('**/api/wiki/*/pages');

    await page.evaluate(async () => { const { layoutStore } = await import('/src/lib/layoutStore.ts'); layoutStore.closeRightPanel(); });
    await panelWiki.waitFor({ state: 'hidden' });
    assert.equal(await textOf(page), 'Unsaved draft must survive refresh');

    await page.route('**/api/wiki/*/pages/*', async route => {
        if (route.request().method() === 'PUT') return route.fulfill({ status: 503, body: 'fixture failure' });
        await route.continue();
    });
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.getByText('Save failed. Your draft is still here.', { exact: true }).waitFor();
    assert.equal(await textOf(page), 'Unsaved draft must survive refresh');
    await page.unroute('**/api/wiki/*/pages/*');
    // The panel saved this page in the meantime: the server refuses to overwrite it, and the draft stays.
    const refused = page.waitForResponse(response => response.request().method() === 'PUT');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    assert.equal((await refused).status(), 409);
    await page.getByText(/^Somebody changed this page while you were writing/).first().waitFor();
    assert.equal(await textOf(page), 'Unsaved draft must survive refresh');
    // Read against the current pages, the same draft can be saved.
    await reopenWiki();
    assert.equal(await textOf(page), 'Unsaved draft must survive refresh');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await page.locator('.wiki-prose').filter({ hasText: 'Unsaved draft must survive refresh' }).waitFor();
    assert.equal(creates, 1, 'one create request despite double click');
    const revisionResponse = page.waitForResponse(response => response.url().endsWith('/revisions') && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Page actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'History', exact: true }).click();
    const revisions = await (await revisionResponse).json();
    assert.ok(revisions.revisions.length > 0, 'saved page has revisions');
    await page.locator('.wiki-drawer-item').first().waitFor();
    assert.equal(await page.locator('.wiki-drawer-item').count(), revisions.revisions.length);
    await page.getByRole('button', { name: 'Close history', exact: true }).click();

    await page.reload({ waitUntil: 'networkidle' });
    await page.getByText('wiki_journey', { exact: true }).first().click();
    await page.getByText('Pilot guide', { exact: true }).first().click();
    await page.locator('.wiki-prose').filter({ hasText: 'Unsaved draft must survive refresh' }).waitFor();

    const secondResponse = await fetch(`${backend}/api/channels`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${account.accessToken}` },
        body: JSON.stringify({ name: 'wiki_isolated', channel_type: 'wiki' })
    });
    assert.equal(secondResponse.status, 200);
    const second = await secondResponse.json();
    await page.evaluate(async ({ first, second }) => {
        const { createWikiWorkspace } = await import('/src/lib/wikiStore.ts');
        const read = store => { let value; const stop = store.subscribe(v => { value = v; }); stop(); return value; };
        const a = createWikiWorkspace(), b = createWikiWorkspace();
        const original = window.fetch;
        let release, started;
        const gate = new Promise(resolve => { release = resolve; });
        const ready = new Promise(resolve => { started = resolve; });
        let delay = true;
        window.fetch = async (...args) => {
            const response = await original(...args);
            if (delay && String(args[0]).endsWith(`/wiki/${first}/pages`)) {
                delay = false; started(); await gate;
            }
            return response;
        };
        try {
            const stale = a.loadWiki(first);
            await ready;
            await a.loadWiki(second);
            await b.loadWiki(first);
            release(); await stale;
            if (read(a.wikiPagesStore).length !== 0) throw new Error('old channel overwrote current list');
            if (read(b.wikiPagesStore).length !== 2) throw new Error('independent view lost its list');
            await b.loadRevisions(first, read(b.wikiPagesStore)[0].pageId);
            if (read(b.wikiRevisionsStore).length < 1 || read(a.wikiRevisionsStore).length) throw new Error('revision ownership failed');
            a.dispose();
            if (read(b.wikiPagesStore).length !== 2) throw new Error('disposing one view cleared another');
            b.dispose();
            if (read(b.wikiPagesStore).length !== 0) throw new Error('disposed view retained content');
        } finally { release(); window.fetch = original; a.dispose(); b.dispose(); }
    }, { first: channel.id, second: second.id });
    await page.evaluate(async id => {
        const { createWikiWorkspace } = await import('/src/lib/wikiStore.ts');
        const { clearAuthSession } = await import('/src/lib/authSession.ts');
        const read = store => { let value; const stop = store.subscribe(v => { value = v; }); stop(); return value; };
        const view = createWikiWorkspace();
        await view.loadWiki(id);
        if (read(view.wikiPagesStore).length !== 2) throw new Error('logout fixture not loaded');
        const original = window.fetch;
        let release, started;
        const gate = new Promise(resolve => { release = resolve; });
        const ready = new Promise(resolve => { started = resolve; });
        window.fetch = async (...args) => {
            const response = await original(...args);
            if (String(args[0]).endsWith(`/wiki/${id}/pages`)) { started(); await gate; }
            return response;
        };
        try {
            const pending = view.loadWiki(id);
            await ready;
            clearAuthSession();
            if (read(view.wikiPagesStore).length) throw new Error('logout retained visible content');
            release(); await pending;
            if (read(view.wikiPagesStore).length || read(view.wikiErrorStore)) throw new Error('late result resurrected logged-out state');
        } finally { release(); window.fetch = original; view.dispose(); }
    }, channel.id);
    assert.deepEqual(errors, []);
    console.log(`PASS Wiki search, sources, history, editing, independent stores/revisions, delayed responses and logout; evidence ${scratch}`);
} catch (error) {
    console.error('Browser fixture', scratch);
    await page?.screenshot({path: scratch + '/failed.png'}).catch(() => {});
    throw error;
} finally {
    await browser?.close(); await vite?.close(); server.kill('SIGTERM');
    await new Promise(resolve => { if (server.exitCode !== null) resolve(); else { server.once('exit', resolve); setTimeout(resolve, 5000); } });
    log.end();
}
