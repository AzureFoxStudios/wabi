<!-- A small window drawn with a draft theme's own roles, so it shows what saving would do. -->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import type { PanelColors } from '../../types/theme';
	import { panelRoles } from '$lib/theme/panelColors';
	import { themePreviewAttributes, themePreviewStyle } from '$lib/theme/themePicker';
	import type { Theme } from '$lib/theme/themeTypes';

	let { theme, panels = null }: { theme: Theme; panels?: PanelColors | null } = $props();

	const css = (roles: Record<string, string> | null) => Object.entries(roles ?? {}).map(([name, value]) => `${name}:${value}`).join(';');
	const panel = (key: 'leftSidebar' | 'center' | 'rightPanel') => {
		const chosen = panels?.enabled ? panels[key] : undefined;
		const roles = chosen ? panelRoles(chosen, theme) : null;
		return roles ? `${css(roles)};background:${chosen!.bg}` : '';
	};
	const share = (part: 'side' | 'stage') => `${Math.round((theme.look?.[part] ?? 1) * 100)}%`;
</script>

<div class="preview theme-art" style={themePreviewStyle(theme)} style:--side={share('side')} style:--stage={share('stage')} {...themePreviewAttributes(theme)} role="img" aria-label={$_('theme_preview.label')}>
	<div class="side" style={panel('leftSidebar')}>
		<b>Wabi</b>
		<span># {$_('theme_preview.channel')}</span>
		<span class="on"><i>#</i> {$_('theme_preview.channel_open')}</span>
	</div>
	<div class="page" style={panel('center')}>
		<b class="title">{$_('theme_preview.channel_open')}</b>
		<p><strong>{$_('theme_preview.user')}</strong><small>12:34</small><br />{$_('theme_preview.sample')} <u>{$_('theme_preview.link')}</u></p>
		<div class="well">{$_('theme_preview.input_placeholder')}<em>{$_('theme_preview.button')}</em></div>
	</div>
	<div class="companion" style={panel('rightPanel')}><span class="line"></span><span class="line"></span></div>
</div>

<style>
	.preview {
		display: grid;
		grid-template-columns: 84px minmax(0, 1fr) 44px;
		min-height: 168px;
		overflow: hidden;
		border: var(--tp-bw) solid var(--w-line-strong);
		border-radius: calc(10px * var(--tp-rs));
		background: var(--w-bg) var(--tp-art, none) center / cover no-repeat;
		color: var(--w-text);
		font: var(--w-t-caption);
	}
	.side,
	.companion {
		display: flex;
		flex-direction: column;
		gap: 6px;
		padding: 10px 8px;
		background: color-mix(in srgb, var(--w-bg2) var(--side), transparent);
		color: var(--w-mute);
	}
	.side {
		border-right: var(--w-bw) solid var(--w-line);
	}
	.companion {
		border-left: var(--w-bw) solid var(--w-line);
	}
	.side span {
		overflow: hidden;
		padding: 2px 4px;
		border-radius: var(--radius-sm);
		text-overflow: ellipsis;
		white-space: nowrap;
	}
	.side .on {
		background: var(--w-raise);
		color: var(--w-text);
	}
	.side i {
		color: var(--w-accent);
		font-style: normal;
	}
	b {
		color: var(--w-text);
		font-family: var(--w-serif);
		font-weight: 600;
	}
	.page {
		display: flex;
		flex-direction: column;
		gap: 8px;
		padding: 10px 12px;
		background: color-mix(in srgb, var(--w-bg) var(--stage), transparent);
		color: var(--w-text);
	}
	.title {
		padding-bottom: 8px;
		border-bottom: var(--w-bw) solid var(--w-line);
		font-size: 14px;
	}
	p {
		margin: 0;
		line-height: 1.5;
	}
	small {
		margin-left: 6px;
		color: var(--w-faint);
		font: var(--w-t-micro);
	}
	u {
		color: var(--w-accent);
		text-underline-offset: 2px;
	}
	.well {
		display: flex;
		align-items: center;
		justify-content: space-between;
		margin-top: auto;
		padding: 4px 4px 4px 8px;
		border: var(--w-bw) solid var(--w-line-strong);
		border-radius: var(--radius-sm);
		background: var(--w-sink);
		color: var(--w-mute);
	}
	em {
		padding: 2px 8px;
		border-radius: var(--radius-sm);
		background: var(--w-text);
		color: var(--w-bg);
		font-style: normal;
	}
	.line {
		height: 2px;
		background: var(--w-line-strong);
	}
	.line + .line {
		width: 60%;
	}
</style>
