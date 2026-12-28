<script lang="ts">
	/** Choose the labels of a thread, or write a new one. */
	import { _ } from '$lib/i18n';
	import { MAX_THREAD_LABELS, labelColor, sameLabel, uniqueLabels } from '$lib/forumLabels';
	import { inkFor } from '$lib/theme/identity';

	export let options: string[];
	export let value: string[];
	export let labelledby: string;
	export let disabled = false;
	/** What stands in the field and was not added yet; whoever saves takes it along. */
	export let pending = '';

	$: shown = uniqueLabels([...options, ...value]);
	$: full = value.length >= MAX_THREAD_LABELS;
	$: isOn = (name: string) => value.some((other) => sameLabel(other, name));

	function toggle(name: string) {
		if (isOn(name)) value = value.filter((other) => !sameLabel(other, name));
		else if (!full) value = [...value, name];
	}

	function add() {
		// "bug" chooses the "Bug" that is there.
		const name = options.find((option) => sameLabel(option, pending)) ?? pending;
		if (!full) value = uniqueLabels([...value, name]);
		pending = '';
	}

	function onKey(event: KeyboardEvent) {
		if ((event.key !== 'Enter' && event.key !== ',') || event.ctrlKey || event.metaKey || event.isComposing) return;
		event.preventDefault();
		event.stopPropagation();
		add();
	}
</script>

<div class="forum-label-picker" role="group" aria-labelledby={labelledby}>
	{#each shown as name (name.toLowerCase())}
		<button type="button" class="forum-label" aria-pressed={isOn(name)} disabled={disabled || (full && !isOn(name))} on:click={() => toggle(name)}>
			<span class="forum-label-dot" style={$inkFor(labelColor(name))} aria-hidden="true"></span>
			<span class="forum-label-name">{name}</span>
		</button>
	{/each}
	{#if full}
		<span class="forum-label-hint">{$_('forum_labels.max', { values: { max: MAX_THREAD_LABELS } })}</span>
	{:else}
		<input
			type="text"
			class="w-field w-field--chrome forum-label-input"
			maxlength="40"
			placeholder={$_('forum_labels.new_placeholder')}
			aria-label={$_('forum_labels.new_label')}
			bind:value={pending}
			{disabled}
			on:keydown={onKey}
		/>
		{#if pending.trim()}<button type="button" class="w-btn w-btn--sm" {disabled} on:click={add}>{$_('forum_labels.add')}</button>{/if}
	{/if}
</div>
