<script lang="ts">
	/**
	 * Admin › Rules overview: every rule of the server with its present value, its default, who may
	 * change it and where. It only reads (`$lib/serverRulesView` turns the answer into rows); each
	 * rule is changed on its own page. The host mounts it anew for another server, account or role.
	 */
	import { onMount } from 'svelte';
	import { get } from 'svelte/store';
	import { _ } from '$lib/i18n';
	import { activeServerUrl } from '$lib/serverUrl';
	import { authSessionGeneration, getAuthToken } from '$lib/authSession';
	import { tryRefresh } from '$lib/api/authRefresh';
	import { fetchServerRules } from '$lib/api/serverRules';
	import type { AdminSection } from '$lib/adminNavigation';
	import { createServerRulesLoader, EMPTY_SERVER_RULES, fileFixKeys, homeKeys, ruleLink, serverRuleGroups, type RuleLink } from '$lib/serverRulesView';
	import DamagedFileNotice from './DamagedFileNotice.svelte';
	import LoadLine from '../ui/LoadLine.svelte';
	import Notice from '../ui/Notice.svelte';
	import Skeleton from '../ui/Skeleton.svelte';

	let { role, onNavigate, onReviewSetup }: {
		role: string;
		onNavigate: (section: AdminSection) => void;
		/** Opens the owner's first-time set-up again. Only the owner gets the button. */
		onReviewSetup?: () => void;
	} = $props();

	const server = get(activeServerUrl);
	const generation = authSessionGeneration(server);
	let page = $state.raw(EMPTY_SERVER_RULES);
	const groups = $derived(page.rules ? serverRuleGroups(page.rules, role) : []);
	const problems = $derived(groups.some((group) => group.rows.some((row) => row.stateKey)));
	const readAt = $derived(page.readAt ? new Date(page.readAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '');

	const loader = createServerRulesLoader({
		read: async (signal) => {
			const token = getAuthToken(server);
			return token ? fetchServerRules(server, token, signal) : null;
		},
		refreshSignIn: () => tryRefresh(server),
		isCurrentSession: () => authSessionGeneration(server) === generation,
		onChange: (next) => { page = next; }
	});

	onMount(() => {
		const read = () => { if (!document.hidden) void loader.refresh(); };
		void loader.refresh();
		const timer = setInterval(read, 30_000);
		document.addEventListener('visibilitychange', read);
		// A rule may have been changed in Settings, which opens on top of this page.
		window.addEventListener('wabi:settings-closed', read);
		return () => {
			loader.dispose();
			clearInterval(timer);
			document.removeEventListener('visibilitychange', read);
			window.removeEventListener('wabi:settings-closed', read);
		};
	});

	/** The first key that has words. */
	function say(keys: string[], values?: Record<string, string>): string {
		for (const key of keys) {
			const text = $_(key, values ? { values } : undefined);
			if (text && text !== key) return text;
		}
		return keys[keys.length - 1];
	}
	const told = (value: { number: number } | { keys: string[] }) => ('number' in value ? value.number.toLocaleString() : say(value.keys));

	function open(link: RuleLink): void {
		if (link?.to === 'admin') onNavigate(link.section);
		else if (link) window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: link.tab } }));
	}
</script>

