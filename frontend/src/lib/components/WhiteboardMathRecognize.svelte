<script lang="ts">
	import { _ } from '$lib/i18n';
	import { renderToString } from 'katex';
	import 'katex/dist/katex.min.css';
	import { formatConfidence } from '$lib/whiteboard/recognitionUi';

	interface Props {
		latex: string;
		confidence: number;
		partial: boolean;
		onAccept: (editedLatex: string) => void;
		onDismiss: () => void;
	}

	let { latex, confidence, partial, onAccept, onDismiss }: Props = $props();

	// The modal mounts fresh per recognition, so capturing the initial `latex`
	// as the edit buffer is intentional.
	function initialEditedLatex(): string {
		return latex;
	}
	let edited = $state(initialEditedLatex());
	let inputEl: HTMLTextAreaElement | null = $state(null);

	$effect(() => {
		inputEl?.focus();
	});

	const previewHtml = $derived.by(() => {
		if (!edited.trim()) return '';
		try {
			return renderToString(edited, {
				displayMode: false,
				output: 'html',
				throwOnError: false,
				strict: 'ignore'
			});
		} catch {
			return '';
		}
	});

	const confidenceLabel = $derived(formatConfidence(confidence));
	const confidenceLevel = $derived(
		confidence >= 0.7 ? 'high' : confidence >= 0.4 ? 'medium' : 'low'
	);

	function handleKeydown(event: KeyboardEvent) {
		event.stopPropagation();
		if (event.key === 'Enter' && !event.shiftKey) {
			event.preventDefault();
			onAccept(edited.trim());
		} else if (event.key === 'Escape') {
			event.preventDefault();
			onDismiss();
		}
	}
</script>

<div
	class="wr-overlay"
	role="dialog"
	aria-modal="true"
	aria-label={$_('wb.recognized_math')}
	tabindex="-1"
	onkeydown={handleKeydown}
>
	<div class="wr-panel">
		<header class="wr-header">
			<h2 class="wr-title">{$_('wb.recognized_math')}</h2>
			<span class="wr-badge wr-badge-{confidenceLevel}" title={$_('wb.recognition_confidence')}>
				{confidenceLabel}
			</span>
		</header>

		{#if partial}
			<p class="wr-note" role="note">
				Some symbols were uncertain — check the LaTeX below before accepting.
			</p>
		{/if}

		<div class="wr-preview" aria-live="polite">{@html previewHtml}</div>

		<textarea
			bind:this={inputEl}
			class="w-field wr-input"
			bind:value={edited}
			rows="2"
			spellcheck="false"
			autocomplete="off"
			placeholder="LaTeX"
		></textarea>

		<footer class="wr-footer">
			<button type="button" class="w-btn" onclick={onDismiss}>{$_('common.dismiss')}</button>
			<button
				type="button"
				class="w-btn w-btn--primary"
				disabled={!edited.trim()}
				onclick={() => onAccept(edited.trim())}
			>
				Accept
			</button>
		</footer>
	</div>
</div>

<style>
	.wr-overlay {
		position: absolute;
		inset: 0;
		z-index: 40;
		display: grid;
		place-items: center;
		padding: 20px;
		background: var(--w-scrim);
	}
	.wr-panel {
		display: grid;
		gap: 14px;
		box-sizing: border-box;
		width: min(440px, 100%);
		max-height: 100%;
		padding: 20px;
		overflow: auto;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		box-shadow: var(--w-shadow);
	}
	.wr-header {
		display: flex;
		align-items: baseline;
		justify-content: space-between;
		gap: 12px;
	}
	.wr-title {
		margin: 0;
		font: var(--w-t-subhead);
	}
	.wr-badge {
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.wr-badge-high {
		color: var(--w-ok);
	}
	.wr-badge-medium,
	.wr-note {
		color: var(--w-warn);
	}
	.wr-badge-low {
		color: var(--w-danger);
	}
	.wr-note {
		margin: 0;
		font: var(--w-t-small);
	}
	.wr-preview {
		display: grid;
		place-items: center;
		min-height: 72px;
		padding: 12px;
		overflow-x: auto;
		border-block: var(--w-bw) solid var(--w-line);
	}
	.wr-preview :global(.katex) {
		font-size: 1.35rem;
	}
	.wr-input {
		font: var(--w-t-mono);
		resize: vertical;
	}
	.wr-footer {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}
</style>
