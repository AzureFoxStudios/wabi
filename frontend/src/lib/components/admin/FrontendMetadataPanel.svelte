<script lang="ts">
	import { _ } from '$lib/i18n';
	import { inkLogo } from '$lib/actions/inkLogo';
	import type { FrontendAppMetadataPolicy } from '$lib/api';
	import type { DeskPosterBlock } from '../../../../../shared/adminPolicyContracts';
	import { onMount } from 'svelte';
	import { getAuthToken } from '$lib/authSession';
	import { getServerUrl } from '$lib/serverUrl';
	import { channels } from '$lib/socket';
	import { DISPLAY_FONTS } from '$lib/theme/displayFonts';
	import { sanitizeAccentColor } from '$lib/cssSanitize';
	import DeskVisibilityRow from './DeskVisibilityRow.svelte';

	let {
		frontendAppMetadata, publishedFrontendAppMetadata, frontendMetadataLoaded,
		frontendMetadataLoading, frontendMetadataSaving, frontendMetadataError,
		frontendMetadataSaveStatus, frontendMetadataUploadTarget, onMetadataChange,
		onSave, onDiscard, onRefresh, onUploadAsset, resolveFrontendMetadataAssetUrl,
	}: {
		frontendAppMetadata: FrontendAppMetadataPolicy;
		publishedFrontendAppMetadata: FrontendAppMetadataPolicy;
		frontendMetadataLoaded: boolean;
		frontendMetadataLoading: boolean;
		frontendMetadataSaving: boolean;
		frontendMetadataError: string;
		frontendMetadataSaveStatus: string;
		frontendMetadataUploadTarget: 'icon' | 'banner' | 'deskBackground' | 'deskStill' | null;
		onMetadataChange: (metadata: FrontendAppMetadataPolicy) => void;
		onSave: () => void;
		onDiscard: () => void;
		onRefresh: () => void;
		onUploadAsset: (target: 'icon' | 'banner' | 'deskBackground' | 'deskStill', source: Event | File) => void;
		resolveFrontendMetadataAssetUrl: (url: string | null | undefined) => string | null;
	} = $props();

	let iconInput = $state<HTMLInputElement | null>(null);
	let bannerInput = $state<HTMLInputElement | null>(null);
	let deskBackgroundInput = $state<HTMLInputElement | null>(null);
	let deskStillInput = $state<HTMLInputElement | null>(null);
	let dragTarget = $state<'icon' | 'banner' | null>(null);
	let accentInput = $state('');
	let roleOptions = $state<Array<{ id: string; name: string }>>([]);
	let posterPreview = $state<HTMLDivElement | null>(null);
	let previewNarrow = $state(false);
	let draggingPoster = $state<{ id: string; x: number; y: number; clientX: number; clientY: number; width: number } | null>(null);
	function startPosterDrag(event: PointerEvent, block: DeskPosterBlock): void {
		if (!editable || !posterPreview) return;
		draggingPoster = { id: block.id, x: block.x, y: block.y, clientX: event.clientX, clientY: event.clientY, width: block.width };
		(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
	}
	function movePosterDrag(event: PointerEvent): void {
		if (!draggingPoster || !posterPreview) return;
		const rect = posterPreview.getBoundingClientRect();
		const x = Math.round(Math.max(0, Math.min(100 - draggingPoster.width, draggingPoster.x + (event.clientX - draggingPoster.clientX) * 100 / rect.width)));
		const y = Math.round(Math.max(0, Math.min(100, draggingPoster.y + (event.clientY - draggingPoster.clientY) * 100 / rect.height)));
		updatePosterBlock(draggingPoster.id, { x, y });
	}

	onMount(() => {
		const server = getServerUrl(), token = getAuthToken(server);
		if (!token) return;
		void fetch(`${server}/api/server-center/reception`, { headers: { Authorization: `Bearer ${token}` } })
			.then(async response => { if (response.ok) roleOptions = (await response.json()).roles || []; })
			.catch(() => { /* Roles can be entered manually while offline. */ });
	});
	function addPosterBlock(kind: DeskPosterBlock['kind']): void {
		const blocks = frontendAppMetadata.deskPosterBlocks || [];
		if (blocks.length >= 24) return;
		const block: DeskPosterBlock = { id: (typeof crypto !== 'undefined' ? crypto.randomUUID?.() : undefined) || `block-${Date.now()}`, kind, text: kind === 'text' ? 'Your message' : kind === 'role' ? 'Choose a role' : 'Open resource', x: 5, y: Math.min(80, 8 + blocks.length * 12), width: 35, roleId: kind === 'role' ? roleOptions[0]?.id || null : null, url: kind === 'link' ? 'https://' : null };
		onMetadataChange({ ...frontendAppMetadata, deskPosterBlocks: [...blocks, block] });
	}
	function updatePosterBlock(id: string, patch: Partial<DeskPosterBlock>): void {
		onMetadataChange({ ...frontendAppMetadata, deskPosterBlocks: (frontendAppMetadata.deskPosterBlocks || []).map(block => {
			if (block.id !== id) return block;
			const next = { ...block, ...patch };
			next.width = Math.max(10, Math.min(100, next.width));
			next.x = Math.max(0, Math.min(100 - next.width, next.x));
			next.y = Math.max(0, Math.min(100, next.y));
			return next;
		}) });
	}
	function removePosterBlock(id: string): void {
		onMetadataChange({ ...frontendAppMetadata, deskPosterBlocks: (frontendAppMetadata.deskPosterBlocks || []).filter(block => block.id !== id) });
	}

	const authoritativeAccent = $derived(frontendAppMetadata.accentColor ?? '');
	$effect(() => { accentInput = authoritativeAccent; });
	const accentInvalid = $derived(accentInput.trim() !== '' && !sanitizeAccentColor(accentInput));
	const deskBackgroundInvalid = $derived(Boolean(frontendAppMetadata.deskBackgroundUrl) && !frontendAppMetadata.deskStillUrl);
	const keys: Array<keyof FrontendAppMetadataPolicy> = ['displayName', 'iconUrl', 'bannerUrl', 'deskBackgroundUrl', 'deskStillUrl', 'deskWelcomeText', 'deskHelpText', 'deskHelpUrl', 'deskHelpLabel', 'deskStartingRoomId', 'deskFocusedWelcome', 'accentColor', 'description', 'tagline', 'launchPageFallbackEnabled', 'ownerBadgeMark', 'staffBadgeMark', 'displayFont'];
	const dirty = $derived(keys.some(key => frontendAppMetadata[key] !== publishedFrontendAppMetadata[key]) || JSON.stringify(frontendAppMetadata.deskPosterBlocks || []) !== JSON.stringify(publishedFrontendAppMetadata.deskPosterBlocks || []));
	const busy = $derived(frontendMetadataLoading || frontendMetadataSaving || frontendMetadataUploadTarget !== null);
	const editable = $derived(frontendMetadataLoaded && !busy);
	const safeAccent = $derived(sanitizeAccentColor(frontendAppMetadata.accentColor) || 'var(--accent-primary)');
	function setText(key: 'displayName' | 'description' | 'tagline' | 'iconUrl' | 'bannerUrl' | 'deskBackgroundUrl' | 'deskStillUrl' | 'deskWelcomeText' | 'deskHelpText' | 'deskHelpUrl' | 'deskHelpLabel', value: string): void {
		onMetadataChange({ ...frontendAppMetadata, [key]: value || null });
	}
	function setDisplayFont(value: string): void {
		onMetadataChange({ ...frontendAppMetadata, displayFont: value && value !== 'default' ? value : null });
	}
	function setBadgeMark(key: 'ownerBadgeMark' | 'staffBadgeMark', value: string): void {
		onMetadataChange({ ...frontendAppMetadata, [key]: value.trim() ? value.slice(0, 16) : null });
	}
	function dropAsset(target: 'icon' | 'banner', event: DragEvent): void {
		event.preventDefault();
		dragTarget = null;
		if (!editable) return;
		const file = event.dataTransfer?.files[0];
		if (file) onUploadAsset(target, file);
	}
	function dragAsset(target: 'icon' | 'banner', event: DragEvent): void {
		event.preventDefault();
		if (editable) dragTarget = target;
	}
	function editAccent(value: string): void {
		accentInput = value;
		const valid = sanitizeAccentColor(value);
		if (valid || !value.trim()) onMetadataChange({ ...frontendAppMetadata, accentColor: valid });
	}
	function discard(): void {
		accentInput = publishedFrontendAppMetadata.accentColor ?? '';
		onDiscard();
	}
</script>

<section class="branding-editor" aria-label={$_('fmp.identity')}>
	<header class="branding-heading">
		<div><h2>{$_('fmp.identity')}</h2><p>{$_('fmp.heading_desc')}</p></div>
		<div class="branding-actions">
			<button onclick={onRefresh} disabled={busy || dirty || accentInvalid}>{$_('yt.refresh')}</button>
			{#if dirty || accentInvalid}<button onclick={discard} disabled={busy}>{$_('fmp.discard')}</button>{/if}
			<button class="branding-publish" onclick={onSave} disabled={!editable || !dirty || accentInvalid || deskBackgroundInvalid}>{frontendMetadataSaving ? $_('crp.publishing') : $_('fmp.publish')}</button>
		</div>
	</header>
	{#if frontendMetadataError}<p class="branding-error" role="alert">{frontendMetadataError}</p>{/if}
	{#if !frontendMetadataLoaded}
		<p role="status" class="branding-notice">{frontendMetadataLoading ? $_('fmp.loading_identity') : $_('fmp.load_failed')}</p>
	{:else}
		<p role="status" class="branding-notice">{dirty || accentInvalid || deskBackgroundInvalid ? $_('fmp.unpublished') : frontendMetadataSaveStatus || $_('fmp.showing_published')}</p>
		<fieldset disabled={!editable} class="branding-fields">
			<legend class="branding-sr-only">{$_('fmp.legend')}</legend>
			<div class="branding-form-grid">
				<label>{$_('login.wizard.branding_name')}<input value={frontendAppMetadata.displayName ?? ''} placeholder={$_('fmp.ph_community')} oninput={event => setText('displayName', event.currentTarget.value)} /></label>
				<label>{$_('fmp.signature')}<input value={accentInput} placeholder="#6366f1" aria-invalid={accentInvalid ? 'true' : undefined} aria-describedby="branding-accent-help" oninput={event => editAccent(event.currentTarget.value)} /><small id="branding-accent-help">{accentInvalid ? $_('fmp.accent_invalid') : $_('fmp.accent_help')}</small></label>
				<label>{$_('fmp.owner_mark')}<input value={frontendAppMetadata.ownerBadgeMark ?? ''} placeholder={$_('fmp.default_crown')} maxlength="8" aria-label={$_('fmp.owner_badge_label')} oninput={event => setBadgeMark('ownerBadgeMark', event.currentTarget.value)} /><small>{$_('fmp.owner_help')}</small></label>
				<label>{$_('fmp.staff_mark')}<input value={frontendAppMetadata.staffBadgeMark ?? ''} placeholder={$_('fmp.default_gem')} maxlength="8" aria-label={$_('fmp.staff_badge_label')} oninput={event => setBadgeMark('staffBadgeMark', event.currentTarget.value)} /><small>{$_('fmp.staff_help')}</small></label>
				<label>{$_('fmp.title_font')}<select value={frontendAppMetadata.displayFont ?? 'default'} aria-label={$_('fmp.title_font_label')} onchange={event => setDisplayFont(event.currentTarget.value)}>{#each DISPLAY_FONTS as font}<option value={font.id}>{font.label}</option>{/each}</select><small>{$_('fmp.title_font_help')}</small></label>
				<label class="branding-wide">{$_('donation_config.description')}<input value={frontendAppMetadata.description ?? ''} placeholder={$_('fmp.desc_ph')} oninput={event => setText('description', event.currentTarget.value)} /></label>
				<label class="branding-wide">{$_('branding.tagline')}<input value={frontendAppMetadata.tagline ?? ''} placeholder={$_('fmp.tagline_ph')} oninput={event => setText('tagline', event.currentTarget.value)} /></label>
			</div>
			<div class="branding-assets">
				<input bind:this={iconInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" class="branding-file-input" aria-label={$_('fmp.choose_icon')} tabindex="-1" onchange={event => onUploadAsset('icon', event)} />
				<input bind:this={bannerInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" class="branding-file-input" aria-label={$_('fmp.choose_banner')} tabindex="-1" onchange={event => onUploadAsset('banner', event)} />
				{#each ['icon', 'banner'] as asset}
					{@const target = asset as 'icon' | 'banner'}
					{@const source = resolveFrontendMetadataAssetUrl(target === 'icon' ? frontendAppMetadata.iconUrl : frontendAppMetadata.bannerUrl)}
					<div class="branding-asset">
						<button class="branding-upload" class:dragging={dragTarget === target} aria-label={$_('fmp.upload_asset', { values: { target: target === 'icon' ? $_('fmp.word_icon') : $_('fmp.word_banner') } })}
							onclick={() => (target === 'icon' ? iconInput : bannerInput)?.click()}
							ondragover={event => dragAsset(target, event)} ondragleave={() => dragTarget = null}
							ondrop={event => dropAsset(target, event)}>
							<span class="branding-asset-preview" class:banner={target === 'banner'}>{#if source}<img src={source} alt="" use:inkLogo />{:else}<span>{target === 'icon' ? $_('map.icon') : $_('profile_settings.banner')}</span>{/if}</span>
							<strong>{frontendMetadataUploadTarget === target ? $_('wb.uploading') : target === 'icon' ? $_('fmp.server_icon') : $_('fmp.server_banner')}</strong>
							<span>{target === 'icon' ? $_('fmp.square') : $_('fmp.wide')} · {$_('fmp.choose_drop')}</span>
						</button>
						{#if source}<button class="branding-remove" onclick={() => setText(target === 'icon' ? 'iconUrl' : 'bannerUrl', '')}>{$_('fmp.remove_target', { values: { target: target === 'icon' ? $_('fmp.word_icon') : $_('fmp.word_banner') } })}</button>{/if}
					</div>
				{/each}
			</div>
				<p class="branding-help">{$_('fmp.upload_help')}</p>
				<section class="desk-branding" aria-label={$_('fmp.desk_title')}>
					<h3>{$_('fmp.desk_title')}</h3>
					<DeskVisibilityRow />
					<label>{$_('fmp.welcome_msg')}<textarea rows="4" maxlength="2000" value={frontendAppMetadata.deskWelcomeText ?? ''} placeholder={$_('fmp.welcome_ph')} oninput={event => setText('deskWelcomeText', event.currentTarget.value)}></textarea></label>
					<label class="branding-checkbox"><input type="checkbox" checked={frontendAppMetadata.deskFocusedWelcome === true} onchange={event => onMetadataChange({ ...frontendAppMetadata, deskFocusedWelcome: event.currentTarget.checked })} /><span>{$_('fmp.focus_welcome')} <small>{$_('fmp.focus_desc')}</small></span></label>
					<label>{$_('fmp.start_room')}<select value={frontendAppMetadata.deskStartingRoomId || ''} onchange={event => onMetadataChange({ ...frontendAppMetadata, deskStartingRoomId: event.currentTarget.value || null })}><option value="">{$_('fmp.first_room')}</option>{#each $channels.filter(channel => channel.type === 'text') as channel (channel.id)}<option value={channel.id}>#{channel.name}</option>{/each}</select></label>
					<label>{$_('fmp.help_text')}<textarea rows="3" maxlength="1200" value={frontendAppMetadata.deskHelpText ?? ''} placeholder={$_('fmp.help_ph')} oninput={event => setText('deskHelpText', event.currentTarget.value)}></textarea></label>
					<div class="branding-form-grid"><label>{$_('fmp.resource_label')}<input maxlength="80" value={frontendAppMetadata.deskHelpLabel ?? ''} placeholder={$_('fmp.resource_ph')} oninput={event => setText('deskHelpLabel', event.currentTarget.value)} /></label><label>{$_('fmp.resource_url')}<input type="url" value={frontendAppMetadata.deskHelpUrl ?? ''} placeholder="https://example.org/guide" oninput={event => setText('deskHelpUrl', event.currentTarget.value)} /></label></div>
					<p>{$_('fmp.anim_help')}</p>
					<input bind:this={deskBackgroundInput} type="file" accept="image/gif,image/webp" class="branding-file-input" aria-label={$_('fmp.choose_anim')} tabindex="-1" onchange={event => onUploadAsset('deskBackground', event)} />
					<input bind:this={deskStillInput} type="file" accept="image/png,image/jpeg" class="branding-file-input" aria-label={$_('fmp.choose_still')} tabindex="-1" onchange={event => onUploadAsset('deskStill', event)} />
					<div class="desk-branding-actions"><button type="button" onclick={() => deskBackgroundInput?.click()} disabled={!editable}>{frontendMetadataUploadTarget === 'deskBackground' ? $_('wb.uploading') : $_('fmp.upload_moving')}</button><button type="button" onclick={() => deskStillInput?.click()} disabled={!editable}>{frontendMetadataUploadTarget === 'deskStill' ? $_('wb.uploading') : $_('fmp.upload_still')}</button></div>
				{#if deskBackgroundInvalid}<p class="branding-error" role="alert">{$_('fmp.still_needed')}</p>{/if}
				{#if resolveFrontendMetadataAssetUrl(frontendAppMetadata.deskStillUrl)}<img class="desk-branding-preview" src={resolveFrontendMetadataAssetUrl(frontendAppMetadata.deskStillUrl) ?? undefined} alt={$_('fmp.still_preview')} />{/if}
				<div class="branding-form-grid"><label>{$_('fmp.moving_url')}<input value={frontendAppMetadata.deskBackgroundUrl ?? ''} placeholder="/uploads/desk-background.webp" oninput={event => setText('deskBackgroundUrl', event.currentTarget.value)} /></label><label>{$_('fmp.still_url')}<input value={frontendAppMetadata.deskStillUrl ?? ''} placeholder="/uploads/desk-still.webp" oninput={event => setText('deskStillUrl', event.currentTarget.value)} /></label></div>
				{#if frontendAppMetadata.deskBackgroundUrl || frontendAppMetadata.deskStillUrl}<button type="button" onclick={() => onMetadataChange({ ...frontendAppMetadata, deskBackgroundUrl: null, deskStillUrl: null })} disabled={!editable}>{$_('fmp.remove_desk')}</button>{/if}

					<section class="poster-editor" aria-label={$_('fmp.poster_title')}>
						<h3>{$_('fmp.poster_title')}</h3>
						<p>{$_('fmp.poster_help')}</p>
						<div class="desk-branding-actions"><button type="button" onclick={() => addPosterBlock('text')} disabled={!editable}>{$_('fmp.add_text')}</button><button type="button" onclick={() => addPosterBlock('link')} disabled={!editable}>{$_('fmp.add_link')}</button><button type="button" onclick={() => addPosterBlock('role')} disabled={!editable}>{$_('fmp.add_role')}</button></div>
						{#each frontendAppMetadata.deskPosterBlocks || [] as block (block.id)}
							<div class="poster-block-fields">
								<strong>{block.kind === 'text' ? $_('login.kind_text') : block.kind === 'link' ? $_('office.editor.link') : $_('fmp.kind_role')}</strong>
								<label>{$_('fmp.visible_text')}<input maxlength="240" value={block.text} oninput={event => updatePosterBlock(block.id, { text: event.currentTarget.value })} /></label>
								{#if block.kind === 'link'}<label>{$_('fmp.web_url')}<input type="url" value={block.url || ''} oninput={event => updatePosterBlock(block.id, { url: event.currentTarget.value })} /></label>{/if}
								{#if block.kind === 'role'}<label>{$_('fmp.community_role')}<select value={block.roleId || ''} onchange={event => updatePosterBlock(block.id, { roleId: event.currentTarget.value })}><option value="">{$_('fmp.choose_role')}</option>{#each roleOptions as role (role.id)}<option value={role.id}>{role.name}</option>{/each}</select></label>{/if}
								<div class="poster-position"><label>{$_('panels.left')} %<input type="number" min="0" max="90" value={block.x} oninput={event => updatePosterBlock(block.id, { x: Number(event.currentTarget.value) })} /></label><label>{$_('model_viewer.top')} %<input type="number" min="0" max="100" value={block.y} oninput={event => updatePosterBlock(block.id, { y: Number(event.currentTarget.value) })} /></label><label>{$_('rann.width')} %<input type="number" min="10" max="100" value={block.width} oninput={event => updatePosterBlock(block.id, { width: Number(event.currentTarget.value) })} /></label></div>
								<button type="button" onclick={() => removePosterBlock(block.id)}>{$_('fmp.remove_block')}</button>
							</div>
						{/each}
						{#if (frontendAppMetadata.deskPosterBlocks || []).length}<button type="button" onclick={() => previewNarrow = !previewNarrow}>{previewNarrow ? $_('fmp.preview_desktop') : $_('fmp.preview_phone')}</button><div bind:this={posterPreview} class="poster-preview" class:narrow={previewNarrow} style:background-image={resolveFrontendMetadataAssetUrl(frontendAppMetadata.deskStillUrl) ? `url(${resolveFrontendMetadataAssetUrl(frontendAppMetadata.deskStillUrl)})` : undefined} aria-label={$_('fmp.poster_preview')}>{#each frontendAppMetadata.deskPosterBlocks || [] as block (block.id)}<button type="button" class="poster-preview-block" style:left={`${block.x}%`} style:top={`${block.y}%`} style:width={`${block.width}%`} aria-label={$_('fmp.move_block', { values: { name: block.text || block.kind } })} onpointerdown={event => startPosterDrag(event, block)} onpointermove={movePosterDrag} onpointerup={() => draggingPoster = null} onpointercancel={() => draggingPoster = null}>{block.text || $_('fmp.untitled')}</button>{/each}</div>{/if}
					</section>
				</section>
			<details class="branding-advanced">
				<summary>{$_('fmp.advanced')}</summary>
				<div class="branding-form-grid">
					<label>{$_('fmp.icon_url')}<input value={frontendAppMetadata.iconUrl ?? ''} placeholder="/uploads/server-icon.webp" oninput={event => setText('iconUrl', event.currentTarget.value)} /></label>
					<label>{$_('fmp.banner_url')}<input value={frontendAppMetadata.bannerUrl ?? ''} placeholder="/uploads/server-banner.webp" oninput={event => setText('bannerUrl', event.currentTarget.value)} /></label>
					<label class="branding-checkbox branding-wide"><input type="checkbox" checked={frontendAppMetadata.launchPageFallbackEnabled} onchange={event => onMetadataChange({ ...frontendAppMetadata, launchPageFallbackEnabled: event.currentTarget.checked })} /><span>{$_('fmp.login_fallback')}</span></label>
				</div>
			</details>
		</fieldset>
		<section class="branding-preview-section" aria-label={$_('fmp.preview_aria')}>
			<h3>{$_('messages.zip_preview.preview.show')}</h3>
			<div class="branding-preview" style:--branding-preview-accent={safeAccent}>
				{#if resolveFrontendMetadataAssetUrl(frontendAppMetadata.bannerUrl)}<img class="branding-preview-banner" src={resolveFrontendMetadataAssetUrl(frontendAppMetadata.bannerUrl) ?? undefined} alt="" />{/if}
				<div class="branding-preview-copy">
					<div class="branding-preview-avatar">{#if resolveFrontendMetadataAssetUrl(frontendAppMetadata.iconUrl)}<img src={resolveFrontendMetadataAssetUrl(frontendAppMetadata.iconUrl) ?? undefined} alt="" use:inkLogo />{:else}<span>{(frontendAppMetadata.displayName || 'W').charAt(0).toUpperCase()}</span>{/if}</div>
					<div><strong>{frontendAppMetadata.displayName || $_('fmp.your_server')}</strong>{#if frontendAppMetadata.description}<p>{frontendAppMetadata.description}</p>{/if}{#if frontendAppMetadata.tagline}<small>{frontendAppMetadata.tagline}</small>{/if}</div>
				</div>
			</div>
		</section>
	{/if}
</section>

<style>
	/* The live preview leads; the controls that change it follow. */
	.branding-editor {
		display: grid;
		grid-template-columns: minmax(0, 1fr);
		gap: 20px;
		min-width: 0;
	}
	.branding-heading {
		display: flex;
		flex-wrap: wrap;
		align-items: flex-start;
		justify-content: space-between;
		gap: 12px 16px;
		order: -3;
	}
	.branding-error,
	.branding-notice {
		order: -2;
	}
	.branding-preview-section {
		order: -1;
	}
	h2,
	h3 {
		margin: 0;
		color: var(--w-text);
		font: var(--w-t-heading);
	}
	.branding-heading p,
	.branding-notice,
	.branding-help,
	:is(.desk-branding, .poster-editor) p {
		max-width: 68ch;
		margin: 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.branding-heading p {
		margin-top: 4px;
	}
	.branding-actions,
	.desk-branding-actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	button {
		min-height: 32px;
		padding: 0 12px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: transparent;
		color: var(--w-text);
		font: var(--w-t-label-sm);
		cursor: pointer;
	}
	button:hover:not(:disabled) {
		background: var(--w-raise);
	}
	button:disabled {
		opacity: 0.5;
		cursor: default;
	}
	.branding-publish,
	.branding-publish:hover:not(:disabled) {
		border-color: transparent;
		background: var(--w-text);
		color: var(--w-bg);
	}
	.branding-editor .branding-error {
		margin: 0;
		padding: 2px 0 2px 12px;
		border-left: 2px solid var(--w-danger);
		color: var(--w-danger);
		font: var(--w-t-small);
	}
	.branding-fields {
		display: grid;
		gap: 20px;
		min-width: 0;
		margin: 0;
		padding: 0;
		border: 0;
	}
	.branding-form-grid,
	.branding-assets {
		display: grid;
		grid-template-columns: repeat(2, minmax(0, 1fr));
		align-items: start;
		gap: 16px 24px;
	}
	label {
		display: grid;
		align-content: start;
		gap: 4px;
		min-width: 0;
		color: var(--w-mute);
		font: var(--w-t-label-sm);
	}
	label small {
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	input:not([type='checkbox']),
	textarea,
	select {
		box-sizing: border-box;
		width: 100%;
		min-width: 0;
		min-height: 38px;
		padding: 0 10px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-sink);
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	textarea {
		padding-block: 8px;
		resize: vertical;
	}
	input::placeholder,
	textarea::placeholder {
		color: var(--w-faint);
		opacity: 1;
	}
	.branding-wide {
		grid-column: 1 / -1;
	}
	.branding-asset {
		display: grid;
		align-content: start;
		gap: 8px;
		min-width: 0;
	}
	/* Dashed is the one mark for "drop something here". */
	.branding-upload {
		display: grid;
		align-content: center;
		justify-items: center;
		gap: 8px;
		width: 100%;
		min-height: 152px;
		padding: 16px;
		border: var(--w-bw) dashed var(--w-line-strong);
		text-align: center;
	}
	.branding-upload.dragging {
		border-color: var(--w-accent);
		background: var(--w-raise);
	}
	.branding-upload > span:last-child {
		color: var(--w-mute);
		font: var(--w-t-caption);
	}
	.branding-asset-preview {
		display: flex;
		align-items: center;
		justify-content: center;
		width: 72px;
		height: 72px;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-lg);
		background: var(--w-raise);
		color: var(--w-mute);
	}
	.branding-asset-preview.banner {
		width: min(100%, 220px);
	}
	:is(.branding-asset-preview, .branding-preview-avatar) img {
		width: 100%;
		height: 100%;
		object-fit: cover;
	}
	.branding-remove {
		justify-self: center;
		border-color: transparent;
		color: var(--w-mute);
	}
	.branding-advanced {
		padding-top: 12px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	summary {
		padding: 8px 0;
		cursor: pointer;
	}
	.branding-advanced .branding-form-grid {
		margin-top: 12px;
	}
	.branding-checkbox {
		display: flex;
		align-items: flex-start;
		gap: 8px;
		color: var(--w-text);
		font: var(--w-t-ui);
	}
	.branding-checkbox input {
		flex: none;
		margin-top: 4px;
	}
	.branding-preview-section h3 {
		margin-bottom: 8px;
		color: var(--w-faint);
		font: var(--w-t-kicker);
		letter-spacing: 0.12em;
		text-transform: uppercase;
	}
	.branding-preview {
		display: flex;
		flex-direction: column;
		justify-content: flex-end;
		min-height: 136px;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line);
		border-radius: var(--radius-lg);
		background: var(--w-bg2);
	}
	.branding-preview-banner {
		display: block;
		width: 100%;
		height: 168px;
		object-fit: cover;
	}
	.branding-preview:has(.branding-preview-banner) .branding-preview-copy {
		margin-top: -36px;
	}
	.branding-preview-copy {
		position: relative;
		display: flex;
		align-items: flex-end;
		gap: 16px;
		min-width: 0;
		padding: 20px;
	}
	.branding-preview-copy > div:last-child {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.branding-preview-copy strong {
		color: var(--branding-preview-accent);
		font: var(--w-t-title);
	}
	.branding-preview-copy p {
		margin: 4px 0 0;
		color: var(--w-mute);
		font: var(--w-t-small);
	}
	.branding-preview-copy small {
		display: block;
		margin-top: 4px;
		color: var(--w-faint);
		font: var(--w-t-caption);
	}
	.branding-preview-avatar {
		display: flex;
		flex: none;
		align-items: center;
		justify-content: center;
		width: 64px;
		height: 64px;
		overflow: hidden;
		border: 3px solid var(--w-bg2);
		border-radius: var(--radius-lg);
		background: var(--w-raise);
	}
	.desk-branding,
	.poster-editor {
		display: grid;
		gap: 12px;
		padding-top: 20px;
		border-top: var(--w-bw) solid var(--w-line);
	}
	.desk-branding-preview {
		width: 100%;
		height: 160px;
		border-radius: var(--radius-md);
		object-fit: cover;
	}
	.poster-block-fields {
		display: grid;
		gap: 8px;
		padding: 12px 0 12px 12px;
		border-left: 2px solid var(--w-line-strong);
	}
	.poster-block-fields > button {
		justify-self: start;
	}
	.poster-position {
		display: grid;
		grid-template-columns: repeat(3, minmax(0, 1fr));
		gap: 8px;
	}
	.poster-preview {
		position: relative;
		min-height: 250px;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background-color: var(--w-sink);
		background-position: center;
		background-size: cover;
	}
	.poster-preview.narrow {
		display: grid;
		align-content: end;
		gap: 6px;
		box-sizing: border-box;
		width: min(320px, 100%);
		min-height: 400px;
		padding: 10px;
	}
	.poster-preview.narrow .poster-preview-block {
		position: static;
		width: auto !important;
	}
	.poster-preview-block {
		position: absolute;
		display: block;
		padding: 4px;
		overflow: hidden;
		border: var(--w-bw) solid var(--w-accent);
		border-radius: var(--radius-sm);
		background: var(--w-bg2);
		color: var(--w-text);
		text-align: left;
		cursor: move;
		touch-action: none;
	}
	.branding-sr-only,
	.branding-file-input:not([type='checkbox']) {
		position: absolute;
		width: 1px;
		height: 1px;
		min-height: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}
	@media (max-width: 640px) {
		.branding-form-grid,
		.branding-assets {
			grid-template-columns: minmax(0, 1fr);
		}
		.branding-heading,
		.branding-actions {
			width: 100%;
		}
		.branding-actions button {
			flex: 1 1 auto;
		}
	}
	@media (max-width: 640px), (pointer: coarse) {
		button,
		input:not([type='checkbox']),
		select {
			min-height: 44px;
		}
	}
</style>
