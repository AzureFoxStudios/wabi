<script lang="ts">
	import { _ } from '$lib/i18n';
	import { onDestroy, tick } from 'svelte';
	import { renderToString } from 'katex';
	import {
		boardStore,
		activeTool,
		currentStyle,
		canUndo,
		canRedo,
		policy,
		selection,
		elements,
		activeLayerId,
		layers
	} from '$lib/whiteboard/boardStore';
	import type { ToolType } from '$lib/whiteboard/boardStore';
	import { onMathPlacement, buildMathElement, type MathPlacement } from '$lib/whiteboard/tools';
	import { rasterCanRedo, rasterCanUndo, rasterRedo, rasterUndo } from '$lib/whiteboard/rasterLayers';
	import { uploadWhiteboardFont, whiteboardFonts } from '$lib/whiteboard/fontAssets';
	import Icon from './ui/Icon.svelte';
	import Select from './ui/Select.svelte';
	import WhiteboardFlowPanel from './WhiteboardFlowPanel.svelte';
	import { isFlowLink, isFlowNode } from '$lib/whiteboard/flowMap';
	import { flowNameWanted } from '$lib/whiteboard/flowTool';

	const drawingTools: ReadonlySet<string> = new Set(['pen', 'line', 'rect', 'ellipse', 'arrow', 'text', 'math', 'flow', 'eraser']);

	const BUILT_IN_FONTS: Array<{ labelKey: string; css: string }> = [
		{ labelKey: 'wb.font_sans', css: 'sans-serif' },
		{ labelKey: 'wb.font_serif', css: 'serif' },
		{ labelKey: 'wb.font_mono', css: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace' },
		{ labelKey: 'wb.font_cursive', css: 'cursive' },
		{ labelKey: 'wb.font_fantasy', css: 'fantasy' },
		{ labelKey: 'wb.font_system_ui', css: 'system-ui, sans-serif' }
	];

	const tools: Array<{ id: ToolType | 'math'; labelKey: string; shortcut: string; icon: string }> = [
		{ id: 'select', labelKey: 'wb.tool_select', shortcut: 'V', icon: 'cursor' },
		{ id: 'pen', labelKey: 'wb.tool_pen', shortcut: 'P', icon: 'pen' },
		{ id: 'eraser', labelKey: 'wb.tool_eraser', shortcut: 'E', icon: 'eraser' },
		{ id: 'line', labelKey: 'wb.tool_line', shortcut: 'L', icon: 'line' },
		{ id: 'rect', labelKey: 'wb.tool_rect', shortcut: 'R', icon: 'rect' },
		{ id: 'ellipse', labelKey: 'wb.tool_ellipse', shortcut: 'O', icon: 'ellipse' },
		{ id: 'arrow', labelKey: 'wb.tool_arrow', shortcut: 'A', icon: 'arrow' },
		{ id: 'text', labelKey: 'wb.tool_text', shortcut: 'T', icon: 'text' },
		{ id: 'math', labelKey: 'wb.tool_math', shortcut: '', icon: 'math' },
		{ id: 'flow', labelKey: 'wb.tool_flow', shortcut: 'F', icon: 'flow' },
		{ id: 'pan', labelKey: 'wb.tool_pan', shortcut: 'Space', icon: 'pan' }
	];

	const strokeWidths = [1, 2, 4, 8];

	export let boardId = '';
	export let readOnly = false;

	let fontSizeInput = $currentStyle.fontSize || 16;
	let fontUploadInput: HTMLInputElement | null = null;
	let fontUploadBusy = false;
	let fontError = '';
	let fontErrorTimer: ReturnType<typeof setTimeout> | null = null;

	$: fontSizeInput = $currentStyle.fontSize || 16;

	$: boardFonts = ($whiteboardFonts[boardId] || []);
	$: selectionTextCount = $elements.filter((e) => e.type === 'text' && $selection.has(e.id)).length;
	$: fontPickerVisible = $activeTool === 'text' || selectionTextCount > 0;
	$: fontSelectValue = $currentStyle.fontId
		? `custom:${$currentStyle.fontId}`
		: `builtin:${$currentStyle.fontFamily || 'sans-serif'}`;

	function applyFontChoice(value: string): void {
		if (value === '__add__') {
			fontUploadInput?.click();
			return;
		}
		if (value.startsWith('custom:')) {
			const fontId = value.slice('custom:'.length);
			const font = boardFonts.find((f) => f.fontId === fontId);
			if (!font) return;
			boardStore.setStyle({ fontId, fontFamily: `"${font.family}"` });
			applyFontToSelection({ fontId, fontFamily: `"${font.family}"` });
			return;
		}
		const css = value.slice('builtin:'.length) || 'sans-serif';
		boardStore.setStyle({ fontId: undefined, fontFamily: css });
		applyFontToSelection({ fontId: undefined, fontFamily: css });
	}

	function applyFontToSelection(font: { fontId?: string; fontFamily: string }): void {
		const entries = $elements
			.filter((e) => e.type === 'text' && $selection.has(e.id))
			.map((e) => ({ id: e.id, partial: font }));
		if (entries.length > 0) boardStore.updateElementsBatch(entries);
	}

	async function handleFontUpload(event: Event): Promise<void> {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		input.value = '';
		if (!file || fontUploadBusy || !boardId) return;
		fontUploadBusy = true;
		fontError = '';
		try {
			const font = await uploadWhiteboardFont(boardId, file);
			boardStore.setStyle({ fontId: font.fontId, fontFamily: `"${font.family}"` });
			applyFontToSelection({ fontId: font.fontId, fontFamily: `"${font.family}"` });
		} catch (error) {
			fontError = error instanceof Error ? error.message : $_('wb.font_upload_failed');
			if (fontErrorTimer) clearTimeout(fontErrorTimer);
			fontErrorTimer = setTimeout(() => { fontError = ''; fontErrorTimer = null; }, 6000);
		} finally {
			fontUploadBusy = false;
		}
	}

	$: policyBadge = (() => {
		const p = $policy;
		if (p?.access === 'desktop_only') return { labelKey: 'wb.policy_desktop_only', icon: 'lock' };
		if (p?.writeAccess === 'desktop') return { labelKey: 'wb.policy_desktop_edit', icon: 'desktop' };
		return null;
	})();

	$: activeLayer = $layers.find((l) => l.id === $activeLayerId) || null;
	$: layerModeBadge = activeLayer
		? activeLayer.mode === 'raster'
			? { labelKey: 'wb.layer_paint', mode: 'raster' as const }
			: { labelKey: 'wb.layer_vector', mode: 'vector' as const }
		: null;

	function isToolDisabled(id: string): boolean {
		return readOnly && drawingTools.has(id);
	}

	function setTool(id: ToolType | 'math') {
		boardStore.setTool(id as ToolType);
	}

	function pickStrokeColor(color: string) {
		boardStore.setStyle({ strokeColor: color });
	}

	function pickFillColor(color: string) {
		boardStore.setStyle({ fillColor: color });
	}

	function alignElements(axis: 'x' | 'y', mode: 'min' | 'center' | 'max') {
		const sel = $selection;
		if (sel.size < 2) return;
		const els = $elements.filter((e) => sel.has(e.id) && !isFlowLink(e));
		if (els.length < 2) return;
		let ref: number;
		if (axis === 'x') {
			if (mode === 'min') ref = Math.min(...els.map((e) => e.x));
			else if (mode === 'max') ref = Math.max(...els.map((e) => e.x + (e.width || 0)));
			else ref = els.reduce((s, e) => s + e.x + (e.width || 0) / 2, 0) / els.length;
		} else {
			if (mode === 'min') ref = Math.min(...els.map((e) => e.y));
			else if (mode === 'max') ref = Math.max(...els.map((e) => e.y + (e.height || 0)));
			else ref = els.reduce((s, e) => s + e.y + (e.height || 0) / 2, 0) / els.length;
		}
		for (const el of els) {
			if (axis === 'x') {
				if (mode === 'min') boardStore.updateElement(el.id, { x: ref });
				else if (mode === 'max') boardStore.updateElement(el.id, { x: ref - (el.width || 0) });
				else boardStore.updateElement(el.id, { x: ref - (el.width || 0) / 2 });
			} else {
				if (mode === 'min') boardStore.updateElement(el.id, { y: ref });
				else if (mode === 'max') boardStore.updateElement(el.id, { y: ref - (el.height || 0) });
				else boardStore.updateElement(el.id, { y: ref - (el.height || 0) / 2 });
			}
		}
	}

	const MATH_FONT_SIZE = 32;

	let mathEditorOpen = false;
	let mathPlacement: MathPlacement | null = null;
	let latexDraft = '';
	let mathInputEl: HTMLInputElement | null = null;

	const unsubMathPlacement = onMathPlacement((placement) => {
		mathPlacement = placement;
		latexDraft = '';
		mathEditorOpen = true;
	});

	onDestroy(() => {
		unsubMathPlacement();
	});

	$: if (mathEditorOpen) {
		// A frame later: the press on the board that opened this still has to move focus there first.
		void tick().then(() => requestAnimationFrame(() => mathInputEl?.focus()));
	}

	function commitMath() {
		if (!mathPlacement) {
			closeMath();
			return;
		}
		const latex = latexDraft.trim();
		if (latex) {
			boardStore.addElement(buildMathElement(mathPlacement, latex, MATH_FONT_SIZE));
		}
		closeMath();
	}

	function closeMath() {
		mathEditorOpen = false;
		mathPlacement = null;
		latexDraft = '';
	}

	function handleMathKeydown(e: KeyboardEvent) {
		if (e.key === 'Enter') {
			e.preventDefault();
			commitMath();
		} else if (e.key === 'Escape') {
			e.preventDefault();
			closeMath();
		}
	}

	$: mathPreviewHtml = (() => {
		if (!mathEditorOpen || !latexDraft.trim()) return '';
		try {
			return renderToString(latexDraft, {
				displayMode: false,
				output: 'html',
				throwOnError: false,
				strict: 'ignore'
			});
		} catch {
			return '';
		}
	})();

	function setBorderRadius(radius: number) {
		boardStore.setStyle({ borderRadius: radius });
	}

	function setWidth(w: number) {
		boardStore.setStyle({ strokeWidth: w });
	}

	function setHardness(h: number) {
		boardStore.setStyle({ hardness: h / 100 });
	}

	function setOpacity(o: number) {
		boardStore.setStyle({ opacity: o / 100 });
	}

	function setFontSize(s: number) {
		boardStore.setStyle({ fontSize: s });
	}

	function setStrokeDash(dash: number[] | undefined) {
		boardStore.setStyle({ strokeDash: dash });
	}

	const colorSwatches = ['#111111', '#ffffff', '#e11d48', '#f59e0b', '#16a34a', '#2563eb', '#7c3aed'];

	// Options stand beside the rail only while a tool (or the selection) has some.
	const inkTools: ReadonlySet<string> = new Set(['pen', 'line', 'rect', 'ellipse', 'arrow', 'text', 'math']);
	const brushTools: ReadonlySet<string> = new Set(['pen', 'eraser']);
	const widthTools: ReadonlySet<string> = new Set(['line', 'rect', 'ellipse', 'arrow']);
	const dashTools: ReadonlySet<string> = new Set(['pen', 'line', 'arrow']);
	$: hasInk = inkTools.has($activeTool);
	$: hasBrush = brushTools.has($activeTool);
	// A phone's board starts clear: its options card would cover half of it.
	let optionsOpen = typeof matchMedia === 'undefined' || !matchMedia('(max-width: 600px)').matches;
	$: chosen = $selection.size === 1 ? $elements.find((e) => $selection.has(e.id)) : undefined;
	$: hasFlow = $activeTool === 'flow' || isFlowNode(chosen) || isFlowLink(chosen);
	$: if ($flowNameWanted) optionsOpen = true;
	$: hasOptions = !readOnly && (hasInk || hasBrush || hasFlow || $selection.size >= 2 || fontPickerVisible);
	$: activeToolLabel = tools.find((tool) => tool.id === $activeTool)?.labelKey;
	$: dashOptions = ['solid', 'dashed', 'dotted'].map((value) => ({ value, label: $_(`wb.dash_${value}`) }));
	$: dashValue = !$currentStyle.strokeDash?.length ? 'solid' : $currentStyle.strokeDash[0] > 4 ? 'dashed' : 'dotted';
	$: fontOptions = [
		...BUILT_IN_FONTS.map((font) => ({ value: `builtin:${font.css}`, label: $_(font.labelKey) })),
		...boardFonts.map((font) => ({ value: `custom:${font.fontId}`, label: font.family, group: $_('wb.board_fonts') })),
		...(boardId ? [{ value: '__add__', label: $_('wb.add_font') }] : [])
	];

	const DASHES: Record<string, number[] | undefined> = { solid: undefined, dashed: [8, 4], dotted: [2, 4] };
	const valueOf = (event: Event) => (event.currentTarget as HTMLInputElement).value;
	const fillOf = (value: number, min: number, max: number) => `--w-range-fill: ${((value - min) / (max - min)) * 100}%`;
</script>

<div class="wb-rail" role="toolbar" aria-orientation="vertical" aria-label={$_('wb.tools_label')}>
	{#each tools as tool}
		<button
			type="button"
			class="w-ibtn wb-tool"
			aria-pressed={$activeTool === tool.id}
			on:click={() => setTool(tool.id)}
			disabled={isToolDisabled(tool.id)}
			aria-label={$_(tool.labelKey)}
			title="{$_(tool.labelKey)}{tool.shortcut ? ` (${tool.shortcut})` : ''}{isToolDisabled(tool.id) ? ' — ' + $_('wb.view_only_disabled') : ''}"
		>
			{#if tool.icon === 'cursor'}
				<svg viewBox="0 0 20 20" fill="currentColor"><path d="M4 2l12 8-5 1.5L9.5 17z"/></svg>
			{:else if tool.icon === 'pen'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M3 17l1.5-5L15 2l2 2L7.5 14.5z"/><path d="M12 5l2 2"/></svg>
			{:else if tool.icon === 'line'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><line x1="3" y1="17" x2="17" y2="3"/></svg>
			{:else if tool.icon === 'rect'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="3" y="4" width="14" height="12" rx="1"/></svg>
			{:else if tool.icon === 'ellipse'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><ellipse cx="10" cy="10" rx="7" ry="5"/></svg>
			{:else if tool.icon === 'arrow'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.8"><line x1="3" y1="17" x2="17" y2="3"/><polyline points="10,3 17,3 17,10"/></svg>
			{:else if tool.icon === 'text'}
				<svg viewBox="0 0 20 20" fill="currentColor"><text x="4" y="16" font-size="15" font-weight="bold" font-family="sans-serif">T</text></svg>
			{:else if tool.icon === 'math'}
				<svg viewBox="0 0 20 20" fill="currentColor"><text x="2.5" y="16" font-size="16" font-weight="bold" font-family="serif">Σ</text></svg>
			{:else if tool.icon === 'flow'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"><rect x="2" y="3" width="6" height="5" rx="1.2"/><rect x="12" y="12" width="6" height="5" rx="1.2"/><path d="M8 5.5h4.5a2 2 0 0 1 2 2V12M12.5 10l2 2 2-2"/></svg>
			{:else if tool.icon === 'pan'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M10 2v16M2 10h16M10 2l-2 3m2-3l2 3M10 18l-2-3m2 3l2-3M2 10l3-2m-3 2l3 2M18 10l-3-2m3 2l-3 2"/></svg>
			{:else if tool.icon === 'eraser'}
				<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="m3 13 8.6-8.6a2 2 0 0 1 2.8 0l2.2 2.2a2 2 0 0 1 0 2.8L8 18H5a2 2 0 0 1-2-2v-3Z"/><path d="m8 18 5-5"/><path d="M6 15h.01" stroke-linecap="round"/></svg>
			{/if}
		</button>
	{/each}
	<span class="wb-rule" aria-hidden="true"></span>
	<button type="button" class="w-ibtn" on:click={() => (optionsOpen = !optionsOpen)} disabled={!hasOptions} aria-expanded={hasOptions && optionsOpen} aria-controls="wb-options" title={$_('wb.tool_options')} aria-label={$_('wb.tool_options')}><Icon name="sliders" size={18} /></button>
	<button type="button" class="w-ibtn" on:click={() => rasterUndo() || boardStore.undo()} disabled={readOnly || !($canUndo || $rasterCanUndo)} title={$_('wb.undo')} aria-label={$_('wb.undo')}><Icon name="undo" size={18} /></button>
	<button type="button" class="w-ibtn" on:click={() => rasterRedo() || boardStore.redo()} disabled={readOnly || !($canRedo || $rasterCanRedo)} title={$_('wb.redo')} aria-label={$_('wb.redo')}><Icon name="redo" size={18} /></button>
</div>

{#if hasOptions && optionsOpen}
	<div class="wb-options" id="wb-options" role="group" aria-label={activeToolLabel ? $_(activeToolLabel) : $_('wb.tools_label')}>
		{#if activeToolLabel}<div class="w-kicker">{$_(activeToolLabel)}</div>{/if}
		{#if hasFlow}<WhiteboardFlowPanel />{/if}
		{#if hasInk}
			<div class="wb-swatches" role="group" aria-label={$_('wb.ink_swatches')}>
				{#each colorSwatches as color}
					<button type="button" class="wb-swatch" aria-pressed={$currentStyle.strokeColor === color} aria-label={color} title={color} style="--swatch-color: {color}" on:click={() => pickStrokeColor(color)}></button>
				{/each}
			</div>
			<label class="wb-row">
				<span>{$_('wb.ink')}</span>
				<input type="color" class="wb-well" value={$currentStyle.strokeColor} on:input={(e) => pickStrokeColor(valueOf(e))} aria-label={$_('wb.stroke_color')} />
			</label>
			<label class="wb-row">
				<span>{$_('wb.fill')}</span>
				<input type="color" class="wb-well" value={$currentStyle.fillColor === 'transparent' ? '#ffffff' : $currentStyle.fillColor} on:input={(e) => pickFillColor(valueOf(e))} aria-label={$_('wb.fill_color')} />
			</label>
		{/if}
		{#if hasBrush}
			<label class="wb-row">
				<span>{$_('wb.size')}</span>
				<input type="range" class="w-range" min="1" max="64" step="1" value={$currentStyle.strokeWidth} style={fillOf($currentStyle.strokeWidth, 1, 64)} on:input={(e) => setWidth(Number(valueOf(e)))} aria-label={$_('wb.brush_size')} />
				<output>{$currentStyle.strokeWidth}px</output>
			</label>
			<label class="wb-row">
				<span>{$_('wb.hardness')}</span>
				<input type="range" class="w-range" min="0" max="100" step="1" value={Math.round(($currentStyle.hardness ?? 1) * 100)} style={fillOf(Math.round(($currentStyle.hardness ?? 1) * 100), 0, 100)} on:input={(e) => setHardness(Number(valueOf(e)))} aria-label={$_('wb.brush_hardness')} />
				<output>{Math.round(($currentStyle.hardness ?? 1) * 100)}%</output>
			</label>
			<label class="wb-row">
				<span>{$_('wb.opacity')}</span>
				<input type="range" class="w-range" min="10" max="100" step="1" value={Math.round(($currentStyle.opacity ?? 1) * 100)} style={fillOf(Math.round(($currentStyle.opacity ?? 1) * 100), 10, 100)} on:input={(e) => setOpacity(Number(valueOf(e)))} aria-label={$_('wb.brush_opacity')} />
				<output>{Math.round(($currentStyle.opacity ?? 1) * 100)}%</output>
			</label>
		{:else if widthTools.has($activeTool)}
			<div class="wb-row">
				<span>{$_('wb.size')}</span>
				<div class="wb-widths" role="group" aria-label={$_('wb.size')}>
					{#each strokeWidths as w}
						<button type="button" class="w-ibtn w-ibtn--sm" aria-pressed={$currentStyle.strokeWidth === w} on:click={() => setWidth(w)} title="{w}px" aria-label="{w}px"><span class="wb-width" style="height: {w}px"></span></button>
					{/each}
				</div>
			</div>
		{/if}
		{#if dashTools.has($activeTool)}
			<div class="wb-row">
				<span>{$_('wb.dash')}</span>
				<Select ariaLabel={$_('wb.stroke_dash_style')} options={dashOptions} value={dashValue} onchange={(value) => setStrokeDash(DASHES[value])} />
			</div>
		{/if}
		{#if $activeTool === 'rect'}
			<label class="wb-row">
				<span>{$_('wb.radius')}</span>
				<input type="range" class="w-range" min="0" max="120" step="1" value={$currentStyle.borderRadius ?? 0} style={fillOf($currentStyle.borderRadius ?? 0, 0, 120)} on:input={(e) => setBorderRadius(Number(valueOf(e)))} aria-label={$_('wb.corner_radius')} />
				<output>{$currentStyle.borderRadius ?? 0}px</output>
			</label>
		{/if}
		{#if $activeTool === 'text'}
			<label class="wb-row">
				<span>{$_('wb.text_size')}</span>
				<input type="range" class="w-range" min="8" max="120" step="1" value={fontSizeInput} style={fillOf(fontSizeInput, 8, 120)} on:input={(e) => setFontSize(Number(valueOf(e)))} aria-label={$_('settings.appearance.text_size')} />
				<output>{fontSizeInput}px</output>
			</label>
		{/if}
		{#if fontPickerVisible}
			<div class="wb-row">
				<span>{$_('wb.font')}</span>
				<Select ariaLabel={$_('wb.font_family')} options={fontOptions} value={fontSelectValue} onchange={applyFontChoice} />
				<input type="file" accept=".woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf" bind:this={fontUploadInput} on:change={handleFontUpload} class="wb-font-file" aria-label={$_('wb.upload_font')} tabindex="-1" />
			</div>
			{#if fontUploadBusy}<p class="wb-note" role="status">{$_('wb.uploading')}</p>{/if}
			{#if fontError}<p class="wb-note wb-note--error" role="alert">{fontError}</p>{/if}
		{/if}
		{#if $selection.size >= 2}
			<div class="wb-aligns">
				<button type="button" class="w-ibtn" title={$_('wb.align_left')} aria-label={$_('wb.align_left')} on:click={() => alignElements('x', 'min')} disabled={readOnly}>
					<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="12" height="12" rx="1.5"/><line x1="5" y1="15" x2="15" y2="15"/></svg>
				</button>
				<button type="button" class="w-ibtn" title={$_('wb.align_center')} aria-label={$_('wb.align_center')} on:click={() => alignElements('x', 'center')} disabled={readOnly}>
					<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="12" height="12" rx="1.5"/><line x1="10" y1="4" x2="10" y2="16"/></svg>
				</button>
				<button type="button" class="w-ibtn" title={$_('wb.align_right')} aria-label={$_('wb.align_right')} on:click={() => alignElements('x', 'max')} disabled={readOnly}>
					<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="12" height="12" rx="1.5"/><line x1="15" y1="4" x2="5" y2="16"/></svg>
				</button>
				<button type="button" class="w-ibtn" title={$_('wb.align_top')} aria-label={$_('wb.align_top')} on:click={() => alignElements('y', 'min')} disabled={readOnly}>
					<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="12" height="12" rx="1.5"/><line x1="4" y1="5" x2="16" y2="5"/></svg>
				</button>
				<button type="button" class="w-ibtn" title={$_('wb.align_middle')} aria-label={$_('wb.align_middle')} on:click={() => alignElements('y', 'center')} disabled={readOnly}>
					<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="12" height="12" rx="1.5"/><line x1="4" y1="10" x2="16" y2="10"/></svg>
				</button>
				<button type="button" class="w-ibtn" title={$_('wb.align_bottom')} aria-label={$_('wb.align_bottom')} on:click={() => alignElements('y', 'max')} disabled={readOnly}>
					<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="12" height="12" rx="1.5"/><line x1="4" y1="15" x2="16" y2="5"/></svg>
				</button>
			</div>
		{/if}
		{#if activeLayer && layerModeBadge}
			<p class="wb-note" title={$_('wb.active_layer')}>{activeLayer.name} · {$_(layerModeBadge.labelKey)}</p>
		{/if}
	</div>
{/if}

{#if policyBadge}
	<div class="wb-policy" title={$_(policyBadge.labelKey === 'wb.policy_desktop_only' ? 'wb.policy_open_title' : 'wb.policy_edit_title')}>
		<Icon name={policyBadge.icon === 'lock' ? 'lock' : 'monitor'} size={14} />
		{$_(policyBadge.labelKey)}
	</div>
{/if}

{#if mathEditorOpen}
	<div class="wb-math-overlay" role="dialog" aria-modal="true" aria-label={$_('wb.insert_math')} tabindex="-1">
		<button class="wb-math-backdrop" aria-label={$_('wb.cancel_math')} on:click={closeMath}></button>
		<div class="wb-math-popover">
			<div class="wb-math-header">
				<span class="wb-math-title">{$_('wb.insert_math')}</span>
				<button type="button" class="w-ibtn w-ibtn--sm" on:click={closeMath} aria-label={$_('wb.close_math')}><Icon name="x" size={16} /></button>
			</div>
			<input
				class="w-field wb-math-input"
				placeholder={`${$_('wb.math_example')} e^{i\\pi} + 1 = 0`}
				bind:this={mathInputEl}
				bind:value={latexDraft}
				on:keydown={handleMathKeydown}
				aria-label={$_('wb.latex_expression')}
			/>
			<div class="wb-math-preview">
				{#if mathPreviewHtml}
					{@html mathPreviewHtml}
				{:else}
					<span class="wb-math-preview-empty">{$_('wb.math_preview_empty')}</span>
				{/if}
			</div>
			<div class="wb-math-actions">
				<button type="button" class="w-btn" on:click={closeMath}>{$_('common.cancel')}</button>
				<button type="button" class="w-btn w-btn--primary" on:click={commitMath} disabled={!latexDraft.trim()}>{$_('wb.commit')}</button>
			</div>
		</div>
	</div>
{/if}

<style>
	/* Tools stand in one rail at the edge of the board; everything else is out of the drawing's way. */
	.wb-rail,
	.wb-options {
		position: absolute;
		inset-block-start: 12px;
		z-index: 20;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		user-select: none;
	}
	.wb-rail {
		inset-inline-start: 12px;
		display: flex;
		flex-direction: column;
		gap: 2px;
		max-height: calc(100% - 24px);
		padding: 4px;
		overflow: auto;
		scrollbar-width: none;
		box-sizing: border-box;
	}
	.wb-rail > :global(*) {
		flex: none;
	}
	.wb-tool svg {
		width: 18px;
		height: 18px;
	}
	.wb-tool[aria-pressed='true'] {
		color: var(--w-sig);
	}
	.wb-rule {
		height: var(--w-bw);
		margin: 4px 6px;
		background: var(--w-line);
	}
	.wb-options {
		inset-inline-start: 64px;
		display: flex;
		flex-direction: column;
		gap: 8px;
		box-sizing: border-box;
		width: 232px;
		max-height: calc(100% - 24px);
		padding: 12px;
		overflow: auto;
	}
	.wb-row {
		display: grid;
		grid-template-columns: 64px minmax(0, 1fr) auto;
		align-items: center;
		gap: 8px;
		min-height: 28px;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.wb-row output {
		min-width: 36px;
		color: var(--w-text);
		font: var(--w-t-mono);
		text-align: end;
	}
	.wb-well {
		justify-self: end;
		grid-column: 2 / -1;
		width: 40px;
		height: 24px;
		padding: 2px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-sm);
		background: none;
		cursor: pointer;
	}
	.wb-well::-webkit-color-swatch-wrapper {
		padding: 0;
	}
	.wb-well::-webkit-color-swatch {
		border: 0;
		border-radius: 2px;
	}
	.wb-widths {
		display: flex;
		grid-column: 2 / -1;
		justify-content: flex-end;
	}
	.wb-width {
		width: 16px;
		border-radius: 1px;
		background: currentColor;
	}
	.wb-swatches,
	.wb-aligns {
		display: flex;
		justify-content: space-between;
	}
	.wb-swatch {
		width: 22px;
		height: 22px;
		padding: 0;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--w-avr);
		background: var(--swatch-color);
		cursor: pointer;
	}
	.wb-swatch[aria-pressed='true'] {
		outline: 2px solid var(--w-accent);
		outline-offset: 2px;
	}
	.wb-aligns {
		padding-top: 8px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.wb-aligns svg {
		width: 16px;
		height: 16px;
	}
	.wb-note {
		margin: 0;
		overflow: hidden;
		color: var(--w-faint);
		font: var(--w-t-caption);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.wb-note--error {
		color: var(--w-danger);
		white-space: normal;
	}
	.wb-font-file {
		position: absolute;
		width: 1px;
		height: 1px;
		overflow: hidden;
		opacity: 0;
	}
	.wb-policy {
		position: absolute;
		inset-block-end: 12px;
		inset-inline-end: 12px;
		z-index: 20;
		display: inline-flex;
		align-items: center;
		gap: 6px;
		color: var(--w-mute);
		font: var(--w-t-caption);
	}

	.wb-math-overlay {
		position: absolute;
		inset: 0;
		z-index: 60;
		display: grid;
		place-items: center;
		padding: 20px;
		background: var(--w-scrim);
	}
	.wb-math-backdrop {
		position: absolute;
		inset: 0;
		padding: 0;
		border: 0;
		background: transparent;
		cursor: default;
	}
	.wb-math-popover {
		position: relative;
		display: grid;
		gap: 14px;
		box-sizing: border-box;
		width: min(480px, 100%);
		padding: 20px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-lg);
		background: var(--w-bg);
		box-shadow: var(--w-shadow);
	}
	.wb-math-header {
		display: flex;
		align-items: center;
		justify-content: space-between;
	}
	.wb-math-title {
		font: var(--w-t-subhead);
	}
	.wb-math-input {
		font: var(--w-t-mono);
	}
	.wb-math-preview {
		display: flex;
		align-items: center;
		min-height: 72px;
		padding: 12px;
		border-block: var(--w-bw) solid var(--w-line);
		overflow-x: auto;
		font-size: 24px;
	}
	.wb-math-preview-empty {
		color: var(--w-faint);
		font: var(--w-t-small);
	}
	.wb-math-actions {
		display: flex;
		justify-content: flex-end;
		gap: 8px;
	}

	/* Narrow boards (phones, a slim window): the rail lies along the bottom, options above it. */
	@container wb (max-width: 560px) {
		.wb-rail {
			inset: auto 8px 8px;
			flex-direction: row;
			gap: 0;
			justify-content: space-between;
			max-height: none;
		}
		.wb-rail :global(.w-ibtn) {
			flex: 0 1 34px;
			min-width: 22px;
		}
		.wb-rule {
			width: var(--w-bw);
			height: auto;
			margin: 6px 0;
		}
		.wb-options {
			inset: auto 8px 60px;
			width: auto;
			max-height: 55%;
		}
		.wb-policy {
			inset-block: 12px auto;
		}
	}
</style>
