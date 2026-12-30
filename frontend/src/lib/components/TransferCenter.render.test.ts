/** The Transfers panel and its rows, server-rendered from the lists themselves. */
import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../test/svelteServerPlugin';
import type { FileTransfer } from '$lib/fileTransfers';

registerSvelteServerPlugin();
mock.module('$app/environment', () => ({ browser: false, dev: false, building: false }));

(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { activeTransfers, incomingFileOffers, transfersTab } = await import('$lib/fileTransfers');
const { serverMembers } = await import('$lib/presenceIdentity');
const { alwaysAcceptFrom, changeTransferSettings } = await import('$lib/transferSettings');
const { default: TransferCenter } = await import('./TransferCenter.svelte');
const { default: TransferCard } = await import('./TransferCard.svelte');

let number = 0;
const transfer = (change: Partial<FileTransfer>): FileTransfer => ({
	id: `t-${(number += 1)}`,
	fileName: 'plan.txt',
	fileSize: 100,
	transferredBytes: 50,
	person: { id: 'user-2', name: 'kai' },
	direction: 'receive',
	progress: 0.5,
	status: 'transferring',
	totalChunks: 10,
	completedChunks: 5,
	...change
});
const html = (component: unknown, props: object = {}) => render(component as any, { props } as any).body.replace(/<!--.*?-->/g, '');
/** What stands on each tab: its word, and its number when it has one. */
const tabs = () => [...html(TransferCenter).matchAll(/<button type="button" aria-pressed="[^"]*"[^>]*>([^<]+)(?:<span[^>]*>(\d+)<\/span>)?<\/button>/g)].map((match) => [match[1], match[2]].filter(Boolean).join(' '));
const buttons = (change: Partial<FileTransfer>) => [...html(TransferCard, { transfer: transfer(change) }).matchAll(/aria-label="([^"]*)"><svg/g)].map((match) => match[1]);
/** What a row or the panel says, without the marks around it. */
const text = (markup: string) => markup.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
const said = (change: Partial<FileTransfer>) => text(html(TransferCard, { transfer: transfer(change) }));
const source = { file: new File(['x'], 'plan.txt'), nameless: false, scope: '' };

beforeEach(() => {
	activeTransfers.set([]);
	incomingFileOffers.set([]);
	transfersTab.set('incoming');
});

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
		expect(buttons({ status: 'failed', direction: 'send', source })).toEqual(['Retry transfer']);
		// On another server, or signed in as somebody else, the same number is another person.
		expect(buttons({ status: 'failed', direction: 'send', source: { ...source, scope: 'elsewhere' } })).toEqual([]);
		expect(buttons({ status: 'failed' })).toEqual([]);
		expect(buttons({ status: 'complete' })).toEqual([]);
	});

	test('a row says who, how far it is, and how it ended', () => {
		expect(said({ direction: 'send', speedBytesPerSec: 2048 })).toBe('plan.txt 50 B / 100 B to kai · 2.0 KB/s 50%');
		expect(said({ direction: 'send', status: 'requesting', transferredBytes: 0, progress: 0, note: { key: 'transfer.waiting_for', values: { name: 'kai' } } })).toBe('plan.txt 0 B / 100 B to kai Waiting Waiting for kai to accept.');
		expect(said({ status: 'failed', fileName: '', note: { key: 'transfer.why_lost', values: { name: 'kai' } } })).toBe('File 50 B / 100 B from kai Failed The connection to kai was lost. Ask kai to send it again.');
	});

	test('an offer says who and how much, and what accepting shows the other one', () => {
		incomingFileOffers.set([{ id: 'one', person: { id: 'user-2', name: 'kai' }, fileName: '', fileSize: 2048, offer: { type: 'offer' }, late: [], scope: '' }]);
		expect(text(html(TransferCenter))).toContain("Connecting directly shows each of you the other's IP address. File 2.0 KB from kai Reject Download Always accept from kai");
	});

	test('the settings say who comes without a question, and what that shows them', () => {
		transfersTab.set('settings');
		serverMembers.set([{ id: 'member-2', dbUserId: 2, username: 'kai' } as never]);
		alwaysAcceptFrom('user-2');
		const switches = () => [...html(TransferCenter).matchAll(/role="switch"[^>]*aria-checked="(\w+)"[^>]*/g)].map((match) => [match[1], / disabled/.test(match[0])]);
		expect(text(html(TransferCenter))).toContain('Trusted people (accepted without asking) kai');
		expect(text(html(TransferCenter))).toContain("the other's IP address.");
		expect(html(TransferCenter)).toContain('aria-label="Remove kai"');
		expect(switches()).toEqual([['true', false], ['true', false]]);
		// When nobody is asked about, it makes no difference who is on the list.
		changeTransferSettings({ askEveryTime: false });
		expect(switches()).toEqual([['false', false], ['true', true]]);
	});
});
