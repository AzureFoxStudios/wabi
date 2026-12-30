<script lang="ts">
	import { _ } from '$lib/i18n';
	import { activeTransfers, incomingFileOffers, isTerminalStatus, transferHistory, transfersTab, transferSize } from '$lib/fileTransfers';
	import {
		transferSettings,
		acceptFileTransfer,
		rejectFileTransfer,
		cancelTransfer,
		pauseTransfer,
		resumeTransfer,
		restartTransfer,
		type TransferSettings
	} from '$lib/p2pFileTransfer';
	import TransferCard from './TransferCard.svelte';
	import Icon from './ui/Icon.svelte';
	import Switch from './ui/Switch.svelte';
	import { serverMembers, users } from '$lib/presenceIdentity';

	$: incoming = $incomingFileOffers;
	$: active = $activeTransfers;
	$: history = $transferHistory;
	$: settings = $transferSettings;

	$: incomingCount = incoming.length;
	$: outgoing = active.filter((t) => t.direction === 'send');
	$: arriving = active.filter((t) => t.direction === 'receive');
	// A new offer brings its list forward once; after that the person chooses what to look at.
	let offersSeen = 0;
	$: {
		if (incomingCount > offersSeen && $transfersTab === 'active') $transfersTab = 'incoming';
		offersSeen = incomingCount;
	}
	$: tabs = [
		{ id: 'incoming', label: $_('transfer_center.incoming'), count: incomingCount },
		{ id: 'active', label: $_('transfer_center.active'), count: arriving.filter((t) => !isTerminalStatus(t.status)).length },
		{ id: 'outgoing', label: $_('transfer_center.outgoing'), count: outgoing.filter((t) => !isTerminalStatus(t.status)).length },
		{ id: 'history', label: $_('transfer_center.history'), count: 0 }
	] as const;
	$: shown = $transfersTab === 'active' ? arriving : $transfersTab === 'outgoing' ? outgoing : [];

	function accept(id: string) {
		void acceptFileTransfer(id);
		// That was the last one: what happens now is in the next list.
		if (!$incomingFileOffers.length) $transfersTab = 'active';
	}

	function handleSettingsChange(field: keyof TransferSettings, value: boolean | number) {
		transferSettings.update((s) => ({ ...s, [field]: value }));
	}

	/** Trusted senders by name; an id with no known person stays readable instead of a raw id. */
	function trustedName(id: string): string {
		const person = [...$serverMembers, ...$users].find((user) => String(user.dbUserId ?? '') === id || user.id === id || user.username === id);
		return person?.username || $_('transfer_center.someone');
	}
</script>

