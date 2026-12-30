// Shared helpers for headful smokes that drive the signed-in application shell.
//
// The shell used to render a single `.workspace-trigger` button ("Workspace ▾") that
// opened a "Choose workspace" dialog. 86a7cffc hid that button at >= 900 px (the
// view tabs moved into the channel header) and ee9f7c34 ("wave 1a") removed it,
// replacing it with the StageBar masthead:
//   - desktop: a `nav.w-folio` tablist of `[role=tab][data-view=…]` buttons, with
//     the overflow in a "More" menu of `menuitemradio` rows;
//   - phone: a `.w-folio-trigger` button ("Chat ▾") that opens a "Workspaces" sheet.
// These helpers drive whichever form the current viewport shows, so smokes keep
// asserting the same things they asserted before without depending on one layout.

/**
 * Wait until the signed-in shell (MainLayout) has mounted. `.main-content` only exists once
 * `+page.svelte` has a signed-in session and has finished its initial load, which is what the
 * old `.workspace-trigger` wait proved. The StageBar is not used here: a fresh owner lands on
 * the server Welcome hub, which has its own header and no StageBar.
 */
export async function waitForAppShell(page, { timeout = 60000 } = {}) {
	await page.locator('.main-content .chat-surface, .owner-setup').first().waitFor({ state: 'visible', timeout });
	await skipOwnerSetup(page);
	// On a busy machine the set-up can come later still: whichever is there, then on.
	await page.locator('.main-content .chat-surface, .owner-setup').first().waitFor({ state: 'visible', timeout });
	if (await page.locator('.owner-setup').isVisible()) await skipOwnerSetup(page);
	await page.locator('.main-content .chat-surface').waitFor({ state: 'visible', timeout });
}

/**
 * Runs `step` in the page and waits for its end by asking the page how it stands. `page.evaluate` waits
 * for a promise over the debugging link instead, and on GitHub that link twice lost one that the page
 * still held ("Resulting promise was garbage collected"). It also says so when the page was loaded again.
 */
export async function runInPage(page, step, argument, { timeout = 15_000 } = {}) {
	await page.evaluate(({ source, argument }) => {
		const run = (window.__step = { state: 'running' });
		const failed = (error) => { run.state = `failed: ${error?.stack ?? error}`; };
		try { Promise.resolve((0, eval)(`(${source})`)(argument)).then(() => { run.state = 'done'; }, failed); } catch (error) { failed(error); }
	}, { source: String(step), argument });
	for (const end = Date.now() + timeout; ; await new Promise((resolve) => setTimeout(resolve, 25))) {
		const state = await page.evaluate(() => window.__step?.state ?? 'lost, because the page was loaded again');
		if (state === 'done') return;
		if (state !== 'running') throw new Error(`A step in the page ${state}`);
		if (Date.now() > end) throw new Error(`A step in the page did not end within ${timeout} ms`);
	}
}

/** Pages where the set-up was waited for once. It opens at most once by itself, soon after loading. */
const waitedForSetup = new WeakMap();

/**
 * The owner of a new server is taken to the first-time set-up. A check that is about something else
 * skips it with its button, as a person would. For everybody else this does nothing. A person who
 * already did something is not taken there, so waiting for it ends after a while.
 * A check may hold this answer back on purpose; then nobody is taken there yet, and it goes on.
 */
export async function skipOwnerSetup(page) {
	const pending = await page.evaluate(async () => {
		for (const store of [sessionStorage, localStorage]) for (const key of Object.keys(store)) {
			if (!key.startsWith('wabi_auth_token:')) continue;
			const server = decodeURIComponent(key.slice('wabi_auth_token:'.length));
			const answer = await fetch(`${server}/api/server-center/reception`, { headers: { Authorization: `Bearer ${store.getItem(key)}` }, signal: AbortSignal.timeout(5000) }).then((response) => response.json(), () => null).catch(() => null);
			if (answer?.ownerSetupPending === true) return true;
		}
		return false;
	}).catch(() => false);
	const setup = page.locator('.owner-setup');
	if (!pending) return;
	// The owner's rank arrives with the live connection, which can take long next to other checks.
	const loaded = await page.evaluate(() => performance.timeOrigin);
	const patience = waitedForSetup.get(page) === loaded ? 1 : 20_000;
	waitedForSetup.set(page, loaded);
	if (!(await setup.waitFor({ timeout: patience }).then(() => true, () => false))) return;
	const noted = page.waitForResponse((response) => response.url().endsWith('/owner-setup/done'), { timeout: 10000 });
	await setup.locator('.leave button').last().click();
	await noted;
	await setup.waitFor({ state: 'detached' });
}

/**
 * Open Settings, and the tab with this name. Under Vite the first opening compiles the whole
 * page, which takes long on a busy machine: only that wait is generous, not the page's default.
 * `part` is a tab inside a long page, by its name ("This device" under Privacy & security).
 */
export async function openSettings(page, tab, { timeout = 60000, part } = {}) {
	await page.getByRole('button', { name: 'Settings', exact: true }).click();
	const settings = page.getByRole('dialog', { name: 'Settings', exact: true });
	const wanted = settings.getByRole('tab', { name: tab, exact: true });
	await wanted.waitFor({ timeout });
	await wanted.click();
	if (part) await settings.getByRole('tab', { name: part, exact: true }).click();
	return settings;
}

/** Open Admin the way staff do. Returns the buttons of its pages. */
export async function openAdmin(page, { timeout = 60000 } = {}) {
	const settings = await openSettings(page, 'Admin', { timeout });
	await settings.locator('.admin-launcher .admin-destination').first().click();
	const pages = page.locator('.admin-center-stage nav button');
	await pages.first().waitFor({ timeout });
	return pages;
}

