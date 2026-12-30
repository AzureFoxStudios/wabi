<script lang="ts">
	import { _ } from '$lib/i18n';
	import { activeTransfers, incomingFileOffers, isOpen, transferHistory, transfersTab, transferSize, type IncomingFileOffer } from '$lib/fileTransfers';
	import { getUserIdentityKey } from '$lib/localNicknames';
	import {
		acceptFileTransfer,
		rejectFileTransfer,
		cancelTransfer,
		pauseTransfer,
		resumeTransfer,
		restartTransfer,
		saveTransfer,
		removeTransfer
	} from '$lib/p2pFileTransfer';
	import { acceptsWithoutAsking, alwaysAcceptFrom, askAgainAbout, atOnce, changeTransferSettings, transferSettings } from '$lib/transferSettings';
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
		{ id: 'active', label: $_('transfer_center.active'), count: arriving.filter(isOpen).length },
		{ id: 'outgoing', label: $_('transfer_center.outgoing'), count: outgoing.filter(isOpen).length },
		{ id: 'history', label: $_('transfer_center.history'), count: 0 }
	] as const;
	$: shown = $transfersTab === 'active' ? arriving : $transfersTab === 'outgoing' ? outgoing : [];

	function accept(id: string) {
		void acceptFileTransfer(id);
		// That was the last one: what happens now is in the next list.
		if (!$incomingFileOffers.length) $transfersTab = 'active';
	}

	/** This one, what else they have on the list, and everything after it. What is always asked about still is. */
	function acceptAlways({ id, person }: IncomingFileOffer) {
		alwaysAcceptFrom(person.id);
		for (const offer of incoming) if (offer.id === id || (offer.person.id === person.id && acceptsWithoutAsking($transferSettings, person.id, offer.fileSize))) accept(offer.id);
	}

	/** The field shows what holds, also after a number that is none. */
	function setAtOnce(field: 'maxSimultaneousDownloads' | 'maxSimultaneousUploads', input: HTMLInputElement) {
		const count = atOnce(input.valueAsNumber);
		changeTransferSettings({ [field]: count });
		input.value = String(count);
	}

	/** By name; somebody who is not known here stays readable instead of a number. */
	$: trusted = settings.autoAcceptUsers.map((id) => ({
		id,
		name: [...$serverMembers, ...$users].find((user) => getUserIdentityKey(user) === id)?.username || $_('transfer_center.someone')
	}));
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
					<button type="button" class="w-btn w-btn--quiet w-btn--sm always" on:click={() => acceptAlways(offer)}>{$_('transfer_center.always_from', { values: { name: offer.person.name } })}</button>
				</article>
			{:else}
				<p class="none">{$_('transfer_center.no_offers')}</p>
			{/each}
		{:else if $transfersTab === 'active' || $transfersTab === 'outgoing'}
			{#each shown as transfer (transfer.id)}
				<TransferCard {transfer} on:cancel={() => cancelTransfer(transfer.id)} on:pause={() => pauseTransfer(transfer.id)} on:resume={() => resumeTransfer(transfer.id)} on:restart={() => restartTransfer(transfer.id)} on:save={() => saveTransfer(transfer.id)} on:remove={() => removeTransfer(transfer.id)} />
			{:else}
				<p class="none">{$transfersTab === 'active' ? $_('transfer_center.no_active') : $_('transfer_center.no_outgoing')}</p>
			{/each}
		{:else if $transfersTab === 'history'}
			{#each history as entry (entry.transfer.id + entry.completedAt)}
				<TransferCard transfer={entry.transfer} on:restart={() => restartTransfer(entry.transfer.id)} on:save={() => saveTransfer(entry.transfer.id)} on:remove={() => removeTransfer(entry.transfer.id)} />
			{:else}
				<p class="none">{$_('transfer_center.no_history')}</p>
			{/each}
		{:else}
			<h3 class="w-kicker">{$_('transfer_center.settings_heading')}</h3>
			<div class="setting">
				<span id="transfer-ask">{$_('transfer_center.ask_before')}</span>
				<Switch labelledby="transfer-ask" checked={settings.askEveryTime} onchange={(askEveryTime) => changeTransferSettings({ askEveryTime })} />
			</div>
			<div class="setting">
				<span id="transfer-trusted">{$_('transfer_center.auto_trusted')}</span>
				<Switch labelledby="transfer-trusted" checked={settings.autoAcceptTrusted} disabled={!settings.askEveryTime} onchange={(autoAcceptTrusted) => changeTransferSettings({ autoAcceptTrusted })} />
			</div>
			<p class="none">{$_('transfer_center.big_ask')} {$_('transfer.ip_note')}</p>
			<label class="setting">
				<span>{$_('transfer_center.max_downloads')}</span>
				<input class="w-field" type="number" min="1" max="10" value={settings.maxSimultaneousDownloads} on:change={(e) => setAtOnce('maxSimultaneousDownloads', e.currentTarget)} />
			</label>
			<label class="setting">
				<span>{$_('transfer_center.max_uploads')}</span>
				<input class="w-field" type="number" min="1" max="10" value={settings.maxSimultaneousUploads} on:change={(e) => setAtOnce('maxSimultaneousUploads', e.currentTarget)} />
			</label>
			<p class="none">{$_('transfer_center.settings_note')}</p>

			<h3 class="w-kicker">{$_('transfer_center.trusted_title')}</h3>
			{#each trusted as person (person.id)}
				{@const remove = $_('common.remove_named', { values: { name: person.name } })}
				<p class="setting">{person.name}<button type="button" class="w-ibtn w-ibtn--sm" title={remove} aria-label={remove} on:click={() => askAgainAbout(person.id)}><Icon name="x" size={16} /></button></p>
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
	/* Its words stand under the name of the file. A long name goes on in the next line instead of out of the panel. */
	.always {
		grid-column: 2;
		justify-self: start;
		height: auto;
		max-width: 100%;
		margin-left: -10px;
		padding-block: 5px;
		overflow-wrap: anywhere;
		text-align: left;
		white-space: normal;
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
		overflow-wrap: anywhere;
	}
	.setting input {
		width: 64px;
		font: var(--w-t-mono);
		text-align: center;
	}
	@media (pointer: coarse) {
		.tabs {
			box-sizing: content-box;
			height: 44px;
		}
	}
</style>
