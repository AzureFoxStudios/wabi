<script lang="ts">
	/** The labels above the thread list. Each one is a switch; two that are on show threads with both. */
	import { _ } from '$lib/i18n';
	import { labelColor, sameLabel, type CountedLabel } from '$lib/forumLabels';
	import { inkFor } from '$lib/theme/identity';

	export let labels: CountedLabel[];
	export let chosen: string[];
	export let total: number;
	export let onChoose: (chosen: string[]) => void;

	/** So many fit above the list without pushing it away; the rest are one press further. */
	const FEW = 7;
	let all = false;

	$: isOn = (name: string) => chosen.some((other) => sameLabel(other, name));
	// A label that no thread has shows nothing, so it is offered only while it is on.
	$: useful = labels.filter((label) => label.count > 0 || isOn(label.name));
	$: shown = all || useful.length <= FEW + 1 ? useful : useful.filter((label, index) => index < FEW || isOn(label.name));
	$: hidden = useful.length - shown.length;

	function toggle(name: string) {
		onChoose(isOn(name) ? chosen.filter((other) => !sameLabel(other, name)) : [...chosen, name]);
	}
</script>

{#if useful.length > 0}
	<div class="forum-labels" role="group" aria-label={$_('forum_labels.filter')}>
		<button type="button" class="forum-label" aria-pressed={chosen.length === 0} on:click={() => onChoose([])}>
			{$_('forum_labels.all')} <span class="forum-label-count">{total}</span>
		</button>
		{#each shown as label (label.name.toLowerCase())}
			<button type="button" class="forum-label" aria-pressed={isOn(label.name)} title={label.about || undefined} on:click={() => toggle(label.name)}>
				<span class="forum-label-dot" style={$inkFor(labelColor(label.name))} aria-hidden="true"></span>
				<span class="forum-label-name">{label.name}</span>
				<span class="forum-label-count">{label.count}</span>
			</button>
		{/each}
		{#if hidden > 0}
			<button type="button" class="forum-label forum-label--more" on:click={() => (all = true)}>{$_('forum_labels.more', { values: { count: hidden } })}</button>
		{/if}
	</div>
{/if}
