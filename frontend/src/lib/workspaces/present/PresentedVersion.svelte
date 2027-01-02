<!--
	$_('office.slides.room_update') for a deck with a live room (design contract §8.8, §7.13).
	The deck's Present menu calls `prepare()`; this component owns the review dialog. The audience
	stays on its approved revision until the presenter approves this preview, and the preview is
	checked against the deck again before and after publishing (versionPreview.ts). Speaker notes
	are never part of it. Failures go to the deck's notice (`onerror`), success is a toast.
-->
<script lang="ts">
	import { onDestroy } from 'svelte';
	import type { ArtifactSession } from '../session';
	import { request, type AudienceState } from '../bridge';
	import AudienceSlideView from '../AudienceSlide.svelte';
	import { audienceSlides } from './model';
	import { prepareEdition, verifyEdition, type ApprovedEdition } from './versionPreview';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import { _ } from '$lib/i18n';
	import { Said, spoken } from '../serverWords';
	import { toast } from '$lib/toast';

	let { session, roomId, onerror = () => {} }: { session: ArtifactSession; roomId: string; onerror?: (error: unknown, cause: string) => void } = $props();
	let open = $state(false);
	let preview = $state<ApprovedEdition | null>(null);
	let destination = $state(''), busy = $state(false), error = $state(''), errorDetail = $state<unknown>(null);
	let controller: AudienceState | null = null;
	let alive = true;
	onDestroy(() => { alive = false; });
	const aspect = () => Number(session.data.get('aspect') || 16 / 9);
	const current = () => { if (!alive || !session.scope.isCurrent()) throw new Said($_('office.slides.update_account')); };
	const say = (e: unknown, cause: string) => spoken(e, $_, $_('office.trouble.present'), cause);

	/** Fetch the room, then open the review of the next audience version. */
	export async function prepare() {
		if (busy) return;
		busy = true; error = '';
		try {
			current();
			await session.flush();
			controller = await request<AudienceState>(session.scope, `/presentations/${roomId}`);
			current();
			if (!controller.canControl || controller.ended) throw new Said($_('office.slides.update_not_you'));
			preview = prepareEdition(audienceSlides(session.data), aspect(), controller.slideId);
			destination = preview.destination;
			open = true;
		} catch (e) {
			if (!alive) return;
			if (open) { errorDetail = e; error = say(e, $_('office.slides.update_look_failed')); }
			else onerror(e, $_('office.slides.update_unreached'));
		}
		finally { if (alive) busy = false; }
	}

	function close() {
		if (busy) return;
		open = false; preview = null; controller = null; error = '';
	}

	async function approve() {
		if (busy || !preview || !controller) return;
		const approved = preview, state = controller, target = destination;
		busy = true; error = '';
		try {
			current();
			verifyEdition(approved, audienceSlides(session.data), aspect(), target);
			// Persist/publish through the ordinary ACL-checked artifact path. Its response
			// may include remote edits, so check the approved DTO a second time afterward.
			await session.publish(session.record.meta?.mode || 'snapshot');
			current();
			verifyEdition(approved, audienceSlides(session.data), aspect(), target);
			const sourceSequence = session.record.meta?.sequence;
			if (sourceSequence === undefined) throw new Said($_('office.slides.update_no_answer'));
			await request<AudienceState>(session.scope, `/presentations/${roomId}`, {
				action: 'update', generation: state.generation, sequence: state.sequence,
				sourceSequence, slideId: target
			});
			current();
			open = false; preview = null; controller = null;
			toast($_('office.slides.update_done'), { tone: 'info', timeout: 7000 });
		} catch (e) { if (alive) { errorDetail = e; error = say(e, $_('office.slides.update_failed')); } }
		finally { if (alive) busy = false; }
	}
</script>

<BaseModal closeLabel={$_('common.close')} isOpen={open} onClose={close} size="lg" padded title={$_('office.slides.update_title')} note={$_('office.slides.update_note')}>
	<div class="present-dialog">
		<p class="present-dialog__truth">{$_('office.slides.update_text')}</p>
		{#if error}<Notice title={error} text={$_('office.slides.update_still')} error={errorDetail} />{/if}
		{#if preview}
			{#if preview.currentMissing}<Notice tone="warn" title={$_('office.slides.update_missing')} text={$_('office.slides.update_missing_text')} />{/if}
			<label class="present-field">
				<span class="w-label">{$_('office.slides.update_from')}</span>
				<span class="w-field">
					<select aria-label={$_('office.slides.update_from')} bind:value={destination} disabled={busy}>
						<option value="" disabled>{$_('office.slides.update_pick')}</option>
						{#each preview.slides as slide, index (slide.id)}<option value={slide.id}>{index + 1}. {slide.title || $_('audience_ws.untitled')}</option>{/each}
					</select>
				</span>
			</label>
			<p class="present-dialog__count">{$_('office.slides.update_count', { values: { count: preview.slides.length } })}</p>
			<ol class="present-thumbs" aria-label={$_('office.slides.update_slides')}>
				{#each preview.slides as slide, index (slide.id)}
					<li class="present-thumbs__item" class:present-thumbs__item--current={slide.id === destination}>
						<span class="present-thumbs__frame" aria-hidden="true"><AudienceSlideView {slide} aspect={preview.aspect} /></span>
						<span class="present-thumbs__caption"><span class="present-thumbs__num">{index + 1}</span>{slide.title || $_('audience_ws.untitled')}</span>
					</li>
				{/each}
			</ol>
		{/if}
	</div>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={close}>{$_('common.cancel')}</button>
		<button type="button" class="w-btn" disabled={busy} onclick={() => void prepare()}>{$_('office.slides.update_again')}</button>
		<button type="button" class="w-btn w-btn--primary" disabled={busy || !destination} onclick={() => void approve()}>{$_('office.slides.update_show')}</button>
	</div>
</BaseModal>
