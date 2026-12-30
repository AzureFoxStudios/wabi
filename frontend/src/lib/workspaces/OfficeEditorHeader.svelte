<!--
	The office editor header (design contract §7.23, §8.8): StageBar row A while a document,
	spreadsheet or deck is open. ArtifactShell registers it with setStageHeader; the StageBar draws
	the actions (Share…, ⋯) after it.

	Left to right: the tool crumb back to the library, PREVIEW, a chevron, the title as a borderless
	serif input, the locality tag (or the seal chip "Server-readable" plus "Shared · Editor") and the
	save state (role=status). An optional mode segment (Documents: Write | Read) sits at the end,
	just before the actions. Below a 760px stage the crumb collapses to the tool glyph and the
	locality tag to its dot; the words stay in the tooltip and for assistive tech.
-->
<script module lang="ts">
	export interface OfficeHeaderModes {
		label: string;
		options: { value: string; label: string }[];
		value: string;
		onchange: (value: string) => void;
	}
</script>

<script lang="ts">
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import type { IconName } from '$lib/components/ui/icons';
	import { _ } from '$lib/i18n';
	import { isMobile } from '$lib/layoutStoreStates';

	interface Props {
		tool: 'documents' | 'sheets' | 'present';
		title: string;
		editable: boolean;
		ontitle: (value: string) => void;
		onlibrary: () => void;
		/** Null while the file is private on this device. */
		shared: { role: string; mode: 'live' | 'snapshot' } | null;
		status: string;
		/** A short reference to the selected passage or cells, when there is one. */
		selection?: string | null;
		modes?: OfficeHeaderModes | null;
	}

	let { tool, title, editable, ontitle, onlibrary, shared, status, selection = null, modes = null }: Props = $props();

	const ICON: Record<Props['tool'], IconName> = { documents: 'file', sheets: 'sheet', present: 'present' };
	const name = $derived($_(`places.${tool}`));
	const role = $derived(shared ? $_(shared.role === 'owner' ? 'server_policy.role_owner' : `office.share.${shared.role}`) : '');
	const sharedTitle = $derived(shared ? `${$_(`office.frame.${shared.mode}_hint`)} ${$_('office.frame.server_reads')}` : '');
</script>

<!-- One row; on a phone the name stands over the words about it. -->
<span class="oeh-row">
<button type="button" class="oeh-crumb" onclick={onlibrary} aria-label={$_('office.frame.tool_library', { values: { tool: name } })} title={$_('office.frame.back_to_library', { values: { tool: name } })}>
	<Icon name={ICON[tool]} size={16} class="oeh-crumb__glyph" />
	<span class="oeh-crumb__words">{name}</span>
</button>
<span class="w-tag w-tag--mat oeh-chip" title={$_('maturity.preview_title')}>{$_('maturity.preview')}</span>
<Icon name="chevRight" size={14} class="oeh-sep" />
<input
	class="oeh-title"
	aria-label={$_('office.frame.document_title')}
	value={title}
	maxlength="200"
	placeholder={$_('office.frame.untitled')}
	disabled={!editable}
	oninput={(event) => {
		const value = event.currentTarget.value;
		if (value.trim()) ontitle(value);
	}}
	onblur={(event) => {
		// An emptied name is not saved; put the current title back instead of leaving a blank field.
		if (!event.currentTarget.value.trim()) event.currentTarget.value = title;
	}}
