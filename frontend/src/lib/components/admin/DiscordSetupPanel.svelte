<script lang="ts">
	/** Server Center › Discord, for the owner: is it set up, and the three steps that set it up. */
	import { onMount } from 'svelte';
	import { _ } from '$lib/i18n';
	import { activeServerUrl } from '$lib/serverUrl';
	import { copyToClipboard } from '$lib/shareToChannel';
	import { toast } from '$lib/toast';
	import Icon from '$lib/components/ui/Icon.svelte';
	import DiscordTroubleLine from '$lib/discord/DiscordTroubleLine.svelte';
	import { discord, loadDiscord } from '$lib/discord/discordCompanion';
	import { DISCORD_APPLICATIONS, discordSettings, returnAddress } from '$lib/discord/discordLinks';

	const status = $derived($discord.status);
	const address = $derived(status?.redirectUri || returnAddress($activeServerUrl || location.origin));
	const settings = $derived(discordSettings(address));

	onMount(() => void loadDiscord());

	async function copy(text: string): Promise<void> {
		try {
			await copyToClipboard(text);
			toast($_('discord.copied'));
		} catch {
			toast($_('discord.copy_failed'), { tone: 'error' });
		}
	}
</script>

<section class="sc-panel" aria-labelledby="discord-setup-heading">
	{#if status}
		<h2 id="discord-setup-heading">{status.configured ? $_('discord.setup_on') : $_('discord.setup_off')}</h2>
		<p>{status.configured ? $_('discord.setup_on_body') : $_('discord.setup_off_body')}</p>
	{:else}
		<h2 id="discord-setup-heading">Discord</h2>
		<DiscordTroubleLine />
	{/if}
</section>
{#if status}
	<section class="sc-panel" aria-labelledby="discord-steps-heading">
		<h2 id="discord-steps-heading">{$_('discord.setup_how')}</h2>
		<ol>
			<li>
				<p>{$_('discord.setup_make')}</p>
				<a class="w-btn w-btn--sm" href={DISCORD_APPLICATIONS} target="_blank" rel="noopener noreferrer">{$_('discord.setup_make_open')} <Icon name="externalLink" size={14} /></a>
			</li>
			<li>
				<p>{$_('discord.setup_address')}</p>
				<pre>{address}</pre>
				<button type="button" class="w-btn w-btn--sm" onclick={() => copy(address)}><Icon name="copy" size={14} /> {$_('discord.setup_address_copy')}</button>
			</li>
			<li>
				<p>{$_('discord.setup_settings')}</p>
				<pre>{settings}</pre>
				<button type="button" class="w-btn w-btn--sm" onclick={() => copy(settings)}><Icon name="copy" size={14} /> {$_('discord.setup_settings_copy')}</button>
			</li>
		</ol>
		<p>{$_('discord.setup_secret')}</p>
		<p>{$_('discord.setup_https')}</p>
	</section>
{/if}

<style>
	ol {
		display: grid;
		gap: 20px;
		margin: 0;
		padding-left: 1.4em;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	li p {
		margin: 0 0 8px;
		max-width: 68ch;
		line-height: 1.55;
	}
	pre {
		margin: 0 0 8px;
		padding: 10px 12px;
		border: var(--w-bw) solid var(--w-line);
		border-radius: calc(6px * var(--w-rs, 1));
		color: var(--w-text);
		font: var(--w-t-mono);
		line-height: 1.6;
		white-space: pre-wrap;
		overflow-wrap: anywhere;
	}
</style>
