import { describe, expect, test } from 'bun:test';
import { addMessages, init, locale } from 'svelte-i18n';
import type { E2eeRoomStatus } from '../e2ee';
import en from '../i18n/locales/en.json';
import es from '../i18n/locales/es.json';
import { privacyWords } from '../privacy/privacyState';
import { activeServerUrl } from '../serverUrl';
import {
	conversationMatches,
	dmCallStartError,
	dmEncryptionError,
	dmGateActionView,
	dmRetentionChoice,
	dmRetentionControlLabel,
	dmRetentionOptions,
	dmRetentionPhrase,
	dmSendGate,
	DM_RETENTION_FOREVER,
	type DmEncryptionAction
} from './dmConversationCopy';

addMessages('en', en as never);
init({ fallbackLocale: 'en', initialLocale: 'en' });
activeServerUrl.set('https://one.example');

function status(overrides: Partial<E2eeRoomStatus> = {}): E2eeRoomStatus {
	return {
		enabled: false,
		pendingDefault: false,
		serverReadableSelected: false,
		serverReadableAllowedByMe: false,
		epoch: 0,
		membershipRevision: 'r1',
		currentMembershipRevision: 'r1',
		needsRekey: false,
		devices: [],
		missingUserIds: [],
		keyEnvelopes: [],
		downgradeAllowed: false,
		...overrides
	};
}

const BANNED = /E2EE|end-to-end|secure|verified(?! )|operator-blind/i;

