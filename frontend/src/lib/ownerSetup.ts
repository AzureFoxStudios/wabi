/**
 * Owner first-run setup: starter presets for listed roles and community rules,
 * the import/export file for them, and the choice of an address a guest can use.
 * Pure helpers; the guide component does the requests.
 */
import { makeInvitation } from './hostInvites';

export const MAX_LISTED_ROLES = 16;
const MAX_RULES_LENGTH = 12000;

export interface PresetRole { name: string; description: string; selfAssignable: boolean }
export interface PresetRules { text: string; requireAckBeforePosting: boolean }
export interface SetupPreset { roles: PresetRole[]; rules: PresetRules | null }
export interface ListedRoleRecord extends PresetRole { id: string }

/** Built-in presets name their text by i18n key so the saved roles match the owner's language. */
export interface RolePresetDef { id: string; roles: { key: string; selfAssignable: boolean }[] }
export const ROLE_PRESETS: RolePresetDef[] = [
	{ id: 'community', roles: [
		{ key: 'regular', selfAssignable: false }, { key: 'helper', selfAssignable: false },
		{ key: 'events', selfAssignable: true }, { key: 'announcements', selfAssignable: true }
	] },
	{ id: 'gaming', roles: [
		{ key: 'player', selfAssignable: true }, { key: 'streamer', selfAssignable: true },
		{ key: 'event_host', selfAssignable: false }, { key: 'trusted', selfAssignable: false }
	] },
	{ id: 'project', roles: [
		{ key: 'developer', selfAssignable: true }, { key: 'designer', selfAssignable: true },
		{ key: 'tester', selfAssignable: true }, { key: 'maintainer', selfAssignable: false }
	] }
];
export const RULES_PRESETS = ['friendly', 'community', 'project'] as const;

/** Reads a preset file. Throws a plain-language Error for anything the server would refuse. */
export function parseSetupPreset(source: string): SetupPreset {
	let data: unknown;
	try { data = JSON.parse(source); } catch { throw new Error('This file is not valid JSON.'); }
	if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('This file is not a Wabi setup preset.');
	const record = data as Record<string, unknown>;
	if (record.wabiSetupPreset !== 1) throw new Error('This file is not a Wabi setup preset (wabiSetupPreset: 1 is missing).');
	const rawRoles = record.roles ?? [];
	if (!Array.isArray(rawRoles)) throw new Error('"roles" must be a list.');
	if (rawRoles.length > MAX_LISTED_ROLES) throw new Error(`A server lists at most ${MAX_LISTED_ROLES} roles.`);
	const roles = rawRoles.map((raw, index) => {
		const role = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
		const name = typeof role.name === 'string' ? role.name.trim() : '';
		const description = typeof role.description === 'string' ? role.description.trim() : '';
		if (!name || name.length > 40) throw new Error(`Role ${index + 1} needs a name of 1–40 characters.`);
		if (description.length > 240) throw new Error(`The description of "${name}" is longer than 240 characters.`);
		return { name, description, selfAssignable: role.selfAssignable === true };
	});
	let rules: PresetRules | null = null;
	if (record.rules != null) {
		const raw = record.rules as Record<string, unknown>;
		if (typeof raw !== 'object' || typeof raw.text !== 'string') throw new Error('"rules" needs a "text" field.');
		if (raw.text.length > MAX_RULES_LENGTH) throw new Error(`Rules are limited to ${MAX_RULES_LENGTH} characters.`);
		rules = { text: raw.text, requireAckBeforePosting: raw.requireAckBeforePosting === true && raw.text.trim().length > 0 };
	}
	if (!roles.length && !rules) throw new Error('This preset contains no roles and no rules.');
	return { roles, rules };
}

export function serializeSetupPreset(roles: PresetRole[], rules: PresetRules | null): string {
	return JSON.stringify({
		wabiSetupPreset: 1,
		roles: roles.map(({ name, description, selfAssignable }) => ({ name, description, selfAssignable })),
		...(rules ? { rules: { text: rules.text, requireAckBeforePosting: rules.requireAckBeforePosting } } : {})
	}, null, 2);
}

/**
 * Adds preset roles to what the server already lists. A role whose name is already listed
 * (ignoring case) is left as the owner has it; nothing existing is renamed or removed.
 */
export function mergeRoles(existing: ListedRoleRecord[], incoming: PresetRole[], makeId: () => string): { roles: ListedRoleRecord[]; added: number; skipped: number } {
	const roles = [...existing];
	const taken = new Set(existing.map(role => role.name.trim().toLowerCase()));
	let added = 0;
	let skipped = 0;
	for (const role of incoming) {
		const key = role.name.trim().toLowerCase();
		if (taken.has(key) || roles.length >= MAX_LISTED_ROLES) { skipped += 1; continue; }
		taken.add(key);
		roles.push({ id: `community-${makeId()}`, name: role.name.trim(), description: role.description.trim(), selfAssignable: role.selfAssignable });
		added += 1;
	}
	return { roles, added, skipped };
}

export type ShareReach = 'internet' | 'lan';
/** The origin if a guest's device could use it in an invitation, else null (localhost, bad input). */
export function shareableOrigin(candidate: string): { origin: string; reach: ShareReach } | null {
	try {
		const link = makeInvitation(candidate.trim(), 'a'.repeat(64));
		const url = new URL(link);
		return { origin: url.origin, reach: url.protocol === 'https:' ? 'internet' : 'lan' };
	} catch { return null; }
}
