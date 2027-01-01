import assert from 'node:assert/strict';
import { openWorkspace, WORKSPACES } from './smoke-shell.mjs';
import { waitForState } from './office-state-wait.mjs';

async function readPanelPersistenceState(page) {
	return page.evaluate(async () => {
		const state = await import('/src/lib/layoutStoreStates.ts');
		const { getWorkspace, getAuxTabset } = await import('/src/lib/docking/layoutSchema.ts');
		const { getDockActivePanelId } = await import('/src/lib/layoutStoreUtils.ts');
		const { getApiBase } = await import('/src/lib/api.ts');
		const { getAuthToken } = await import('/src/lib/authSession.ts');
		const get = store => { let value; store.subscribe(next => value = next)(); return value; };
		const describe = layout => {
			if (!layout) return null;
			const workspace = getWorkspace(layout);
			return { workspace: layout.activeWorkspace, panel: getDockActivePanelId(workspace.panelDock), collapsed: getAuxTabset(workspace).collapsed };
		};
		const remote = await fetch(`${getApiBase()}/api/user/layout`, { headers: { Authorization: `Bearer ${getAuthToken()}` } });
		const body = await remote.json();
		const container = body.layoutJson ? JSON.parse(body.layoutJson) : null;
		return {
			loaded: state.layoutLoaded,
			pin: get(state.pinnedPanelId),
			mode: get(state.rightPanelMode),
			mobile: get(state.isMobile),
			runtime: describe(get(state.layoutState)),
			local: describe(JSON.parse(localStorage.getItem(Object.keys(localStorage).find((key) => key.startsWith('wabi:dock-layout:remote:v1:')) ?? '') || 'null')?.state),
			serverStatus: remote.status,
			server: describe(container?.layout ?? container)
		};
	});
}

/** Call in the full-app isolated browser fixture, never against a live account. */
export async function probePanelPersistence(page) {
	await waitForState(page, async () => (await import('/src/lib/layoutStoreStates.ts')).layoutLoaded);
	return page.evaluate(async () => {
		const { layoutStore } = await import('/src/lib/layoutStore.ts');
		const state = await import('/src/lib/layoutStoreStates.ts');
		const get = store => { let value; store.subscribe(next => value = next)(); return value; };
		const { getWorkspace, getAuxTabset } = await import('/src/lib/docking/layoutSchema.ts');
		const { getDockActivePanelId } = await import('/src/lib/layoutStoreUtils.ts');
		layoutStore.closeRightPanel();
		layoutStore.pinPanel('notes');
		await Promise.resolve();
		const workspace = getWorkspace(get(state.layoutState));
		return { pin: get(state.pinnedPanelId), savedPanel: getDockActivePanelId(workspace.panelDock), collapsed: getAuxTabset(workspace).collapsed };
	});
}

