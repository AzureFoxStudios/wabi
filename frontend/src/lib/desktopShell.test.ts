import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const calls: [string, Record<string, unknown> | undefined][] = [];
let answers: Record<string, (args?: Record<string, unknown>) => unknown> = {};
mock.module('@tauri-apps/api/core', () => ({
	invoke: async (command: string, args?: Record<string, unknown>) => {
		calls.push([command, args]);
		return answers[command]?.(args);
	}
}));
mock.module('@tauri-apps/api/app', () => ({ getVersion: async () => '1.2.3' }));
const shell = await import('./desktopShell');

/** Just enough of Node for contains(). */
class FakeNode {
	children: FakeNode[] = [];
	constructor(...children: FakeNode[]) { this.children = children; }
	contains(other: FakeNode): boolean { return other === this || this.children.some((child) => child.contains(other)); }
}
const asNode = (node: FakeNode) => node as unknown as Node;

describe('focus leaving the Wabi menu', () => {
	const row = new FakeNode();
	const menu = new FakeNode(row);
	const label = new FakeNode();
	const trigger = new FakeNode(label);
	const elsewhere = new FakeNode();

	test('focus going nowhere (a pointer press in progress) never closes it', () => {
		expect(shell.focusLeftMenu(null, asNode(menu), asNode(trigger))).toBe(false);
	});
	test('moving within the menu or to its button keeps it; anything else closes it', () => {
		expect(shell.focusLeftMenu(asNode(row), asNode(menu), asNode(trigger))).toBe(false);
		expect(shell.focusLeftMenu(asNode(label), asNode(menu), asNode(trigger))).toBe(false);
		expect(shell.focusLeftMenu(asNode(elsewhere), asNode(menu), asNode(trigger))).toBe(true);
	});
});

describe('shared desktop state', () => {
	beforeEach(() => {
		calls.length = 0;
		answers = { desktop_action: () => 1.1, desktop_close_behavior: (args) => args?.quitOnClose ?? true, desktop_update: () => false };
	});

	test('loads what the native side already holds, and survives a build with no updater', async () => {
		answers.desktop_update = () => { throw new Error('no updater'); };
		await shell.loadDesktopShell();
		expect(get(shell.desktopShell)).toMatchObject({ ready: true, version: '1.2.3', zoom: 1.1, quitOnClose: true, devBuilds: false });
	});

	test('a failed install keeps the version so it can be tried again', async () => {
		answers.desktop_update = (args) => { if (args?.action === 'check') return { version: '9.0.0' }; throw new Error('disk full'); };
		await shell.checkForUpdate();
		expect(get(shell.desktopShell).update).toEqual({ kind: 'available', version: '9.0.0' });
		await shell.installUpdate();
		expect(get(shell.desktopShell).update).toEqual({ kind: 'failed', reason: 'Error: disk full', version: '9.0.0' });
		await shell.installUpdate();
		expect(calls.filter(([, args]) => args?.action === 'install')).toHaveLength(2);
	});

	test('changing the channel forgets what was found on the other one', async () => {
		answers.desktop_update = (args) => args?.action === 'channel-dev';
		await shell.setDevBuilds(true);
		expect(get(shell.desktopShell)).toMatchObject({ devBuilds: true, update: { kind: 'idle' } });
	});

	test('a refused action is reported and leaves the setting as it was', async () => {
		await shell.setQuitOnClose(false);
		answers.desktop_close_behavior = () => { throw new Error('read-only folder'); };
		await shell.setQuitOnClose(true);
		expect(get(shell.desktopShell)).toMatchObject({ quitOnClose: false, error: 'Error: read-only folder' });
	});
});