{#snippet place(home: string, link: RuleLink, name: string)}
	{#if link}
		<button type="button" class="w-btn w-btn--sm" aria-label={$_('rules_overview.open_for', { values: { place: say(homeKeys(home)), rule: name } })} onclick={() => open(link)}>{say(homeKeys(home))}</button>
	{:else}
		<span class="place">{say(homeKeys(home))}</span>
	{/if}
{/snippet}

<section class="rules" aria-label={$_('admin_nav.rules')} aria-busy={page.busy}>
	<div class="top">
		<p>{$_('rules_overview.intro')}</p>
		<div class="actions">
			{#if role === 'owner' && onReviewSetup}<button type="button" class="w-btn w-btn--sm" onclick={onReviewSetup}>{$_('owner_setup.review_button')}</button>{/if}
			<button type="button" class="w-btn w-btn--sm" onclick={() => void loader.refresh()}>{$_('yt.refresh')}</button>
		</div>
	</div>
	<LoadLine active={page.busy} label={$_('rules_overview.loading')} />

	{#if page.state === 'loading'}
		<Skeleton variant="row" rows={8} label={$_('rules_overview.loading')} />
	{:else if page.state === 'access_lost'}
		<Notice title={$_('admin_stage.access_lost')} />
	{:else if page.state === 'unsupported'}
		<Notice tone="info" title={$_('rules_overview.unsupported')} />
	{:else if page.state === 'error'}
		<Notice title={$_('rules_overview.load_failed')} text={page.dropped ? $_('rules_overview.no_usable_rows', { values: { count: page.dropped } }) : $_('rules_overview.load_failed_text')} retryLabel={$_('common.retry')} onretry={() => void loader.refresh()} />
	{/if}

	{#if page.rules}
		{#if page.state === 'stale'}
			<Notice title={$_('rules_overview.stale')} text={$_('rules_overview.last_read', { values: { time: readAt } })} retryLabel={$_('common.retry')} onretry={() => void loader.refresh()} />
		{:else}
			<p class="quiet">{$_('rules_overview.last_read', { values: { time: readAt } })}</p>
			{#if page.dropped}<p class="quiet">{$_('rules_overview.some_dropped', { values: { count: page.dropped } })}</p>{/if}
		{/if}
		{#each page.rules.unreadableFiles as file (file)}
			<DamagedFileNotice {file} advice={say(fileFixKeys(file))} {server} isGone={page.rules.startAgainFiles.includes(file)} mayStartAgain={role === 'owner' && page.rules.startAgainFiles.includes(file)} onDone={() => void loader.refresh()} />
		{/each}
		{#if problems && !page.rules.unreadableFiles.length}
			<Notice tone="warn" title={$_('rules_overview.some_not_read')} />
		{/if}

		{#each groups as group (group.id)}
			<section aria-labelledby={`rules-${group.id}`}>
				<h2 id={`rules-${group.id}`}>{say([group.titleKey, 'rules_overview.group_other'])}</h2>
				<ul class="w-srows">
					{#each group.rows as row (row.id)}
						{@const name = say(row.labelKeys, { id: row.id })}
						<li class="w-srow" data-rule={row.id}>
							<div class="w-srow__text">
								<p class="w-srow__label">{name}</p>
								<p class="value">
									<strong>{told(row.value)}</strong>
									{#if row.count !== null}<span>{$_('rules_overview.filter_count', { values: { count: row.count } })}</span>{/if}
									{#if row.until}<span>{$_('rules_overview.until', { values: { time: new Date(row.until).toLocaleString() } })}</span>{/if}
									{#if row.changed}<span class="w-tag">{$_('rules_overview.changed')}</span>{/if}
								</p>
								{#each row.blockedByKeys as keys (keys[0])}<p class="note">{say(keys)}</p>{/each}
								{#if row.stateKey}<p class="problem">{$_(row.stateKey)}</p>{/if}
								<p class="w-srow__hint">{$_('rules_overview.default', { values: { value: told(row.default) } })} · {$_(row.whoKey)}{#if row.youKey}{' '}{$_(row.youKey)}{/if}</p>
							</div>
							<div class="w-srow__control">{@render place(row.home, row.link, name)}</div>
						</li>
					{/each}
				</ul>
			</section>
		{/each}

		{#if page.rules.elsewhere.length}
			<section aria-labelledby="rules-elsewhere">
				<h2 id="rules-elsewhere">{$_('rules_overview.elsewhere')}</h2>
				<p class="quiet">{$_('rules_overview.elsewhere_text')}</p>
				<ul class="w-srows">
					{#each page.rules.elsewhere as item (item.id)}
						{@const name = say([`rules_overview.other_${item.id}`, 'rules_overview.rule_unknown'], { id: item.id })}
						<li class="w-srow">
							<div class="w-srow__text">
								<p class="w-srow__label">{name}</p>
								<p class="w-srow__hint">{$_(`rules_overview.reason_${item.reason}`)}</p>
							</div>
							<div class="w-srow__control">{@render place(item.home, ruleLink(item.home, role), name)}</div>
						</li>
					{/each}
				</ul>
			</section>
		{/if}
	{/if}
</section>

<style>
	.rules { display: grid; gap: 16px; }
	.rules > section { display: grid; gap: 6px; }
	.top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 10px 24px; }
	.top p { flex: 1 1 260px; max-width: 70ch; }
	.actions { display: flex; flex-wrap: wrap; gap: 8px; }
	p { margin: 0; color: var(--w-text); overflow-wrap: anywhere; }
	h2 { margin: 12px 0 0; color: var(--w-text); font: var(--w-t-heading); }
	ul { margin: 0; padding: 0; list-style: none; }
	.quiet, .note, .problem, .place { color: var(--w-mute); font: var(--w-t-small); }
	.value { display: flex; flex-wrap: wrap; align-items: baseline; gap: 4px 10px; }
	.note { color: var(--w-text); }
	.problem { color: var(--w-danger); }
	.w-srow__hint { margin-top: 2px; }
	.place { max-width: 22ch; text-align: right; }
	@media (max-width: 720px) {
		.w-srow { grid-template-columns: minmax(0, 1fr); row-gap: 8px; }
		.w-srow__control { justify-content: flex-start; }
		.w-srow__control .w-btn { max-width: 100%; height: auto; min-height: 34px; white-space: normal; text-align: left; }
		.place { max-width: none; text-align: left; }
	}
</style>
