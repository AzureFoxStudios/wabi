<!-- Settings › About › What's new: the change notes this build was made with. The newest update is open. -->
<script lang="ts">
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { markWhatsNewSeen } from '$lib/whatsNew/seen';
	import { NEXT, releaseDay } from '../../../../../shared/changeNotes';
	import ChangeNoteList from '../changes/ChangeNoteList.svelte';
	import SettingsFold from './SettingsFold.svelte';

	/** Owners and admins also get what whoever runs a server has to know. */
	let { hosts = false }: { hosts?: boolean } = $props();
	let held = $state.raw<typeof import('$lib/whatsNew/notes') | null>(null);
	let failed = $state(false);

	onMount(() => {
		import('$lib/whatsNew/notes').then((module) => { held = module; markWhatsNewSeen(); }, () => { failed = true; });
	});

	function label(id: string): string {
		if (id === NEXT) return $_('whats_new.next');
		const day = releaseDay(id)?.toLocaleDateString(undefined, { day: 'numeric', month: 'long', year: 'numeric' }) ?? id;
		const again = /^\d{4}-\d{2}-\d{2}-(\d+)$/.exec(id)?.[1];
		return again ? $_('whats_new.day_again', { values: { day, count: again } }) : day;
	}
	const shown = $derived((held?.releases ?? []).map((release) => ({ ...release, notes: release.notes.filter((note) => note.text || hosts) })).filter((release) => release.notes.length));
</script>

<section class="settings-block whats-new" aria-labelledby="whats-new-title">
	<h3 class="settings-block__title" id="whats-new-title">{$_('whats_new.title')}</h3>
	{#if failed}<p class="settings-block__hint" role="alert">{$_('whats_new.failed')}</p>
	{:else if held}
		{#each shown as release, index (release.id)}
			{#if index === 0}
				<p class="settings-block__hint">{label(release.id)}</p>
				<ChangeNoteList notes={release.notes} {hosts} pictureOf={held.pictureOf} pullRequestUrl={held.pullRequestUrl} />
			{:else}
				<SettingsFold id="whats-new-{release.id}" label={label(release.id)} state={String(release.notes.length)}>
					<ChangeNoteList notes={release.notes} {hosts} pictureOf={held.pictureOf} pullRequestUrl={held.pullRequestUrl} />
				</SettingsFold>
			{/if}
		{:else}<p class="settings-block__hint">{$_('whats_new.none')}</p>{/each}
	{/if}
</section>

<style>
	.whats-new :global(.changes) { margin: 12px 0 16px; }
</style>
