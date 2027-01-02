<!-- What is being made, what stands, and what went wrong. Also how far it got, for somebody who comes back to it. The buttons are in the bar of FirstSteps.svelte. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Switch from '$lib/components/ui/Switch.svelte';
	import type { Standing, Trouble } from './build';
	import { windowsLit, worksOf, type Plan, type Work } from './plan';

	let { plan, now, trouble, server, standing = null, beside = $bindable(false) }: {
		plan: Plan; now: Work | null; trouble: Trouble | null; server: string;
		/** They came back: nothing goes on before they say so. */
		standing?: Standing | null;
		/** Make the planned channels although there are others by now. */
		beside?: boolean;
	} = $props();
	const uid = $props.id();
	const works = $derived(worksOf(plan.answers));
	const settled = (work: Work) => plan.done.includes(work) || !!plan.kept?.includes(work);
	const done = $derived(works.filter(settled).length);
	/** What they should know about a part before it goes on, or why it doesn't. */
	const note = (work: Work): string => plan.kept?.includes(work) ? $_('first_steps.kept') : work === 'rooms' && plan.one ? $_('first_steps.one_instead') : plan.left?.includes(work) ? $_('first_steps.left_out')
		: !standing || settled(work) ? '' : work === 'door' && plan.answers.door !== 'open' ? $_('first_steps.door_open_now') : work === 'rooms' && standing.halfMade ? $_('first_steps.half_made') : '';
	const named = (work: Work): string => $_(`first_steps.work_${work}`, { values: {
		count: work === 'rooms' ? windowsLit(plan.answers) : plan.answers.rules.length, door: $_(`first_steps.door_${plan.answers.door}`)
	} });
</script>

<h1 tabindex="-1">{$_(trouble?.why === 'owned' ? 'first_steps.owned_title' : trouble || standing ? 'first_steps.stuck_title' : 'first_steps.building_title', { values: { name: plan.answers.place.trim() } })}</h1>
{#if trouble?.why === 'owned'}
	<p class="sub" role="alert">{$_('first_steps.owned_text', { values: { server } })}</p>
{:else}
	<p class="sub">{$_(standing ? 'first_steps.stopped_text' : trouble ? (plan.done.length ? 'first_steps.stuck_text' : 'first_steps.stuck_text_none') : 'first_steps.building_text')}</p>
	<div class="bar" aria-hidden="true"><i style:width="{(done / works.length) * 100}%"></i></div>
	<ul>
		{#each works as work (work)}
			{@const made = settled(work)}{@const more = note(work)}{@const stuck = trouble?.at === work}
			<li class:made class:stuck class:now={now === work}>
				<span class="mark">{#if made}<Icon name="check" size={18} stroke={2.2} />{:else if stuck}<Icon name="warn" size={18} />{:else if now === work}<i class="spins"></i>{/if}</span>
				<span>{named(work)}{#if more}<small>{more}</small>{/if}<span class="sr-only">{made ? $_('first_steps.work_made') : stuck ? $_('first_steps.work_stuck') : ''}</span></span>
			</li>
		{/each}
	</ul>
	{#if standing?.others}
		<div class="beside"><Switch id="{uid}-beside" labelledby="{uid}-beside-label" describedby="{uid}-beside-text" bind:checked={beside} /><label for="{uid}-beside"><span id="{uid}-beside-label">{$_('first_steps.beside', { values: { count: windowsLit(plan.answers) } })}</span><small id="{uid}-beside-text">{$_('first_steps.beside_text', { values: { count: standing.others } })}</small></label></div>
	{/if}
	<div role="alert">
		{#if trouble}<p class="wrong">{$_(`first_steps.trouble_${trouble.why}`)}</p>
			{#if trouble.at === 'door' && plan.answers.door !== 'open'}<p class="wrong">{$_('first_steps.trouble_door')}</p>{/if}{/if}
	</div>
{/if}

<style>
	.bar { height: 6px; max-width: 420px; margin: 0 0 18px; overflow: hidden; border-radius: 6px; background: var(--w-raise); }
	.bar i { display: block; height: 100%; border-radius: 6px; background: var(--w-accent); transition: width 0.4s var(--w-ease, ease-out); }
	small { display: block; color: var(--w-mute); font: var(--w-t-small); }
	.beside { display: flex; align-items: flex-start; gap: 12px; max-width: 420px; margin-top: 14px; }
	.beside label { cursor: pointer; }
	ul { display: grid; max-width: 420px; margin: 0; padding: 0; list-style: none; }
	li { display: grid; grid-template-columns: 30px minmax(0, 1fr); align-items: center; min-height: 42px; color: var(--w-mute); overflow-wrap: anywhere; }
	:is(.made, .now, .stuck) { color: var(--w-text); }
	.mark { display: flex; }
	.made .mark { color: var(--w-ok, var(--w-accent)); }
	.stuck .mark { color: var(--w-danger); }
	.spins { width: 16px; height: 16px; box-sizing: border-box; border: 2px solid var(--w-line-strong); border-top-color: var(--w-accent); border-radius: 50%; animation: spin 0.8s linear infinite; }
	@keyframes spin { to { transform: rotate(1turn); } }
	.wrong { max-width: 52ch; margin: 16px 0 0; color: var(--w-danger); text-wrap: pretty; }
</style>
