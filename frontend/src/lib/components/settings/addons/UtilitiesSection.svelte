<script lang="ts">
	import { _ } from '$lib/i18n';
	import { get } from 'svelte/store';
	import { onMount } from 'svelte';
	import { emojis } from '$lib/socket';
	import { chatAliasesStore, chatFilterStore, customQuoteSettingsStore, addChatAlias, removeChatAlias, resetCustomQuoteTemplate, setChatFilterSettings, setCustomQuoteTemplate, updateChatAlias, type ChatAliasEntry, type ChatFilterMode } from '$lib/chatEnhancements';
	import {
		AUTO_TARGET_LANG,
		ensureCommunityTranslatorConfig,
		getCachedCommunityTranslator,
		getTranslatorSettings,
		probeTranslatorProvider,
		saveTranslatorSettings,
		TRANSLATOR_SETTINGS_CHANGED_EVENT,
		type CommunityTranslatorConfig,
		type ResolvedTranslatorModelId,
		type TranslatorMode,
		type TranslatorModelId
	} from '$lib/components/message/messageTranslator';
	import { ADDON_SECTION_LABELS } from '../addonSettingsRegistry';
	import AddonRow from './AddonRow.svelte';
	import Switch from '../../ui/Switch.svelte';
	import Select from '../../ui/Select.svelte';

	export let localAddonControlMatches: (controlId: string) => boolean;
	// Translator Assist is a bundled client add-on, so its row never depends on what the server lists.

	const SECTION = ADDON_SECTION_LABELS.utilities;

	const LOCAL_TRANSLATOR_DOCKER_COMMAND =
		'docker run -d --name wabi-translate --restart unless-stopped -p 127.0.0.1:5000:5000 libretranslate/libretranslate:latest';
	const TARGET_LANGUAGE_CODES = ['en', 'th', 'es', 'fr', 'de', 'it', 'pt', 'ru', 'ja', 'ko', 'zh-Hans', 'zh-Hant', 'vi', 'id', 'ms', 'hi', 'ar'];
	const MAX_LISTED_LANGUAGES = 8;

	let translatorMode: TranslatorMode = 'off';
	let translatorModel: TranslatorModelId = 'auto';
	let translatorResolvedModel: ResolvedTranslatorModelId = 'libretranslate-local';
	let translatorSelfHostedUrl = '';
	let translatorProviderUrl = '';
	let translatorTargetChoice = AUTO_TARGET_LANG;
	let translatorEffectiveTarget = 'en';
	let translatorUnderstoodLanguages = '';
	let translatorSettingsSavedAt = '';
	let translatorProbeState: 'idle' | 'checking' | 'ok' | 'error' = 'idle';
	let translatorProbeMessage = '';
	let translatorProbeLanguages: string[] = [];
	let translatorTargetSupported = true;
	let communityTranslator: CommunityTranslatorConfig | null = getCachedCommunityTranslator();
	let chatAliasTriggerDraft = '';
	let chatAliasReplacementDraft = '';
	let quoteTemplateDraft = '';

	function languageName(code: string): string {
		try {
			const names = new Intl.DisplayNames([document.documentElement.lang || 'en'], { type: 'language' });
			return names.of(code) || code;
		} catch {
			return code;
		}
	}

	function hostOf(url: string): string {
		try {
			return new URL(url).host;
		} catch {
			return url;
		}
	}

	$: communityName = communityTranslator?.label || (communityTranslator ? hostOf(communityTranslator.url) : '');
	$: translatorModelOptions = [
		{ value: 'auto', label: $_('utilities.provider_auto') },
		...(communityTranslator || translatorModel === 'community'
			? [{ value: 'community', label: $_('utilities.provider_community') }]
			: []),
		{ value: 'libretranslate-local', label: $_('utilities.libre_local') },
		{ value: 'libretranslate-self-hosted', label: $_('utilities.libre_self') }
	];
	$: translatorTargetOptions = [
		{ value: AUTO_TARGET_LANG, label: $_('utilities.target_auto', { values: { language: languageName(translatorEffectiveTarget) } }) },
		...[...new Set([...TARGET_LANGUAGE_CODES, ...(translatorTargetChoice === AUTO_TARGET_LANG ? [] : [translatorTargetChoice])])].map((code) => ({
			value: code,
			label: `${languageName(code)} (${code})`
		}))
	];
	$: translatorProviderName =
		translatorResolvedModel === 'community'
			? $_('utilities.status_community', { values: { name: communityName } })
			: translatorResolvedModel === 'libretranslate-local'
				? $_('utilities.libre_local')
				: $_('utilities.libre_self');
	$: translatorListedLanguages = translatorProbeLanguages.slice(0, MAX_LISTED_LANGUAGES).map(languageName).join(', ') +
		(translatorProbeLanguages.length > MAX_LISTED_LANGUAGES
			? ' ' + $_('utilities.more_languages', { values: { count: translatorProbeLanguages.length - MAX_LISTED_LANGUAGES } })
			: '');

	function loadTranslatorAddonSettings(): void {
		const settings = getTranslatorSettings();
		translatorMode = settings.mode;
		translatorModel = settings.model;
		translatorResolvedModel = settings.resolvedModel ?? 'libretranslate-local';
		translatorProviderUrl = settings.providerUrl;
		translatorSelfHostedUrl = settings.selfHostedUrl ?? '';
		translatorTargetChoice = settings.targetLangChoice ?? settings.targetLang;
		translatorEffectiveTarget = settings.targetLang;
		translatorUnderstoodLanguages = (settings.understoodLanguagesChoice ?? settings.understoodLanguages).join(', ');
		communityTranslator = getCachedCommunityTranslator();
	}
	loadTranslatorAddonSettings();

	function saveTranslatorAddonSettings(): void {
		const understoodLanguages = translatorUnderstoodLanguages
			.split(',')
			.map((value) => value.trim())
			.filter(Boolean);
		const current = getTranslatorSettings();
		saveTranslatorSettings({
			...current,
			mode: translatorMode,
			model: translatorModel,
			providerUrl: translatorSelfHostedUrl.trim(),
			selfHostedUrl: translatorSelfHostedUrl.trim(),
			targetLang: translatorTargetChoice,
			targetLangChoice: translatorTargetChoice,
			understoodLanguages,
			understoodLanguagesChoice: understoodLanguages,
			useProxy: false
		});
		loadTranslatorAddonSettings();
		translatorSettingsSavedAt = new Date().toLocaleTimeString();
	}

	function handleTranslatorModelChange(): void {
		saveTranslatorAddonSettings();
		void checkTranslatorProvider();
	}

	// Only runs while this settings page is open (or when the member asks), so an
	// Off addon makes no background requests.
	async function checkTranslatorProvider(): Promise<void> {
		translatorProbeState = 'checking';
		translatorProbeMessage = $_('utilities.checking_translator');
		translatorProbeLanguages = [];
		const result = await probeTranslatorProvider(getTranslatorSettings());
		loadTranslatorAddonSettings();
		translatorProbeState = result.ok ? 'ok' : 'error';
		translatorProbeLanguages = result.languages ?? [];
		translatorTargetSupported = result.targetSupported !== false;
		translatorProbeMessage = result.ok
			? translatorTargetSupported
				? ''
				: $_('utilities.status_unsupported', { values: { language: languageName(translatorEffectiveTarget) } })
			: result.message;
	}

	async function copyLocalTranslatorCommand(): Promise<void> {
		try {
			await navigator.clipboard.writeText(LOCAL_TRANSLATOR_DOCKER_COMMAND);
			translatorProbeState = 'ok';
			translatorProbeMessage = $_('utilities.command_copied');
		} catch {
			translatorProbeState = 'error';
			translatorProbeMessage = $_('utilities.copy_failed');
		}
	}

	function toggleTranslatorAddon(): void {
		translatorMode = translatorMode === 'off' ? 'on-demand' : 'off';
		saveTranslatorAddonSettings();
	}

	onMount(() => {
		const refresh = () => loadTranslatorAddonSettings();
		window.addEventListener(TRANSLATOR_SETTINGS_CHANGED_EVENT, refresh);
		if (localAddonControlMatches('translator_addon')) {
			void ensureCommunityTranslatorConfig(true).then(() => {
				loadTranslatorAddonSettings();
				// Switched off, it asks nobody: a browser may put a question about the local network.
				return translatorMode === 'off' ? undefined : checkTranslatorProvider();
			});
		}
		return () => window.removeEventListener(TRANSLATOR_SETTINGS_CHANGED_EVENT, refresh);
	});

	function addChatAliasFromDraft(): void {
		const trigger = chatAliasTriggerDraft.trim();
		const replacement = chatAliasReplacementDraft.trim();
		if (!trigger || !replacement) return;
		addChatAlias(trigger, replacement);
		chatAliasTriggerDraft = '';
		chatAliasReplacementDraft = '';
	}

	function toggleChatAliasEnabled(alias: ChatAliasEntry): void {
		updateChatAlias(alias.id, { enabled: !alias.enabled });
	}

	// Editing an alias happens in its row, not in a browser prompt.
	let editingAliasId: string | null = null;
	let editingAliasDraft = '';
	function editChatAlias(alias: ChatAliasEntry): void {
		editingAliasId = alias.id;
		editingAliasDraft = alias.replacement;
	}
	function saveChatAliasEdit(alias: ChatAliasEntry): void {
		const next = editingAliasDraft.trim();
		if (next) updateChatAlias(alias.id, { replacement: next });
		editingAliasId = null;
	}

	function toggleChatFilterEnabled(): void {
		setChatFilterSettings({ enabled: !$chatFilterStore.enabled });
	}

	function updateChatFilterMode(mode: ChatFilterMode): void {
		setChatFilterSettings({ mode });
	}

	function toggleChatFilterIncoming(): void {
		setChatFilterSettings({ applyToIncoming: !$chatFilterStore.applyToIncoming });
	}

	function toggleChatFilterOutgoing(): void {
		setChatFilterSettings({ applyToOutgoing: !$chatFilterStore.applyToOutgoing });
	}

	function updateChatFilterReplacement(value: string): void {
		setChatFilterSettings({ replacement: value });
	}

	let chatFilterTermsDraft = $chatFilterStore.terms.join(', ');
	$: chatFilterTermsSaved = $chatFilterStore.terms.join(', ');
	function saveChatFilterTerms(): void {
		const terms = chatFilterTermsDraft
			.split(',')
			.map((term) => term.trim())
			.filter(Boolean);
		setChatFilterSettings({ terms });
		chatFilterTermsDraft = terms.join(', ');
	}

	function saveQuoteTemplate(): void {
		setCustomQuoteTemplate(quoteTemplateDraft);
		quoteTemplateDraft = get(customQuoteSettingsStore).template;
	}

	function resetQuoteTemplateFromSettings(): void {
		resetCustomQuoteTemplate();
		quoteTemplateDraft = get(customQuoteSettingsStore).template;
	}
