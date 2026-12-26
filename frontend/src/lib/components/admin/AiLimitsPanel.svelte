<script lang="ts">
	/** Server Center › AI: what is left of your own AI subscriptions, as your computer last said. */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { limitName, limitWindow, loadAiLimits, type AiLimits, type AiLimitWindow } from '$lib/aiLimits';
	import { getAuthToken, onAuthSessionCleared } from '$lib/authSession';
	import { activeServerUrl, getServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';

	const uid = $props.id();
	let limits = $state.raw<AiLimits | null>(null);
	let loading = $state(true);
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null]));

	async function load(place: string) {
		const found = await loadAiLimits(getServerUrl(), getAuthToken(getServerUrl()));
		if (place !== realm) return;
		limits = found; loading = false;
	}
	$effect(() => {
		const place = realm;
		limits = null; loading = true;
		void load(place);
		const timer = setInterval(() => { if (!document.hidden) void load(place); }, 30_000);
		return () => clearInterval(timer);
	});
	onMount(() => onAuthSessionCleared(() => { limits = null; }));

	/** With the date when a weekday alone could mean today or a week from now. */
	const when = (at: number) => new Date(at).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', ...(Math.abs(at - Date.now()) > 72_000_000 ? { day: 'numeric', month: 'short' } : {}) });
	function title(window: AiLimitWindow): string {
		const { key, hours, model } = limitWindow(window);
		const name = key === 'other' ? '' : $_(`ai_limits.${key}`, { values: { hours } });
		return [name, model].filter(Boolean).join(' · ');
	}
</script>

<section class="sc-panel" aria-labelledby="{uid}-title">
	<h2 id="{uid}-title">{$_('ai_limits.title')}</h2>
	{#if loading}
		<p role="status">{$_('server_ai.loading')}</p>
	{:else if !limits}
		<p>{$_('ai_limits.unread')}</p>
	{:else if !limits.providers.length}
		<p>{$_('ai_limits.none')}</p>
	{:else}
		{#if !limits.computerConnected}<p role="status">{$_('ai_limits.away')}</p>{/if}
		{#each limits.providers as entry (entry.provider)}
			<h3>{limitName(entry.provider)} <span>{$_('ai_limits.seen', { values: { time: when(entry.checkedAtMillis) } })}</span></h3>
			<ul>
				{#each entry.windows as window (window.id)}
					<li>
						<span>{title(window)}</span>
						{#if window.leftPercent === null}
							<span class="amount">{$_('ai_limits.unknown')}</span>
						{:else}
							<meter min="0" max="100" low="10" high="25" optimum="100" value={window.leftPercent} aria-label="{limitName(entry.provider)}, {title(window)}"></meter>
							<span class="amount">{$_('ai_limits.left', { values: { percent: Math.round(window.leftPercent) } })}{#if window.resetsAtMillis}{' · '}{$_('ai_limits.resets', { values: { time: when(window.resetsAtMillis) } })}{/if}</span>
						{/if}
					</li>
				{/each}
			</ul>
		{/each}
		<p class="apart">{$_('ai_limits.apart')}</p>
	{/if}
</section>

<style>
	p, h3 span, .amount { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	h3 { margin: 12px 0 6px; font: var(--w-t-label); }
	ul { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
	li { display: grid; grid-template-columns: minmax(6rem, 9rem) minmax(4rem, 10rem) minmax(0, 1fr); gap: 10px; align-items: center; font: var(--w-t-small); }
	li > .amount:nth-child(2) { grid-column: 2 / -1; }
	.apart { margin-top: 12px; }
	meter { width: 100%; }
	@media (max-width: 640px) {
		li { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
		li > .amount { grid-column: 1 / -1; }
	}
</style>