export async function runPanelPolishChecks(page, scratch) {
	const choose = name => openWorkspace(page, WORKSPACES[name]);
	await page.setViewportSize({ width: 1440, height: 900 });
	await choose('chat');
	await page.mouse.move(300, 600);
	await page.evaluate(async () => (await import('/src/lib/layoutStore.ts')).layoutStore.closeRightPanel());
	const add = page.getByRole('button', { name: 'Add panels', exact: true });
	await add.focus();
	await page.keyboard.press('Enter');
	const drawer = page.getByRole('dialog', { name: 'Add panels' });
	await drawer.waitFor();
	assert.ok(await drawer.evaluate(node => node.contains(document.activeElement)), 'panel drawer takes focus');
	const actions = drawer.getByRole('button');
	assert.ok(await actions.first().evaluate(node => node === document.activeElement));
	await page.keyboard.press('ArrowDown');
	assert.ok(await actions.nth(1).evaluate(node => node === document.activeElement), 'ArrowDown moves between actions');
	await page.keyboard.press('End');
	assert.ok(await actions.last().evaluate(node => node === document.activeElement), 'End reaches strip settings');
	await page.keyboard.press('ArrowDown');
	assert.ok(await actions.first().evaluate(node => node === document.activeElement), 'ArrowDown wraps');
	await page.keyboard.press('Escape');
	await drawer.waitFor({ state: 'hidden' });
	assert.ok(await add.evaluate(node => node === document.activeElement), 'Escape returns to Add panels');
	await page.setViewportSize({ width: 1000, height: 360 });
	await add.focus();
	await page.keyboard.press('ArrowDown');
	await drawer.waitFor();
	// Portal mounting and ResizeObserver placement settle after initial visibility.
	// Assert the resulting geometry, not the pre-placement frame.
	await page.waitForFunction(() => {
		const box = document.querySelector('.panel-drawer[role="dialog"]')?.getBoundingClientRect();
		return box && box.y >= 7.5 && box.bottom <= window.innerHeight - 7.5;
	});
	let bounds = await drawer.boundingBox();
	assert.ok(bounds.y >= 7.5 && bounds.y + bounds.height <= 352.5, `drawer fits short window: ${JSON.stringify(bounds)}`);
	await page.keyboard.press('End');
	assert.ok(await actions.last().evaluate(node => { const r = node.getBoundingClientRect(); return node.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)); }), 'footer remains hit-testable');
	if (scratch) await page.screenshot({ path: `${scratch}/panel-drawer-short.png` });
	await page.keyboard.press('Escape');
	await page.setViewportSize({ width: 1440, height: 900 });
	await choose('notes');
	const workspace = page.locator('.chat-surface .notes-workspace');
	assert.equal(await page.locator('.stage-bar').getByRole('heading', { name: 'Notes', exact: true }).count(), 1);
	await workspace.getByText('No notes yet', { exact: true }).waitFor(); // exactly one: waitFor refuses two
	await page.locator('.stage-bar').getByRole('button', { name: 'New note', exact: true }).click();
	const text = 'Polish fixture note — narrow panels keep this editable.';
	const editor = page.locator('.chat-surface').getByRole('textbox', { name: 'Note text', exact: true });
	await page.waitForFunction(() => document.activeElement?.closest('.chat-surface .note-editor'), null, { timeout: 5000 }); // creation enters the editable note
	await editor.fill(text);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.locator('.chat-surface .notes-workspace.narrow').waitFor();
	assert.equal(await editor.innerText(), text);
	assert.ok(await workspace.evaluate(node => node.scrollWidth <= node.clientWidth), 'narrow Notes has no horizontal overflow');
	await workspace.getByRole('button', { name: 'All notes', exact: true }).click();
	await workspace.locator('.note-row').filter({ hasText: 'Polish fixture note' }).click();
	assert.equal(await editor.innerText(), text);
	if (scratch) await page.screenshot({ path: `${scratch}/notes-editor-mobile.png` });
	await page.setViewportSize({ width: 1000, height: 800 });
	const people = page.getByRole('group', { name: 'Panel rail' }).getByRole('button', { name: 'People', exact: true });
	if (await people.getAttribute('aria-pressed') !== 'true') await people.click();
	await page.locator('.right-panel.is-pinned').waitFor();
	await page.locator('.chat-surface .notes-workspace.narrow').waitFor();
	assert.ok(await workspace.evaluate(node => node.scrollWidth <= node.clientWidth), 'available pane width, not viewport, chooses the narrow Notes');
	await choose('chat');
	await page.mouse.move(300, 600);
	const savedPin = page.waitForResponse(response => {
		if (!response.url().includes('/api/user/layout') || response.request().method() !== 'PUT' || !response.ok()) return false;
		try {
			const container = JSON.parse(response.request().postDataJSON().layoutJson);
			const layout = container.layout;
			return layout.workspaces[layout.activeWorkspace].panelDock.stacks.some(stack => stack.activePanelId === 'notes');
		} catch { return false; }
	});
	const persisted = await probePanelPersistence(page);
	assert.deepEqual(persisted, { pin: 'notes', savedPanel: 'notes', collapsed: false }, 'pin updates the actual persistence snapshot');
	await savedPin;
	const beforeReload = await readPanelPersistenceState(page);
	console.log('PIN RESTORE BEFORE', JSON.stringify(beforeReload));
	assert.equal(beforeReload.serverStatus, 200, 'acknowledged layout can be read from the server');
	assert.equal(beforeReload.server?.panel, 'notes', 'server returns the acknowledged Notes pin');
	assert.equal(beforeReload.server?.collapsed, false, 'acknowledged server panel remains expanded');
	await page.reload({ waitUntil: 'networkidle' });
	await waitForState(page, async () => (await import('/src/lib/layoutStoreStates.ts')).layoutLoaded);
	const afterReload = await readPanelPersistenceState(page);
	console.log('PIN RESTORE AFTER', JSON.stringify(afterReload));
	assert.equal(afterReload.pin, 'notes', 'committed pin restores into the runtime after server acknowledgment');
	assert.equal(afterReload.mode, 'pinned', 'restored panel is pinned, not a transient peek');
	await page.getByRole('group', { name: 'Panel rail' }).getByRole('button', { name: 'Notes', exact: true }).and(page.locator('[aria-pressed="true"]')).waitFor();
	const savedClosed = page.waitForResponse(response => {
		if (!response.url().includes('/api/user/layout') || response.request().method() !== 'PUT' || !response.ok()) return false;
		try {
			const { layout } = JSON.parse(response.request().postDataJSON().layoutJson);
			const findAux = node => node.id === 'tabset-aux' ? node : (node.children ?? []).map(findAux).find(Boolean);
			return findAux(layout.workspaces[layout.activeWorkspace].root)?.collapsed === true;
		} catch { return false; }
	});
	await page.evaluate(async () => (await import('/src/lib/layoutStore.ts')).layoutStore.closeRightPanel());
	await savedClosed;
	assert.equal((await readPanelPersistenceState(page)).server?.collapsed, true, 'closed panel is acknowledged too');
	await page.reload({ waitUntil: 'networkidle' });
	await waitForState(page, async () => (await import('/src/lib/layoutStoreStates.ts')).layoutLoaded);
	const restoredClosed = await readPanelPersistenceState(page);
	console.log('PIN RESTORE CLOSED', JSON.stringify(restoredClosed));
	assert.equal(restoredClosed.pin, null, 'startup home preference does not re-pin an explicitly closed dock');
	assert.equal(restoredClosed.mode, 'none');
	await page.locator('.right-panel.is-pinned').waitFor({ state: 'hidden' });
	console.log('PASS: panel keyboard/viewport, Notes empty/editor/responsive, acknowledged pin and closed-dock restoration');
}