describe('dmSendGate: the composer shows only when this member may send', () => {
	test('encrypted, older server-readable and confirmed server-readable rooms show the composer', () => {
		expect(dmSendGate(status({ enabled: true }))).toBeNull();
		expect(dmSendGate(status())).toBeNull();
		expect(dmSendGate(status({ serverReadableSelected: true, serverReadableAllowedByMe: true }))).toBeNull();
	});

	test('an unknown status pauses sending: it is never assumed safe to send', () => {
		for (const unknown of [null, undefined]) {
			const gate = dmSendGate(unknown);
			expect(gate?.kind).toBe('checking');
			expect(gate?.title).toBe(privacyWords('checking').word);
			expect(gate?.actions.map((action) => action.id)).toEqual(['check']);
		}
	});

	test('a new room waiting for devices says Encryption pending in the D7 words and names who it waits for', () => {
		const gate = dmSendGate(status({ pendingDefault: true, missingUserIds: [2] }), 'Theo Park');
		expect(gate?.kind).toBe('pending');
		expect(gate?.title).toBe('Encryption pending');
		expect(gate?.text).toBe("Messages wait for everyone's devices. You can choose to send server-readable instead.");
		expect(gate?.detail).toBe('Waiting for Theo Park.');
		expect(gate?.actions.map((action) => action.id)).toEqual(['check', 'server-readable']);
		expect(dmSendGate(status({ pendingDefault: true, missingUserIds: [] }))?.detail).toContain('Encryption is starting');
		expect(dmSendGate(status({ pendingDefault: true, missingUserIds: [9] }))?.detail).toBe('Waiting for participant devices.');
	});

	test('on a server without https it adds that a browser there never gets a key, and what does', () => {
		activeServerUrl.set('http://192.168.1.5:3001');
		try {
			expect(dmSendGate(status({ pendingDefault: true, missingUserIds: [2] }), 'Mia')?.detail).toBe('Waiting for Mia. A browser whose address starts with http never gets a key: that takes https, or the Wabi app on a computer.');
			// Nobody is waited for: nothing to add.
			expect(dmSendGate(status({ pendingDefault: true }))?.detail).not.toContain('http');
		} finally { activeServerUrl.set('https://one.example'); }
	});

	test('every paused row speaks the language of the app', () => {
		addMessages('es', es as never);
		locale.set('es');
		try {
			const again = (startsAgain: E2eeRoomStatus['startsAgain']) => status({ enabled: true, needsRekey: true, startsAgain });
			const rows = [status({ pendingDefault: true, missingUserIds: [2] }), status({ enabled: true, needsRekey: true }), again('itself'), again('asked'), status({ serverReadableSelected: true }), null].map((room) => dmSendGate(room, 'Mia'));
			expect(rows.map((row) => row?.title)).toEqual(['Cifrado pendiente', 'Hay que actualizar las claves de cifrado', es.dmconv.again_title, es.dmconv.again_title, 'Legible por el servidor', 'Comprobando la privacidad…']);
			expect(JSON.stringify(rows)).not.toMatch(/\b(the|devices?|Waiting|Check|Send|encryption)\b/);
		} finally { locale.set('en'); }
	});

	test("another member's server-readable choice needs this member's own confirmation", () => {
		const gate = dmSendGate(status({ serverReadableSelected: true, serverReadableAllowedByMe: false }));
		expect(gate?.kind).toBe('confirm-readable');
		expect(gate?.title).toBe('Server-readable');
		expect(gate?.glyph).toBe('lockOpen');
		expect(gate?.actions.map((action) => action.id)).toEqual(['server-readable']);
	});

	test('an encrypted room with changed membership asks for a key update; an unencrypted one keeps checking', () => {
		expect(dmSendGate(status({ enabled: true, needsRekey: true }))?.kind).toBe('rekey');
		expect(dmSendGate(status({ enabled: false, needsRekey: true }))?.kind).toBe('checking');
	});

	test('keys that wait for somebody say for whom, and only offer to look again', () => {
		const waits = dmSendGate(status({ enabled: true, needsRekey: true, missingUserIds: [2] }), 'Theo');
		expect(waits).toMatchObject({ kind: 'rekey', title: 'Encryption keys need an update', detail: 'Waiting for Theo.' });
		expect(waits?.actions.map((action) => action.id)).toEqual(['check']);
	});

	test('a conversation that the server has forgotten says so, and that nothing is sent until encryption starts again', () => {
		const again = (over: Partial<E2eeRoomStatus>) => dmSendGate(status({ enabled: true, needsRekey: true, ...over }), 'Theo');
		const itself = again({ startsAgain: 'itself' });
		expect(itself).toMatchObject({ kind: 'rekey', title: 'Encryption has to start again', detail: 'Newly added devices may not open earlier encrypted messages.' });
		expect(itself?.text).toStartWith('The server no longer knows that this conversation is encrypted');
		expect(itself?.actions.map((action) => action.id)).toEqual(['rekey']);
		expect(again({ startsAgain: 'itself', missingUserIds: [2] })).toMatchObject({ title: itself!.title, detail: 'Waiting for Theo.', actions: [{ id: 'check' }] });
		const asked = again({ startsAgain: 'asked' });
		expect(asked).toMatchObject({ kind: 'rekey', title: itself!.title, actions: [{ id: 'rekey' }] });
		expect(asked?.text).toStartWith('On the server this conversation is server-readable now. This device still encrypts it');
	});

	test('a paused-row button follows its own request: a failed check re-enables "Check again"', () => {
		const pending = dmSendGate(status({ pendingDefault: true, missingUserIds: [2] }), 'Theo');
		const [check, readable] = pending?.actions ?? [];
		expect(dmGateActionView(check, { checking: true, busy: false })).toEqual({ id: 'check', label: 'Checking…', busy: true });
		// The check ended (in success or failure): the button is usable again and says so.
		expect(dmGateActionView(check, { checking: false, busy: false })).toEqual({ id: 'check', label: 'Check again', busy: false });
		// A switch in flight does not lock "Check again", and vice versa.
		expect(dmGateActionView(check, { checking: false, busy: true }).busy).toBe(false);
		expect(dmGateActionView(readable, { checking: false, busy: true })).toEqual({ id: 'server-readable', label: 'Switching…', busy: true });
		expect(dmGateActionView(readable, { checking: true, busy: false })).toEqual({ id: 'server-readable', label: 'Send server-readable', busy: false });
		const rekey = dmSendGate(status({ enabled: true, needsRekey: true }))?.actions[0];
		expect(rekey && dmGateActionView(rekey, { checking: false, busy: true }).label).toBe('Updating keys…');
		expect(rekey && dmGateActionView(rekey, { checking: false, busy: false }).label).toBe('Trust devices and update keys');
	});

	test('without https a new conversation can go server-readable, and an encrypted one stays shut', () => {
		const here = (room: Partial<E2eeRoomStatus>) => dmSendGate(status(room), 'Theo', null, false);
		const fresh = here({ pendingDefault: true, missingUserIds: [2] });
		expect(fresh).toMatchObject({ kind: 'no-encryption-here', title: "This browser can't encrypt here" });
		expect(fresh?.actions).toEqual([{ id: 'server-readable', label: 'Send server-readable', busyLabel: 'Switching…' }]);
		expect(fresh?.detail).toContain('whoever runs this server can read it');
		for (const room of [{ enabled: true }, { enabled: true, needsRekey: true }, { enabled: true, pendingDefault: true, serverReadableSelected: true }]) {
			const sealed = here(room);
			expect(sealed).toMatchObject({ kind: 'no-encryption-here', title: "This browser can't open this conversation", detail: '', actions: [] });
			expect(sealed?.text).not.toMatch(/server-readable/i);
		}
		// Whatever needs no key is as it is anywhere else.
		expect(here({})).toBeNull();
		expect(here({ serverReadableSelected: true, serverReadableAllowedByMe: true })).toBeNull();
		expect(here({ serverReadableSelected: true })?.kind).toBe('confirm-readable');
		expect(dmSendGate(null, '', null, false)?.kind).toBe('checking');
	});

	test('over https it is the browser that is to blame, not the address or the Wi-Fi', () => {
		const page = globalThis as { isSecureContext?: boolean };
		page.isSecureContext = true;
		try {
			for (const room of [{ pendingDefault: true }, { enabled: true }]) {
				const gate = dmSendGate(status(room), '', null, false);
				expect(`${gate?.text} ${gate?.detail}`).not.toMatch(/http|Wi-Fi/);
				expect(gate?.text).toContain('another browser');
			}
		} finally { delete page.isSecureContext; }
	});

	test('no gate wording claims more than experimental encryption', () => {
		const gates = [
			dmSendGate(status({ pendingDefault: true }), '', null, false),
			dmSendGate(status({ enabled: true }), '', null, false),
			dmSendGate(null),
			dmSendGate(status({ pendingDefault: true, missingUserIds: [1] }), 'Ana'),
			dmSendGate(status({ serverReadableSelected: true })),
			dmSendGate(status({ enabled: true, needsRekey: true })),
			dmSendGate(status({ enabled: true, needsRekey: true, startsAgain: 'itself' })),
			dmSendGate(status({ enabled: true, needsRekey: true, startsAgain: 'asked', missingUserIds: [1] }), 'Ana')
		];
		for (const gate of gates) {
			const words = [gate?.title, gate?.text, gate?.detail, ...(gate?.actions ?? []).flatMap((a) => [a.label, a.busyLabel])].join(' ');
			expect(words).not.toMatch(BANNED);
		}
	});
});

