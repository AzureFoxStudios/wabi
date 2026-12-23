<script lang="ts">
	/**
	 * Server Center › AI: how much AIs write in forums, wikis and on cards. Two numbers under those for
	 * AIs that answer each other. The owner changes them; admins read them.
	 */
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { aiTalkSaveNoteKey, isUnreadable } from '$lib/aiTalk';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api/admin';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { getAuthToken } from '$lib/authSession';
	import { AI_WORK_LIMITS, readWorkLimits, STRICT_WORK_LIMITS, USUAL_WORK_LIMITS, wrongWorkFields, type AiWorkField, type AiWorkLimits } from '$lib/botSurfaceLimits';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';

	const uid = $props.id();
	const WORDS: Record<AiWorkField, string> = { forumWaitAfter: 'forum', writesPerMinutePerRoom: 'writes' };

	let view = $state<'loading' | 'ready' | 'unreadable' | 'error'>('loading');
	let saved = $state.raw<{ limits: AiWorkLimits; damaged: boolean }>({ limits: STRICT_WORK_LIMITS, damaged: false });
	/** What the fields hold: a number, or null while one is empty. */
	let typed = $state<Record<AiWorkField, number | null>>({ ...STRICT_WORK_LIMITS });
	let saving = $state(false);
	let note = $state<{ key: string; error: boolean } | null>(null);
	let epoch = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isStaff = $derived(isOwner || $currentUser?.highestRole === 'admin');
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, $currentUser?.highestRole ?? null]));
	const wrong = $derived(wrongWorkFields(typed));
	const changed = $derived(saved.damaged || AI_WORK_LIMITS.some(({ field }) => typed[field] !== saved.limits[field]));
	const usual = $derived(AI_WORK_LIMITS.every(({ field }) => typed[field] === USUAL_WORK_LIMITS[field]));

	/** `keep`: what is typed and not saved stays. */
	async function load(keep = false): Promise<void> {
		const ticket = ++epoch;
		try {
			const token = isStaff ? getAuthToken($activeServerUrl) : null;
			if (!token) throw new Error('signed out');
			const found = await getAdminPolicy<unknown>(token, 'bot_surface_limits');
			if (ticket !== epoch) return;
			saved = readWorkLimits(found.config);
			view = 'ready';
		} catch (error) {
			if (ticket !== epoch) return;
			saved = { limits: STRICT_WORK_LIMITS, damaged: false };
			view = isUnreadable(error) ? 'unreadable' : 'error';
		}
		if (!keep) typed = { ...saved.limits };
	}

	$effect(() => { realm; untrack(() => { view = 'loading'; saving = false; note = null; void load(); }); });
	onMount(() => () => { epoch += 1; });

	async function save(event: SubmitEvent): Promise<void> {
		event.preventDefault();
		if (!isOwner || saving || view !== 'ready' || wrong.length || !changed) return;
		const before = realm, server = $activeServerUrl, config = { ...typed };
		saving = true;
		note = null;
		let result = { key: 'ai_talk.saved', error: false };
		try {
			await ensureFreshAccessToken(server);
			const token = getAuthToken(server);
			if (before !== realm) return;
			if (!token) throw new Error('signed out');
			await saveAdminPolicy(token, 'bot_surface_limits', config);
		} catch (error) {
			result = { key: aiTalkSaveNoteKey(error), error: true };
		}
		if (before !== realm) return;
		await load(result.error);
		if (before !== realm) return;
		saving = false;
		note = result;
	}
</script>

{#if isStaff}
	<section class="ai-work" aria-labelledby="{uid}-label" aria-busy={view === 'loading' || saving}>
		<h3 id="{uid}-label">{$_('ai_work.label')}</h3>
		<p>{$_('ai_work.hint')}</p>

		{#if view === 'loading'}<p role="status">{$_('ai_talk.loading')}</p>
		{:else if view === 'error'}<p class="is-error" role="alert">{$_('ai_talk.load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void load()}>{$_('ai_talk.retry')}</button></p>
		{:else if view === 'unreadable'}<p class="is-error" role="alert">{$_('ai_work.unreadable')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void load()}>{$_('ai_talk.retry')}</button></p>
		{:else}
			{#if saved.damaged}<p class="is-error" role="alert">{$_('ai_talk.damaged')}</p>{/if}
			<form onsubmit={save} novalidate>
				<fieldset disabled={saving}>
					<legend>{$_('ai_talk.limits')}</legend>
					<div class="limits">
						{#each AI_WORK_LIMITS as { field, usual: normal, max } (field)}
							{@const id = `${uid}-${field}`}
							<div class="limit">
								{#if isOwner}<label for={id}>{$_(`ai_work.${WORDS[field]}`)}</label>
								{:else}<span class="name">{$_(`ai_work.${WORDS[field]}`)}: <strong>{saved.limits[field]}</strong></span>{/if}
								<p id="{id}-hint">{$_(`ai_work.${WORDS[field]}_hint`)}</p>
								{#if isOwner}
									<input {id} class="w-field" type="number" inputmode="numeric" min="1" {max} step="1" bind:value={typed[field]} aria-invalid={wrong.includes(field)} aria-describedby="{id}-hint {id}-range" />
									<p id="{id}-range" class="range" class:is-error={wrong.includes(field)}>{$_('ai_talk.range', { values: { max, usual: normal } })}</p>
								{/if}
							</div>
						{/each}
					</div>
				</fieldset>
				{#if isOwner}
					<div class="choices">
						<button type="submit" class="w-btn w-btn--primary" disabled={saving || !changed || wrong.length > 0}>{$_('ai_talk.save')}</button>
						<button type="button" class="w-btn" disabled={saving || usual} onclick={() => { typed = { ...USUAL_WORK_LIMITS }; note = null; }}>{$_('ai_talk.usual')}</button>
					</div>
				{:else}<p>{$_('ai_talk.owner_only')}</p>{/if}
			</form>
			<p>{$_('ai_work.people')}</p>
		{/if}
		{#if saving}<p role="status">{$_('ai_talk.saving')}</p>
		{:else if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{$_(note.key)}</p>{/if}
	</section>
{/if}

<style>
	.ai-work { display: grid; gap: 12px; padding: 20px; margin-bottom: 18px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	h3 { margin: 0; font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); color: var(--w-text); }
	p { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	form { display: grid; gap: 14px; }
	fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
	legend { padding: 0; margin-bottom: 10px; font-weight: 600; color: var(--w-text); }
	.limits { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px 20px; }
	.limit { display: grid; gap: 4px; align-content: start; }
	label, .name { font-weight: 600; color: var(--w-text); }
	input { width: 7rem; margin-top: 2px; }
	.range { font-size: calc(12.5px * var(--w-fs, 1)); }
	.is-error { color: var(--w-danger); }
	.choices { display: flex; flex-wrap: wrap; gap: 10px; }
	@media (max-width: 640px) {
		.ai-work { padding: 14px; }
		.limits { grid-template-columns: minmax(0, 1fr); }
		input { width: 100%; min-height: 44px; }
		.choices > button { flex: 1 1 auto; min-height: 44px; }
	}
</style>
