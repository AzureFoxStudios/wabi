<script lang="ts">
	/**
	 * Server Center › AI: whether AIs may answer each other, whether members' AIs may call the
	 * server's, and the four limits that end such a conversation. The owner changes them, each part with its own save; admins read them.
	 */
	import { onMount, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { AI_TALK_LIMITS, aiTalkSaveNoteKey, isUnreadable, readAiTalk, STRICT, USUAL_LIMITS, wrongFields, type AiTalk, type AiTalkField, type AiTalkLimits } from '$lib/aiTalk';
	import { getAdminPolicy, saveAdminPolicy } from '$lib/api/admin';
	import { ensureFreshAccessToken } from '$lib/api/authRefresh';
	import { getAuthToken } from '$lib/authSession';
	import { activeServerUrl } from '$lib/serverUrl';
	import { currentUser } from '$lib/socket';
	import Switch from '../ui/Switch.svelte';

	const uid = $props.id();
	const WORDS: Record<AiTalkField, string> = { chainDepth: 'chain', floorPosts: 'floor', roomPostsPerMinute: 'room', serverPostsPerMinute: 'server' };

	let view = $state<'loading' | 'ready' | 'unreadable' | 'error'>('loading');
	let saved = $state.raw<AiTalk>(STRICT);
	/** What the fields hold: a number, or null while one is empty. */
	let typed = $state<Record<AiTalkField, number | null>>({ ...STRICT.limits });
	let saving = $state(false);
	let note = $state<{ key: string; error: boolean } | null>(null);
	/** Re-mounts the Switch, so that it always shows what the server says. */
	let switchKey = $state(0);
	let epoch = 0;

	const isOwner = $derived($currentUser?.highestRole === 'owner');
	const isStaff = $derived(isOwner || $currentUser?.highestRole === 'admin');
	const realm = $derived(JSON.stringify([$activeServerUrl, $currentUser?.dbUserId ?? null, $currentUser?.highestRole ?? null]));
	const wrong = $derived(wrongFields(typed));
	const changed = $derived(saved.damaged || AI_TALK_LIMITS.some(({ field }) => typed[field] !== saved.limits[field]));
	const usual = $derived(AI_TALK_LIMITS.every(({ field }) => typed[field] === USUAL_LIMITS[field]));

	/** `keep`: what is typed and not saved stays. */
	async function load(keep = false): Promise<void> {
		const ticket = ++epoch;
		try {
			const token = isStaff ? getAuthToken($activeServerUrl) : null;
			if (!token) throw new Error('signed out');
			const [wake, limits] = await Promise.all([getAdminPolicy<unknown>(token, 'bot_wake'), getAdminPolicy<unknown>(token, 'ai_conversation_limits')]);
			if (ticket !== epoch) return;
			saved = readAiTalk(wake.config, limits.config);
			view = 'ready';
		} catch (error) {
			if (ticket !== epoch) return;
			saved = STRICT;
			view = isUnreadable(error) ? 'unreadable' : 'error';
		}
		if (!keep) typed = { ...saved.limits };
		switchKey += 1;
	}

	$effect(() => { realm; untrack(() => { view = 'loading'; saving = false; note = null; void load(); }); });
	onMount(() => () => { epoch += 1; });

	async function save(key: 'bot_wake' | 'ai_conversation_limits', config: object, keep: boolean): Promise<void> {
		if (!isOwner || saving || view !== 'ready') return;
		const before = realm, server = $activeServerUrl;
		saving = true;
		note = null;
		let result = { key: 'ai_talk.saved', error: false };
		try {
			await ensureFreshAccessToken(server);
			const token = getAuthToken(server);
			if (before !== realm) return;
			if (!token) throw new Error('signed out');
			await saveAdminPolicy(token, key, config);
		} catch (error) {
			result = { key: aiTalkSaveNoteKey(error), error: true };
		}
		if (before !== realm) return;
		await load(keep || result.error);
		if (before !== realm) return;
		saving = false;
		note = result;
	}
	function saveLimits(event: SubmitEvent): void {
		event.preventDefault();
		if (wrong.length || !changed) return;
		void save('ai_conversation_limits', { ...typed } as AiTalkLimits, false);
	}
</script>

{#if isStaff}
	<section class="ai-talk" aria-labelledby="{uid}-label" aria-busy={view === 'loading' || saving}>
		<div class="w-srow">
			<div class="w-srow__text">
				<h3 class="w-srow__label" id="{uid}-label">{$_('ai_talk.label')}</h3>
				<p class="w-srow__hint" id="{uid}-hint">{$_('ai_talk.hint')}</p>
			</div>
			<div class="w-srow__control">
				{#if isOwner && view === 'ready'}
					{#key switchKey}<Switch labelledby="{uid}-label" describedby="{uid}-hint" checked={saved.on} disabled={saving} onchange={(on) => void save('bot_wake', { ownerBotsWakeEachOther: on }, true)} />{/key}
				{:else if view === 'ready'}<span class="fact">{$_(saved.on ? 'ai_talk.on' : 'ai_talk.off')}</span>{/if}
			</div>
		</div>
		<p>{$_('ai_talk.where')}</p>

		{#if view === 'loading'}<p role="status">{$_('ai_talk.loading')}</p>
		{:else if view === 'error'}<p class="is-error" role="alert">{$_('ai_talk.load_failed')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void load()}>{$_('ai_talk.retry')}</button></p>
		{:else if view === 'unreadable'}<p class="is-error" role="alert">{$_('ai_talk.unreadable')} <button type="button" class="w-btn w-btn--quiet" onclick={() => void load()}>{$_('ai_talk.retry')}</button></p>
		{:else}
			<div class="w-srow">
				<div class="w-srow__text">
					<h4 class="w-srow__label" id="{uid}-members">{$_('ai_talk.members_label')}</h4>
					<p class="w-srow__hint" id="{uid}-members-hint">{$_(saved.membersCall === null ? 'ai_talk.members_old' : 'ai_talk.members_hint')}{#if saved.membersCall && !saved.on}{' '}{$_('ai_talk.members_waits')}{/if}</p>
				</div>
				{#if saved.membersCall !== null}
					<div class="w-srow__control">
						{#if isOwner}{#key switchKey}<Switch labelledby="{uid}-members" describedby="{uid}-members-hint" checked={saved.membersCall} disabled={saving} onchange={(on) => void save('bot_wake', { memberAisWakeOwnerBots: on }, true)} />{/key}
						{:else}<span class="fact">{$_(saved.membersCall ? 'ai_talk.on' : 'ai_talk.off')}</span>{/if}
					</div>
				{/if}
			</div>
			<p>{$_('ai_talk.paid')}</p>
			{#if saved.damaged}<p class="is-error" role="alert">{$_('ai_talk.damaged')}</p>{/if}
			<form onsubmit={saveLimits} novalidate>
				<fieldset disabled={saving}>
					<legend>{$_('ai_talk.limits')}</legend>
					<div class="limits">
						{#each AI_TALK_LIMITS as { field, usual: normal, max } (field)}
							{@const id = `${uid}-${field}`}
							<div class="limit">
								{#if isOwner}<label for={id}>{$_(`ai_talk.${WORDS[field]}`)}</label>
								{:else}<span class="name">{$_(`ai_talk.${WORDS[field]}`)}: <strong>{saved.limits[field]}</strong></span>{/if}
								<p id="{id}-hint">{$_(`ai_talk.${WORDS[field]}_hint`)}</p>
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
						<button type="button" class="w-btn" disabled={saving || usual} onclick={() => { typed = { ...USUAL_LIMITS }; note = null; }}>{$_('ai_talk.usual')}</button>
					</div>
				{:else}<p>{$_('ai_talk.owner_only')}</p>{/if}
			</form>
			<p>{$_('ai_talk.people')}</p>
		{/if}
		{#if saving}<p role="status">{$_('ai_talk.saving')}</p>
		{:else if note}<p class:is-error={note.error} role={note.error ? 'alert' : 'status'}>{$_(note.key)}</p>{/if}
	</section>
{/if}

<style>
	.ai-talk { display: grid; gap: 12px; padding: 20px; margin-bottom: 18px; border: var(--w-bw, 1px) solid var(--w-line); border-radius: calc(14px * var(--w-rs, 1)); background: var(--w-bg2); font: 400 calc(13.5px * var(--w-fs, 1))/1.5 var(--w-sans); color: var(--w-text); }
	.ai-talk > .w-srow { padding-block: 0; border: 0; }
	h4 { margin: 0; }
	h3 { margin: 0; font: 600 calc(16px * var(--w-fs, 1))/1.4 var(--w-sans); color: var(--w-text); }
	p { margin: 0; color: var(--w-mute); overflow-wrap: anywhere; }
	form { display: grid; gap: 14px; }
	fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
	legend { padding: 0; margin-bottom: 10px; font-weight: 600; color: var(--w-text); }
	.limits { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px 20px; }
	.limit { display: grid; gap: 4px; align-content: start; }
	label, .name, .fact { font-weight: 600; color: var(--w-text); }
	input { width: 7rem; margin-top: 2px; }
	.range { font-size: calc(12.5px * var(--w-fs, 1)); }
	.is-error { color: var(--w-danger); }
	.choices { display: flex; flex-wrap: wrap; gap: 10px; }
	@media (max-width: 640px) {
		.ai-talk { padding: 14px; }
		.limits { grid-template-columns: minmax(0, 1fr); }
		input { width: 100%; min-height: 44px; }
		.choices > button { flex: 1 1 auto; min-height: 44px; }
	}
</style>