/** The workspaces by the names the checks use: view id and the label people see. */
export const WORKSPACES = {
	chat: { view: 'messages', label: 'Chat' },
	files: { view: 'files', label: 'Files' },
	whiteboard: { view: 'whiteboard', label: 'Whiteboard' },
	media: { view: 'media', label: 'Media' },
	calls: { view: 'voice', label: 'Calls' },
	project: { view: 'lore', label: 'Project' },
	map: { view: 'map', label: 'Map' },
	planner: { view: 'planner', label: 'My Planner' },
	notes: { view: 'notes', label: 'Notes' },
	reader: { view: 'reader', label: 'Reader' },
	model: { view: 'model', label: '3D viewer' }
};

/** The control that opens workspace navigation in the current viewport. */
export function workspaceNavigation(page) {
	return page.locator('.stage-bar .w-folio-trigger:visible, .stage-bar .w-folio:visible').first();
}

/**
 * Open a center-stage workspace the way a person would.
 * @param {import('playwright').Page} page
 * @param {{ view: string, label: string, channel?: string, patience?: number }} target  view id (data-view) and its
 *   visible label; `patience` in ms for a page that is busy with something large
 */
export async function openWorkspace(page, { view, label, channel = 'general', patience = 5000 }) {
	await waitForAppShell(page);
	// Just after a sign-in the masthead shows for a moment and then gives way to the server
	// Welcome hub. A try that loses it that way starts over; any other failure is final.
	for (let tries = 1; ; tries++) {
		try {
			return await switchWorkspace(page, view, label, channel, tries < 3 ? patience : Math.max(patience, 15000));
		} catch (error) {
			if (tries === 3 || await page.locator('.stage-bar').isVisible()) throw error;
		}
	}
}

async function switchWorkspace(page, view, label, channel, timeout) {
	// A fresh owner lands on the server Welcome hub, which has no StageBar; open a text channel
	// first, as a person would, so the workspace masthead is there to navigate from.
	if (!(await page.locator('.stage-bar').isVisible())) {
		const channels = page.locator('.mobile-bottom-nav .mnav-tab[data-nav="channels"]');
		if (await channels.isVisible()) await channels.click();
		await page.getByRole('button', { name: new RegExp(escape(channel)) }).first().click();
		await page.locator('.stage-bar').waitFor({ state: 'visible' });
	}
	const phoneTrigger = page.locator('.stage-bar .w-folio-trigger');
	if (await phoneTrigger.isVisible()) {
		await phoneTrigger.click({ timeout });
		const sheet = page.getByRole('dialog', { name: 'Workspaces' });
		await sheet.locator('.w-folio-sheet__row').filter({ has: page.locator('.w-folio-sheet__label', { hasText: new RegExp(`^${escape(label)}`) }) }).first().click({ timeout });
		await sheet.waitFor({ state: 'hidden' });
	} else {
		const tab = page.locator(`.stage-bar .w-folio [role="tab"][data-view="${view}"]`);
		if (await tab.isVisible()) {
			await tab.click({ timeout });
		} else {
			await page.locator('.stage-bar .w-folio__more-wrap button').first().click({ timeout });
			await page.getByRole('menuitemradio', { name: new RegExp(`^${escape(label)}`) }).click({ timeout });
		}
	}
	await page.waitForFunction(
		(id) => document.querySelector('.stage-bar')?.getAttribute('data-view') === id,
		view,
		{ timeout }
	);
}

function escape(text) {
	return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Open a DM or group conversation in center stage through the UI: the sidebar "DMs" row, then
 * the conversation's row in the DM hub. Smokes used to call `layoutStore.openCenterDm` directly;
 * since the server Welcome hub became the landing view (activeView 'server'), that store call
 * no longer changes what center stage shows, which is correct: only navigation does.
 */
export async function openDmConversation(page, channelId) {
	await waitForAppShell(page);
	await openDmHub(page);
	await page.locator(`.dm-hub-conversation[data-dm-channel-id="${channelId}"]`).click();
	await page.locator(`.dm-conversation`).waitFor({ state: 'visible' });
	await page.locator(`.dm-hub-conversation[data-dm-channel-id="${channelId}"][aria-current="page"]`).waitFor({ state: "attached" }); // the phone hides the list once a thread is open
}

/** Open the DM hub: the sidebar "DMs" row on desktop, the bottom-nav "DMs" tab on phones. */
export async function openDmHub(page) {
	await waitForAppShell(page);
	const sidebar = page.locator('.messages-hub-btn:visible').first();
	if (await sidebar.count()) await sidebar.click();
	else await page.locator('.mobile-bottom-nav .mnav-tab[data-nav="dms"]').click();
	await page.locator('.center-dm-layout').waitFor({ state: 'visible' });
}

/**
 * Run `check` with the page's pointer coarse, as on a phone or tablet: the kit's controls are 32–38px
 * for a mouse and 44px for a finger, and only the pointer type tells them apart.
 */
export async function withTouchPointer(page, check) {
	const session = await page.context().newCDPSession(page);
	const touch = async enabled => {
		await session.send('Emulation.setTouchEmulationEnabled', { enabled });
		await page.waitForFunction(enabled => matchMedia('(pointer: coarse)').matches === enabled, enabled);
	};
	await touch(true);
	try { return await check(); } finally { await touch(false); await session.detach(); }
}

/**
 * Resize the window and wait until the page has drawn itself at the new size. Right after
 * `setViewportSize` the window is narrow and the page has not heard of it yet: for a moment that
 * nobody sees, the wide layout is squeezed into it, and what is measured then is too wide.
 */
export async function resizeWindow(page, size) {
	await page.setViewportSize(size);
	await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}
