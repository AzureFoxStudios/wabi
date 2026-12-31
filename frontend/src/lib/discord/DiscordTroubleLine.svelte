<!-- What went wrong with the last thing that was asked, where it was asked. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { discord, loadDiscord } from './discordCompanion';
</script>

{#if $discord.trouble}
	<p class="trouble" role="alert">
		{$_(`discord.error_${$discord.trouble}`)}
		{#if $discord.trouble === 'no_answer' && !$discord.waiting}<button type="button" class="w-btn w-btn--sm" onclick={() => void loadDiscord()}>{$_('discord.again')}</button>{/if}
	</p>
{/if}

<style>
	.trouble {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		gap: 8px;
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-label);
		line-height: 1.5;
	}
</style>