<div class="transfers">
	<div class="tabs" role="group" aria-label={$_('transfer_center.title')}>
		{#each tabs as tab (tab.id)}
			<button type="button" aria-pressed={$transfersTab === tab.id} on:click={() => ($transfersTab = tab.id)}>{tab.label}{#if tab.count > 0}<span class="w-count">{tab.count}</span>{/if}</button>
		{/each}
		<button type="button" class="w-ibtn w-ibtn--sm" aria-pressed={$transfersTab === 'settings'} on:click={() => ($transfersTab = 'settings')} title={$_('transfer_center.settings_title')} aria-label={$_('transfer_center.settings_title')}><Icon name="gear" size={16} /></button>
	</div>

	<div class="body">
		{#if $transfersTab === 'incoming'}
			{#if incomingCount > 0}<p class="none">{$_('transfer.ip_note')}</p>{/if}
			{#each incoming as offer (offer.id)}
				<article class="offer">
					<Icon name="file" size={16} />
					<div class="what">
						<strong title={offer.fileName}>{offer.fileName || $_('messages.file')}</strong>
						<span><b>{transferSize(offer.fileSize)}</b> {$_('transfer_center.from', { values: { name: offer.person.name } })}</span>
					</div>
					<div class="acts">
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => rejectFileTransfer(offer.id)} title={$_('transfer_center.decline_title')}>{$_('transfer_center.reject')}</button>
						<button type="button" class="w-btn w-btn--sm" on:click={() => accept(offer.id)} title={$_('transfer_center.accept_title')}>{$_('transfer_center.download')}</button>
					</div>
				</article>
			{:else}
				<p class="none">{$_('transfer_center.no_offers')}</p>
			{/each}
		{:else if $transfersTab === 'active' || $transfersTab === 'outgoing'}
			{#each shown as transfer (transfer.id)}
				<TransferCard {transfer} on:cancel={() => cancelTransfer(transfer.id)} on:pause={() => pauseTransfer(transfer.id)} on:resume={() => resumeTransfer(transfer.id)} on:restart={() => restartTransfer(transfer.id)} />
			{:else}
				<p class="none">{$transfersTab === 'active' ? $_('transfer_center.no_active') : $_('transfer_center.no_outgoing')}</p>
			{/each}
		{:else if $transfersTab === 'history'}
			{#each history as entry (entry.transfer.id + entry.completedAt)}
				<TransferCard transfer={entry.transfer} on:restart={() => restartTransfer(entry.transfer.id)} />
			{:else}
				<p class="none">{$_('transfer_center.no_history')}</p>
			{/each}
		{:else}
			<h3 class="w-kicker">{$_('transfer_center.settings_heading')}</h3>
			<div class="setting">
				<span id="transfer-ask">{$_('transfer_center.ask_before')}</span>
				<Switch labelledby="transfer-ask" checked={settings.askEveryTime} onchange={(on) => handleSettingsChange('askEveryTime', on)} />
			</div>
			<div class="setting">
				<span id="transfer-trusted">{$_('transfer_center.auto_trusted')}</span>
				<Switch labelledby="transfer-trusted" checked={settings.autoAcceptTrusted} onchange={(on) => handleSettingsChange('autoAcceptTrusted', on)} />
			</div>
			<label class="setting">
				<span>{$_('transfer_center.max_downloads')}</span>
				<input class="w-field" type="number" min="1" max="10" value={settings.maxSimultaneousDownloads} on:change={(e) => handleSettingsChange('maxSimultaneousDownloads', Math.max(1, Math.min(10, parseInt(e.currentTarget.value) || 1)))} />
			</label>
			<label class="setting">
				<span>{$_('transfer_center.max_uploads')}</span>
				<input class="w-field" type="number" min="1" max="10" value={settings.maxSimultaneousUploads} on:change={(e) => handleSettingsChange('maxSimultaneousUploads', Math.max(1, Math.min(10, parseInt(e.currentTarget.value) || 1)))} />
			</label>
			<p class="none">{$_('transfer_center.settings_note')}</p>

			<h3 class="w-kicker">{$_('transfer_center.trusted_title')}</h3>
			{#each settings.autoAcceptUsers as userId (userId)}
				<p class="setting" title={userId}>{trustedName(userId)}</p>
			{:else}
				<p class="none">{$_('transfer_center.trusted_empty')}</p>
			{/each}
		{/if}
	</div>
</div>

<style>
	.transfers {
		display: flex;
		flex-direction: column;
		height: 100%;
		min-height: 0;
		color: var(--w-text);
	}
	.tabs {
		display: flex;
		flex: none;
		align-items: center;
		gap: 14px;
		height: 40px;
		padding: 0 12px 0 20px;
		overflow-x: auto;
		border-bottom: var(--w-bw) solid var(--w-line);
		scrollbar-width: none;
	}
	.tabs > button:not(.w-ibtn) {
		display: inline-flex;
		flex: none;
		align-items: center;
		gap: 6px;
		height: 100%;
		padding: 0;
		border: 0;
		border-bottom: 2px solid transparent;
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	.tabs > button:not(.w-ibtn):hover {
		color: var(--w-text);
	}
	.tabs > button:not(.w-ibtn)[aria-pressed='true'] {
		border-bottom-color: var(--w-sig);
		color: var(--w-text);
	}
	.tabs > button:not(.w-ibtn):focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: -2px;
	}
	.tabs > .w-ibtn {
		margin-left: auto;
	}
	.body {
		flex: 1;
		min-height: 0;
		padding: 0 20px 20px;
		overflow-y: auto;
	}
	.none {
		margin: 0;
		padding: 16px 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.offer {
		display: grid;
		grid-template-columns: 16px minmax(0, 1fr);
		align-items: center;
		gap: 8px 10px;
		padding: 12px 0;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.offer > :global(svg) {
		color: var(--w-faint);
	}
	.what {
		display: grid;
		gap: 2px;
		min-width: 0;
	}
	.what strong {
		overflow: hidden;
		font: var(--w-t-label);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.what span {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.what b {
		margin-right: 4px;
		font: var(--w-t-mono);
	}
	.acts {
		display: flex;
		grid-column: 2;
		gap: 6px;
	}
	.acts .w-btn--quiet {
		order: 2;
	}
	h3 {
		margin: 0;
		padding: 20px 0 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
	}
	.setting {
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 16px;
		min-height: 52px;
		margin: 0;
		border-bottom: var(--w-bw) solid var(--w-line);
		font: var(--w-t-ui);
	}
	.setting input {
		width: 64px;
		font: var(--w-t-mono);
		text-align: center;
	}
</style>
