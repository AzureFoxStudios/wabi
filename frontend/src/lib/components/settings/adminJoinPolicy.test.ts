import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { closesGuestAccess, guestSwitchAvailable, guestSwitchView, guestsAllowed, joinModeOf, needsEmailCheck, policyForJoinMode, saveRefusalKey } from './adminJoinPolicy';

const wizardOpen = { mode: 'open', allowRegister: true, allowGuest: true, emailVerifyRequired: false };

describe('Settings › Admin › Who can join reads auth_policy the way the server does', () => {
	test('the wizard choices read back as Open or Closed', () => {
		expect(joinModeOf(wizardOpen)).toBe('open');
		expect(joinModeOf({ ...wizardOpen, allowRegister: false })).toBe('closed');
		expect(joinModeOf(null)).toBe('open');
	});

	test('a closed or invite mode set elsewhere is shown, never hidden behind "Open"', () => {
		expect(joinModeOf({ ...wizardOpen, mode: 'closed' })).toBe('closed');
		expect(joinModeOf({ ...wizardOpen, mode: 'invite' })).toBe('invite');
		// allowRegister=false wins over invite mode: the server refuses before it checks invites.
		expect(joinModeOf({ ...wizardOpen, mode: 'invite', allowRegister: false })).toBe('closed');
	});

	test('choosing a mode writes what the server checks and keeps the other fields', () => {
		expect(policyForJoinMode(wizardOpen, 'closed')).toEqual({ ...wizardOpen, mode: 'open', allowRegister: false });
		expect(policyForJoinMode({ ...wizardOpen, allowRegister: false }, 'open')).toEqual(wizardOpen);
		// Invite only refuses guests, so it stores them off: what is saved matches the switch.
		expect(policyForJoinMode(wizardOpen, 'invite')).toEqual({ ...wizardOpen, mode: 'invite', allowGuest: false });
		expect(policyForJoinMode({ ...wizardOpen, theme: 'kept' }, 'closed').theme).toBe('kept');
		for (const mode of ['open', 'invite', 'closed'] as const) {
			expect(joinModeOf(policyForJoinMode(wizardOpen, mode))).toBe(mode);
		}
	});

	test('leaving Invite only never turns guest access back on', () => {
		// The stored allowGuest can still be true (an owner who turned guests on, the wizard) while
		// the mode refuses guests and the switch shows Off.
		const invite = { ...wizardOpen, mode: 'invite' };
		expect(guestsAllowed(invite)).toBe(false);
		for (const next of ['closed', 'open'] as const) {
			const saved = policyForJoinMode(invite, next);
			expect(saved.allowGuest).toBe(false);
			expect(guestsAllowed(saved)).toBe(false);
			expect(joinModeOf(saved)).toBe(next);
		}
		// The same for a "closed" mode set elsewhere.
		expect(guestsAllowed(policyForJoinMode({ ...wizardOpen, mode: 'closed' }, 'closed'))).toBe(false);
		expect(guestsAllowed(policyForJoinMode({ ...wizardOpen, mode: 'closed' }, 'open'))).toBe(false);
		// Between Open and Closed the guest switch is kept as it was, on or off.
		expect(guestsAllowed(policyForJoinMode(wizardOpen, 'closed'))).toBe(true);
		expect(guestsAllowed(policyForJoinMode({ ...wizardOpen, allowGuest: false }, 'closed'))).toBe(false);
		expect(guestsAllowed(policyForJoinMode({ ...wizardOpen, allowRegister: false }, 'open'))).toBe(true);
	});

	test('a policy that asks for email checks reads as unsupported, and choosing a mode repairs it', () => {
		// load_auth_policy refuses every registration and guest for these; the save route returns 400.
		for (const broken of [{ ...wizardOpen, mode: 'verified' }, { ...wizardOpen, emailVerifyRequired: true }]) {
			expect(needsEmailCheck(broken)).toBe(true);
			expect(joinModeOf(broken)).toBe('unsupported');
			expect(guestsAllowed(broken)).toBe(false);
			expect(guestSwitchAvailable(broken)).toBe(false);
			for (const mode of ['open', 'invite', 'closed'] as const) {
				const saved = policyForJoinMode(broken, mode);
				expect(saved.emailVerifyRequired).toBe(false);
				expect(saved.mode).not.toBe('verified');
				expect(needsEmailCheck(saved)).toBe(false);
				expect(joinModeOf(saved)).toBe(mode);
				// Nobody could join before, so the repair does not admit guests either.
				expect(saved.allowGuest).toBe(false);
			}
		}
		expect(needsEmailCheck(wizardOpen)).toBe(false);
		expect(needsEmailCheck(null)).toBe(false);
	});

	test('guest access is on only when the server would let a guest in', () => {
		expect(guestsAllowed(wizardOpen)).toBe(true);
		expect(guestsAllowed({ ...wizardOpen, allowGuest: false })).toBe(false);
		expect(guestsAllowed({ ...wizardOpen, mode: 'invite' })).toBe(false);
		expect(guestsAllowed({ ...wizardOpen, mode: 'closed' })).toBe(false);
		// Closed registration (the wizard's Closed) still lets guests in when allowed.
		expect(guestsAllowed({ ...wizardOpen, allowRegister: false })).toBe(true);
		expect(guestSwitchAvailable({ ...wizardOpen, mode: 'invite' })).toBe(false);
		expect(guestSwitchAvailable({ ...wizardOpen, allowRegister: false })).toBe(true);
	});

	test('a policy with no allowGuest value takes no guests', () => {
		// Owner's answer to question 1: guests join only when the saved setting says true.
		expect(guestsAllowed({ mode: 'open', allowRegister: true, emailVerifyRequired: false })).toBe(false);
		expect(guestsAllowed(wizardOpen)).toBe(true);
	});

	test('a save that closes guest access is told apart from one that only changes who joins next', () => {
		// The server signs out the guests inside whenever guests stop being allowed.
		expect(closesGuestAccess(wizardOpen, { ...wizardOpen, allowGuest: false })).toBe(true);
		expect(closesGuestAccess(wizardOpen, policyForJoinMode(wizardOpen, 'invite'))).toBe(true);
		// Closed (no new accounts) keeps guests as they were.
		expect(closesGuestAccess(wizardOpen, policyForJoinMode(wizardOpen, 'closed'))).toBe(false);
		const noGuests = { ...wizardOpen, allowGuest: false };
		expect(closesGuestAccess(noGuests, policyForJoinMode(noGuests, 'invite'))).toBe(false);
		expect(closesGuestAccess(noGuests, wizardOpen)).toBe(false);

		const tab = readFileSync(new URL('./AdminSettingsTab.svelte', import.meta.url), 'utf8');
		expect(tab).toContain('if (closesGuestAccess(policy, next)) pendingClose = next;');
		// What happened to them is the server's answer, not a guess from the setting.
		expect(tab).toContain("outcome ? $t(outcome.key, { values: outcome.values }) : $t('ast.policy_saved')");
		expect(tab).toContain('guestSwitch.hintKeys.map((key) => $t(key))');
		expect(guestSwitchView({ owner: true, policy: wizardOpen, ready: true, saving: false, opening: { state: 'ready', on: false } }).hintKeys).toContain('ast.guest_off_hint');
		// Raid mode signs guests out, too, and says so before it is switched on.
		expect(readFileSync(new URL('../admin/RaidModePanel.svelte', import.meta.url), 'utf8')).toContain("$_('ast.raid_desc')");
	});

	test('the tab saves auth_policy through the helpers, with words for every mode', () => {
		const source = readFileSync(new URL('./AdminSettingsTab.svelte', import.meta.url), 'utf8');
		expect(source).toContain("getAdminPolicy<AuthPolicy>(token, 'auth_policy')");
		expect(source).toContain("saveAdminPolicy<AuthPolicy>(token, 'auth_policy', next)");
		expect(source).toContain('policyForJoinMode(policy, value as JoinMode)');
		expect(source).toContain('checked={guestsAllowed(pendingClose ?? policy)}');
		expect(source).toContain("joinMode === 'unsupported'");
		expect(source).toContain('login.wizard.join_title');
		expect(source).not.toMatch(/\balert\(|window\.confirm/);
	});
});

describe('only the owner turns guests on, unless the owner lets admins', () => {
	const off = { ...wizardOpen, allowGuest: false };
	const view = (owner: boolean, policy: typeof wizardOpen, state: string, on = false, saving = false) =>
		guestSwitchView({ owner, policy, ready: true, saving, opening: { state, on } });

	test('an admin finds it locked while guests are off and nothing says otherwise', () => {
		for (const [state, on] of [['loading', false], ['error', false], ['ready', false], ['loading', true], ['error', true]] as const) {
			const shown = view(false, off, state, on);
			expect([shown.disabled, shown.hintKeys.at(-1)]).toEqual([true, 'ast.guest_on_owner_only']);
		}
		expect(view(false, off, 'ready', true)).toEqual({ checked: false, disabled: false, hintKeys: ['login.wizard.join_guest_desc'] });
	});

	test('an admin can always turn guests off, and is told who can turn them back on', () => {
		for (const state of ['loading', 'error', 'ready']) {
			const shown = view(false, wizardOpen, state);
			expect([shown.checked, shown.disabled, shown.hintKeys.at(-1)]).toEqual([true, false, 'ast.guest_off_owner_reopens']);
		}
		expect(view(false, wizardOpen, 'ready', true).hintKeys.at(-1)).toBe('ast.guest_off_hint');
	});

	test('the owner is never held up by the setting; the older locks still hold', () => {
		for (const state of ['loading', 'error', 'ready']) for (const policy of [off, wizardOpen]) expect(view(true, policy, state).disabled).toBe(false);
		expect(view(true, off, 'ready', false, true).disabled).toBe(true);
		for (const owner of [true, false]) {
			expect(view(owner, { ...wizardOpen, mode: 'invite' }, 'ready', true)).toEqual({ checked: false, disabled: true, hintKeys: ['ast.invite_no_guests'] });
			expect(view(owner, { ...wizardOpen, mode: 'closed' }, 'ready', true).hintKeys).toEqual(['ast.closed_no_guests']);
			expect(view(owner, { ...wizardOpen, mode: 'verified' }, 'ready', true).hintKeys).toEqual(['ast.guest_first']);
		}
	});

	test('a refusal says why only when guests were being turned on', () => {
		expect(saveRefusalKey(403, true)).toBe('ast.guest_on_refused_owner_only');
		for (const [status, opens] of [[403, false], [503, true], [undefined, true]] as const) expect(saveRefusalKey(status, opens)).toBe('ast.policy_not_saved');
	});

	test('the page asks these functions and shows the owner\'s switch once', () => {
		const page = readFileSync(new URL('./AdminSettingsTab.svelte', import.meta.url), 'utf8');
		expect(page.split('<GuestAccessOpeningRow').length).toBe(2);
		expect(page).toContain('disabled={guestSwitch.disabled}');
		expect(page).toContain('saveRefusalKey(status,');
	});
});
