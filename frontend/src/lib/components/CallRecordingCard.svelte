<!--
	What became of a recording: on the screen after Stop, after a call that ended while it was recorded,
	and after a page that was closed or crashed in the middle of one. It says where the file is, and
	offers to put it into the recordings room of this server. Nothing is sent before that press.
-->
<script lang="ts">
	import { _ } from '$lib/i18n';
	import { confirmAction } from '$lib/confirm';
	import { findLeftRecordings, finishedRecordings, forgetRecording, recordingHandedOver, type FinishedRecording } from '$lib/callRecording';
	import { triggerBrowserDownload } from '$lib/callRecordingUtils';
	import { recordingsRoom, putIntoRecordings, RoomChanged, type RecordingsRoom } from '$lib/loreRecording';
	import { isMobileTauri } from '$lib/tauri-platform';
	import { hasShareSheet, shareOut } from '$lib/share/shareOut';
	import { currentUser } from '$lib/presenceIdentity';
	import { connected } from '$lib/socketConnection';
	import Icon from './ui/Icon.svelte';

	let { loggedIn }: { loggedIn: boolean } = $props();

	type Sending = { state: 'no' | 'going' | 'there' | 'failed' | 'changed'; room: RecordingsRoom | null };
	let sending = $state.raw(new Map<string, Sending>());

	/** Went through a share sheet. No phone says for sure what became of it there, so it doesn't count as saved. */
	let offered = $state.raw(new Set<string>());

	const recording = $derived(loggedIn ? ($finishedRecordings[0] ?? null) : null);
	const main = $derived(recording?.files[0] ?? null);
	const saved = $derived(recording?.files.every((file) => file.saved) ?? false);
	const going = $derived(main ? sending.get(main.id) : undefined);

	$effect(() => {
		if (loggedIn && $currentUser) void findLeftRecordings();
	});

	// Asked for each recording anew: the room and who can open it may have changed.
	$effect(() => {
		const id = main?.id;
		if (!id || !$connected || sending.has(id)) return;
		void recordingsRoom().then((room) => { if (!sending.has(id)) say(id, { state: 'no', room }); });
	});

	const say = (id: string, next: Sending) => { sending = new Map(sending).set(id, next); };

	function whoOpens(room: RecordingsRoom): string {
		const rank = $_(room.minRole === 'admin' ? 'recording.who_admins' : room.minRole === 'moderator' ? 'chset_model.gate_moderator' : room.minRole ? 'chset_model.gate_member' : 'chset_model.gate_all');
		const names = room.roles.map((name) => name ?? $_('recording.hidden_role'));
		const who = names.length ? $_('recording.who_role', { values: { who: rank, roles: names.reduce((first, second) => $_('recording.or', { values: { first, second } })) } }) : rank;
		return $_('recording.who', { values: { who } });
	}

	async function putThere(): Promise<void> {
		const room = going?.room, file = main;
		if (!room || !file) return;
		say(file.id, { state: 'going', room });
		try {
			await putIntoRecordings(file.blob, file.fileName, room);
			say(file.id, { state: 'there', room });
		} catch (error) {
			if (error instanceof RoomChanged) return say(file.id, { state: 'changed', room: await recordingsRoom() });
			console.warn('[CallRecording] not in the recordings room:', error);
			say(file.id, { state: 'failed', room });
		}
	}

	const asFiles = (one: FinishedRecording) => one.files.map((file) => new File([file.blob], file.fileName, { type: file.blob.type }));

	async function share(): Promise<void> {
		const one = recording;
		if (!one || (await shareOut({ files: asFiles(one) })) === 'failed') return;
		offered = new Set(offered).add(one.files[0].id);
	}

	async function save(): Promise<void> {
		const one = recording;
		if (!one) return;
		// The Android app's page can't download; its share sheet has "save" in it.
		if (isMobileTauri()) return share();
		for (const file of one.files) triggerBrowserDownload(file.blob, file.fileName);
		recordingHandedOver(one);
	}

	async function away(): Promise<void> {
		const one = recording;
		if (!one) return;
		if (!saved && !(await confirmAction({ title: $_('recording.delete_title'), body: $_('recording.delete_body'), confirm: $_('recording.delete'), cancel: $_('common.cancel'), danger: true }))) return;
		await forgetRecording(one);
	}
