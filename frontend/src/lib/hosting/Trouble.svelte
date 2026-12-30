<!-- What went wrong, in a sentence, and what the computer said folded below it. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import Icon from '$lib/components/ui/Icon.svelte';
	import type { Problem } from './plainProblem';

	let { problem }: { problem: Problem | null } = $props();
	let open = $state(false);
</script>

{#if problem}
	<div class="w-notice" role="alert"><Icon name="alert" /><div>
		<p class="w-notice__text">{$_(problem.text)}</p>
		{#if problem.detail}
			<button type="button" class="w-disclosure" aria-expanded={open} onclick={() => (open = !open)}><Icon name="chevRight" size={14} />{$_('host_page.computer_says')}</button>
			{#if open}<p class="w-disclosure__body host-detail">{problem.detail}</p>{/if}
		{/if}
	</div></div>
{/if}
