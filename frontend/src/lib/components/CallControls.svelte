<!--
	The call dock (design contract §7.26, §8.12): one floating pill at the bottom centre of the call.
	- Desktop bar: Mic, Sound, Camera, Share screen, Record, More, a hairline, then "Leave" (danger,
	  labelled). Phones (the compact dock): Mic, Sound, More, Leave, and it never clips. While the
	  camera of a phone or tablet is on, there is a key that turns it around.
	- Toggles keep one name and report their state with aria-pressed; a muted mic shows the
	  mic-off glyph in --w-danger.
	- Record opens two rows, with pictures or sound only; while it runs the same key stops it.
	- More (one menu, a bottom sheet on phones) holds what is not on the bar: Record, Camera and
	  Share screen on phones, then Draw on shared screen, Capture frame to whiteboard, Open
	  whiteboard, Camera and sound… (dockMoreItems in $lib/callShell).
	- Above the dock, in this order: the capture feedback line, the drawing tools while drawing,
	  and the Camera and sound popover.
-->
<script module lang="ts">
	let dockCounter = 0;
</script>

<script lang="ts">
	import { _ } from '$lib/i18n';
	import { deviceVisual } from '$lib/deviceVisuals';
	import { onMount, tick } from 'svelte';
	import type { PresenterOverlayTool } from '$lib/calling/presenterOverlay';
	import { PRESENTER_OVERLAY_COLORS, PRESENTER_OVERLAY_WIDTHS } from '$lib/calling/presenterOverlay';
	import { cornerBar, deviceIcon, dockBarControls, dockMoreItems, DOCK_MENU_GAP } from '$lib/callShell';
	import { recordMenuItems } from '$lib/callRecordMenu';
	import { callRecordingAbility, callRecordingState, pressRecord } from '$lib/callRecording';
	import Icon from './ui/Icon.svelte';
	import Menu from './ui/Menu.svelte';
	import Segmented from './ui/Segmented.svelte';
	import RecordKey from './RecordKey.svelte';
	import Tooltip from './ui/Tooltip.svelte';

	/** The phone dock: only Mic, Sound, More and Leave sit on the bar. */
	export let compact: boolean = false;
	/** One line of feedback from a dock action ("Picture taken. It is going on the whiteboard now."). */
	export let feedback: string = '';

	export let isMuted: boolean = false;
	export let isDeafened: boolean = false;
	export let isVideoOff: boolean = false;
	export let isSharing: boolean = false;
	export let canScreenShare: boolean = false;
	/** The camera of a phone or tablet is on, and says which way it looks. */
	export let canTurnCamera: boolean = false;
	/** A media server opens the camera itself: there is none to pick then. */
	export let listCameras: boolean = true;
	export let captureAvailable: boolean = false;
	export let captureBusy: boolean = false;

	export let presenterOverlayVisible: boolean = false;
	export let presenterOverlayAvailable: boolean = false;
	export let presenterOverlayCanUndo: boolean = false;
	export let presenterOverlayCanRedo: boolean = false;
	export let presenterOverlayTool: PresenterOverlayTool = 'pen';
	export let presenterOverlayColor: string = PRESENTER_OVERLAY_COLORS[0];
	export let presenterOverlayStrokeWidth: number = PRESENTER_OVERLAY_WIDTHS[1];

	// Event handlers
	export let onToggleMute: () => void = () => {};
	export let onToggleDeafen: () => void = () => {};
	export let onToggleVideo: () => void = () => {};
	export let onTurnCamera: () => void = () => {};
	export let onToggleScreenShare: () => void = () => {};
	export let onTogglePresenterOverlay: () => void = () => {};
	export let onCaptureToWhiteboard: () => void = () => {};
	export let onOpenWhiteboard: () => void = () => {};
	export let onEndCall: () => void = () => {};
	/** The call that Leave leaves. */
	export let callId: string | null = null;

	// Device picker
	export let devices: {
		audioin: MediaDeviceInfo[];
		audioout: MediaDeviceInfo[];
		video: MediaDeviceInfo[];
	} | null = null;
	export let selectedAudioInputId: string | null = null;
	export let selectedAudioOutputId: string | null = null;
	export let selectedCameraId: string | null = null;
	export let onOpenDevicePicker: () => void = () => {};
	export let onSelectDevice: (kind: MediaDeviceKind, deviceId: string) => void = () => {};

	// Presenter overlay events
	export let onPresenterOverlayToolChange: (tool: PresenterOverlayTool) => void = () => {};
	export let onPresenterOverlayColorChange: (color: string) => void = () => {};
	export let onPresenterOverlayStrokeWidthChange: (width: number) => void = () => {};
	export let onPresenterOverlayUndo: () => void = () => {};
	export let onPresenterOverlayRedo: () => void = () => {};
	export let onPresenterOverlayClear: () => void = () => {};

	const dockId = `call-dock-${++dockCounter}`;
	const moreTriggerId = `${dockId}-more`;
	// The drawing tool and line width are kit segmented controls (one Tab stop, ←/→ choose).
	let toolOptions: { value: PresenterOverlayTool; label: string }[];
	$: toolOptions = [
		{ value: 'pen', label: $_('notebook.pen') },
		{ value: 'arrow', label: $_('call.tool_arrow') },
		{ value: 'rect', label: $_('call.tool_box') },
		{ value: 'ellipse', label: $_('call.tool_ellipse') }
	];
	const widthOptions = PRESENTER_OVERLAY_WIDTHS.map((width) => ({ value: width, label: `${width} px` }));

	let devicePickerOpen = false;
	let devicePickerEl: HTMLDivElement | null = null;

	$: barControls = dockBarControls(compact, canScreenShare, canTurnCamera);
	/** Until a camera was allowed once the browser gives neither its name nor its id. */
	$: cameras = devices?.video.filter((camera) => camera.deviceId) ?? [];
	$: recordItems = recordMenuItems($_, { ...$callRecordingState, ...$callRecordingAbility }, (mode) => void pressRecord(mode));
	$: recordOn = $callRecordingState.status === 'recording' || $callRecordingState.starting;
	$: moreItems = dockMoreItems(
		{
			compact,
			isVideoOff,
			isSharing,
			canScreenShare,
			presenterOverlayVisible,
			presenterOverlayAvailable,
			captureAvailable,
			captureBusy,
			recordItems
		},
		{
			onToggleVideo,
			onToggleScreenShare,
			onTogglePresenterOverlay,
			onCaptureToWhiteboard,
			onOpenWhiteboard,
			onOpenDevices: openDevicePicker
		}
	);
	// The More key shows a dot while something inside it is on (camera on a phone, drawing, recording).
	$: moreHasActive =
		presenterOverlayVisible ||
		(compact && (!isVideoOff || isSharing || recordOn));

	async function openDevicePicker() {
		onOpenDevicePicker();
		devicePickerOpen = true;
		await tick();
		devicePickerEl?.focus();
	}

	function closeDevicePicker(restoreFocus = false) {
		devicePickerOpen = false;
		if (restoreFocus) document.getElementById(moreTriggerId)?.focus();
	}

	function handleDeviceClick(kind: MediaDeviceKind, deviceId: string) {
		onSelectDevice(kind, deviceId);
	}

	function openAudioSettings() {
		devicePickerOpen = false;
		window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'audio' } }));
	}

	function handleOutsideClick(event: MouseEvent) {
		if (!devicePickerOpen || !devicePickerEl) return;
		if (devicePickerEl.contains(event.target as Node)) return;
		closeDevicePicker();
	}

	function handlePickerKeydown(event: KeyboardEvent) {
		if (event.key !== 'Escape') return;
		event.preventDefault();
		event.stopPropagation();
		closeDevicePicker(true);
	}

	onMount(() => {
		if (typeof window === 'undefined') return;
		window.addEventListener('click', handleOutsideClick, true);
		return () => window.removeEventListener('click', handleOutsideClick, true);
	});

	function deviceLabel(device: MediaDeviceInfo, index: number): string {
		return device.label || $_('call.device_n', { values: { n: index + 1 } });
	}