describe('dmEncryptionError: plain words, never the raw message', () => {
	const actions: DmEncryptionAction[] = ['check', 'server-readable', 'rekey', 'enable'];
	const raws = [
		'E2EE requires a registered account.',
		'Sign in with a registered account to use E2EE.',
		'Your session expired. Sign in again before using E2EE.',
		'This client does not provide WebCrypto required for E2EE.',
		'This client cannot persist E2EE key material locally.',
		'Every participant must open an updated Wabi client before E2EE can start. Missing E2EE devices for user IDs: 4, 5',
		'E2EE request failed (503).',
		'socket hang up'
	];

	test('the raw message is never shown and E2EE never appears', () => {
		for (const action of actions) {
			for (const raw of [...raws, null, undefined, 42]) {
				const copy = dmEncryptionError(action, typeof raw === 'string' ? new Error(raw) : raw);
				const words = `${copy.title} ${copy.text}`;
				expect(words).not.toMatch(/E2EE/);
				if (typeof raw === 'string') expect(words).not.toContain(raw);
				expect(copy.title.length).toBeGreaterThan(0);
				expect(copy.text.length).toBeGreaterThan(0);
			}
		}
	});

	test('the guest-account case is said as plain words about the account', () => {
		const copy = dmEncryptionError('check', new Error('E2EE requires a registered account.'));
		expect(copy.title).toBe('This account can’t set up encryption');
		expect(copy.text).toContain('registered account');
		expect(copy.text).toContain('Nothing was sent.');
		expect(copy.action).toBe('check');
	});

	test('a page without https says so, not that the browser is a bad one', () => {
		const copy = dmEncryptionError('check', new Error('This client does not provide WebCrypto required for E2EE.'));
		expect(copy).toMatchObject({ action: 'check', title: "This browser can't encrypt here" });
		expect(copy.text).toContain('starts with http');
	});

	test('when all places for keys are taken, a button leads to their list, and only then', () => {
		const full = dmEncryptionError('check', new Error('E2EE devices are limited to 8 active devices per account'));
		expect(full).toMatchObject({ title: 'This device has no key yet', devicesFull: true });
		expect(full.text).toContain('8 other devices');
		for (const raw of raws) expect(dmEncryptionError('check', new Error(raw)).devicesFull).toBeUndefined();
	});

	test('each action says what stayed unchanged', () => {
		expect(dmEncryptionError('check', new Error('boom')).text).toContain('Sending stays paused');
		expect(dmEncryptionError('enable', null).text).toBe('Nothing changed. Try again.');
		expect(dmEncryptionError('rekey', 'x').title).toBe("Couldn't update the encryption keys");
		expect(dmEncryptionError('server-readable', new Error('x')).text).toContain('Nothing changed');
	});
});

