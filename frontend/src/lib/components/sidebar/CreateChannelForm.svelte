<!--
	New channel / New folder dialog (spec §7.13, §8.9; critique settings#12), opened from the
	CHANNELS and VOICE menus, a folder's context menu and the `wabi:create-channel` event.
	- One kind radio list: each kind has its own glyph (text channels alone get the typeset '#')
	  and a one-line hint. A Project is one kind: whether it keeps versioned files (the Lore add-on)
	  is a checkbox under the list, on when the server has it and off with the reason when not.
	- The name field carries the kind's prefix ('#' for text channels); one primary action,
	  "Create channel" (or "Create folder"); quiet Cancel.
	The parent (ChannelSidebar) owns every value; this component only renders and reports.
-->
<script lang="ts">
	import { tick } from 'svelte';
	import type { CreateableChannelType } from '$lib/channelStore';
	import { aiCanUse } from '$lib/aiConnections';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Select, { type SelectOption } from '$lib/components/ui/Select.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { _ } from '$lib/i18n';
	import { roomCanNotify } from '$lib/pwa/pushChannels';
	import { FOR_EVERYBODY, hasChannelGate, OPEN_TO_ALL, type RoomAccess } from './channelSettingsModel';
	import RoleAccessPicker from './RoleAccessPicker.svelte';

	export let showCreateInput: boolean;
	export let newChannelName: string;
	export let newChannelDescription: string;
	export let newChannelType: CreateableChannelType;
	export let forceSpoiler = false;
	/** The AIs connected to the whole server; empty for anyone but the owner. */
	export let aiNames: string[] = [];
	export let aiAccess = false;
	export let onAiAccessChange: (value: boolean) => void = () => {};
	/** Who may open the room; nobody picked is everybody. */
	export let access: RoomAccess = OPEN_TO_ALL;
	export let onAccessChange: (value: RoomAccess) => void = () => {};
	/** Its own AI mark, for the owner; '' follows the server. */
	export let aiSpace: 'human' | 'ai' | '' = '';
	export let canMarkAi = false;
	export let onAiSpaceChange: (value: 'human' | 'ai' | '') => void = () => {};
	export let createError = '';
	export let creatingChannel = false;
	/** A Project can keep files only when the Lore add-on is on. */
	export let loreAvailable = false;
	/** Existing category folders for the folder picker. */
	export let categories: { id: string; name: string }[] = [];
	/** Folder placement: none | existing folder id | __new__ */
	export let folderChoice: string = 'none';
	export let newFolderName: string = '';

	export let onNameChange: (value: string) => void;
	export let onDescriptionChange: (value: string) => void;
	export let onTypeChange: (value: CreateableChannelType) => void;
	export let onForceSpoilerChange: (value: boolean) => void = () => {};
	/** Notifications of the new room for the person making it; everybody else switches them on themselves. */
	export let notifyMe = true;
	export let onNotifyMeChange: (value: boolean) => void = () => {};
	export let onFolderChoiceChange: (value: string) => void = () => {};
	export let onNewFolderNameChange: (value: string) => void = () => {};
	export let onSubmit: () => void | Promise<void>;
	export let onCancel: () => void = () => {};
	export let canCreate = false;

	/** In a folder that is there already, a room starts for the same people as the folder. */
	$: inFolder = newChannelType !== 'category' && folderChoice !== 'none' && folderChoice !== '__new__';

	let inputEl: HTMLInputElement | null = null;

	type KindOption = {
		id: CreateableChannelType;
		label: string;
		hint: string;
		/** Registry glyph; null = the typeset '#' of a text channel. */
		icon: IconName | null;
		/** Name-field prefix shown before what you type. */
		prefix: string | null;
		placeholder: string;
	};

	const KINDS: KindOption[] = [
		{ id: 'text', label: 'cch.kind_text', hint: 'cch.hint_text', icon: null, prefix: '#', placeholder: 'cch.ph_text' },
		{ id: 'announcement', label: 'channel_type.announcement', hint: 'cch.hint_announcement', icon: 'megaphone', prefix: null, placeholder: 'cch.ph_announcement' },
		{ id: 'voice', label: 'cch.kind_voice', hint: 'cch.hint_voice', icon: 'voice', prefix: null, placeholder: 'cch.ph_voice' },
		{ id: 'forum', label: 'cch.kind_forum', hint: 'cch.hint_forum', icon: 'forum', prefix: null, placeholder: 'cch.ph_forum' },
		{ id: 'wiki', label: 'cch.kind_wiki', hint: 'cch.hint_wiki', icon: 'book', prefix: null, placeholder: 'cch.ph_wiki' },
		{ id: 'gallery', label: 'cch.kind_gallery', hint: 'cch.hint_gallery', icon: 'image', prefix: null, placeholder: 'cch.ph_gallery' },
		{ id: 'planning', label: 'cch.kind_project', hint: 'cch.hint_project', icon: 'columns', prefix: null, placeholder: 'cch.ph_project' },
		// One glyph per kind (§6): '#' is Text's alone, so the arrival page has its own.
		{ id: 'reception', label: 'cch.kind_welcome', hint: 'cch.hint_welcome', icon: 'home', prefix: null, placeholder: 'cch.ph_welcome' },
		{ id: 'category', label: 'cch.folder', hint: 'cch.hint_folder', icon: 'folder', prefix: null, placeholder: 'cch.ph_folder' }
	];
	/** On the wire a project with files is `lore` and one without is `planning`; both open the same page. */
	const kindOf = (type: CreateableChannelType): CreateableChannelType => (type === 'lore' ? 'planning' : type);

	$: shownKind = kindOf(newChannelType);
	$: selectedKind = KINDS.find((kind) => kind.id === shownKind) ?? KINDS[0];
	$: isFolderType = newChannelType === 'category';
	// Asked for with files while the add-on is off, or not answered yet: wait for the answer or an untick.
	$: loreDisabled = newChannelType === 'lore' && !loreAvailable;
	$: open = showCreateInput && canCreate;
	$: title = isFolderType ? $_('sidebar.new_folder') : $_('sidebar.new_channel');
	$: submitLabel = isFolderType ? $_('cch.create_folder') : $_('sidebar.create_channel');
	$: canSubmit = !creatingChannel && Boolean(newChannelName.trim()) && !loreDisabled;

	$: folderOptions = [
		{ value: 'none', label: $_('cch.no_folder') },
		...categories.map((category) => ({ value: category.id, label: category.name, icon: 'folder' as const })),
		{ value: '__new__', label: $_('cch.new_folder'), icon: 'plus' as const }
	] satisfies SelectOption[];

	$: if (open) {
		void tick().then(() => inputEl?.focus());
	}

	$: if (isFolderType && folderChoice !== 'none') {
		onFolderChoiceChange('none');
	}

	function submitOnEnter(event: KeyboardEvent) {
		if (event.isComposing || event.keyCode === 229) return;
		if (event.key === 'Enter' && canSubmit) {
			event.preventDefault();
			void onSubmit();
		}
	}
</script>

<BaseModal isOpen={open} onClose={onCancel} size="md" {title} padded panelClass="create-channel-dialog">
	<form class="new-channel-form" aria-label={title} on:submit|preventDefault={() => { if (canSubmit) void onSubmit(); }}>
		<label class="w-label" for="create-channel-name">{$_('messages.viewer.details_name')}</label>
		<div class="w-field create-name">
			{#if selectedKind.prefix}
				<span class="create-name-prefix" aria-hidden="true">{selectedKind.prefix}</span>
			{:else if selectedKind.icon}
				<Icon name={selectedKind.icon} size={16} />
			{/if}
			<input
				id="create-channel-name"
				bind:this={inputEl}
				type="text"
				value={newChannelName}
				on:input={(e) => onNameChange((e.currentTarget as HTMLInputElement).value)}
				placeholder={$_(selectedKind.placeholder)}
				autocomplete="off"
				spellcheck="false"
				on:keydown={submitOnEnter}
			/>
		</div>

		<label class="w-label create-gap" for="create-channel-description">{$_('donation_config.description')} <span class="create-optional">{$_('cch.optional')}</span></label>
		<input
			id="create-channel-description"
			class="w-field"
			type="text"
			value={newChannelDescription}
			on:input={(e) => onDescriptionChange((e.currentTarget as HTMLInputElement).value)}
			placeholder={$_('cch.description_ph')}
			autocomplete="off"
			on:keydown={submitOnEnter}
		/>

		<fieldset class="create-kinds create-gap">
			<legend class="w-label">{$_('cch.kind')}</legend>
			<div class="create-kind-list">
				{#each KINDS as kind (kind.id)}
					<label class="create-kind" class:selected={shownKind === kind.id}>
						<input
							class="w-radio"
							type="radio"
							name="create-channel-kind"
							value={kind.id}
							checked={shownKind === kind.id}
							on:change={() => onTypeChange(kind.id === 'planning' && loreAvailable ? 'lore' : kind.id)}
						/>
						<span class="create-kind-glyph" aria-hidden="true">
							{#if kind.icon}<Icon name={kind.icon} size={18} />{:else}<span class="create-kind-hash">#</span>{/if}
						</span>
						<span class="create-kind-text">
							<span class="create-kind-name">{$_(kind.label)}</span>
							<span class="create-kind-hint">{$_(kind.hint)}</span>
						</span>
					</label>
				{/each}
			</div>
			<!-- In full: the card has room for a few words only, and this kind changes who may write. -->
			{#if newChannelType === 'announcement'}<p class="w-field-hint create-hint create-kind-means">{$_('cch.hint_announcement')}</p>{/if}
		</fieldset>

		{#if shownKind === 'planning'}
			<label class="w-choice create-files">
				<input
					class="w-check"
					type="checkbox"
					checked={newChannelType === 'lore'}
					disabled={!loreAvailable && newChannelType !== 'lore'}
					on:change={(e) => onTypeChange((e.currentTarget as HTMLInputElement).checked ? 'lore' : 'planning')}
				/>
				<span>{$_('cch.with_files')}{#if !loreAvailable}<span class="create-optional">{$_('cch.lore_needed')}</span>{/if}</span>
			</label>
		{/if}

		{#if !isFolderType}
			<div class="create-gap">
				<span class="w-label" id="create-channel-folder-label">{$_('cch.folder')}</span>
				<Select options={folderOptions} value={folderChoice} ariaLabel={$_('cch.folder')} onchange={(value) => onFolderChoiceChange(value)} />
				{#if folderChoice === '__new__'}
					<input
						class="w-field create-nested"
						type="text"
						aria-label={$_('cch.new_folder_name')}
						value={newFolderName}
						on:input={(e) => onNewFolderNameChange((e.currentTarget as HTMLInputElement).value)}
						placeholder={$_('cch.new_folder_name')}
						autocomplete="off"
						on:keydown={submitOnEnter}
					/>
					<p class="w-field-hint create-hint">{$_('cch.folder_hint')}</p>
				{/if}
			</div>
		{/if}

		{#if hasChannelGate(newChannelType)}
			<div class="create-gap">
				<span class="w-label">{$_('channel_access.col_who')}</span>
				<RoleAccessPicker access={!inFolder && access.minRole === FOR_EVERYBODY ? OPEN_TO_ALL : access} {inFolder} label={$_('channel_access.col_who')} onchange={onAccessChange} />
			</div>
			{#if canMarkAi}
				<div class="create-gap">
					<span class="w-label">{$_('ai_space.label')}</span>
					<Select options={[{ value: '', label: $_('cch.ai_space_follow') }, { value: 'human', label: $_('ai_space.human') }, { value: 'ai', label: $_('ai_space.ai') }]} value={aiSpace} ariaLabel={$_('ai_space.label')} onchange={(value) => onAiSpaceChange(value as 'human' | 'ai' | '')} />
				</div>
			{/if}
		{/if}

		<label class="w-choice create-gap create-spoiler spoiler-switch" class:spoiler-switch--on={forceSpoiler}>
			<input
				class="w-check"
				type="checkbox"
				checked={forceSpoiler}
				on:change={(e) => onForceSpoilerChange((e.currentTarget as HTMLInputElement).checked)}
			/>
			<span>{$_('cch.spoiler')}</span>
		</label>

		{#if roomCanNotify(newChannelType)}
			<label class="w-choice create-gap create-notify">
				<input class="w-check" type="checkbox" checked={notifyMe} on:change={(e) => onNotifyMeChange((e.currentTarget as HTMLInputElement).checked)} />
				<span>{$_('cch.notify_me')}</span>
			</label>
		{/if}

		{#if aiNames.length && aiCanUse(newChannelType)}
			<label class="w-choice create-gap create-ai">
				<input
					class="w-check"
					type="checkbox"
					checked={aiAccess}
					on:change={(e) => onAiAccessChange((e.currentTarget as HTMLInputElement).checked)}
				/>
				<span>{$_('cch.ai', { values: { names: aiNames.map((name) => `@${name}`).join(', ') } })}</span>
			</label>
		{/if}

		{#if createError}
			<p class="create-channel-error" role="alert"><Icon name="alert" size={14} />{createError}</p>
		{/if}
	</form>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" on:click={onCancel} disabled={creatingChannel}>{$_('common.cancel')}</button>
		<button
			type="button"
			class="w-btn w-btn--primary"
			aria-busy={creatingChannel}
			aria-disabled={!canSubmit}
			on:click={() => { if (canSubmit) void onSubmit(); }}
		>
			<span class="w-btn__swap"><span>{submitLabel}</span><span>{$_('cch.creating')}</span></span>
		</button>
	</div>
</BaseModal>
