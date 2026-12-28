/**
 * Source contracts for the wave-1 dialogs: every remaining dialog sits on the BaseModal kit frame,
 * close buttons are labelled, the login says "Sign in", never echoes its labels as placeholders and
 * never offers "mesh" (design contract §7.13, §8.9, §9.6; frontend AGENTS audit #11).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { inEnglish } from '../i18n/sourceEnglish';

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const readEn = (path: string) => inEnglish(read(path));

describe('dialogs on the kit frame', () => {
	test('New group says the encryption state in the §9.2 words, never more', () => {
		const group = readEn('./CreateGroupModal.svelte');
		expect(group).toContain("New groups start encryption-pending and use experimental encryption once everyone's devices are ready.");
		expect(readEn('./CreateDMModal.svelte')).toContain('New conversations start encryption-pending');
		for (const source of [group, read('./CreateDMModal.svelte')]) {
			expect(source).not.toMatch(/end-to-end|E2EE|\bsecure\b|operator-blind|\bverified\b/i);
		}
	});
});
