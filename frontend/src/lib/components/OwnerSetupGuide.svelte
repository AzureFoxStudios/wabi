<!--
	Owner setup guide: the four things a new owner otherwise has to hunt for in settings.
	Roles and rules from a preset or a file, the optional Lore and translator add-ons, and an
	invitation link that works without a domain. Every step can be skipped; each one writes
	through the same routes as its full editor under Manage server, so nothing here is a
	second copy of that state.
-->
<script lang="ts">
	import QRCode from 'qrcode';
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api';
	import { makeInvitation } from '$lib/hostInvites';
	import { normalizeListedRoles, refreshRoleHolders } from '$lib/serverRoles';
	import { fetchPluginInventory, switchAddon } from '$lib/components/settings/addonDetection';
	import { ensureCommunityTranslatorConfig, TRANSLATOR_SETTINGS_CHANGED_EVENT } from '$lib/components/message/messageTranslator';
	import { MAX_LISTED_ROLES, ROLE_PRESETS, RULES_PRESETS, mergeRoles, parseSetupPreset, serializeSetupPreset, shareableOrigin, type ListedRoleRecord, type PresetRole, type ShareReach } from '$lib/ownerSetup';

	let { initialStep = 'roles', onclose, onmanage }: { initialStep?: StepId; onclose?: () => void; onmanage?: () => void } = $props();

	type StepId = 'roles' | 'rules' | 'addons' | 'invite';
	const STEPS: StepId[] = ['roles', 'rules', 'addons', 'invite'];
	type Note = { text: string; error: boolean } | null;
	// The host re-keys this component to open it at another step.
	let step = $state<StepId>(untrack(() => initialStep));
	let done = $state<Record<StepId, boolean>>({ roles: false, rules: false, addons: false, invite: false });
	const stepIndex = $derived(STEPS.indexOf(step));

	async function api(path: string, init: RequestInit = {}) {
		const server = $activeServerUrl;
		const token = getAuthToken(server);
		if (!token) throw new Error($_('owner_setup.sign_in_again'));
		const response = await fetch(`${server}${path}`, {
			...init, credentials: 'include',
			headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers ?? {}) }
		});
		const body = await response.json().catch(() => ({}));
		if (!response.ok) throw new Error(body.error || $_('owner_setup.request_failed', { values: { status: response.status } }));
		return body;
	}
	const message = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
	function next() { if (stepIndex < STEPS.length - 1) step = STEPS[stepIndex + 1]; else onclose?.(); }

	// ── Roles ──────────────────────────────────────────────────────────
	let rolesBusy = $state(false);
	let rolesNote = $state<Note>(null);
	let roleCount = $state<number | null>(null);
	let importedRules = $state<{ text: string; requireAckBeforePosting: boolean } | null>(null);
	let fileInput = $state<HTMLInputElement | null>(null);

	function presetRoles(presetId: string): PresetRole[] {
		const preset = ROLE_PRESETS.find(entry => entry.id === presetId);
		return (preset?.roles ?? []).map(role => ({
			name: $_(`owner_setup.role_${role.key}`),
			description: $_(`owner_setup.role_${role.key}_desc`),
			selfAssignable: role.selfAssignable
		}));
	}
	async function addRoles(incoming: PresetRole[]) {
		rolesBusy = true; rolesNote = null;
		try {
			const current = await api('/api/server-center/community-roles');
			const existing = normalizeListedRoles(current.roles) as ListedRoleRecord[];
			const merged = mergeRoles(existing, incoming, () => globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
			if (merged.added > 0) {
				await api('/api/server-center/community-roles', { method: 'PUT', body: JSON.stringify({
					expectedRevision: current.revision ?? 0, roles: merged.roles, channelRoles: current.channelRoles ?? {}
				}) });
				void refreshRoleHolders();
			}
			roleCount = merged.roles.length;
			done.roles = done.roles || merged.added > 0;
			rolesNote = { text: $_(merged.skipped ? 'owner_setup.roles_added_skipped' : 'owner_setup.roles_added', { values: { added: merged.added, skipped: merged.skipped } }), error: false };
		} catch (cause) { rolesNote = { text: message(cause), error: true }; }
		finally { rolesBusy = false; }
	}
	async function importFile(event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file) return;
		try {
			if (file.size > 200_000) throw new Error($_('owner_setup.import_too_large'));
			const preset = parseSetupPreset(await file.text());
			if (preset.rules) { importedRules = preset.rules; rulesText = preset.rules.text; requireAck = preset.rules.requireAckBeforePosting; rulesLoaded = true; }
			if (preset.roles.length) await addRoles(preset.roles);
			if (preset.rules) rolesNote = { text: `${rolesNote && !rolesNote.error ? rolesNote.text + ' ' : ''}${$_('owner_setup.import_rules_ready')}`, error: false };
		} catch (cause) { rolesNote = { text: message(cause), error: true }; }
	}
	async function exportPreset() {
		rolesNote = null;
		try {
			const [roles, rules] = await Promise.all([api('/api/server-center/community-roles'), api('/api/server-center/rules')]);
			const text = serializeSetupPreset(normalizeListedRoles(roles.roles), rules.rules?.text ? rules.rules : null);
			const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
			const anchor = Object.assign(document.createElement('a'), { href: url, download: 'wabi-setup-preset.json' });
			anchor.click();
			URL.revokeObjectURL(url);
		} catch (cause) { rolesNote = { text: message(cause), error: true }; }
	}

	// ── Rules ──────────────────────────────────────────────────────────
	let rulesText = $state('');
	let requireAck = $state(false);
	let rulesLoaded = $state(false);
	let rulesBusy = $state(false);
	let rulesNote = $state<Note>(null);
	async function loadRules() {
		if (rulesLoaded) return;
		try {
			const data = await api('/api/server-center/rules');
			if (rulesLoaded) return;
			rulesText = data.rules?.text ?? '';
			requireAck = data.rules?.requireAckBeforePosting === true;
			rulesLoaded = true;
		} catch (cause) { rulesNote = { text: message(cause), error: true }; rulesLoaded = true; }
	}
	function useRulesPreset(id: string) { rulesText = $_(`owner_setup.rules_${id}_text`); rulesNote = null; }
	async function publishRules() {
		rulesBusy = true; rulesNote = null;
		try {
			const data = await api('/api/server-center/rules', { method: 'PUT', body: JSON.stringify({ text: rulesText, requireAckBeforePosting: requireAck, materialChange: true }) });
			rulesText = data.rules.text;
			done.rules = true;
			rulesNote = { text: $_('owner_setup.rules_published'), error: false };
		} catch (cause) { rulesNote = { text: message(cause), error: true }; }
		finally { rulesBusy = false; }
	}

	// ── Add-ons ────────────────────────────────────────────────────────
	type LoreState = 'loading' | 'absent' | 'off' | 'on' | 'restart';
	let lore = $state<LoreState>('loading');
	let loreSwitchable = $state(false);
	let loreBusy = $state(false);
	let addonsNote = $state<Note>(null);
	let translatorUrl = $state('');
	let translatorLabel = $state('');
	let translatorBusy = $state(false);
	let translatorNote = $state<Note>(null);
	let addonsLoaded = false;
	async function loadAddons() {
		if (addonsLoaded) return;
		addonsLoaded = true;
		const server = $activeServerUrl;
		const token = getAuthToken(server);
		const inventory = await fetchPluginInventory(server, token);
		const record = inventory?.find(addon => addon.id === 'lore');
		lore = !record || record.compiled === false ? 'absent' : record.enabled ? 'on' : 'off';
		loreSwitchable = record?.runtimeSwitch === true;
		if (token) {
			try {
				const policy = await getAdminPolicy<{ communityTranslatorUrl: string; label: string }>(token, 'translator_assist');
				translatorUrl = policy.config?.communityTranslatorUrl ?? '';
				translatorLabel = policy.config?.label ?? '';
			} catch (cause) { translatorNote = { text: message(cause), error: true }; }
		}
	}
	async function turnOnLore() {
		loreBusy = true; addonsNote = null;
		const server = $activeServerUrl;
		const result = await switchAddon(server, getAuthToken(server), 'lore', true);
		loreBusy = false;
		if (!result) { addonsNote = { text: $_('owner_setup.lore_switch_failed'), error: true }; return; }
		lore = result.appliesOnRestart ? 'restart' : result.enabled ? 'on' : 'off';
		done.addons = true;
	}
	async function saveTranslator() {
		const token = getAuthToken($activeServerUrl);
		if (!token) { translatorNote = { text: $_('owner_setup.sign_in_again'), error: true }; return; }
		translatorBusy = true; translatorNote = null;
		try {
			const saved = await saveAdminPolicy(token, 'translator_assist', { communityTranslatorUrl: translatorUrl.trim(), label: translatorLabel.trim() });
			translatorUrl = saved.communityTranslatorUrl ?? '';
			translatorLabel = saved.label ?? '';
			done.addons = true;
			translatorNote = { text: $_('owner_setup.translator_saved'), error: false };
			void ensureCommunityTranslatorConfig(true).then(() => window.dispatchEvent(new CustomEvent(TRANSLATOR_SETTINGS_CHANGED_EVENT)));
		} catch (cause) { translatorNote = { text: message(cause), error: true }; }
		finally { translatorBusy = false; }
	}

	// ── Invite ─────────────────────────────────────────────────────────
	type AddressProblem = '' | 'container' | 'loopback' | 'none';
	let address = $state('');
	let addressProblem = $state<AddressProblem>('');
	let addressLoaded = false;
	let expiryHours = $state(72);
	let inviteLink = $state('');
	let inviteQr = $state('');
	let inviteExpires = $state(0);
	let inviteBusy = $state(false);
	let inviteNote = $state<Note>(null);
	let copied = $state(false);
	const reach = $derived<ShareReach | null>(shareableOrigin(address)?.reach ?? null);
	const canNativeShare = typeof navigator !== 'undefined' && typeof navigator.share === 'function';

	/** The address the owner is using if a guest could use it too; else what the server suggests. */
	async function findAddress() {
		if (addressLoaded) return;
		addressLoaded = true;
		const current = shareableOrigin($activeServerUrl);
		if (current) { address = current.origin; return; }
		try {
			const found = await api('/api/invites/share-addresses');
			if (found.addresses?.[0]) address = found.addresses[0];
			else addressProblem = found.container ? 'container' : found.loopbackOnly ? 'loopback' : 'none';
		} catch { addressProblem = 'none'; }
	}
	async function createInvite() {
		inviteBusy = true; inviteNote = null; copied = false;
		try {
			const target = shareableOrigin(address);
			if (!target) throw new Error($_('owner_setup.invite_bad_address'));
			const result = await api('/api/invites', { method: 'POST', body: JSON.stringify({ expiresInHours: expiryHours }) });
			inviteLink = makeInvitation(target.origin, result.token);
			inviteExpires = result.expiresAt;
			inviteQr = '';
			done.invite = true;
			inviteQr = await QRCode.toDataURL(inviteLink, { width: 320, margin: 3, errorCorrectionLevel: 'M' }).catch(() => '');
		} catch (cause) { inviteNote = { text: message(cause), error: true }; }
		finally { inviteBusy = false; }
	}
	async function copyInvite() {
		try { await navigator.clipboard.writeText(inviteLink); copied = true; }
		catch { inviteNote = { text: $_('owner_setup.invite_copy_failed'), error: true }; }
	}
	async function nativeShare() {
		try { await navigator.share({ title: $_('owner_setup.invite_share_title'), url: inviteLink }); } catch { /* The person closed the share sheet. */ }
	}

	$effect(() => {
		if (step === 'rules') void loadRules();
		else if (step === 'addons') void loadAddons();
		else if (step === 'invite') void findAddress();
	});
