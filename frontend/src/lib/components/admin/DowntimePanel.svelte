<script lang="ts">
	/** Server Center › Server health, for the owner: tell everyone that the server goes down for an update. */
	import { _ } from '$lib/i18n';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import { clockTime, downtime, setDowntime } from '$lib/downtime';
	import { connected } from '$lib/socketConnectionState';
	import Select from '$lib/components/ui/Select.svelte';

	let lead = $state('5');
	let gap = $state('5');
	let busy = $state(false);
	let failed = $state(false);
	const choices = (minutes: number[]) => minutes.map((count) => ({ value: String(count), label: $_('downtime.minutes', { values: { count } }) }));

	async function send(plan: { inSeconds: number; forSeconds: number } | null) {
		const server = $activeServerUrl;
		busy = true;
		failed = false;
		try {
			const response = await fetch(`${server}/api/downtime`, {
				method: plan ? 'PUT' : 'DELETE',
				credentials: 'include',
				headers: { Authorization: `Bearer ${getAuthToken(server)}`, 'Content-Type': 'application/json' },
				body: plan ? JSON.stringify(plan) : undefined
			});
			if (!response.ok) throw new Error(`/api/downtime answered ${response.status}`);
			const { downtime: notice } = await response.json();
			if (server === $activeServerUrl) setDowntime(notice);
		} catch (error) {
			console.error('[downtime]', error);
			failed = true;
		} finally {
			busy = false;
		}
	}
</script>

<section class="sc-panel" aria-labelledby="downtime-heading">
	<h2 id="downtime-heading">{$_('downtime.heading')}</h2>
	<p class="hint">{$_('downtime.hint')}</p>
	{#if $downtime}
		<p class="told" role="status">{$_('downtime.told', { values: { start: clockTime($downtime.startsAt), end: clockTime($downtime.backBy) } })}</p>
		<div class="plan">
			<button type="button" class="w-btn" disabled={busy || !$connected} onclick={() => send(null)}>{$_('downtime.take_back')}</button>
		</div>
	{:else}
		<div class="plan">
			<Select label={$_('downtime.lead')} options={choices([1, 2, 5, 10, 30, 60])} bind:value={lead} disabled={busy} />
			<Select label={$_('downtime.gap')} options={choices([2, 5, 15, 30, 60, 120])} bind:value={gap} disabled={busy} />
			<button type="button" class="w-btn w-btn--primary" disabled={busy} onclick={() => send({ inSeconds: Number(lead) * 60, forSeconds: Number(gap) * 60 })}>{$_('downtime.tell')}</button>
		</div>
	{/if}
	{#if failed}<p class="failed" role="alert">{$_('downtime.failed')}</p>{/if}
</section>

<style>
	.hint {
		max-width: 68ch;
		margin: 4px 0 12px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.told {
		margin: 0 0 12px;
		font: var(--w-t-label);
	}
	.plan {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
	}
	.failed {
		margin: 12px 0 0;
		color: var(--w-danger);
		font: var(--w-t-small);
	}
</style>
