<script lang="ts">
	import { _ } from '$lib/i18n';
	import {
		activeTransfers,
		incomingFileOffers,
		transferHistory,
		transferSettings,
		acceptFileTransfer,
		rejectFileTransfer,
		cancelTransfer,
		pauseTransfer,
		resumeTransfer,
		restartTransfer,
		type IncomingFileOffer,
		type TransferSettings
	} from '$lib/p2pFileTransfer';
	import TransferCard from './TransferCard.svelte';
	import Icon from './ui/Icon.svelte';
	import Switch from './ui/Switch.svelte';
	import { getSocket } from '$lib/socket';
	import { showToast } from '$lib/toast';
	import { serverMembers, users } from '$lib/presenceIdentity';

	let activeTab: 'incoming' | 'active' | 'outgoing' | 'history' | 'settings' = 'incoming';

	$: incoming = $incomingFileOffers;
	$: active = $activeTransfers;
	$: history = $transferHistory;
	$: settings = $transferSettings;

	$: incomingCount = incoming.length;
	$: activeCount = active.filter(
		(t) => t.status !== 'complete' && t.status !== 'cancelled' && t.status !== 'failed'
	).length;
	$: outgoing = active.filter((t) => t.direction === 'send');
	$: activeQueue = active.filter(
		(t) =>
			t.direction === 'receive' &&
			t.status !== 'complete' &&
			t.status !== 'cancelled' &&
			t.status !== 'failed'
	);
	// A new offer brings its list forward once; after that the person chooses what to look at.
	let offersSeen = 0;
	$: {
		if (incomingCount > offersSeen && activeTab === 'active') activeTab = 'incoming';
		offersSeen = incomingCount;
	}
	$: tabs = [
		{ id: 'incoming', label: $_('transfer_center.incoming'), count: incomingCount },
		{ id: 'active', label: $_('transfer_center.active'), count: activeCount },
		{ id: 'outgoing', label: $_('transfer_center.outgoing'), count: 0 },
		{ id: 'history', label: $_('transfer_center.history'), count: 0 }
	] as const;
	$: shown = activeTab === 'active' ? activeQueue : activeTab === 'outgoing' ? outgoing : [];

	function formatBytes(bytes: number): string {
		if (bytes === 0) return '0 B';
		const units = ['B', 'KB', 'MB', 'GB', 'TB'];
		const i = Math.floor(Math.log(bytes) / Math.log(1024));
		const val = bytes / Math.pow(1024, i);
		return `${val.toFixed(i > 0 ? 1 : 0)} ${units[i]}`;
	}

	async function handleAccept(offer: IncomingFileOffer) {
		const socket = getSocket();
		if (!socket) return;
		try {
			await acceptFileTransfer(socket, offer.transferId);
		} catch (error) {
			// e.g. a web engine without WebRTC: say why instead of failing silently.
			showToast(error instanceof Error ? error.message : String(error), 'warning');
		}
	}

	function handleReject(offer: IncomingFileOffer) {
		rejectFileTransfer(offer.transferId);
	}

	function handleCancel(transferId: string) {
		cancelTransfer(transferId);
	}

	function handlePause(transferId: string) {
		pauseTransfer(transferId);
	}

	function handleResume(transferId: string) {
		resumeTransfer(transferId);
	}

	function handleRestart(transferId: string) {
		restartTransfer(transferId, getSocket());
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
			<button type="button" aria-pressed={activeTab === tab.id} on:click={() => (activeTab = tab.id)}>{tab.label}{#if tab.count > 0}<span class="w-count">{tab.count}</span>{/if}</button>
		{/each}
		<button type="button" class="w-ibtn w-ibtn--sm" aria-pressed={activeTab === 'settings'} on:click={() => (activeTab = 'settings')} title={$_('transfer_center.settings_title')} aria-label={$_('transfer_center.settings_title')}><Icon name="gear" size={16} /></button>
	</div>

	<div class="body">
		{#if activeTab === 'incoming'}
			{#each incoming as offer (offer.transferId)}
				<article class="offer">
					<Icon name="file" size={16} />
					<div class="what">
						<strong title={offer.fileName}>{offer.fileName}</strong>
						<span><b>{formatBytes(offer.fileSize)}</b> {$_('transfer_center.from', { values: { name: offer.senderUsername } })}</span>
					</div>
					<div class="acts">
						<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={() => handleReject(offer)} title={$_('transfer_center.decline_title')}>{$_('transfer_center.reject')}</button>
						<button type="button" class="w-btn w-btn--sm" on:click={() => handleAccept(offer)} title={$_('transfer_center.accept_title')}>{$_('transfer_center.download')}</button>
					</div>
				</article>
			{:else}
				<p class="none">{$_('transfer_center.no_offers')}</p>
			{/each}
		{:else if activeTab === 'active' || activeTab === 'outgoing'}
			{#each shown as transfer (transfer.id)}
				<TransferCard {transfer} on:cancel={() => handleCancel(transfer.id)} on:pause={() => handlePause(transfer.id)} on:resume={() => handleResume(transfer.id)} on:restart={() => handleRestart(transfer.id)} />
			{:else}
				<p class="none">{activeTab === 'active' ? $_('transfer_center.no_active') : $_('transfer_center.no_outgoing')}</p>
			{/each}
		{:else if activeTab === 'history'}
			{#each history as entry (entry.transfer.id + entry.completedAt)}
				<TransferCard transfer={entry.transfer} on:restart={() => handleRestart(entry.transfer.id)} />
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
