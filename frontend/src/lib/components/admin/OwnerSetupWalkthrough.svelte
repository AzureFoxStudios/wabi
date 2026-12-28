<script lang="ts">
	/**
	 * The owner's first-time set-up: numbered parts, each saved, kept or skipped on its own. What there
	 * is to choose and how it is saved is in `$lib/ownerSetupWalkthrough`; every rule goes through its
	 * own route. The first part is the plan of Admin › Channels, the three last are the editors of Admin ›
	 * Moderation, Admin › Roles and Admin › People. The host
	 * shows it to the owner only and takes it away when another server or account is chosen.
	 */
	import { onMount, tick } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { authSessionGeneration, getAuthToken } from '$lib/authSession';
	import { ensureFreshAccessToken, tryRefresh } from '$lib/api/authRefresh';
	import { saveServerAiSpaceDefault, type SpaceMode } from '$lib/aiSpaceChoice';
	import { saveAdminPolicy } from '$lib/api/admin';
	import { finishOwnerSetup } from '$lib/api/ownerSetup';
	import { fetchServerRules } from '$lib/api/serverRules';
	import { requestStepupToken } from '$lib/api/stepup';
	import { getApiBaseFor } from '$lib/api/utils';
	import { createServerRulesLoader, EMPTY_SERVER_RULES } from '$lib/serverRulesView';
	import { changesOf, choiceKeys, nextPartIndex, partStatus, savePart, setupParts, STEPS, type Picks, type SaveOutcome, type SetupPart, type SetupRule } from '$lib/ownerSetupWalkthrough';
	import { showToast } from '$lib/toast';
	import CommunityRolesPanel from './CommunityRolesPanel.svelte';
	import CommunitySetupPanel from './CommunitySetupPanel.svelte';
	import CommunityRulesPanel from './CommunityRulesPanel.svelte';
	import RecoveryCodesPanel from './RecoveryCodesPanel.svelte';
	import LoadLine from '../ui/LoadLine.svelte';
	import Notice from '../ui/Notice.svelte';
	import Skeleton from '../ui/Skeleton.svelte';

	let { role, first, onClose }: {
		role: string;
		/** It opened by itself on a new server, not from the button on the Rules overview. */
		first: boolean;
		onClose: () => void;
	} = $props();

	const uid = $props.id();
	const server = get(activeServerUrl);
	const generation = authSessionGeneration(server);
	/** Closed: nothing more is sent, also not the rest of a part that was being saved. */
	let closed = false;
	const here = () => !closed && getServerUrl() === server && authSessionGeneration(server) === generation;
	const stillHere = () => { if (!here()) throw new Error('moved'); };

	let page = $state.raw(EMPTY_SERVER_RULES);
	let picks = $state<Picks>({});
	let openId = $state('');
	/** The part the arrow keys stand on. */
	let focusId = $state('');
	let opened = $state<Record<string, boolean>>({});
	let saved = $state<Record<string, boolean>>({});
	let kept = $state<Record<string, boolean>>({});
	/** Typed in one of the editors and not saved there, or recovery codes nobody put away yet. */
	let drafts = $state<Record<string, boolean>>({});
	let password = $state('');
	let saving = $state(false);
	let result = $state.raw<{ part: string; outcome: SaveOutcome; tried: string[] } | null>(null);
	let view = $state<'parts' | 'summary'>('parts');
	/** Skip or close was pressed while something is not saved. */
	let leaving = $state(false);
	let root = $state<HTMLElement | null>(null);

	const parts = $derived(page.rules ? setupParts(page.rules, role) : []);
	const current = $derived(parts.find((part) => part.id === openId) ?? parts[0]);
	const isLast = $derived(current === parts.at(-1));
	const allRules = $derived(parts.flatMap((part) => part.rules));
	const changes = $derived(current ? changesOf(current, picks) : []);
	const forPassword = $derived(changes.filter((change) => change.needsPassword).map((change) => change.rule));
	const unreadable = $derived(allRules.some((rule) => rule.state === 'unreadable' && STEPS[rule.id].policyKey));
	const changedElsewhere = $derived(result?.outcome.kind === 'changed_elsewhere' ? result.outcome.rules : []);
	const unsaved = $derived(parts.filter((part) => isUnsaved(part)));
	const notStrictest = $derived(allRules.filter((rule) => rule.stricter && rule.current === rule.default));
	const staffRanks = $derived([$_('upop.role_owner'), $_('upop.role_admin'), $_('upop.role_mod')]);
	const adminPlace = $derived(`${$_('settings.title')} › ${$_('settings.tabs.admin')}`);
	const rulesPlace = $derived(`${adminPlace} › ${$_('admin_nav.rules')}`);

	const loader = createServerRulesLoader({
		read: async (signal) => {
			const token = getAuthToken(server);
			return token ? fetchServerRules(server, token, signal) : null;
		},
		refreshSignIn: () => tryRefresh(server),
		isCurrentSession: () => authSessionGeneration(server) === generation,
		onChange: (next) => { page = next; }
	});

	const isUnsaved = (part: SetupPart) => (part.kind === 'editor' ? drafts[part.id] === true : changesOf(part, picks).length > 0);
	const statusOf = (part: SetupPart) => $_(`owner_setup.status_${partStatus({ opened: opened[part.id] === true, unsaved: isUnsaved(part), saved: saved[part.id] === true, kept: kept[part.id] === true })}`);
	const partName = (part: SetupPart) => $_(`owner_setup.part_${part.id}`);
	const ruleName = (id: string) => $_(`rules_overview.rule_${id}`);
	const names = (ids: string[]) => ids.map(ruleName).join('; ');
	/** Where the intro of a part or a rule points to. */
	const PLACES: Record<string, string> = {
		guests: 'rules_overview.home_settings_admin', word_filters_for_admins: 'rules_overview.home_admin_safety',
		rules: 'rules_overview.home_admin_branding', people: 'rules_overview.home_admin_users', roles: 'rules_overview.home_admin_roles'
	};
	const place = (id: string) => ({ values: { place: PLACES[id] ? $_(PLACES[id]) : '' } });
	function choiceName(rule: string, choice: string): string {
		for (const key of choiceKeys(rule, choice)) { const text = $_(key); if (text !== key) return text; }
		return choice;
	}

	onMount(() => {
		void loader.refresh();
		root?.querySelector<HTMLElement>('h1')?.focus();
		return () => { closed = true; password = ''; loader.dispose(); };
	});
	$effect(() => { if (current && view === 'parts') opened[current.id] = true; });

	async function focusHeading(): Promise<void> {
		await tick();
		const heading = root?.querySelector<HTMLElement>(view === 'summary' ? '.summary h2' : '[role=tabpanel]:not([hidden]) h2');
		heading?.focus({ preventScroll: true });
		// With the line above it that says what was saved.
		root?.querySelector('.content')?.scrollIntoView({ block: 'start' });
	}
	async function open(id: string, keepWord = false): Promise<void> {
		if (!keepWord && result?.outcome.kind === 'saved') result = null;
		openId = focusId = id;
		view = 'parts';
		leaving = false;
		password = '';
		await focusHeading();
	}
	async function showSummary(keepWord = false): Promise<void> {
		if (!keepWord && result?.outcome.kind === 'saved') result = null;
		view = 'summary';
		leaving = false;
		await focusHeading();
	}
	/** `keepWord`: right after a save, so that the line about it is read in the next part. */
	function next(keepWord = false): void {
		const following = parts[parts.indexOf(current) + 1];
		void (following ? open(following.id, keepWord) : showSummary(keepWord));
	}
	function onKey(event: KeyboardEvent, index: number): void {
		const to = nextPartIndex(event.key, index, parts.length);
		if (to < 0) return;
		event.preventDefault();
		focusId = parts[to].id;
		root?.querySelectorAll<HTMLElement>('[role=tab]')[to]?.focus();
	}

	function pick(rule: SetupRule, choice: string): void {
		picks[rule.id] = choice;
		if (result?.part === current?.id) result = null;
	}
	function undo(): void {
		for (const rule of current.rules) delete picks[rule.id];
		password = '';
		result = null;
	}
	function keep(): void {
		if (!saved[current.id]) kept[current.id] = true;
		next();
	}

	async function save(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (saving || !changes.length || !here()) return;
		const part = current;
		const tried = changes.map((change) => change.rule);
		// Used for this one part and never kept.
		const typed = password;
		password = '';
		saving = true;
		result = null;
		let token = '';
		const outcome = await savePart(part, picks, {
			read: async () => {
				await ensureFreshAccessToken(server);
				token = getAuthToken(server) ?? '';
				await loader.refresh();
				return page.state === 'ready' ? page.rules : null;
			},
			stepup: () => {
				stillHere();
				return requestStepupToken(getApiBaseFor(server), token, typed);
			},
			save: (step, body, stepup) => {
				stillHere();
				// The one rule with a route of its own is what rooms without a mark are.
				return step.policyKey ? saveAdminPolicy(token, step.policyKey, body, stepup) : saveServerAiSpaceDefault({ server, token }, body.mode as SpaceMode);
			}
		});
		saving = false;
		if (!here()) return;
		result = { part: part.id, outcome, tried };
		const done = outcome.kind === 'saved' || outcome.kind === 'stopped' ? outcome.saved : [];
		for (const id of outcome.kind === 'changed_elsewhere' ? outcome.rules : done) delete picks[id];
		if (done.length) saved[part.id] = true;
		if (outcome.kind === 'saved') return next(true);
		await tick();
		root?.querySelector<HTMLElement>(forPassword.length ? `#${CSS.escape(uid)}-password` : '.result')?.focus();
	}

	function leave(anyway = false): void {
		if (unsaved.length && !anyway) {
			leaving = true;
			void tick().then(() => root?.querySelector<HTMLElement>('.leaving button')?.focus());
			return;
		}
		// Closed first: it must never wait for the server.
		closed = true;
		const words = $_('owner_setup.done_failed');
		void finishOwnerSetup(server).then((noted) => { if (!noted) showToast(words, 'info', 10_000); });
		onClose();
	}
