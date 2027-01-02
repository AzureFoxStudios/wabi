import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { blueprintFromForm, blueprintPrompt, emptyForm, FORM_EXAMPLES, readBlueprintText } from './communityBlueprint';

/** The server's own tests build these files (core/crates/wabi-server/tests/community_setup_contract.rs). */
const fixture = (name: string) =>
	JSON.parse(readFileSync(new URL(`../../../core/crates/wabi-server/tests/fixtures/blueprints/${name}.json`, import.meta.url), 'utf8'));

describe('community blueprint form', () => {
	test('each example gives exactly the blueprint the server is tested with', () => {
		for (const name of ['school', 'business', 'community'] as const) expect(blueprintFromForm(FORM_EXAMPLES[name])).toEqual(fixture(name));
	});

	test('18 classes with three subjects each, one role a class', () => {
		const plan = blueprintFromForm(FORM_EXAMPLES.school);
		const classes = plan.rooms.filter((room) => room.kind === 'folder' && room.parent);
		expect(classes.length).toBe(18);
		for (const folder of classes) {
			expect(folder.access).toEqual({ who: 'role', role: folder.key });
			const inside = plan.rooms.filter((room) => room.parent === folder.key);
			expect(inside.map((room) => room.name)).toEqual(['English', 'Math', 'Science', 'Homework']);
			// Left to the folder: the server gives each its own gate.
			expect(inside.every((room) => room.access === undefined)).toBe(true);
		}
	});

	test('no role from the form can be taken by members, and none is a staff rank', () => {
		for (const form of Object.values(FORM_EXAMPLES)) {
			const plan = blueprintFromForm(form);
			expect(plan.roles.every((role) => role.selfAssignable === false && role.hidden === true)).toBe(true);
			expect(plan.rooms.some((room) => room.access && ['moderators', 'admins'].includes(room.access.who))).toBe(false);
		}
	});

	test('keys do not depend on the language, and empty lines make nothing', () => {
		const form = { ...emptyForm(), name: 'โรงเรียน', groups: ['ม.1', '  ', 'ม.2'], subgroups: 2 };
		const plan = blueprintFromForm(form);
		expect(plan.rooms.filter((room) => room.kind === 'folder').map((room) => [room.key, room.name])).toEqual([
			['g1', 'ม.1'], ['g1-s1', 'ม.1/1'], ['g1-s2', 'ม.1/2'], ['g2', 'ม.2'], ['g2-s1', 'ม.2/1'], ['g2-s2', 'ม.2/2']
		]);
		const keys = plan.rooms.map((room) => room.key);
		expect(new Set(keys).size).toBe(keys.length);
	});

	test('the text for an AI holds the description and warns off staff ranks and names', () => {
		const text = blueprintPrompt('  A chess club with three levels ');
		expect(text.trimEnd().endsWith('A chess club with three levels')).toBe(true);
		expect(text).toContain('Never use them for people who lead one group only');
		expect(text).toContain('holding one of them is enough');
		expect(text).toContain('Do not write names of real people');
	});

	test('reads plain JSON and JSON in a code block, and refuses the rest', () => {
		expect(readBlueprintText('{"version":1}')).toEqual({ version: 1 });
		expect(readBlueprintText('Here it is:\n```json\n{"version":1}\n```\nEnjoy')).toEqual({ version: 1 });
		for (const bad of ['', '[]', 'Sorry, I cannot', '"text"']) expect(() => readBlueprintText(bad)).toThrow();
	});
});
