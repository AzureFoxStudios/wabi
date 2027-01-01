<script lang="ts">
	/** Settings › Chat & uploads: how messages behave here, and what happens to videos before they are sent. */
	import { onMount } from 'svelte';
	import { _ as t } from '$lib/i18n';
	import Segmented from '../ui/Segmented.svelte';
	import Select from '../ui/Select.svelte';
	import Switch from '../ui/Switch.svelte';
	import {
		getStoredAccessibilitySettings,
		updateAccessibilitySettings,
		type ChatAvatarMode,
		type DeletionCountdownMode
	} from '$lib/accessibility';
	import { isTauriRuntime } from '$lib/mediaRuntime';
	import { getTauriPlatform } from '$lib/tauri-platform';
	import { smallerVideoKeepsSound, type VideoCompressionPresetId } from '$lib/video/videoCompressor';
	import {
		getDefaultVideoCompressionPreset,
		getVideoCompressionPresetOptions,
		getVideoCompressionRuntimeProfile,
		isVideoCompressionEnabled,
		setDefaultVideoCompressionPreset,
		setVideoCompressionEnabled,
		type VideoCompressionPresetOption,
		type VideoCompressionRuntime
	} from '$lib/video/videoCompressionSettings';

	let chatAvatarMode: ChatAvatarMode = 'all';
	let deletionCountdownMode: DeletionCountdownMode = 'static';
	let clickableSendEnabled = true;
	/** The Linux and the Mac app can't make a video smaller without losing its sound. */
	const videoCompressionPossible = !isTauriRuntime() || smallerVideoKeepsSound();
	let videoCompressionEnabled = true;
	let videoCompressionRuntime: VideoCompressionRuntime = 'desktop';
	let videoCompressionRuntimeLabel = 'Desktop';
	let videoCompressionPresetOptions: VideoCompressionPresetOption[] = getVideoCompressionPresetOptions('desktop');
	let defaultVideoCompressionPreset: VideoCompressionPresetId = 'balanced_720p';

	$: selectedPreset = videoCompressionPresetOptions.find((option) => option.id === defaultVideoCompressionPreset) ?? null;

	onMount(() => {
		const stored = getStoredAccessibilitySettings();
		chatAvatarMode = stored.chatAvatarMode;
		deletionCountdownMode = stored.deletionCountdownMode;
		clickableSendEnabled = stored.clickableSendEnabled;
		videoCompressionEnabled = isVideoCompressionEnabled();
		applyVideoCompressionRuntimePreferences();
	});

	// ---------------------------------------------------------------- chat
	function updateChatAvatarMode(mode: ChatAvatarMode) {
		chatAvatarMode = updateAccessibilitySettings({ chatAvatarMode: mode }).chatAvatarMode;
	}

	function setClickableSend(value: boolean) {
		clickableSendEnabled = updateAccessibilitySettings({ clickableSendEnabled: value }).clickableSendEnabled;
	}

	function updateDeletionCountdownMode(mode: DeletionCountdownMode) {
		deletionCountdownMode = updateAccessibilitySettings({ deletionCountdownMode: mode }).deletionCountdownMode;
	}

	// ---------------------------------------------------------------- media
	function resolveVideoCompressionRuntimeScope(): VideoCompressionRuntime {
		if (!isTauriRuntime()) return 'desktop';
		const runtime = getTauriPlatform();
		return runtime === 'android' || runtime === 'ios' || runtime === 'desktop' ? runtime : 'desktop';
	}

	function applyVideoCompressionRuntimePreferences(): void {
		videoCompressionRuntime = resolveVideoCompressionRuntimeScope();
		const profile = getVideoCompressionRuntimeProfile(videoCompressionRuntime);
		videoCompressionRuntimeLabel = profile.label;
		videoCompressionPresetOptions = getVideoCompressionPresetOptions(videoCompressionRuntime);
		const storedPreset = getDefaultVideoCompressionPreset(videoCompressionRuntime);
		const presetAllowed = videoCompressionPresetOptions.some((option) => option.id === storedPreset);
		const resolvedPreset = presetAllowed ? storedPreset : profile.recommendedPreset;
		defaultVideoCompressionPreset = resolvedPreset;
		if (resolvedPreset !== storedPreset) setDefaultVideoCompressionPreset(resolvedPreset, videoCompressionRuntime);
	}

	function setVideoCompression(value: boolean) {
		videoCompressionEnabled = value;
		setVideoCompressionEnabled(value);
	}

	function updateVideoCompressionPreset(value: string) {
		defaultVideoCompressionPreset = value as VideoCompressionPresetId;
		setDefaultVideoCompressionPreset(defaultVideoCompressionPreset, videoCompressionRuntime);
	}