</script>

{#snippet leaveQuestion()}
	<div class="leaving" role="alert">
		<p><strong>{$_('owner_setup.unsaved_title', { values: { parts: unsaved.map(partName).join(', ') } })}</strong> {saving ? $_('owner_setup.unsaved_saving', { values: { place: rulesPlace } }) : $_('owner_setup.unsaved_text')}</p>
		<div class="buttons">
			<button type="button" class="w-btn w-btn--primary" onclick={() => void open(unsaved[0].id)}>{$_('owner_setup.go_back')}</button>
			<button type="button" class="w-btn" onclick={() => leave(true)}>{$_('owner_setup.close_without')}</button>
		</div>
	</div>
{/snippet}

<section class="owner-setup" bind:this={root} aria-labelledby="{uid}-title" aria-busy={page.busy || saving}>
	<div class="inner">
		<header>
			<h1 id="{uid}-title" tabindex="-1">{$_(first ? 'owner_setup.title' : 'owner_setup.review_button')}</h1>
			{#if parts.length}<p>{$_('owner_setup.intro', { values: { total: parts.length } })}</p>{/if}
			<p>{first ? $_('owner_setup.one_time', { values: { place: rulesPlace, button: $_('owner_setup.review_button') } }) : $_('owner_setup.again')}</p>
			{#if view === 'parts'}
				<div class="buttons leave">
					{#if parts.length}<button type="button" class="w-btn w-btn--sm" disabled={saving} onclick={() => void showSummary()}>{$_('owner_setup.finish')}</button>{/if}
					<button type="button" class="w-btn w-btn--sm" onclick={() => leave()}>{$_(first ? 'owner_setup.skip' : 'owner_setup.close')}</button>
				</div>
				{#if leaving}{@render leaveQuestion()}{/if}
			{/if}
		</header>
		<LoadLine active={page.busy || saving} label={$_(saving ? 'owner_setup.saving' : 'rules_overview.loading')} />

		{#if !page.rules}
			{#if page.state === 'loading'}<Skeleton variant="row" rows={6} label={$_('rules_overview.loading')} />
			{:else if page.state === 'unsupported'}<Notice tone="info" title={$_('rules_overview.unsupported')} />
			{:else}<Notice title={$_('rules_overview.load_failed')} text={$_('owner_setup.load_failed_text')} retryLabel={$_('common.retry')} onretry={() => void loader.refresh()} />{/if}
		{:else}
			{#if unreadable}<Notice title={$_('owner_setup.unreadable')} text={$_('owner_setup.unreadable_text')} />{/if}
			<div class="columns">
				<div class="tabs" role="tablist" aria-orientation="vertical" aria-label={$_('owner_setup.parts_label')}>
					{#each parts as part, index (part.id)}
						{@const selected = view === 'parts' && part === current}
						<button
							type="button" role="tab" id="{uid}-tab-{part.id}" aria-selected={selected} aria-controls="{uid}-panel-{part.id}"
							aria-label={$_('owner_setup.part_of', { values: { current: index + 1, total: parts.length, label: partName(part), status: statusOf(part) } })}
							tabindex={part.id === (focusId || current?.id) ? 0 : -1}
							disabled={saving}
							onclick={() => void open(part.id)} onkeydown={(event) => onKey(event, index)}
						>
							<span class="name">{index + 1}. {partName(part)}</span>
							<span class="part-status" class:is-unsaved={isUnsaved(part)}>{statusOf(part)}</span>
						</button>
					{/each}
				</div>

				<div class="content">
					{#if result?.outcome.kind === 'saved'}<p class="done" role="status">{$_('owner_setup.saved', { values: { rules: names(result.outcome.saved) } })}</p>{/if}

					{#each parts as part, index (part.id)}
						<div role="tabpanel" id="{uid}-panel-{part.id}" aria-labelledby="{uid}-tab-{part.id}" hidden={view !== 'parts' || part !== current}>
							<h2 tabindex="-1">{$_('owner_setup.part_heading', { values: { current: index + 1, total: parts.length, label: partName(part) } })}</h2>
							{#if part.kind === 'choices'}
								<p>{$_(`owner_setup.intro_${part.id}`, place(part.id))}</p>
								<form onsubmit={save} novalidate>
									{#each part.rules as rule (rule.id)}
										{@const picked = picks[rule.id] ?? rule.current}
										{@const step = STEPS[rule.id]}
										<fieldset disabled={saving || rule.state === 'unreadable'} aria-describedby="{uid}-about-{rule.id}">
											<legend>{ruleName(rule.id)}</legend>
											<p id="{uid}-about-{rule.id}">{$_(`owner_setup.about_${rule.id}`, place(rule.id))}</p>
											{#if rule.state === 'malformed'}<p class="problem">{$_('rules_overview.state_malformed')}</p>{/if}
											{#if rule.state === 'unreadable' && !step.policyKey}<p class="problem">{$_('owner_setup.unreadable_ai', { values: { place: $_('rules_overview.home_admin_ai') } })}</p>{/if}
											<div class="choices">
												{#each rule.choices as choice (choice)}
													<label class:is-on={picked === choice}>
														<input type="radio" name="{uid}-{rule.id}" value={choice} checked={picked === choice} onchange={() => pick(rule, choice)} />
														<span>{choiceName(rule.id, choice)}</span>
														{#if choice === rule.default}<span class="w-tag">{$_('owner_setup.default_mark')}</span>{/if}
														{#if choice === rule.current && (rule.current !== rule.default || changedElsewhere.includes(rule.id))}<span class="w-tag">{$_('owner_setup.now_mark')}</span>{/if}
													</label>
												{/each}
											</div>
											{#if rule.stricter}<p class="note">{$_('owner_setup.not_strictest', { values: { choice: choiceName(rule.id, rule.stricter) } })}</p>{/if}
											{#if picked !== rule.current && step.warnings?.[picked]}<p class="warning" role="status">{$_(step.warnings[picked])}</p>{/if}
											<details>
												<summary>{$_('owner_setup.more')}</summary>
												{#each step.moreKeys as key (key)}<p>{$_(key)}</p>{/each}
											</details>
										</fieldset>
									{/each}

									{#if part === current}
										{#if forPassword.length}
											<div class="password">
												<label for="{uid}-password">{$_('rnp.peer_password')}</label>
												<input id="{uid}-password" class="w-field" type="password" autocomplete="current-password" bind:value={password} disabled={saving} aria-describedby="{uid}-password-for" />
												<p id="{uid}-password-for" class="note">{$_('owner_setup.password_for', { values: { rules: names(forPassword) } })}</p>
											</div>
										{/if}
										{#if result?.part === part.id && result.outcome.kind !== 'saved'}
											{@const { outcome, tried } = result}
											<div class="result" role="alert" tabindex="-1">
												{#if outcome.kind === 'stopped'}
													<p><strong>{$_('owner_setup.err_stopped')}</strong></p>
													{#if outcome.saved.length}<p>{$_('owner_setup.saved', { values: { rules: names(outcome.saved) } })}</p>{/if}
													{#if outcome.notSaved.length}<p>{$_('owner_setup.not_saved', { values: { rules: names(outcome.notSaved) } })}</p>{/if}
													{#if outcome.unclear.length}<p>{$_('owner_setup.unclear', { values: { rules: names(outcome.unclear) } })}</p>{/if}
													{#if outcome.passwordExpired}<p>{$_('owner_setup.err_expired')}</p>{/if}
												{:else if outcome.kind === 'changed_elsewhere'}
													<p><strong>{$_('owner_setup.err_changed', { values: { rules: names(outcome.rules) } })}</strong></p>
													<p>{$_('owner_setup.err_changed_text')}</p>
												{:else}
													<p><strong>{outcome.kind === 'wrong_password' ? (outcome.wait ?? $_('owner_setup.err_wrong_password')) : $_('owner_setup.err_not_started')}</strong></p>
													<p>{$_('owner_setup.err_nothing_saved', { values: { rules: names(tried) } })}</p>
												{/if}
											</div>
										{/if}
										<div class="buttons">
											{#if changes.length}
												<button type="submit" class="w-btn w-btn--primary" disabled={saving || (forPassword.length > 0 && !password)}>{$_(saving ? 'owner_setup.saving' : 'owner_setup.save_part')}</button>
												<button type="button" class="w-btn" disabled={saving} onclick={undo}>{$_('owner_setup.undo')}</button>
											{:else}
												<button type="button" class="w-btn w-btn--primary" onclick={keep}>{$_('owner_setup.keep_part')}</button>
											{/if}
										</div>
									{/if}
								</form>
							{:else}
								{#if part.id === 'community'}
									<CommunitySetupPanel heading={false} ondirtychange={(dirty) => { drafts.community = dirty; }} onbuilt={() => { saved.community = true; }} />
								{:else if part.id === 'rules'}
									<p>{$_('owner_setup.rules_intro')} {$_('owner_setup.rules_public')}</p>
									<p class="note">{$_('owner_setup.editor_saves_itself', { values: { button: $_('crp.publish') } })}</p>
									<CommunityRulesPanel startOpen ondirtychange={(dirty) => { drafts.rules = dirty; }} onsaved={() => { saved.rules = true; }} />
									<p class="note">{$_('owner_setup.rules_desk', place('rules'))}</p>
								{:else if part.id === 'recovery'}
									<RecoveryCodesPanel heading={false} ondirtychange={(dirty) => { drafts.recovery = dirty; }} onsaved={() => { saved.recovery = true; }} />
									<p class="note">{$_('owner_setup.recovery_intro', place('people'))}</p>
								{:else}
									<p>{$_('owner_setup.roles_ranks', place('people'))}</p>
									<p>{$_('owner_setup.roles_community')}</p>
									<p class="note">{$_('owner_setup.editor_saves_itself', { values: { button: $_('community_roles.save_roles') } })}</p>
									<CommunityRolesPanel {staffRanks} showStaffPeerRow={false} ondirtychange={(dirty) => { drafts.roles = dirty; }} onsaved={() => { saved.roles = true; }} />
									<p class="note">{$_('owner_setup.roles_more', place('roles'))}</p>
								{/if}
								<div class="buttons"><button type="button" class="w-btn w-btn--primary" onclick={() => next()}>{$_(isLast ? 'owner_setup.to_summary' : 'owner_setup.done_editor')}</button></div>
							{/if}
						</div>
					{/each}

					{#if view === 'summary'}
						<div class="summary">
							<h2 tabindex="-1">{$_('owner_setup.summary_title')}</h2>
							<ul>{#each parts as part (part.id)}<li>{partName(part)}: <strong>{statusOf(part)}</strong></li>{/each}</ul>
							{#if notStrictest.length}
								<h3>{$_('owner_setup.summary_not_strictest')}</h3>
								<ul>{#each notStrictest as rule (rule.id)}<li>{$_('owner_setup.summary_line', { values: { rule: ruleName(rule.id), now: choiceName(rule.id, rule.current), choice: choiceName(rule.id, rule.stricter!) } })}</li>{/each}</ul>
							{/if}
							<p>{$_('owner_setup.limits', { values: { place: rulesPlace } })}</p>
							{#if unsaved.length}{@render leaveQuestion()}
							{:else}<div class="buttons"><button type="button" class="w-btn w-btn--primary" onclick={() => leave()}>{$_('owner_setup.close')}</button></div>{/if}
						</div>
					{/if}
				</div>
			</div>
		{/if}

	</div>
</section>

<style>
	/* A page, not a pile of cards: the parts on the left like any folio list, one ruled column of
	   questions on the right. Choices read as rows; the chosen one is raised, never outlined in colour. */
	.owner-setup { width: 100%; height: 100%; overflow-y: auto; background: var(--w-bg); color: var(--w-text); font: var(--w-t-ui); }
	.inner { display: grid; gap: 20px; box-sizing: border-box; max-width: 1000px; margin: 0 auto; padding: 32px 28px 56px; }
	header { display: grid; gap: 6px; max-width: 72ch; }
	header > p { color: var(--w-mute); }
	h1, h2, h3, p, ul { margin: 0; overflow-wrap: anywhere; }
	h1 { font: var(--w-t-display); }
	h2 { font: var(--w-t-title); }
	h3 { font: var(--w-t-subhead); }
	:is(h1, h2, .result):focus { outline: none; }
	:is(h1, h2, .result):focus-visible { outline: 2px solid var(--w-accent); outline-offset: 4px; }
	.columns { display: grid; grid-template-columns: 232px minmax(0, 1fr); gap: 40px; align-items: start; padding-top: 20px; border-top: var(--w-bw) solid var(--w-line-strong); }
	.tabs { display: grid; gap: 2px; position: sticky; top: 16px; }
	[role='tab'] { display: grid; gap: 1px; width: 100%; min-height: 48px; padding: 6px 12px; border: 0; border-radius: var(--radius-md); background: transparent; color: var(--w-text); text-align: start; font: inherit; cursor: pointer; }
	[role='tab']:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); }
	[role='tab'][aria-selected='true'] { background: var(--w-raise); }
	[role='tab']:focus-visible { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	:root[data-char='contrast'] [role='tab'][aria-selected='true'] { box-shadow: inset 0 0 0 1px var(--w-line-strong); }
	.name { font: var(--w-t-label); }
	.part-status, .note { color: var(--w-mute); font: var(--w-t-small); }
	.part-status.is-unsaved { color: var(--w-text); }
	.content { scroll-margin-top: 16px; }
	.content, [role='tabpanel'], .summary, form { display: grid; gap: 14px; min-width: 0; }
	[role='tabpanel'][hidden] { display: none; }
	fieldset { display: grid; gap: 8px; min-width: 0; margin: 0; padding: 18px 0 20px; border: 0; border-top: var(--w-bw) solid var(--w-line); }
	legend { float: left; width: 100%; padding: 0; font: var(--w-t-subhead); }
	fieldset > p:not(.warning, .problem) { max-width: 68ch; color: var(--w-mute); }
	.choices { display: grid; gap: 2px; margin: 4px -12px; }
	.choices label { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; min-height: 40px; box-sizing: border-box; padding: 6px 12px; border-radius: var(--radius-md); cursor: pointer; }
	.choices label > span:first-of-type { flex: 1 1 8rem; min-width: 0; }
	.choices label:hover { background: color-mix(in srgb, var(--w-raise) 70%, transparent); }
	.choices label.is-on { background: var(--w-raise); }
	.choices label:focus-within { outline: 2px solid var(--w-accent); outline-offset: -2px; }
	.choices input { flex: none; width: 16px; height: 16px; margin: 0; accent-color: var(--w-accent); }
	fieldset:disabled .choices label { cursor: not-allowed; opacity: 0.6; }
	.warning, .result, .leaving { padding: 12px 14px; border: var(--w-bw) solid var(--w-line-strong); border-radius: var(--radius-md); }
	.result, .leaving { display: grid; gap: 8px; }
	.result { border-color: var(--w-danger); }
	.problem { color: var(--w-danger); }
	.done { font: var(--w-t-label); }
	details { color: var(--w-mute); font: var(--w-t-small); }
	details p + p { margin-top: 8px; }
	summary { width: fit-content; min-height: 24px; color: var(--w-text); cursor: pointer; }
	.password { display: grid; gap: 6px; justify-items: start; padding-top: 14px; border-top: var(--w-bw) solid var(--w-line); }
	.password label { font: var(--w-t-label); }
	.password input { width: min(100%, 320px); }
	.buttons { display: flex; flex-wrap: wrap; gap: 8px; }
	.summary ul { display: grid; gap: 6px; padding-left: 20px; }
	@media (max-width: 760px) {
		.inner { padding: 20px 16px 40px; }
		.columns { grid-template-columns: minmax(0, 1fr); gap: 24px; }
		.tabs { position: static; }
		[role='tab'] { grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 10px; }
		.buttons:not(.leave) > :global(.w-btn) { flex: 1 1 100%; min-height: 44px; }
		.leave > :global(.w-btn) { flex: 1 1 auto; min-height: 44px; }
		.choices label { min-height: 44px; }
	}
</style>
