<!--
	Opening a PowerPoint or OpenDocument file in Present (design contract §8.8, §7.13, §7.16).
	A centred kit dialog that leads with what this server can do:

	- checking: the 2px line and one sentence; nothing has been sent;
	- not configured: an info notice first ($_('office.slides.convert_off')) and the way
	  forward (export a PDF and open that); no consent text for a step that cannot happen;
	- configured: the consent facts verbatim in meaning (the whole original is uploaded, it may
	  hold notes, hidden slides or embedded material, the operator can read it, the result is a
	  static preview, nothing reaches a channel until approved), then "Upload original for static
	  conversion". Cancel discards the result; it cannot retract bytes already sent.
-->
<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { request, WorkspaceError, type Scope } from '../bridge';
	import { to64, from64 } from '../session';
	import { _ } from '$lib/i18n';
	import { Said, spoken } from '../serverWords';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	let { scope, file, onconverted, oncancel }: {
		scope: Scope; file: File;
		onconverted: (pdf: File, original: File) => Promise<void>;
		oncancel: () => void;
	} = $props();
	let maxBytes = $state((2 * 1024 * 1024 - 1024) / 4 * 3);
	let configured = $state(false), checking = $state(true), busy = $state(false), error = $state(''), errorDetail = $state<unknown>(null);
	let open = $state(true);
	const abort = new AbortController();
	let alive = true;
	const current = () => { abort.signal.throwIfAborted(); if (!alive || !scope.isCurrent()) throw new Said($_('office.slides.convert_account')); };
	/** What the server says here is about the converter, not about a file somebody may or may not change. */
	const say = (e: unknown, cause: string) => e instanceof WorkspaceError && e.status !== 401 ? (e.status === 429 ? $_('office.slides.convert_full') : cause) : spoken(e, $_, $_('office.trouble.present'), cause);
	onMount(() => {
		void request<{ configured: boolean; maxBytes: number }>(scope, '/conversion', undefined, undefined, abort.signal)
			.then(result => { current(); configured = result.configured === true; if (Number.isSafeInteger(result.maxBytes) && result.maxBytes > 0) maxBytes = Math.min(maxBytes, result.maxBytes); })
			.catch(e => { if (alive && !abort.signal.aborted) { errorDetail = e; error = say(e, $_('office.slides.convert_ask_failed')); } })
			.finally(() => { if (alive) checking = false; });
	});
	onDestroy(() => { alive = false; abort.abort(); });
	function cancel() { abort.abort(); open = false; oncancel(); }
	async function convert() {
		if (busy || !configured) return;
		busy = true; error = '';
		try {
			current();
			const extension = file.name.split('.').pop()?.toLowerCase();
			if (!['pptx', 'odp'].includes(extension || '') || file.size > maxBytes) throw new Said($_('office.slides.convert_size', { values: { max: (maxBytes / (1024 * 1024)).toFixed(1) } }));
			const bytes = new Uint8Array(await file.arrayBuffer()); current();
			const result = await request<{ pdf: string }>(scope, '/conversion', {
				extension, data: to64(bytes), consent: true
			}, undefined, abort.signal);
			current();
			const pdf = from64(result.pdf);
			if (pdf.byteLength > 12 * 1024 * 1024 || new TextDecoder().decode(pdf.subarray(0, 5)) !== '%PDF-') throw new Said($_('office.slides.convert_bad'));
			const converted = new File([pdf as BlobPart], file.name.replace(/\.(pptx|odp)$/i, '.pdf'), { type: 'application/pdf' });
			// Its warnings are English. The dialog before and the hints after say the same in the person's language.
			await onconverted(converted, file);
		} catch (e) { if (alive && !abort.signal.aborted) { errorDetail = e; error = say(e, $_('office.slides.convert_failed')); } }
		finally { if (alive) busy = false; }
	}
</script>

<BaseModal closeLabel={$_('common.close')} isOpen={open} onClose={cancel} size="md" padded title={$_('office.slides.convert_title')} note={file.name}>
	<div class="present-dialog">
		{#if checking}
			<LoadLine label={$_('office.slides.convert_checking')} />
			<p class="present-dialog__truth" role="status">{$_('office.slides.convert_checking_text')}</p>
		{:else if !configured && !error}
			<Notice tone="info" title={$_('office.slides.convert_off')} text={$_('office.slides.convert_off_text')} />
		{:else}
			{#if error}<Notice title={error} text={$_('office.slides.convert_kept')} error={errorDetail} />{/if}
			{#if configured}
				<p class="present-dialog__truth">{$_('office.slides.convert_goes')} <strong>{$_('office.slides.convert_reads')}</strong></p>
				<p class="present-dialog__truth">{$_('office.slides.convert_result')}</p>
				{#if busy}<p class="present-dialog__truth" role="status">{$_('office.slides.convert_busy')}</p>{/if}
			{/if}
		{/if}
	</div>
	<div slot="footer" class="w-dialog__foot">
		{#if !checking && !configured}
			<button type="button" class="w-btn w-btn--primary" onclick={cancel}>{$_('common.close')}</button>
		{:else}
			<button type="button" class="w-btn w-btn--quiet" onclick={cancel}>{$_('common.cancel')}</button>
			<button type="button" class="w-btn w-btn--primary" disabled={checking || busy || !configured} onclick={() => void convert()}>{$_('office.slides.convert_go')}</button>
		{/if}
	</div>
</BaseModal>