describe('message lifetime', () => {
	test('null and forever read as kept until deleted; a day has one name', () => {
		expect(dmRetentionChoice({ autoDeleteAfter: null })).toBe(DM_RETENTION_FOREVER);
		expect(dmRetentionChoice({ autoDeleteAfter: 'forever' })).toBe(DM_RETENTION_FOREVER);
		expect(dmRetentionChoice({ autoDeleteAfter: '7d' })).toBe('7d');
		expect(dmRetentionChoice({ autoDeleteAfter: '1d' })).toBe('24h');
	});

	test('a server that does not say it gets no time put in its mouth', () => {
		for (const chat of [{}, null, undefined, { autoDeleteAfter: undefined }, { autoDeleteAfter: '' }, { autoDeleteAfter: 'soon' }]) {
			const choice = dmRetentionChoice(chat);
			expect(choice).toBeNull();
			// The menu opens and says what it is for. No row is ticked, "until someone deletes them" least of all.
			expect(dmRetentionOptions().filter((option) => option.value === choice)).toEqual([]);
			expect(dmRetentionPhrase(choice)).toBe('Message lifetime');
			expect(dmRetentionControlLabel(choice)).toBe('Message lifetime. Change how long new messages are kept');
		}
	});

	test('the choices keep every preset and are sentence-case menu rows', () => {
		const options = dmRetentionOptions();
		expect(options[0]).toEqual({ value: '', label: 'Until someone deletes them' });
		expect(options.find((option) => option.value === '24h')?.label).toBe('24 hours');
		expect(options.length).toBe(15);
		expect(new Set(options.map((option) => option.value)).size).toBe(options.length);
		for (const option of options) expect(option.label.charAt(0)).not.toMatch(/[a-z]/);
	});

	test('the control says the lifetime in the §9.2 words, the same on desktop and phone', () => {
		expect(dmRetentionPhrase(DM_RETENTION_FOREVER)).toBe('Kept until someone deletes them');
		expect(dmRetentionPhrase('24h')).toBe('Kept 24 hours');
		expect(dmRetentionPhrase('7d')).toBe('Kept 7 days');
		// The accessible name starts with the visible words (WCAG 2.5.3 label in name).
		expect(dmRetentionControlLabel('24h')).toBe('Kept 24 hours. Change how long new messages are kept');
		expect(dmRetentionControlLabel(DM_RETENTION_FOREVER)).toBe('Kept until someone deletes them. Change how long new messages are kept');
		expect(dmRetentionControlLabel('24h').startsWith(dmRetentionPhrase('24h'))).toBe(true);
		for (const option of dmRetentionOptions()) {
			expect(dmRetentionPhrase(option.value)).not.toMatch(/private|secure|encrypt/i);
		}
	});

	test('it speaks the language of the app', () => {
		const says = (id: string, options?: { values?: Record<string, unknown> }) => `${id}(${Object.values(options?.values ?? {}).join()})`;
		expect(dmRetentionPhrase('24h', says)).toBe('privacy.retention.kept_for(privacy.duration.hour_many(24))');
		expect(dmRetentionControlLabel(DM_RETENTION_FOREVER, says)).toBe('dmconv.change_kept(privacy.retention.forever())');
		expect(dmRetentionControlLabel(null, says)).toBe('dmconv.change_kept(chset.lifetime_label())');
		for (const option of dmRetentionOptions(says)) expect(option.label).toMatch(/^privacy\./);
	});
});

