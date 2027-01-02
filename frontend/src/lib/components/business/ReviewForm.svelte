<!--
	Brings work before the project for a look, or brings it back changed. It asks for what to look at
	and for what was and was not checked, so whoever looks does not have to guess.
-->
<script lang="ts">
	import { untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { linesProblem, whyNot } from '$lib/business/projectRefusal';
	import { askReview, checkLine, checksFrom, checksText, CHECK_LENGTH, MOST_CHECKS, MOST_ITEMS, placeFrom, renewReview, REVIEW_KINDS, type ItemRole, type Review, type ReviewItem, type ReviewKind } from '$lib/business/projectReviews';
	import { uploadAlbumFile } from '$lib/components/media-albums/mediaAlbumUpload';
	import { keepForm, mayDiscard } from '$lib/business/projectDrafts.svelte';
	import { showToast } from '$lib/toast';
	import DraftNote from '$lib/components/ui/DraftNote.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Select from '$lib/components/ui/Select.svelte';

	let { channelId, again = null, onsaved, oncancel }: { channelId: string; again?: Review | null; onsaved: (row: Review) => void; oncancel: () => void } = $props();

	const id = $props.id();
	const old = untrack(() => again);
	const words = $state({
		title: old?.title ?? '', kind: (old?.kind ?? 'artwork') as string, summary: old?.summary ?? '',
		items: (old ? structuredClone($state.snapshot(old.items)) : []) as ReviewItem[],
		passed: old ? checksText(old.checks, 'passed') : '', failed: old ? checksText(old.checks, 'failed') : '', notRun: old ? checksText(old.checks, 'not_run') : '',
		/** A place to look at that is not on the list yet. */
		typed: ''
	});
	const draft = untrack(() => keepForm(channelId, `review:${old?.reviewId ?? 'new'}`, words, { revision: old?.revision, arrived: onsaved }));
	let uploading = $state(false);
	let saving = $state(false);
	let error = $state('');
	const movedOn = $derived(!draft.looking && draft.written && old && draft.before && draft.before.revision !== old.revision);
	let alive = true;
	$effect(() => () => { alive = false; });
	const checks = $derived([...checksFrom(words.passed, 'passed', old?.checks), ...checksFrom(words.failed, 'failed', old?.checks), ...checksFrom(words.notRun, 'not_run', old?.checks)]);
	/** What the server would refuse is said while it is typed. */
	const wrong = $derived.by(() => {
		const known = old?.checks.map(checkLine) ?? [];
		const line = (text: string) => linesProblem(text, CHECK_LENGTH, known);
		return {
			passed: line(words.passed), failed: line(words.failed), notRun: line(words.notRun),
			all: checks.length > MOST_CHECKS ? $_('refused.too_many_checks', { values: { n: checks.length, most: MOST_CHECKS } })
				: words.items.length > MOST_ITEMS ? $_('refused.too_many_items', { values: { n: words.items.length, most: MOST_ITEMS } }) : ''
		};
	});
	const ready = $derived(!!words.title.trim() && !saving && !uploading && !Object.values(wrong).some(Boolean));

	async function addFile(role: ItemRole, input: HTMLInputElement): Promise<void> {
		const file = input.files?.[0];
		input.value = '';
		if (!file || uploading) return;
		uploading = true;
		error = '';
		try {
			const saved = await uploadAlbumFile(channelId, file, () => alive);
			words.items = [...words.items.filter((item) => role === 'reference' || item.role !== role), { label: file.name.slice(0, 200), role, link: saved.fileUrl, lore: null }];
		} catch {
			error = $_('pflow.rv_upload_failed');
			if (!alive) showToast($_('refused.upload_left', { values: { name: file.name } }), 'error');
		} finally { uploading = false; }
	}
	function addTyped(): boolean {
		if (!words.typed.trim()) return true;
		const found = placeFrom(words.typed);
		if (!found) { error = $_('pflow.rv_place_wrong'); return false; }
		words.items = [...words.items, found];
		words.typed = '';
		error = '';
		return true;
	}
	async function save(): Promise<void> {
		if (!ready || !addTyped()) return;
		saving = true;
		error = '';
		const work = {
			title: words.title.trim(), kind: words.kind as ReviewKind, summary: words.summary.trim(), items: $state.snapshot(words.items),
			checks: $state.snapshot(checks),
			...(old?.taskId ? { taskId: old.taskId } : {})
		};
		try {
			onsaved(old ? await draft.send({ what: 'round', id: old.reviewId, revision: old.revision, round: old.round, work }, ({ onto }) => renewReview(channelId, onto ?? old, work))
				: await draft.send({ what: 'review', work }, ({ operationId, correct }) => askReview(channelId, operationId, work, correct)));
		}
		catch (cause) { error = whyNot(cause, old ? { changed: $_('refused.changed_press_again') } : {}); } finally { saving = false; }
	}
	async function cancel(): Promise<void> {
		if (!(await mayDiscard(draft.written))) return;
		draft.settle();
		oncancel();
	}
	const start = (node: HTMLElement) => untrack(() => node.focus());
</script>

{#snippet pick(role: ItemRole, words: string)}
	<label class="w-btn w-btn--sm pick"><Icon name="upload" size={14} />{words}<input type="file" disabled={uploading} onchange={(event) => void addFile(role, event.currentTarget)} /></label>
{/snippet}

<form class="review-form" inert={saving} aria-label={$_(old ? 'pflow.rv_again' : 'pflow.rv_new')} onsubmit={(event) => { event.preventDefault(); void save(); }}>
	<div><label class="w-label" for="{id}-title">{$_('pflow.rv_title')}</label><input id="{id}-title" class="w-field" maxlength="200" required bind:value={words.title} use:start /></div>
	<Select label={$_('pflow.rv_kind')} heading={$_('pflow.rv_kind')} options={REVIEW_KINDS.map((value) => ({ value, label: $_(`pflow.rv_kind_${value}`) }))} bind:value={words.kind} />
	<div><label class="w-label" for="{id}-summary">{$_('pflow.rv_summary')}</label><textarea id="{id}-summary" class="w-field" rows="2" maxlength="4000" bind:value={words.summary}></textarea></div>
	<fieldset>
		<legend class="w-label">{$_('pflow.rv_look_at')}</legend>
		{#if words.items.length}
			<ul>
				{#each words.items as item, index}
					<li><span class="role">{$_(`pflow.rv_role_${item.role}`)}</span><span class="label">{item.label}</span><button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('pflow.rv_remove', { values: { name: item.label } })} onclick={() => (words.items = words.items.filter((_item, at) => at !== index))}><Icon name="x" size={14} /></button></li>
				{/each}
			</ul>
		{/if}
		<div class="files">{@render pick('before', $_('pflow.rv_file_before'))}{@render pick('after', $_('pflow.rv_file_after'))}{@render pick('reference', $_('pflow.rv_file_other'))}</div>
		<div class="typed"><input class="w-field" aria-label={$_('pflow.rv_place')} placeholder={$_('pflow.rv_place')} maxlength="2000" bind:value={words.typed} onkeydown={(event) => { if (event.key === 'Enter') { event.preventDefault(); addTyped(); } }} /><button type="button" class="w-btn" disabled={!words.typed.trim()} onclick={addTyped}>{$_('pflow.rv_add')}</button></div>
	</fieldset>
	<div class="checks">
		<div><label class="w-label" for="{id}-passed">{$_('pflow.rv_passed')}</label><textarea id="{id}-passed" class="w-field" rows="3" aria-describedby="{id}-passed-wrong" bind:value={words.passed} placeholder={$_('pflow.rv_one_a_line')}></textarea><p class="wrong" id="{id}-passed-wrong" role="status">{wrong.passed}</p></div>
		<div><label class="w-label" for="{id}-not">{$_('pflow.rv_not_run')}</label><textarea id="{id}-not" class="w-field" rows="3" aria-describedby="{id}-not-wrong" bind:value={words.notRun} placeholder={$_('pflow.rv_one_a_line')}></textarea><p class="wrong" id="{id}-not-wrong" role="status">{wrong.notRun}</p></div>
	</div>
	{#if words.failed}<div><label class="w-label" for="{id}-failed">{$_('pflow.rv_failed')}</label><textarea id="{id}-failed" class="w-field" rows="2" aria-describedby="{id}-failed-wrong" bind:value={words.failed}></textarea><p class="wrong" id="{id}-failed-wrong" role="status">{wrong.failed}</p></div>{/if}
	{#if wrong.all}<p class="wrong" role="status">{wrong.all}</p>{/if}
	{#if error || movedOn}<Notice title={error || $_('drafts.moved_on')} />{/if}
	<footer>
		<button type="submit" class="w-btn w-btn--primary" disabled={!ready} aria-busy={saving || uploading}>{uploading ? $_('wb.uploading') : $_(old ? 'pflow.rv_send_again' : 'pflow.rv_send')}</button>
		<button type="button" class="w-btn w-btn--quiet" disabled={saving} onclick={() => void cancel()}>{$_('common.cancel')}</button>
		{#if draft.written}<DraftNote kept={draft.kept} />{/if}
	</footer>
</form>

<style>
	.review-form { display: flex; flex-direction: column; gap: 12px; max-width: 40rem; padding: 12px 0 20px; }
	.review-form > div, .checks > div { display: flex; flex-direction: column; min-width: 0; }
	textarea.w-field { font: var(--w-t-ui); }
	.wrong { margin: 4px 0 0; color: var(--w-danger); font: var(--w-t-small); }
	.wrong:empty { display: none; }
	fieldset { display: grid; gap: 8px; min-width: 0; margin: 0; padding: 0; border: 0; }
	ul { display: grid; gap: 4px; margin: 0; padding: 0; list-style: none; }
	li { display: flex; align-items: center; gap: 8px; font: var(--w-t-small); }
	.role { flex: none; color: var(--w-mute); }
	.label { min-width: 0; overflow-wrap: anywhere; }
	.files, .typed, footer { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
	.typed input { flex: 1 1 14rem; min-width: 0; }
	.pick { position: relative; cursor: pointer; }
	.pick input { position: absolute; inset: 0; width: 100%; opacity: 0; cursor: pointer; }
	.pick:focus-within { outline: 2px solid var(--w-accent); outline-offset: 2px; }
	.review-form > .checks { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); gap: 12px; }
</style>
