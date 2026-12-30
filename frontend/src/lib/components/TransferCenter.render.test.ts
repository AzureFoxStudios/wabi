/** The Transfers panel and its rows, server-rendered from the lists themselves. */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';
import type { FileTransfer } from '$lib/fileTransfers';

registerSvelteServerPlugin();
mock.module('$lib/socket', () => ({ getSocket: () => null }));

(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { activeTransfers } = await import('$lib/fileTransfers');
const { default: TransferCenter } = await import('./TransferCenter.svelte');
const { default: TransferCard } = await import('./TransferCard.svelte');

let number = 0;
const transfer = (change: Partial<FileTransfer>): FileTransfer => ({
	id: `t-${(number += 1)}`,
	fileName: 'plan.txt',
	fileSize: 100,
	transferredBytes: 50,
	senderId: 'user-2',
	receiverId: 'user-1',
	direction: 'receive',
	progress: 0.5,
	status: 'transferring',
	chunkSize: 10,
	totalChunks: 10,
	completedChunks: 5,
	...change
});
const html = (component: unknown, props: object = {}) => render(component as any, { props } as any).body.replace(/<!--.*?-->/g, '');
/** What stands on each tab: its word, and its number when it has one. */
const tabs = () => [...html(TransferCenter).matchAll(/<button type="button" aria-pressed="[^"]*"[^>]*>([^<]+)(?:<span[^>]*>(\d+)<\/span>)?<\/button>/g)].map((match) => [match[1], match[2]].filter(Boolean).join(' '));
const buttons = (change: Partial<FileTransfer>) => [...html(TransferCard, { transfer: transfer(change) }).matchAll(/aria-label="([^"]*)"><svg/g)].map((match) => match[1]);

beforeEach(() => activeTransfers.set([]));

describe('Transfers', () => {
	test('every tab counts what is in its own list', () => {
		activeTransfers.set([transfer({ direction: 'send' })]);
		expect(tabs()).toEqual(['Incoming', 'Active', 'Outgoing 1', 'History']);
		activeTransfers.set([transfer({}), transfer({ status: 'complete' }), transfer({ direction: 'send', status: 'failed' })]);
		expect(tabs()).toEqual(['Incoming', 'Active 1', 'Outgoing', 'History']);
	});

	test('a row offers only what still does something', () => {
		expect(buttons({ status: 'transferring' })).toEqual(['Pause transfer', 'Cancel transfer']);
		expect(buttons({ status: 'paused' })).toEqual(['Resume transfer', 'Cancel transfer']);
		expect(buttons({ status: 'connecting' })).toEqual(['Cancel transfer']);
		expect(buttons({ status: 'failed', direction: 'send' })).toEqual(['Retry transfer']);
		expect(buttons({ status: 'failed' })).toEqual([]);
		expect(buttons({ status: 'complete' })).toEqual([]);
	});
});