</script>

<section class="owner-setup" aria-labelledby="owner-setup-title">
	<header class="owner-setup__head">
		<div>
			<h3 id="owner-setup-title">{$_('owner_setup.title')}</h3>
			<p>{$_('owner_setup.intro')}</p>
		</div>
		{#if onclose}<button type="button" class="w-btn w-btn--sm" onclick={onclose}>{$_('owner_setup.close')}</button>{/if}
	</header>
	<ol class="owner-setup__steps">
		{#each STEPS as id, index (id)}
			<li><button type="button" class="step-tab" class:active={step === id} aria-current={step === id ? 'step' : undefined} onclick={() => step = id}>
				<span class="step-num" class:done={done[id]} aria-hidden="true">{done[id] ? '✓' : index + 1}</span>{$_(`owner_setup.step_${id}`)}
			</button></li>
		{/each}
	</ol>

	<div class="owner-setup__body">
		{#if step === 'roles'}
			<h4>{$_('owner_setup.roles_title')}</h4>
			<p>{$_('owner_setup.roles_help')}</p>
			<div class="preset-grid">
				{#each ROLE_PRESETS as preset (preset.id)}
					<button type="button" class="preset" disabled={rolesBusy} onclick={() => addRoles(presetRoles(preset.id))}>
						<strong>{$_(`owner_setup.roles_preset_${preset.id}`)}</strong>
						<span>{presetRoles(preset.id).map(role => role.name).join(' · ')}</span>
					</button>
				{/each}
			</div>
			<div class="row">
				<input bind:this={fileInput} type="file" accept="application/json,.json" hidden onchange={importFile} />
				<button type="button" class="w-btn w-btn--sm" disabled={rolesBusy} onclick={() => fileInput?.click()}>{$_('owner_setup.import_file')}</button>
				<button type="button" class="w-btn w-btn--sm" onclick={exportPreset}>{$_('owner_setup.export_file')}</button>
				{#if onmanage}<button type="button" class="w-btn w-btn--sm" onclick={onmanage}>{$_('owner_setup.edit_in_manage')}</button>{/if}
			</div>
			{#if roleCount !== null}<p class="hint">{$_('owner_setup.roles_count', { values: { count: roleCount, max: MAX_LISTED_ROLES } })}</p>{/if}
			{#if rolesNote}<p class="note" class:is-error={rolesNote.error} role={rolesNote.error ? 'alert' : 'status'}>{rolesNote.text}</p>{/if}
		{:else if step === 'rules'}
			<h4>{$_('owner_setup.rules_title')}</h4>
			<p>{$_('owner_setup.rules_help')}</p>
			<div class="row">
				{#each RULES_PRESETS as id (id)}
					<button type="button" class="w-btn w-btn--sm" onclick={() => useRulesPreset(id)}>{$_(`owner_setup.rules_preset_${id}`)}</button>
				{/each}
			</div>
			{#if importedRules}<p class="hint">{$_('owner_setup.import_rules_ready')}</p>{/if}
			<label class="field"><span class="w-label">{$_('owner_setup.rules_text')}</span>
				<textarea class="w-field" rows="9" maxlength="12000" bind:value={rulesText} disabled={!rulesLoaded || rulesBusy}></textarea>
			</label>
			<label class="check"><input type="checkbox" bind:checked={requireAck} /> {$_('owner_setup.rules_require_ack')}</label>
			<div class="row"><button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={rulesBusy || !rulesText.trim()} onclick={publishRules}>{rulesBusy ? $_('owner_setup.working') : $_('owner_setup.rules_publish')}</button></div>
			{#if rulesNote}<p class="note" class:is-error={rulesNote.error} role={rulesNote.error ? 'alert' : 'status'}>{rulesNote.text}</p>{/if}
		{:else if step === 'addons'}
			<h4>{$_('owner_setup.addons_title')}</h4>
			<p>{$_('owner_setup.addons_help')}</p>
			<div class="addon">
				<strong>{$_('owner_setup.lore_title')}</strong>
				<p>{$_('owner_setup.lore_help')}</p>
				{#if lore === 'loading'}<p class="hint" role="status">{$_('owner_setup.working')}</p>
				{:else if lore === 'absent'}<p class="hint">{$_('owner_setup.lore_absent')}</p>
				{:else if lore === 'on'}<p class="hint">{$_('owner_setup.lore_on')}</p>
				{:else if lore === 'restart'}<p class="note" role="status">{$_('owner_setup.lore_restart')}</p>
				{:else if loreSwitchable}<button type="button" class="w-btn w-btn--sm" disabled={loreBusy} onclick={turnOnLore}>{$_('owner_setup.lore_turn_on')}</button>
				{:else}<p class="hint">{$_('owner_setup.lore_env_only')}</p>{/if}
				{#if addonsNote}<p class="note" class:is-error={addonsNote.error} role="alert">{addonsNote.text}</p>{/if}
			</div>
			<div class="addon">
				<strong>{$_('owner_setup.translator_title')}</strong>
				<p>{$_('owner_setup.translator_help')}</p>
				<label class="field"><span class="w-label">{$_('owner_setup.translator_url')}</span>
					<input class="w-field" type="url" placeholder="https://translate.example.com/translate" bind:value={translatorUrl} disabled={translatorBusy} /></label>
				<label class="field"><span class="w-label">{$_('owner_setup.translator_label')}</span>
					<input class="w-field" type="text" maxlength="60" bind:value={translatorLabel} disabled={translatorBusy} /></label>
				<div class="row"><button type="button" class="w-btn w-btn--sm" disabled={translatorBusy || !translatorUrl.trim()} onclick={saveTranslator}>{$_('owner_setup.translator_save')}</button></div>
				{#if translatorNote}<p class="note" class:is-error={translatorNote.error} role={translatorNote.error ? 'alert' : 'status'}>{translatorNote.text}</p>{/if}
			</div>
		{:else}
			<h4>{$_('owner_setup.invite_title')}</h4>
			<p>{$_('owner_setup.invite_help')}</p>
			<label class="field"><span class="w-label">{$_('owner_setup.invite_address')}</span>
				<input class="w-field" type="url" autocomplete="off" autocapitalize="none" spellcheck="false" placeholder="http://192.168.1.20:3001" bind:value={address} /></label>
			{#if reach === 'internet'}<p class="hint">{$_('owner_setup.invite_reach_internet')}</p>
			{:else if reach === 'lan'}<p class="note">{$_('owner_setup.invite_reach_lan')}</p>
			{:else if addressProblem}<p class="note is-error" role="alert">{$_(`owner_setup.invite_problem_${addressProblem}`)}</p>
			{:else if address.trim()}<p class="note is-error" role="alert">{$_('owner_setup.invite_bad_address')}</p>{/if}
			{#if reach !== 'internet'}<p class="hint">{$_('owner_setup.invite_internet_options')}</p>{/if}
			<div class="row">
				<label class="inline"><span class="w-label">{$_('owner_setup.invite_expires')}</span>
					<select class="w-field" bind:value={expiryHours}>
						<option value={24}>{$_('owner_setup.invite_1d')}</option>
						<option value={72}>{$_('owner_setup.invite_3d')}</option>
						<option value={168}>{$_('owner_setup.invite_7d')}</option>
					</select></label>
				<button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={inviteBusy || !reach} onclick={createInvite}>{inviteLink ? $_('owner_setup.invite_another') : $_('owner_setup.invite_create')}</button>
			</div>
			{#if inviteNote}<p class="note" class:is-error={inviteNote.error} role="alert">{inviteNote.text}</p>{/if}
			{#if inviteLink}
				<div class="invite-result" role="status">
					<input class="w-field" readonly value={inviteLink} aria-label={$_('owner_setup.invite_link_label')} onfocus={event => event.currentTarget.select()} />
					<div class="row">
						<button type="button" class="w-btn w-btn--sm" onclick={copyInvite}>{copied ? $_('owner_setup.invite_copied') : $_('owner_setup.invite_copy')}</button>
						{#if canNativeShare}<button type="button" class="w-btn w-btn--sm" onclick={nativeShare}>{$_('owner_setup.invite_share')}</button>{/if}
					</div>
					{#if inviteQr}<img src={inviteQr} width="160" height="160" alt={$_('owner_setup.invite_qr_alt')} />{/if}
					<p class="hint">{$_('owner_setup.invite_one_use', { values: { date: new Date(inviteExpires * 1000).toLocaleString() } })}</p>
				</div>
			{/if}
		{/if}
	</div>

	<footer class="owner-setup__foot">
		<span class="hint">{$_('owner_setup.step_of', { values: { step: stepIndex + 1, total: STEPS.length } })}</span>
		<button type="button" class="w-btn w-btn--sm" onclick={next}>{stepIndex === STEPS.length - 1 ? $_('owner_setup.finish') : done[step] ? $_('owner_setup.next') : $_('owner_setup.skip')}</button>
	</footer>
</section>

<style>
	.owner-setup { display: grid; gap: 14px; max-width: 960px; margin-bottom: 24px; padding: 18px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); color: var(--w-text); }
	.owner-setup__head, .owner-setup__foot { display: flex; align-items: start; justify-content: space-between; gap: 12px; }
	.owner-setup__foot { align-items: center; }
	h3 { margin: 0 0 4px; font: var(--w-t-title); }
	h4 { margin: 0; font: 600 calc(16px * var(--w-fs, 1)) var(--w-sans); }
	p { margin: 0; color: var(--w-mute); font: 400 calc(13px * var(--w-fs, 1))/1.5 var(--w-sans); }
	.owner-setup__steps { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; padding: 0; list-style: none; }
	.step-tab { display: inline-flex; align-items: center; gap: 8px; min-height: 36px; padding: 4px 12px 4px 6px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: 999px; background: transparent; color: var(--w-mute); font: var(--w-t-label); cursor: pointer; }
	.step-tab.active { border-color: var(--w-accent); color: var(--w-text); }
	.step-tab:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.step-num { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; background: var(--w-raise); color: var(--w-text); font-size: 12px; }
	.step-num.done { background: var(--w-accent); color: var(--w-bg); }
	.owner-setup__body { display: grid; gap: 12px; }
	.preset-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; }
	.preset { display: grid; gap: 4px; padding: 12px; border: var(--w-bw, 1px) solid var(--w-line-strong); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); color: var(--w-text); text-align: start; cursor: pointer; }
	.preset:hover:not(:disabled) { border-color: var(--w-accent); }
	.preset:disabled { opacity: 0.5; cursor: not-allowed; }
	.preset strong { font: 600 calc(14px * var(--w-fs, 1)) var(--w-sans); }
	.preset span { color: var(--w-mute); font: 400 calc(12px * var(--w-fs, 1))/1.4 var(--w-sans); }
	.row { display: flex; flex-wrap: wrap; align-items: end; gap: 8px; }
	.field { display: grid; gap: 5px; }
	.field textarea { width: 100%; box-sizing: border-box; resize: vertical; line-height: 1.5; }
	.inline { display: grid; gap: 5px; }
	.check { display: flex; align-items: center; gap: 8px; font: 500 calc(13px * var(--w-fs, 1)) var(--w-sans); }
	.addon { display: grid; gap: 8px; padding: 12px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); }
	.hint { color: var(--w-mute); }
	.note { color: var(--w-text); }
	.note.is-error { color: var(--w-danger); }
	.invite-result { display: grid; gap: 10px; padding: 12px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-bg); }
	.invite-result img { border-radius: 8px; background: #fff; }
	@media (max-width: 600px) { .owner-setup { padding: 14px; } .row :global(.w-btn) { min-height: 44px; } }
</style>
