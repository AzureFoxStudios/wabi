import { beforeEach, expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';
import type { Form, Upload, Words } from './albumDrafts';

let token: string | null = 'ann', server = 'https://one.example';
mock.module('$lib/authSession', () => ({ getAuthToken: () => token, sameSignIn: (a: string, b: string) => a === b }));
mock.module('$lib/serverUrl', () => ({ getServerUrl: () => server }));
const { desks, fileIsIn, forgetAll, formWith, leave, left, missed, settleIn, ...drafts } = await import('./albumDrafts');
const pickUp = (mine: Words): Words | null => {
	let found: Words | null = null;
	drafts.pickUp(mine, (words) => { found = words; });
	return found;
};

// The server's album numbers are text once they are here, whatever their type says.
const words = (name: string, caption = '') => ({ newNames: { harbour: name }, forms: { album_1: { file: null, caption, spoiler: false } } as Record<number, Form> });
const none = () => ({ newNames: {}, forms: {} });
beforeEach(() => {
	[token, server] = ['ann', 'https://one.example'];
	forgetAll();
});

test('what was typed waits for the next page, and is given to one only', () => {
	leave(words('Anchors', 'Mended in spring'));
	expect(pickUp(none())).toEqual(words('Anchors', 'Mended in spring'));
	expect(pickUp(none())).toBeNull();
});

test('a page nobody typed in takes nothing away, and one with words of its own keeps them', () => {
	leave(words('Anchors', 'Mended in spring'));
	leave(words('  '));
	const mine = words('Sails');
	expect(pickUp(mine)).toEqual({ newNames: { harbour: 'Sails' }, forms: words('', 'Mended in spring').forms });
	expect(get(left)).toEqual([{ newNames: { harbour: 'Anchors' }, forms: {} }]);
	expect(pickUp(mine)).toBeNull();
	leave(words('', 'typed on the other page'));
	expect(pickUp(words('Sails', 'typed here'))).toBeNull();
});

test('two pages that close one after the other lose nothing: the newest comes first, then the one before', () => {
	leave(words('Anchors', 'of the panel'));
	leave(words('Sails'));
	leave(words('Knots'), true); // the album was not made after all, and by now something newer waits
	expect(pickUp(none())).toEqual(words('Sails', 'of the panel'));
	expect(pickUp(none())?.newNames).toEqual({ harbour: 'Anchors' });
	expect(pickUp(none())?.newNames).toEqual({ harbour: 'Knots' });
	expect(get(left)).toEqual([]);
});

test('a page that listens takes one set of words and leaves the other waiting', () => {
	leave(words('Anchors', 'of the panel'));
	leave(words('Sails', 'of the page'));
	let mine: Words = none();
	const stop = left.subscribe(() => drafts.pickUp(mine, (found) => { mine = found; }));
	expect(mine).toEqual(words('Sails', 'of the page'));
	stop();
	expect(pickUp(none())).toEqual(words('Anchors', 'of the panel'));
});

test('a file that is in is offered nowhere again, and what was typed after it stays', () => {
	const file = new File(['x'], 'boat.png'), form = (caption: string): Words => ({ newNames: {}, forms: { album_1: { file, caption, spoiler: true } } as Record<number, Form> });
	let forms = form('Mended').forms;
	const desk = { forms: () => forms, change: (next: Words['forms']) => { forms = next; } };
	desks.add(desk);
	leave(form('Mended'));
	leave(form('for the next one'));
	expect(formWith(file)?.spoiler).toBe(true);
	fileIsIn({ file, caption: 'Mended', spoiler: true } as Upload);
	expect(formWith(file)).toBeUndefined();
	expect(Object.values(forms)).toEqual([{ file: null, caption: '', spoiler: false }]);
	desks.delete(desk);
	expect(get(left).map((one) => Object.values(one.forms))).toEqual([[{ file: null, caption: 'for the next one', spoiler: true }]]);
});

test('nobody else gets it: not another server, not another account, not whoever comes after a sign-out', () => {
	for (const other of [() => { server = 'https://two.example'; }, () => { token = 'bob'; }, () => { token = null; }]) {
		[token, server] = ['ann', 'https://one.example'];
		forgetAll();
		leave(words('of Ann'));
		missed.set([{} as never]);
		other();
		expect(pickUp(none())).toBeNull();
		leave(words('of Ann, a moment later'));
		expect(settleIn()).toBe(false);
		expect(pickUp(none())).toBeNull();
		expect(get(missed)).toEqual([]);
	}
	token = 'bob';
	expect(settleIn()).toBe(false);
	expect(settleIn()).toBe(true);
});
