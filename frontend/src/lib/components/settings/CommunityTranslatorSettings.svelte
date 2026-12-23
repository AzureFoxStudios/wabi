<script lang="ts">
	import Icon from '../ui/Icon.svelte';
	import { ensureCommunityTranslatorConfig, TRANSLATOR_SETTINGS_CHANGED_EVENT } from '$lib/components/message/messageTranslator';
	/**
	 * Settings › Admin: the community translator this server recommends to Translator Assist.
	 * Saved as the `translator_assist` admin policy and shown read-only to signed-in members.
	 * The server never contacts or relays this URL; members' devices talk to it directly.
	 */
	import { onMount } from 'svelte';
	import { _ as t } from '$lib/i18n';
	import { getAuthToken } from '$lib/authSession';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api';

	type TranslatorAssistPolicy = { communityTranslatorUrl: string; label: string };

	let draft = $state<TranslatorAssistPolicy>({ communityTranslatorUrl: '', label: '' });
	let loadState = $state<'loading' | 'ready' | 'error'>('loading');
	let saving = $state(false);
	let note = $state<{ text: string; error: boolean } | null>(null);

	async function load(): Promise<void> {
		const token = getAuthToken();
		if (!token) {
			loadState = 'error';
			return;
		}
		loadState = 'loading';
		try {
			const result = await getAdminPolicy<TranslatorAssistPolicy>(token, 'translator_assist');
			draft = {
				communityTranslatorUrl: result.config?.communityTranslatorUrl ?? '',
				label: result.config?.label ?? ''
			};
			loadState = 'ready';
		} catch {
			loadState = 'error';
		}
	}

	async function save(): Promise<void> {
		const token = getAuthToken();
		if (!token || saving) return;
		saving = true;
		note = null;
		try {
			const saved = await saveAdminPolicy<TranslatorAssistPolicy>(token, 'translator_assist', {
				communityTranslatorUrl: draft.communityTranslatorUrl.trim(),
				label: draft.label.trim()
			});
			draft = { communityTranslatorUrl: saved.communityTranslatorUrl ?? '', label: saved.label ?? '' };
			note = { text: $t('server_policy.saved_translator'), error: false };
			// Members' cached copy (this tab) must follow the new advert without a reload.
			void ensureCommunityTranslatorConfig(true).then(() => window.dispatchEvent(new CustomEvent(TRANSLATOR_SETTINGS_CHANGED_EVENT)));
		} catch (error) {
			note = { text: (error as Error).message || $t('server_policy.err_save_translator'), error: true };
		} finally {
			saving = false;
		}
	}

	onMount(() => {
		void load();
	});
</script>

<section class="settings-block admin-translator" aria-labelledby="admin-translator-title" aria-busy={loadState === 'loading' || saving}>
	<h3 class="settings-block__title" id="admin-translator-title">{$t('server_policy.translator_title')}</h3>
	<p class="settings-block__hint">{$t('server_policy.translator_help')}</p>
	{#if loadState === 'ready'}
		<label class="admin-translator__field">
			<span class="w-label">{$t('server_policy.translator_url')}</span>
			<input class="w-field" type="url" placeholder="https://translate.example.com/translate" bind:value={draft.communityTranslatorUrl} disabled={saving} />
		</label>
		<label class="admin-translator__field">
			<span class="w-label">{$t('server_policy.translator_label')}</span>
			<input class="w-field" type="text" maxlength="60" bind:value={draft.label} disabled={saving} />
		</label>
		<div>
			<button type="button" class="w-btn w-btn--sm" onclick={save} disabled={saving}>
				{saving ? $t('server_policy.saving') : $t('server_policy.save_translator')}
			</button>
		</div>
	{:else if loadState === 'loading'}
		<p class="admin-translator__note" role="status">{$t('common.loading')}</p>
	{:else}
		<div class="w-notice admin-join__notice" role="alert">
			<Icon name="alert" />
			<p class="w-notice__title">{$t('server_policy.err_load_translator')}</p>
			<button type="button" class="w-btn w-btn--sm" onclick={load}>{$t('common.retry')}</button>
		</div>
	{/if}
	{#if note}
		<p class="admin-translator__note" class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{note.text}</p>
	{/if}
</section>

<style>
	.admin-translator__field {
		display: flex;
		flex-direction: column;
		gap: 4px;
		margin-bottom: 12px;
	}
	.admin-translator__note {
		margin: 8px 0 0;
		font: var(--w-t-small);
		color: var(--w-mute);
	}
	.admin-translator__note.is-error {
		color: var(--w-danger);
	}
</style>