</script>

{#if recording && main}
	<section class="recording-card" aria-label={$_('recording.menu')} data-recording-card>
		<header>
			<Icon name="record" size={16} />
			<strong role="status">{recording.leftBehind ? $_('recording.left_behind') : saved ? $_('recording.done') : $_('recording.ready')}</strong>
			{#if saved}
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('common.close')} title={$_('common.close')} disabled={going?.state === 'going'} onclick={away}><Icon name="x" size={16} /></button>
			{/if}
		</header>
		{#if recording.leftBehind}<p>{$_('recording.left_behind_text', { values: { date: new Date(recording.startedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) } })}</p>{/if}
		{#if recording.problem}<p>{$_(`recording.ended_${recording.problem}`)}</p>{/if}
		<p class="recording-card__name">{main.fileName}{#if recording.files.length > 1}<span>, {$_('recording.more_files', { values: { count: recording.files.length - 1 } })}</span>{/if}</p>
		<p>{$_(main.path ? 'recording.where_folder' : saved ? 'recording.where_downloads' : offered.has(main.id) ? 'recording.where_offered' : 'recording.where_here')}</p>
		<div class="recording-card__keys">
			{#if !main.path || recording.leftBehind}
				<button type="button" class={saved ? 'w-btn w-btn--sm' : 'w-btn w-btn--primary w-btn--sm'} onclick={save}>{$_(saved ? 'recording.save_again' : 'recording.save')}</button>
			{/if}
			{#if hasShareSheet() && !isMobileTauri()}
				<button type="button" class="w-btn w-btn--sm" onclick={share}>{$_('recording.share')}</button>
			{/if}
			{#if !saved}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={away}>{$_('recording.delete')}</button>{/if}
		</div>
		{#if going?.room}
			{@const room = going.room.name}
			<div class="recording-card__room">
				{#if going.state === 'there'}
					<p role="status">{$_('recording.put', { values: { room } })}</p>
				{:else}
					<button type="button" class="w-btn w-btn--sm" disabled={going.state === 'going'} data-recording-send onclick={putThere}>{$_(going.state === 'going' ? 'recording.putting' : 'recording.put_into', { values: { room } })}</button>
					{#if going.state === 'changed'}<p role="alert">{$_('recording.put_changed')}</p>{/if}
					{#if going.state === 'failed'}<p role="alert">{$_('recording.put_failed', { values: { room } })}</p>{/if}
				{/if}
				<p>{whoOpens(going.room)}</p>
			</div>
		{/if}
	</section>
{/if}

<style>
	.recording-card {
		position: fixed;
		top: calc(env(safe-area-inset-top, 0px) + 64px);
		right: 16px;
		z-index: var(--z-toast);
		width: min(380px, calc(100vw - 32px));
		padding: 12px 14px;
		border: 1px solid var(--w-line-strong);
		border-radius: var(--radius-md);
		background: var(--w-bg2);
		box-shadow: var(--w-shadow);
		color: var(--w-text);
		font-size: 13px;
	}
	header { display: flex; align-items: center; gap: 8px; min-height: 28px; }
	header strong { flex: 1; }
	p { margin: 6px 0 0; overflow-wrap: anywhere; }
	.recording-card__name { font-weight: 600; }
	.recording-card__name span { font-weight: 400; }
	.recording-card__keys { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
	.recording-card__room { margin-top: 12px; padding-top: 10px; border-top: 1px solid var(--w-line); }
	.recording-card__room button { max-width: 100%; }
</style>