/>
{#if shared}
	<span class="w-seal oeh-chip" title={$_('office.frame.server_reads')}><Icon name="lockOpen" />{$_('privacy.state.server_readable')}</span>
	<span class="w-tag oeh-chip oeh-scope" title={sharedTitle}><span class="w-dot oeh-scope__dot" aria-hidden="true"></span><span class="oeh-scope__words">{$_('office.frame.shared_as', { values: { role } })}</span></span>
{:else}
	<span class="w-tag oeh-chip oeh-scope" title={$_('office.frame.private_hint')}><span class="w-dot oeh-scope__dot" aria-hidden="true"></span><span class="oeh-scope__words">{$_('office.frame.private_here')}</span></span>
{/if}
<span class="oeh-status" role="status">{status}{#if selection}<span class="oeh-selection">{` · ${selection}`}</span>{/if}</span>
</span>
<!-- On a phone the modes are rows in ⋯ (ArtifactShell), so the title keeps row A. -->
{#if modes && !$isMobile}
	<Segmented class="oeh-modes" label={modes.label} options={modes.options} value={modes.value} onchange={modes.onchange} />
{/if}

<style>
	.oeh-row {
		display: contents;
	}
	.oeh-crumb {
		flex: none;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		min-height: 28px;
		margin: 0;
		padding: 0 4px;
		border: 0;
		border-radius: var(--radius-sm);
		background: none;
		color: var(--w-mute);
		font: var(--w-t-label);
		cursor: pointer;
		transition: color var(--w-dur-1) var(--w-ease);
	}
	.oeh-crumb:hover {
		color: var(--w-text);
	}
	.oeh-crumb:focus-visible {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	/* The glyph shows only once the words collapse (below a 760px stage). */
	.oeh-crumb :global(.oeh-crumb__glyph) {
		display: none;
	}
	.oeh-chip {
		flex: none;
		align-self: center;
	}
	:global(.oeh-sep) {
		flex: none;
		color: var(--w-faint);
	}
	/* The title is the document's name, not a field: borderless serif until hovered or focused. */
	/* As wide as the name (field-sizing), between 96px and 46ch; it shrinks before the actions. */
	.oeh-title {
		flex: 0 1 auto;
		box-sizing: border-box;
		min-width: 96px;
		max-width: 46ch;
		field-sizing: content;
		height: 34px;
		margin: 0;
		padding: 0 6px;
		border: var(--w-bw, 1px) solid transparent;
		border-radius: var(--radius-sm);
		background: transparent;
		color: var(--w-text);
		font: 400 calc(19px * var(--w-fs)) / 1.25 var(--w-serif);
		text-overflow: ellipsis;
		transition:
			border-color var(--w-dur-1) var(--w-ease),
			box-shadow var(--w-dur-1) var(--w-ease);
	}
	@supports not (field-sizing: content) {
		.oeh-title {
			width: 22ch;
		}
	}
	.oeh-title:hover:not(:disabled) {
		border-color: var(--w-line-strong);
	}
	.oeh-title:focus-visible {
		border-color: var(--w-accent);
		outline: 2px solid color-mix(in srgb, var(--w-accent) 35%, transparent);
		outline-offset: 0;
	}
	.oeh-title:disabled {
		opacity: 1;
		color: var(--w-text);
		cursor: default;
	}
	.oeh-scope__dot {
		display: none;
	}
	.oeh-status {
		flex: 0 1 auto;
		min-width: 0;
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-micro);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	/* The mode segment closes the lead, just before the actions. */
	:global(.oeh-modes) {
		flex: none;
		margin-inline-start: auto;
	}

	/* Phones: the name gets the whole width, and under it stands who can read it, or PREVIEW while the file is
	   private. The chevron, the locality tag and the save state step out of row A; ⋯ has them all in its heading. */
	@container stage (max-width: 599.98px) {
		.oeh-crumb,
		:global(.oeh-sep),
		.oeh-scope,
		.oeh-status {
			display: none;
		}
		.oeh-row {
			flex: 1 1 auto;
			display: grid;
			grid-template-columns: minmax(0, max-content);
			align-content: center;
			gap: 1px;
			min-width: 0;
		}
		.oeh-title {
			grid-row: 1;
			min-width: 0;
			max-width: 100%;
			height: 28px;
			padding: 0 2px;
			font-size: calc(17px * var(--w-fs));
		}
		.oeh-chip {
			grid-row: 2;
			justify-self: start;
			margin-inline-start: 2px;
		}
		.oeh-row:has(.w-seal) > .w-tag--mat {
			display: none;
		}
		.w-seal.oeh-chip {
			height: auto;
			gap: 4px;
			padding: 0;
			border: 0;
			background: none;
			font: var(--w-t-caption);
			font-size: calc(11px * var(--w-fs));
		}
	}

	/* Beside an open side panel the tab right below already says PREVIEW; Write | Read needs the room. */
	@container stage (min-width: 600px) and (max-width: 759.98px) {
		.oeh-chip:global(.w-tag--mat),
		:global(.oeh-sep) {
			display: none;
		}
	}
	/* The seal already says a shared file is shared; ⋯ names the role. */
	@container stage (min-width: 600px) and (max-width: 699.98px) {
		.w-seal + .oeh-scope {
			display: none;
		}
		/* No room to read it; it stays a live region and ⋯ repeats it. */
		.w-seal ~ .oeh-status {
			position: absolute;
			width: 1px;
			height: 1px;
			clip-path: inset(50%);
		}
		.oeh-title {
			min-width: 80px;
		}
	}

	@container stage (max-width: 759.98px) {
		.oeh-crumb__words,
		.oeh-scope__words {
			position: absolute;
			width: 1px;
			height: 1px;
			overflow: hidden;
			clip-path: inset(50%);
			white-space: nowrap;
		}
		.oeh-crumb :global(.oeh-crumb__glyph) {
			display: block;
		}
		.oeh-scope__dot {
			display: inline-block;
		}
	}
	@container stage (min-width: 600px) and (max-width: 759.98px) {
		.oeh-title {
			max-width: 24ch;
		}
	}
	@container stage (min-width: 600px) and (max-width: 759.98px) {
		@supports not (field-sizing: content) {
			.oeh-title {
				width: 14ch;
			}
		}
	}
	/* A name is something to tap too. It takes the room above and below it without pushing anything away. */
	@media (pointer: coarse) {
		.oeh-row .oeh-title {
			height: 44px;
			margin-block: -8px;
		}
		.oeh-row .oeh-chip {
			position: relative;
			z-index: 1;
		}
	}
</style>