</script>

{#if localAddonControlMatches('translator_addon')}
	<AddonRow
		id="translator_addon"
		label={$_('utilities.translator_label')}
		description={$_('utilities.translator_desc')}
		enabled={translatorMode !== 'off'}
		badge={SECTION}
		onToggle={toggleTranslatorAddon}
	>
		{#snippet preferences()}
			<div class="addon-note" class:is-error={translatorProbeState === 'error' || !translatorTargetSupported} role="status">
				{#if translatorProbeState === 'checking'}
					{translatorProviderName}: {$_('utilities.checking')}
				{:else if translatorProbeState === 'ok' && translatorProbeLanguages.length > 0}
					{translatorProviderName}: {$_('utilities.status_online')} · {translatorListedLanguages}
				{:else if translatorProbeState === 'ok'}
					{translatorProviderName}: {$_('utilities.status_online')}
				{:else if translatorProbeState === 'error'}
					{translatorProviderName}: {$_('utilities.status_unreachable')}
				{:else}
					{translatorProviderName}
				{/if}
			</div>
			<div class="addon-grid">
				<div class="addon-field">
					<span class="w-label">{$_('utilities.mode')}</span>
					<Select ariaLabel={$_('utilities.mode')} options={[{ value: 'off', label: $_('utilities.mode_off') }, { value: 'on-demand', label: $_('utilities.mode_on_demand') }, { value: 'auto', label: $_('utilities.mode_auto') }]} value={translatorMode} onchange={(value) => { translatorMode = value as TranslatorMode; saveTranslatorAddonSettings(); }} />
				</div>
				<div class="addon-field">
					<span class="w-label">{$_('utilities.provider')}</span>
					<Select ariaLabel={$_('utilities.provider')} options={translatorModelOptions} value={translatorModel} onchange={(value) => { translatorModel = value as TranslatorModelId; handleTranslatorModelChange(); }} />
				</div>
				{#if translatorModel === 'libretranslate-self-hosted'}
					<label class="addon-field">
						<span class="w-label">{$_('utilities.endpoint')}</span>
						<input class="w-field"
							type="url"
							bind:value={translatorSelfHostedUrl}
							placeholder="https://translate.example.com/translate"
							on:blur={saveTranslatorAddonSettings}
						/>
					</label>
				{/if}
				<div class="addon-field">
					<span class="w-label">{$_('utilities.translate_into')}</span>
					<Select ariaLabel={$_('utilities.translate_into')} options={translatorTargetOptions} value={translatorTargetChoice} onchange={(value) => { translatorTargetChoice = String(value); saveTranslatorAddonSettings(); void checkTranslatorProvider(); }} />
				</div>
				<label class="addon-field">
					<span class="w-label">{$_('utilities.understood')}</span>
					<input class="w-field" type="text" maxlength="96" bind:value={translatorUnderstoodLanguages} placeholder="en, th" on:blur={saveTranslatorAddonSettings} />
				</label>
			</div>

			{#if translatorResolvedModel === 'community'}
				<div class="addon-note">
					{$_('utilities.community_note', { values: { name: communityName, host: hostOf(translatorProviderUrl) } })}
				</div>
				<div class="addon-actions">
					<button class="w-btn w-btn--sm" type="button" on:click={checkTranslatorProvider} disabled={translatorProbeState === 'checking'}>
						{translatorProbeState === 'checking' ? $_('utilities.checking') : $_('utilities.check_translator')}
					</button>
				</div>
			{:else if translatorResolvedModel === 'libretranslate-local'}
				{#if translatorModel === 'auto'}
					<div class="addon-note">{$_('utilities.auto_no_community')}</div>
				{:else if translatorModel === 'community'}
					<div class="addon-note is-error">{$_('utilities.community_missing')}</div>
				{/if}
				<div class="addon-note">
					{$_('utilities.local_a')} <code>127.0.0.1:5000</code>{$_('utilities.local_b')}
				</div>
				<div class="addon-note">
					{$_('utilities.docker_setup')} <code>{LOCAL_TRANSLATOR_DOCKER_COMMAND}</code>
				</div>
				<div class="addon-actions">
					<button class="w-btn w-btn--sm" type="button" on:click={copyLocalTranslatorCommand}>{$_('utilities.copy_setup')}</button>
					<button class="w-btn w-btn--sm" type="button" on:click={checkTranslatorProvider} disabled={translatorProbeState === 'checking'}>
						{translatorProbeState === 'checking' ? $_('utilities.checking') : $_('utilities.check_translator')}
					</button>
				</div>
			{:else}
				<div class="addon-note">
					{$_('utilities.self_hosted_note')}
				</div>
				<div class="addon-actions">
					<button class="w-btn w-btn--sm" type="button" on:click={checkTranslatorProvider} disabled={translatorProbeState === 'checking'}>
						{translatorProbeState === 'checking' ? $_('utilities.checking') : $_('utilities.check_translator')}
					</button>
				</div>
			{/if}

			{#if translatorMode === 'auto'}
				<div class="addon-note">
					{$_('utilities.auto_note')}
				</div>
			{:else if translatorMode === 'off'}
				<div class="addon-note">{$_('utilities.translator_off')}</div>
			{/if}
			{#if translatorProbeMessage}
				<div class="addon-note" class:is-error={translatorProbeState === 'error'} role="status">{translatorProbeMessage}</div>
			{/if}
			{#if translatorSettingsSavedAt}
				<div class="addon-note">{$_('utilities.saved_at', { values: { time: translatorSettingsSavedAt } })}</div>
			{/if}
		{/snippet}
	</AddonRow>
{/if}

{#if localAddonControlMatches('chat_aliases')}
	<AddonRow
		id="chat_aliases"
		label={$_('utilities.chat_aliases')}
		description={$_('utilities.aliases_desc')}
		enabled={true}
		locked={true}
		badge={SECTION}
	>
		{#snippet preferences()}
			<div class="addon-actions">
				<input
					type="text"
					class="w-field"
					placeholder="/shrug"
					bind:value={chatAliasTriggerDraft}
				/>
				<input
					type="text"
					class="w-field"
					placeholder={$_('utilities.replacement_ph')}
					bind:value={chatAliasReplacementDraft}
				/>
				<button
					class="w-btn w-btn--sm"
					on:click={addChatAliasFromDraft}
					disabled={!chatAliasTriggerDraft.trim() || !chatAliasReplacementDraft.trim()}
				>
					{$_('utilities.add_alias')}
				</button>
			</div>
			{#if $chatAliasesStore.length === 0}
				<div class="addon-note">{$_('utilities.no_aliases')}</div>
			{:else}
				<div class="addon-list">
					{#each $chatAliasesStore as alias (alias.id)}
						<div class="addon-item">
							{#if editingAliasId === alias.id}
								<label class="addon-item__name" for={`addon-alias-${alias.id}`}>{alias.trigger} {$_('utilities.becomes')}</label>
								<div class="addon-actions addon-actions--field">
									<input id={`addon-alias-${alias.id}`} class="w-field" type="text" bind:value={editingAliasDraft} on:keydown={(event) => { if (event.key === 'Enter') saveChatAliasEdit(alias); if (event.key === 'Escape') { event.stopPropagation(); editingAliasId = null; } }} />
									<button class="w-btn w-btn--sm w-btn--quiet" on:click={() => (editingAliasId = null)}>Cancel</button>
									<button class="w-btn w-btn--sm" on:click={() => saveChatAliasEdit(alias)} disabled={!editingAliasDraft.trim()}>Save</button>
								</div>
							{:else}
								<span class="addon-item__name" class:is-off={!alias.enabled}><code>{alias.trigger}</code> {$_('utilities.becomes')} {alias.replacement}{#if !alias.enabled} {$_('utilities.off_marker')}{/if}</span>
								<div class="addon-actions">
									<button class="w-btn w-btn--sm w-btn--quiet" on:click={() => toggleChatAliasEnabled(alias)}>
										{alias.enabled ? $_('utilities.turn_off') : $_('utilities.turn_on')}
									</button>
									<button class="w-btn w-btn--sm w-btn--quiet" on:click={() => editChatAlias(alias)}>{$_('utilities.edit')}</button>
									<button class="w-btn w-btn--sm w-btn--danger" on:click={() => removeChatAlias(alias.id)}>{$_('utilities.delete')}</button>
								</div>
							{/if}
						</div>
					{/each}
				</div>
			{/if}
		{/snippet}
	</AddonRow>
{/if}

{#if localAddonControlMatches('chat_filter')}
	<AddonRow
		id="chat_filter"
		label={$_('utilities.chat_filter')}
		description={$_('utilities.chat_filter_desc')}
		enabled={$chatFilterStore.enabled}
		badge={SECTION}
		onToggle={toggleChatFilterEnabled}
	>
		{#snippet preferences()}
			<div class="addon-field">
				<span class="w-label">{$_('utilities.filter_mode')}</span>
				<Select ariaLabel={$_('utilities.filter_mode')} options={[{ value: 'censor', label: $_('utilities.censor') }, { value: 'hide', label: $_('utilities.hide_message') }]} value={$chatFilterStore.mode} onchange={(value) => updateChatFilterMode(value as ChatFilterMode)} disabled={!$chatFilterStore.enabled} />
			</div>
			<div class="addon-field">
				<label class="w-label" for="addon-chat-filter-terms">{$_('utilities.blocked_words_label')}</label>
				<div class="addon-actions addon-actions--field">
					<input id="addon-chat-filter-terms" class="w-field" type="text" bind:value={chatFilterTermsDraft} disabled={!$chatFilterStore.enabled} placeholder={$_('utilities.blocked_words_ph')} />
					<button class="w-btn w-btn--sm" on:click={saveChatFilterTerms} disabled={!$chatFilterStore.enabled || chatFilterTermsDraft.trim() === chatFilterTermsSaved}>{$_('utilities.save_words')}</button>
				</div>
			</div>
<div class="addon-option">
				<span class="addon-option__label" id="addon-opt-filter-in">{$_('utilities.incoming')}</span>
				<Switch labelledby="addon-opt-filter-in" checked={$chatFilterStore.applyToIncoming} disabled={!$chatFilterStore.enabled} onchange={toggleChatFilterIncoming} />
			</div>
			<div class="addon-option">
				<span class="addon-option__label" id="addon-opt-filter-out">{$_('utilities.outgoing')}</span>
				<Switch labelledby="addon-opt-filter-out" checked={$chatFilterStore.applyToOutgoing} disabled={!$chatFilterStore.enabled} onchange={toggleChatFilterOutgoing} />
			</div>
			{#if $chatFilterStore.mode === 'censor'}
				<label class="addon-field">
					<span class="w-label">{$_('utilities.replace_with')}</span>
					<input class="w-field"
						type="text"
						maxlength="24"
						value={$chatFilterStore.replacement}
						on:input={(event) => updateChatFilterReplacement(event.currentTarget.value)}
					/>
				</label>
			{/if}
			<div class="addon-note">{$chatFilterStore.terms.length === 0 ? $_('utilities.blocked_none') : $_($chatFilterStore.terms.length === 1 ? 'utilities.blocked_one' : 'utilities.blocked_many', { values: { count: $chatFilterStore.terms.length } })}</div>
		{/snippet}
	</AddonRow>
{/if}

{#if localAddonControlMatches('custom_quoter')}
	<AddonRow
		id="custom_quoter"
		label={$_('utilities.custom_quotes')}
		description="{$_('utilities.quotes_desc')}"
		enabled={true}
		locked={true}
		badge={SECTION}
	>
		{#snippet preferences()}
			<textarea
				class="w-field addon-template"
				rows="3"
				bind:value={quoteTemplateDraft}
				placeholder={'> {text}\\n- {user} ({timestamp})'}
			></textarea>
			<div class="addon-note">{$_('utilities.placeholders')} <code>{'{user}'}</code> <code>{'{text}'}</code> <code>{'{timestamp}'}</code> <code>{'{channel}'}</code> <code>{'{message_id}'}</code></div>
			<div class="addon-actions">
				<button class="w-btn w-btn--sm" on:click={saveQuoteTemplate}>{$_('utilities.save_template')}</button>
				<button class="w-btn w-btn--sm" on:click={resetQuoteTemplateFromSettings}>{$_('utilities.use_default')}</button>
			</div>
		{/snippet}
	</AddonRow>
{/if}