</script>

<div class="call-dock-wrap" class:call-dock-wrap--compact={compact}>
	{#if feedback}
		<p class="call-dock-feedback" role="status">{feedback}</p>
	{/if}

	{#if presenterOverlayVisible && presenterOverlayAvailable}
		<div class="presenter-overlay-toolbar" role="group" aria-label={$_('call.overlay_tools')}>
			<Segmented
				label={$_('call.tool_label')}
				options={toolOptions}
				value={presenterOverlayTool}
				onchange={onPresenterOverlayToolChange}
			/>
			<Segmented
				label={$_('call.width_label')}
				options={widthOptions}
				value={presenterOverlayStrokeWidth}
				onchange={onPresenterOverlayStrokeWidthChange}
			/>
			<div class="presenter-overlay-swatches" role="group" aria-label={$_('project_modal.color')}>
				{#each PRESENTER_OVERLAY_COLORS as color, index}
					<button
						type="button"
						class="presenter-overlay-swatch"
						aria-pressed={presenterOverlayColor === color}
						aria-label={$_('call.color_n', { values: { n: index + 1 } })}
						style={`--overlay-color: ${color};`}
						on:click={() => onPresenterOverlayColorChange(color)}
					></button>
				{/each}
			</div>
			<span class="presenter-overlay-sep" aria-hidden="true"></span>
			<button
				type="button"
				class="w-ibtn w-ibtn--sm"
				on:click={onPresenterOverlayUndo}
				disabled={!presenterOverlayCanUndo}
				aria-label={$_('call.undo_draw')}
				title={$_('call.undo_draw')}
			><Icon name="undo" size={16} /></button>
			<button
				type="button"
				class="w-ibtn w-ibtn--sm"
				on:click={onPresenterOverlayRedo}
				disabled={!presenterOverlayCanRedo}
				aria-label={$_('call.redo_draw')}
				title={$_('call.redo_draw')}
			><Icon name="redo" size={16} /></button>
			<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={onPresenterOverlayClear}>{$_('call.clear')}</button>
		</div>
	{/if}

	{#if devicePickerOpen}
		<div
			class="device-picker"
			data-toast-anchor
			role="dialog"
			aria-labelledby={`${dockId}-devices`}
			bind:this={devicePickerEl}
			on:keydown={handlePickerKeydown}
			tabindex="-1"
		>
			<div class="device-picker__head">
				<h3 class="device-picker__title" id={`${dockId}-devices`}>{$_('call.devices_title')}</h3>
				<button
					type="button"
					class="w-ibtn w-ibtn--sm"
					aria-label={$_('common.close')}
					title={$_('common.close')}
					on:click={() => closeDevicePicker(true)}
				><Icon name="x" size={16} /></button>
			</div>
			{#if !devices}
				<p class="device-picker-empty" role="status">{$_('call.looking')}</p>
			{:else}
				<!-- Toggle buttons (aria-pressed): choosing a row switches the device, so arrow keys must
				     not switch it while you browse. -->
				{#if listCameras}
					<div class="device-group" role="group" aria-labelledby={`${dockId}-cameras`}>
						<span class="device-group-title w-kicker" id={`${dockId}-cameras`}>{$_('calls.camera')}</span>
						{#if cameras.length === 0}
							<p class="device-picker-empty">{devices.video.length ? $_('call.cameras_later') : $_('call.no_camera')}</p>
						{:else}
							{#each cameras as device, index (device.deviceId)}
								<button
									type="button"
									class="device-option"
									aria-pressed={selectedCameraId === device.deviceId}
									on:click={() => handleDeviceClick('videoinput', device.deviceId)}
								>
									<Icon name={deviceIcon('camera')} size={16} />
									<span class="device-label">{deviceLabel(device, index)}</span>
									<span class="device-check" aria-hidden="true"><Icon name="check" size={16} /></span>
								</button>
							{/each}
						{/if}
					</div>
				{/if}

				<div class="device-group" role="group" aria-labelledby={`${dockId}-mics`}>
					<span class="device-group-title w-kicker" id={`${dockId}-mics`}>{$_('audio_settings.microphone')}</span>
					{#if devices.audioin.length === 0}
						<p class="device-picker-empty">{$_('call.no_mic')}</p>
					{:else}
						{#each devices.audioin as device, index (device.deviceId)}
							<button
								type="button"
								class="device-option"
								aria-pressed={selectedAudioInputId === device.deviceId}
								on:click={() => handleDeviceClick('audioinput', device.deviceId)}
							>
								<Icon name={deviceIcon(deviceVisual(device.kind, device.label))} size={16} />
								<span class="device-label">{deviceLabel(device, index)}</span>
								<span class="device-check" aria-hidden="true"><Icon name="check" size={16} /></span>
							</button>
						{/each}
					{/if}
				</div>

				<div class="device-group" role="group" aria-labelledby={`${dockId}-outs`}>
					<span class="device-group-title w-kicker" id={`${dockId}-outs`}>{$_('call.group_speakers')}</span>
					{#if devices.audioout.length === 0}
						<p class="device-picker-empty">{$_('call.no_speakers')}</p>
					{:else}
						{#each devices.audioout as device, index (device.deviceId)}
							<button
								type="button"
								class="device-option"
								aria-pressed={selectedAudioOutputId === (device.deviceId || 'default')}
								on:click={() => handleDeviceClick('audiooutput', device.deviceId)}
							>
								<Icon name={deviceIcon(deviceVisual(device.kind, device.label))} size={16} />
								<span class="device-label">{deviceLabel(device, index)}</span>
								<span class="device-check" aria-hidden="true"><Icon name="check" size={16} /></span>
							</button>
						{/each}
					{/if}
				</div>
			{/if}
			<div class="device-picker__foot">
				<button type="button" class="w-btn w-btn--quiet w-btn--sm" on:click={openAudioSettings}>{$_('call.audio_settings')}</button>
			</div>
		</div>
	{/if}

	<!-- `call-controls` and the Leave key's `end` class are the hooks the audio smoke harness
	     (test/call-panel-browser-harness.ts) clicks; data-call-leave is the stable one. No style
	     uses them. -->
	<div class="call-dock call-controls" id={dockId} role="group" aria-label={$_('call.dock_label')} data-toast-anchor use:cornerBar>
		{#each barControls as control (control)}
			{#if control === 'mic'}
				<Tooltip text={isMuted ? $_('call.unmute_mic') : $_('profile_card.mute_mic')} placement="top">
					<button
						type="button"
						class="w-ibtn call-dock__btn call-dock__mic"
						aria-label={$_('profile_card.mute_mic')}
						aria-pressed={isMuted}
						on:click={onToggleMute}
					><Icon name={isMuted ? 'micOff' : 'mic'} /></button>
				</Tooltip>
			{:else if control === 'sound'}
				<Tooltip text={isDeafened ? $_('call.undeafen') : $_('user.popout.deafen')} placement="top">
					<button
						type="button"
						class="w-ibtn call-dock__btn call-dock__sound"
						aria-label={$_('user.popout.deafen')}
						aria-pressed={isDeafened}
						on:click={onToggleDeafen}
					><Icon name={isDeafened ? 'headphonesOff' : 'headphones'} /></button>
				</Tooltip>
			{:else if control === 'camera'}
				<Tooltip text={isVideoOff ? $_('call.cam_on') : $_('call.cam_off')} placement="top">
					<button
						type="button"
						class="w-ibtn call-dock__btn"
						aria-label={$_('calls.camera')}
						aria-pressed={!isVideoOff}
						on:click={onToggleVideo}
					><Icon name={isVideoOff ? 'videoOff' : 'video'} /></button>
				</Tooltip>
			{:else if control === 'turn'}
				<Tooltip text={$_('call.turn_camera')} placement="top">
					<button
						type="button"
						class="w-ibtn call-dock__btn"
						aria-label={$_('call.turn_camera')}
						on:click={onTurnCamera}
					><Icon name="cameraTurn" /></button>
				</Tooltip>
			{:else if control === 'screen'}
				<Tooltip text={isSharing ? $_('call.stop_share') : $_('call.share')} placement="top">
					<button
						type="button"
						class="w-ibtn call-dock__btn"
						aria-label={$_('calls.share_screen')}
						aria-pressed={isSharing}
						on:click={onToggleScreenShare}
					><Icon name="screen" /></button>
				</Tooltip>
			{:else if control === 'record'}
				<RecordKey class="call-dock__btn" />
			{/if}
		{/each}
		<Tooltip text={$_('call.more_controls')} placement="top">
		<Menu
			id={moreTriggerId}
			items={moreItems}
			label={$_('call.more_controls')}
			triggerLabel={$_('common.more')}
			heading={compact ? $_('call.dock_label') : null}
			class={moreHasActive ? 'w-ibtn call-dock__btn w-ibtn--dot' : 'w-ibtn call-dock__btn'}
			align={compact ? 'end' : 'start'}
			gap={DOCK_MENU_GAP}
		>
			<Icon name="more" />
		</Menu>
		</Tooltip>
		<span class="call-dock__sep" aria-hidden="true"></span>
		<button type="button" class="w-btn w-btn--danger call-dock__leave end" data-call-leave data-leaves={callId} on:click={onEndCall}
			><Icon name="phoneOff" />Leave</button
		>
	</div>
</div>
