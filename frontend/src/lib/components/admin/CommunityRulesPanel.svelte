<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onMount, tick } from 'svelte';
	import { opensWhen } from '$lib/actions/opensWhen';
	import { activeServerUrl } from '$lib/serverUrl';
	import { getAuthToken } from '$lib/authSession';
	import HouseRules from '$lib/houseRules/HouseRules.svelte';
	import { MOST_RULE_TEXT, rulesFromText, rulesToText, type Rule } from '$lib/houseRules/ruleText';
	import { askRules, saidYes, type PublishedRules } from '$lib/houseRules/saveRules';
	import Switch from '$lib/components/ui/Switch.svelte';

	/** The owner's first-time set-up shows this editor open and asks what is not published yet. */
	let { startOpen = false, ondirtychange, onsaved }: { startOpen?: boolean; ondirtychange?: (dirty: boolean) => void; onsaved?: () => void } = $props();
	const uid = $props.id();
	let published: PublishedRules | null = $state(null);
	/** The rules as a list. `null`: somebody wrote the text by hand, and it stays one until they want a list. */
	let list = $state<Rule[] | null>([]);
	let byHand = $state('');
	let pasted = $state('');
	let editor = $state<HouseRules | null>(null);
	let requireAckBeforePosting = $state(false);
	let askAgain = $state(true);
	let loading = $state(true);
	let saving = $state(false);
	let error = $state('');
	let saved = $state('');

	const text = $derived(list ? rulesToText(list) : byHand);
	const changed = $derived(published !== null && text !== published.text);
	const dirty = $derived(published !== null && (changed || pasted.trim() !== '' || requireAckBeforePosting !== published.requireAckBeforePosting));
	$effect(() => { ondirtychange?.(dirty); });

	async function request(body?: Parameters<typeof askRules>[2]) {
		const server = $activeServerUrl, token = getAuthToken(server);
		if (!token) throw new Error($_('crp.sign_in'));
		const rules = await askRules(server, token, body);
		if (body && rules.text) await saidYes(server, token, rules.revision);
		return rules;
	}
	function show(rules: PublishedRules): void {
		published = rules;
		const read = rulesFromText(rules.text);
		// The same rules stay the same rows, so that whoever is writing in one keeps their place.
		if (!read || !list || rulesToText(list) !== rules.text) list = read;
		byHand = rules.text;
		requireAckBeforePosting = rules.requireAckBeforePosting;
	}
	async function refresh() {
		loading = true; error = '';
		try { show(await request()); }
		catch (cause) { error = cause instanceof Error ? cause.message : $_('crp.load_failed'); }
		finally { loading = false; }
	}
	async function makeList(): Promise<void> {
		pasted = byHand;
		list = [];
		await tick();
		if (!editor?.take()) { list = null; pasted = ''; }
	}
	async function save() {
		// A text still in the box becomes the list first, so that they see what it turned into.
		if (list && editor?.take()) return;
		saving = true; error = ''; saved = '';
		try {
			show(await request({ text, requireAckBeforePosting: requireAckBeforePosting && text.trim() !== '', materialChange: !published?.text || askAgain }));
			saved = $_('crp.saved');
			onsaved?.();
		} catch (cause) { error = cause instanceof Error ? cause.message : $_('crp.publish_failed'); }
		finally { saving = false; }
	}
	onMount(() => { void refresh(); });
</script>

{#snippet choice(id: string, label: string, get: () => boolean, set: (on: boolean) => void)}
	<div class="choice"><Switch id="{uid}-{id}" labelledby="{uid}-{id}-label" bind:checked={get, set} /><label for="{uid}-{id}" id="{uid}-{id}-label">{label}</label></div>
{/snippet}

<details class="sc-panel rules-editor" use:opensWhen={startOpen}>
	<summary><strong>{$_('crp.title')}</strong><span>{$_('crp.summary_hint')}</span></summary>
	{#if error}<p class="sc-error" role="alert">{error}</p>{/if}
	{#if loading}<p>{$_('crp.loading')}</p>{:else if published === null}<div class="actions"><button type="button" class="w-btn w-btn--sm" onclick={refresh}>{$_('common.retry')}</button></div>{:else}
		<div class="rules">
			{#if list}<HouseRules bind:this={editor} rules={list} bind:pasted onchange={(rules) => { list = rules; saved = ''; }} />
				{#if published.text && !rulesFromText(published.text) && byHand === published.text}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => { list = null; pasted = ''; }}>{$_('crp.back_to_text')}</button>{/if}
			{:else}
				<label class="text">{$_('crp.rules_text')}<textarea class="w-field" bind:value={byHand} rows="9" maxlength={MOST_RULE_TEXT}></textarea></label>
				<button type="button" class="w-btn w-btn--sm" disabled={!byHand.trim()} onclick={() => void makeList()}>{$_('crp.make_list')}</button>
			{/if}
			{#if text.trim()}{@render choice('yes', $_('house_rules.say_yes'), () => requireAckBeforePosting, (on) => (requireAckBeforePosting = on))}{/if}
			{#if published.text && changed && text.trim()}{@render choice('again', $_('crp.ask_again'), () => askAgain, (on) => (askAgain = on))}{/if}
		</div>
		<div class="actions"><button type="button" class="w-btn w-btn--primary" onclick={save} disabled={saving || !dirty}>{saving ? $_('crp.saving') : $_('crp.publish')}</button>
			{#if saved && !dirty}<p class="sc-note" role="status">{saved}</p>{/if}</div>
	{/if}
</details>

<style>
	summary { display: grid; gap: 2px; cursor: pointer; }
	summary strong { color: var(--w-text); font: var(--w-t-subhead); }
	summary span { color: var(--w-mute); font: var(--w-t-small); }
	.rules { display: grid; justify-items: start; gap: 12px; margin-top: 16px; }
	.rules > :global(.house-rules) { width: 100%; }
	.text { display: grid; gap: 4px; width: 100%; color: var(--w-mute); font: var(--w-t-label-sm); }
	textarea { box-sizing: border-box; width: 100%; height: auto; padding-block: 10px; resize: vertical; }
	.choice { display: flex; align-items: center; gap: 12px; min-height: 32px; font: var(--w-t-ui); }
	.choice label { cursor: pointer; }
	.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; margin-top: 16px; }
</style>
