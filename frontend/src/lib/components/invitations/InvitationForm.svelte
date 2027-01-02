<!-- A new invitation: for whom, how many, how long, and a role. Ticked roles get a link each. -->
<script lang="ts">
	import { _, currentLocale } from '$lib/i18n';
	import { PEOPLE, TIMES, type People, type Time, type Wish } from '$lib/invitations';
	import { listedRoles } from '$lib/serverRoles';
	import Icon from '../ui/Icon.svelte';
	import InvitationPick from './InvitationPick.svelte';

	let { busy, ahead = 0, onmake }: { busy: boolean; /** By how much the server's clock is ahead of this one. */ ahead?: number; onmake: (wishes: Wish[]) => void } = $props();

	const uid = $props.id();
	let whom = $state('');
	let people = $state<People>('1');
	let time = $state<Time>('168');
	let picked = $state<string[]>([]);
	let roles = $state(false);

	const peopleOptions = $derived(PEOPLE.map((value) => ({ value, label: $_(value === 'all' ? 'invitations.no_limit' : 'invitations.people', { values: { count: Number(value) || 0 } }) })));
	const timeOptions = $derived(TIMES.map((value) => ({ value, label: $_(`invitations.time_${value}`) })));
	const until = $derived(new Date(Date.now() + ahead + Number(time) * 3600_000).toLocaleString($currentLocale ?? undefined, { dateStyle: 'medium', timeStyle: 'short' }));
	const there = $derived(picked.filter((id) => $listedRoles.some((role) => role.id === id)));

	function make(event: SubmitEvent) {
		event.preventDefault();
		const wish = { whom, people, time };
		onmake(there.length ? there.map((roleId) => ({ ...wish, roleId })) : [wish]);
	}
</script>

<form onsubmit={make}>
	<fieldset disabled={busy}>
		<div class="whom">
			<label class="w-label" for="{uid}-whom">{$_('invitations.whom')}</label>
			<input class="w-field" id="{uid}-whom" bind:value={whom} maxlength="80" autocomplete="off" placeholder={$_('invitations.whom_example')} aria-describedby="{uid}-whom-foot" />
			<p class="w-field-foot" id="{uid}-whom-foot"><span class="w-field-hint">{$_('invitations.whom_hint')}</span></p>
		</div>
		<div class="picks">
			<InvitationPick id="{uid}-people" label={$_('invitations.how_many')} kind="people" options={peopleOptions} bind:value={people} disabled={busy} />
			<InvitationPick id="{uid}-time" label={$_('invitations.how_long')} kind="days" options={timeOptions} bind:value={time} disabled={busy} />
		</div>
		{#if people === 'all'}<p class="hint">{time === 'forever' ? $_('invitations.no_limit_hint') : $_('invitations.no_limit_until', { values: { time: until } })}</p>{/if}
		{#if $listedRoles.length}
			<button type="button" class="w-disclosure" aria-expanded={roles} aria-controls={roles ? `${uid}-roles` : undefined} onclick={() => (roles = !roles)}>
				<Icon name="chevRight" size={16} />{there.length ? $_('invitations.roles_picked', { values: { count: there.length } }) : $_('invitations.roles')}
			</button>
			{#if roles}
				<div class="roles" id="{uid}-roles" role="group" aria-label={$_('invitations.roles')}>
					<p class="hint">{$_('invitations.roles_hint')}</p>
					{#each $listedRoles as role (role.id)}
						<label><input type="checkbox" class="w-check" value={role.id} bind:group={picked} />{role.name}</label>
					{/each}
				</div>
			{/if}
		{/if}
		<button class="w-btn w-btn--primary" aria-busy={busy}>{$_('invitations.make', { values: { count: Math.max(1, there.length) } })}</button>
	</fieldset>
</form>

<style>
	fieldset { display: grid; gap: 14px; min-width: 0; margin: 0; padding: 0; border: 0; }
	fieldset > .w-btn { justify-self: start; }
	.whom { max-width: 420px; }
	.whom input { width: 100%; }
	.picks { display: flex; flex-wrap: wrap; gap: 12px 24px; }
	.roles { display: flex; flex-wrap: wrap; gap: 6px 16px; max-height: 220px; overflow-y: auto; }
	.roles label { display: inline-flex; align-items: center; gap: 6px; min-height: 32px; }
	.roles .hint { flex-basis: 100%; }
	.hint { margin: 0; color: var(--w-mute); font: var(--w-t-small); }
	@media (pointer: coarse) { .roles label { min-height: 44px; } }
</style>