</script>

<!-- Chat -->
<section class="settings-block" aria-labelledby="chat-chat-title">
	<h3 class="settings-block__title" id="chat-chat-title">{$t('settings.chat.messages')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="chat-avatars">{$t('appset.avatars')}</p>
				<p class="w-srow__hint">{$t('appset.avatars_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Segmented
					labelledby="chat-avatars"
					options={[{ value: 'off', label: $t('wb.pattern_none') }, { value: 'user', label: $t('appset.avatars_others') }, { value: 'all', label: $t('panels.everyone') }]}
					value={chatAvatarMode}
					onchange={(value) => updateChatAvatarMode(value as ChatAvatarMode)}
				/>
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="chat-send-button">{$t('appset.send_button')}</p>
				<p class="w-srow__hint">{$t('appset.send_button_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="chat-send-button" checked={clickableSendEnabled} onchange={setClickableSend} />
			</div>
		</div>
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="chat-deletion-timer">{$t('appset.deletion_timer')}</p>
				<p class="w-srow__hint">{$t('appset.deletion_timer_hint')}</p>
			</div>
			<div class="w-srow__control">
				<Segmented
					labelledby="chat-deletion-timer"
					options={[{ value: 'off', label: $t('audio_settings.off') }, { value: 'static', label: $t('appset.deletion_expiry') }, { value: 'live', label: $t('appset.deletion_countdown') }]}
					value={deletionCountdownMode}
					onchange={(value) => updateDeletionCountdownMode(value as DeletionCountdownMode)}
				/>
			</div>
		</div>
	</div>
</section>

<!-- Media -->
<section class="settings-block" aria-labelledby="chat-media-title">
	<h3 class="settings-block__title" id="chat-media-title">{$t('settings.chat.uploads')}</h3>
	<div class="w-srows">
		<div class="w-srow">
			<div class="w-srow__text">
				<p class="w-srow__label" id="chat-video-compression">{$t('appset.video_comp')}</p>
				<p class="w-srow__hint">{#if videoCompressionPossible}{$t('appset.video_hint', { values: { runtime: videoCompressionRuntimeLabel } })}{:else}{$t('appset.video_no_sound')}{/if}</p>
			</div>
			<div class="w-srow__control">
				<Switch labelledby="chat-video-compression" checked={videoCompressionPossible && videoCompressionEnabled} disabled={!videoCompressionPossible} onchange={setVideoCompression} />
			</div>
		</div>
		{#if videoCompressionPossible}
			<div class="w-srow">
				<div class="w-srow__text">
					<p class="w-srow__label" id="chat-video-preset">{$t('appset.default_quality')}</p>
					<p class="w-srow__hint">
						{#if !videoCompressionEnabled}{$t('appset.video_turn_on')}{:else}{selectedPreset?.description ?? $t('appset.quality_default')}{/if}
					</p>
				</div>
				<div class="w-srow__control">
					<Select
						ariaLabel={$t('appset.default_quality')}
						align="end"
						disabled={!videoCompressionEnabled}
						options={videoCompressionPresetOptions.map((option) => ({ value: option.id, label: option.label }))}
						value={defaultVideoCompressionPreset}
						onchange={updateVideoCompressionPreset}
					/>
				</div>
			</div>
		{/if}
	</div>
</section>