describe('dmCallStartError: the cause in plain words', () => {
	test('another call in progress is not blamed on permissions', () => {
		const words = dmCallStartError(new Error('A call is already active or ringing'), false);
		expect(words).toContain('already in a call');
		expect(words).not.toMatch(/microphone|permission/i);
	});

	test('no connection says so', () => {
		const words = dmCallStartError(new Error('No connection to server. Calls require an active connection to the Wabi server.'), true);
		expect(words).toContain('Not connected');
		expect(words).not.toMatch(/camera|permission/i);
	});

	test('the group-call path offline errors also read as not connected', () => {
		// calling_impl_core rejects a group call with these two messages when the socket is down.
		for (const raw of ['Calls require an active server connection', 'Reconnect to refresh group membership before joining a call']) {
			expect(dmCallStartError(new Error(raw), false)).toContain('Not connected');
		}
	});

	test('a refused or missing device names the device for the call kind', () => {
		const refused = Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' });
		expect(dmCallStartError(refused, false)).toContain('microphone');
		expect(dmCallStartError(refused, false)).not.toContain('camera');
		expect(dmCallStartError(refused, true)).toContain('camera and microphone');
		const missing = Object.assign(new Error('Requested device not found'), { name: 'NotFoundError' });
		expect(dmCallStartError(missing, false)).toContain('No microphone');
	});

	test('anything else is a plain retry, never the raw message', () => {
		const raw = 'socket hang up at transport 0x1f';
		const words = dmCallStartError(new Error(raw), false);
		expect(words).toBe('Couldn’t start the call. Try again in a moment.');
		expect(dmCallStartError(null, true)).toBe('Couldn’t start the video call. Try again in a moment.');
		expect(words).not.toContain(raw);
	});
});

describe('conversationMatches', () => {
	test('matches any name, ignoring case and accents; an empty query matches everything', () => {
		expect(conversationMatches('', ['Theo'])).toBe(true);
		expect(conversationMatches('  ', [])).toBe(true);
		expect(conversationMatches('theo', ['Theo Park'])).toBe(true);
		expect(conversationMatches('jose', ['José'])).toBe(true);
		expect(conversationMatches('@theo', ['Theo', '@theo'])).toBe(true);
		expect(conversationMatches('nora', ['Theo', null, undefined])).toBe(false);
	});
});

describe('the delete dialog says who loses what', () => {
	const words = (name: string) => (require(`../i18n/locales/${name}.json`) as { dm: Record<string, string> }).dm;

	test('a DM is removed for this person; the other keeps it', () => {
		const body = words('en').delete_body;
		expect(body).toContain('removed for you');
		expect(body).toContain('The other person keeps it');
		expect(body).not.toMatch(/both of you|erased|private|secure/i);
		expect(words('en').delete_body_bot).toContain('a bot keeps no copy');
	});

	test('in every language', () => {
		for (const key of ['delete_body', 'delete_body_bot']) {
			for (const name of ['es', 'th']) expect(words(name)[key]).not.toBe(words('en')[key]);
			expect(words('es')[key] && words('th')[key]).toBeTruthy();
		}
	});
});
