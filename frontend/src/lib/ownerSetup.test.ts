import { describe, expect, test } from 'bun:test';
import { mergeRoles, parseSetupPreset, serializeSetupPreset, shareableOrigin, MAX_LISTED_ROLES } from './ownerSetup';

describe('setup preset files', () => {
	test('round-trips roles and rules', () => {
		const roles = [{ name: 'Player', description: 'Plays', selfAssignable: true }];
		const rules = { text: 'Be kind.', requireAckBeforePosting: true };
		expect(parseSetupPreset(serializeSetupPreset(roles, rules))).toEqual({ roles, rules });
	});
	test('refuses what the server would refuse', () => {
		const file = (body: object) => JSON.stringify({ wabiSetupPreset: 1, ...body });
		expect(() => parseSetupPreset('nope')).toThrow();
		expect(() => parseSetupPreset('{"roles":[]}')).toThrow();
		expect(() => parseSetupPreset(file({}))).toThrow();
		expect(() => parseSetupPreset(file({ roles: [{ name: ' ' }] }))).toThrow();
		expect(() => parseSetupPreset(file({ roles: [{ name: 'x'.repeat(41) }] }))).toThrow();
		expect(() => parseSetupPreset(file({ roles: Array.from({ length: 17 }, (_, i) => ({ name: `r${i}` })) }))).toThrow();
		expect(() => parseSetupPreset(file({ rules: { text: 'x'.repeat(12001) } }))).toThrow();
	});
	test('an empty rulebook cannot demand acknowledgement', () => {
		const preset = parseSetupPreset(JSON.stringify({ wabiSetupPreset: 1, roles: [{ name: 'A' }], rules: { text: ' ', requireAckBeforePosting: true } }));
		expect(preset.rules?.requireAckBeforePosting).toBe(false);
	});
});

describe('mergeRoles', () => {
	let n = 0;
	const id = () => `id${n++}`;
	test('keeps existing roles and skips names already listed', () => {
		const existing = [{ id: 'community-a', name: 'Player', description: 'mine', selfAssignable: false }];
		const result = mergeRoles(existing, [
			{ name: 'player', description: 'preset', selfAssignable: true },
			{ name: 'Streamer', description: '', selfAssignable: true }
		], id);
		expect(result.added).toBe(1);
		expect(result.skipped).toBe(1);
		expect(result.roles[0]).toEqual(existing[0]);
		expect(result.roles[1].name).toBe('Streamer');
		expect(result.roles[1].id.startsWith('community-')).toBe(true);
	});
	test('never exceeds the server limit', () => {
		const existing = Array.from({ length: MAX_LISTED_ROLES - 1 }, (_, i) => ({ id: `community-${i}`, name: `r${i}`, description: '', selfAssignable: false }));
		const result = mergeRoles(existing, [{ name: 'a', description: '', selfAssignable: false }, { name: 'b', description: '', selfAssignable: false }], id);
		expect(result.roles.length).toBe(MAX_LISTED_ROLES);
		expect(result.skipped).toBe(1);
	});
});

describe('shareableOrigin', () => {
	test('classifies what a guest can reach', () => {
		expect(shareableOrigin('https://wabi.example.com')).toEqual({ origin: 'https://wabi.example.com', reach: 'internet' });
		expect(shareableOrigin('http://192.168.1.42:3001')).toEqual({ origin: 'http://192.168.1.42:3001', reach: 'lan' });
	});
	test('never offers this computer or plain HTTP over the internet', () => {
		for (const bad of ['http://localhost:3001', 'http://127.0.0.1:3001', 'https://localhost', 'http://example.com', 'http://8.8.8.8:3001', 'not a url', '']) {
			expect(shareableOrigin(bad)).toBeNull();
		}
	});
});
