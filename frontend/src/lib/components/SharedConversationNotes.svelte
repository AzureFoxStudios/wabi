<script lang="ts">
	import { askBeforeLeaving } from '$lib/askBeforeLeaving';
	import { mergeText } from '$lib/business/bothTexts';
	import { confirmAction, splitQuestion } from '$lib/confirm';
	import { _ } from '$lib/i18n';
	import { onMount, untrack } from 'svelte';
	import { currentUser, serverMembers } from '$lib/presenceIdentity';
	import { getSocket } from '$lib/socketConnection';
	import { getE2eeRoomStatus } from '$lib/e2ee';
	import { keepSharedNoteDraft, listSharedNotes, removeSharedNote, saveSharedNote, sharedNoteArrived, sharedNoteErrorText, SharedNoteError, takeSharedNoteDraft, type SharedNote, type SharedNoteTry } from '$lib/notes/sharedConversationNotes';

	let { channelId, surface = 'center' }: { channelId: string; surface?: 'center' | 'right' } = $props();
	let notes = $state<SharedNote[]>([]);
	let selectedId = $state<string | null>(null);
	let title = $state('');
	let text = $state('');
	let savedTitle = $state('');
	let savedText = $state('');
	let baselineRevision = $state(0);
	let loading = $state(true);
	let busy = $state(false);
	let error = $state('');
	let status = $state('');
	let remoteChange = $state(false);
	let privacyMode = $state<'encrypted' | 'pending' | 'readable' | 'unconfirmed' | 'unknown'>('unknown');
	let requestSequence = 0;
	/** Saves and removals that went through. A list asked for before one of them doesn't know about it. */
	let written = 0;
	/** What was sent and got no answer: perhaps it is there after all. */
	let tried: SharedNoteTry | null = null;
	let previousChannel: string | null = null;
	const selected = $derived(notes.find((note) => note.id === selectedId));
	const changed = $derived(title !== savedTitle || text !== savedText);
	const myUserId = $derived($currentUser?.dbUserId || Number(String($currentUser?.id || '').replace(/^user-/, '')) || 0);
	const canEdit = $derived(selectedId === 'new' || Boolean(selected && selected.authorUserId === myUserId));

	function displayAuthor(note: SharedNote): string {
		if (note.authorUserId === myUserId) return $_('admin.you');
		const member = $serverMembers.find((user) => user.dbUserId === note.authorUserId || user.id === `user-${note.authorUserId}`);
		return member?.username || $_('shared_notes.member', { values: { id: note.authorUserId } });
	}

	function useNote(note: SharedNote) {
		selectedId = note.id;
		title = note.title;
		text = note.text;
		savedTitle = note.title;
		savedText = note.text;
		baselineRevision = note.revision;
		remoteChange = false;
		status = '';
		tried = null;
	}

	/** What the other window saved and what was typed here, as one. Nobody has saved it yet. */
	function bringIn(note: SharedNote) {
		const mine = { title, text }, from = { title: savedTitle, text: savedText };
		useNote(note);
		if (mine.title !== from.title) title = mine.title;
		text = mergeText(from.text, note.text, mine.text);
		error = '';
	}

	const isTried = (note: SharedNote): boolean => !!tried && note.title === tried.title && note.text === tried.text
		&& (tried.id ? note.id === tried.id && note.revision > baselineRevision : note.authorUserId === myUserId && !tried.known.has(note.id));
	/** An earlier try did arrive. What was typed since goes on from there. */
	function goOnFrom(note: SharedNote) {
		const mine = { title, text };
		useNote(note);
		({ title, text } = mine);
	}

	async function leaveDraft(): Promise<boolean> {
		return !changed || (await confirmAction({ ...splitQuestion($_('shared_notes.confirm_discard')), confirm: $_('common.discard'), cancel: $_('common.cancel'), danger: true }));
	}

	async function select(note: SharedNote) {
		if (!(await leaveDraft())) return;
		useNote(note);
	}

	async function startNew() {
		if (!(await leaveDraft())) return;
		selectedId = 'new';
		title = '';
		text = '';
		savedTitle = '';
		savedText = '';
		baselineRevision = 0;
		remoteChange = false;
		tried = null;
		status = $_('shared_notes.draft_device');
	}

	async function load() {
		const sequence = ++requestSequence;
		const room = channelId;
		const before = written;
		// Who can read them takes a while to find out when encryption is just being turned on. The notes don't wait for that.
		void getE2eeRoomStatus(room).catch(() => null).then((mode) => {
			if (sequence !== requestSequence || room !== channelId) return;
			privacyMode = mode?.enabled ? 'encrypted' : mode?.pendingDefault ? 'pending'
				: mode?.serverReadableSelected && !mode?.serverReadableAllowedByMe ? 'unconfirmed'
				: mode ? 'readable' : 'unknown';
		});
		try {
			const rows = await listSharedNotes(room);
			if (sequence !== requestSequence || room !== channelId) return;
			if (before !== written) return load();
			notes = rows;
			loading = false;
			error = '';
			const arrived = busy ? undefined : rows.find(isTried);
			if (arrived) goOnFrom(arrived);
			const next = selectedId && selectedId !== 'new' ? rows.find((note) => note.id === selectedId) : null;
			if (next) {
				// The same words: this was saved, and only the answer got lost.
				if (!changed || (next.title === title.trim() && next.text === text)) useNote(next);
				else remoteChange = next.revision !== baselineRevision;
			} else if (selectedId && selectedId !== 'new' && !next) {
				// Somebody removed it while this person was writing in it: their words become a note of their own.
				if (changed) {
					selectedId = 'new';
					savedTitle = savedText = '';
					baselineRevision = 0;
					remoteChange = false;
				} else selectedId = null;
				status = $_(selectedId ? 'shared_notes.removed_kept' : 'shared_notes.removed_convo');
			}
		} catch (failure) {
			if (sequence !== requestSequence || room !== channelId) return;
			loading = false;
			error = sharedNoteErrorText(failure, $_('shared_notes.err_load'));
		}
	}

	async function save() {
		if (!canEdit || busy || !changed || !title.trim()) return;
		const room = channelId;
		const sending = { title, text };
		busy = true;
		status = $_('shared_notes.saving_everyone');
		error = '';
		try {
			if (tried) {
				const rows = await listSharedNotes(room);
				if (room !== channelId) return;
				const arrived = rows.find(isTried);
				if (arrived) { notes = rows; goOnFrom(arrived); }
			}
			// What was typed belongs to the version it started from, not to one that came in meanwhile.
			const prior = selectedId === 'new' || !selected ? undefined : { ...selected, revision: baselineRevision };
			tried = { id: prior?.id ?? null, title: title.trim(), text, known: new Set(notes.map(({ id }) => id)) };
			const note = prior && !changed ? prior : await saveSharedNote(room, sending, prior);
			if (room !== channelId) return sharedNoteArrived(room, surface, sending);
			written++;
			notes = [note, ...notes.filter((item) => item.id !== note.id)]
				.sort((a, b) => b.updatedAt - a.updatedAt);
			useNote(note);
			keepSharedNoteDraft(room, surface, { selectedId, title, text, savedTitle, savedText, baselineRevision });
			status = $_('shared_notes.saved_everyone');
		} catch (failure) {
			if (room !== channelId) return;
			// The server read it and said no, so there is nothing to look for.
			if (failure instanceof SharedNoteError && failure.status >= 400 && failure.status < 500 && failure.status !== 401) tried = null;
			const elsewhere = failure instanceof SharedNoteError && failure.status === 409;
			if (elsewhere) await load();
			// It is there after all: the list came back with these very words while the answer got lost.
			if (room !== channelId || !changed) return;
			// Without the newer version there is nothing to bring in yet: the line with Retry stays.
			if (!elsewhere) error = sharedNoteErrorText(failure, $_('shared_notes.err_share'));
			status = $_(elsewhere ? 'shared_notes.changed_elsewhere' : 'shared_notes.not_saved');
		} finally { busy = false; }
	}

	async function remove() {
		const room = channelId, note = selected;
		if (!note || !canEdit || busy || !(await confirmAction({ ...splitQuestion($_('shared_notes.confirm_remove')), confirm: $_('ask.remove'), cancel: $_('common.cancel'), danger: true }))) return;
		// Another note or conversation may have been opened while the question was up.
		if (busy || room !== channelId || selected?.id !== note.id) return;
		busy = true;
		try {
			await removeSharedNote(room, selected);
			if (room !== channelId) return;
			written++;
			notes = notes.filter((note) => note.id !== selected?.id);
			selectedId = null;
			status = $_('shared_notes.removed_everyone');
			error = '';
		} catch (failure) {
			if (room === channelId) error = sharedNoteErrorText(failure, $_('shared_notes.err_remove'));
		} finally { busy = false; }
	}

	function remember(channel: string) {
		keepSharedNoteDraft(channel, surface, { selectedId, title, text, savedTitle, savedText, baselineRevision, tried });
	}

	$effect(() => {
		const room = channelId;
		untrack(() => {
			if (previousChannel && previousChannel !== room) remember(previousChannel);
			previousChannel = room;
			notes = [];
			const restored = takeSharedNoteDraft(room, surface);
			selectedId = restored?.selectedId || null;
			title = restored?.title || '';
			text = restored?.text || '';
			savedTitle = restored?.savedTitle || '';
			savedText = restored?.savedText || '';
			baselineRevision = restored?.baselineRevision || 0;
			loading = true;
			error = '';
			tried = restored?.tried ?? null;
			status = restored ? $_('shared_notes.restored') : '';
			privacyMode = 'unknown';
			void load();
		});
	});

	// A chat can be encrypted, so none of this goes to the disk: the browser asks before it is gone.
	onMount(() => askBeforeLeaving(() => changed));
	onMount(() => {
		let socket: ReturnType<typeof getSocket> = null;
		const updated = (event: { channelId?: string }) => { if (event?.channelId === channelId) void load(); };
		const connected = () => { void load(); };
		const attach = (next = getSocket()) => {
			if (socket === next) return;
			socket?.off('conversation-note-updated', updated);
			socket?.off('e2ee-room-updated', updated);
			socket?.off('connect', connected);
			socket = next;
			socket?.on('conversation-note-updated', updated);
			socket?.on('e2ee-room-updated', updated);
			socket?.on('connect', connected);
		};
		attach();
		const onFocus = () => { attach(); void load(); };
		window.addEventListener('focus', onFocus);
		const timer = window.setInterval(() => { attach(); if (!socket?.connected) void load(); }, 15_000);
		return () => {
			if (previousChannel) remember(previousChannel);
			window.clearInterval(timer);
			window.removeEventListener('focus', onFocus);
			socket?.off('conversation-note-updated', updated);
			socket?.off('e2ee-room-updated', updated);
			socket?.off('connect', connected);
			requestSequence++;
		};
	});
</script>

<section class="shared-notes" aria-label={$_('shared_notes.aria_section')}>
	<header class="notes-header">
		<div><h3>{$_('shared_notes.title')}</h3><p>{$_('shared_notes.subtitle')}</p></div>
		<button type="button" class="new-note" onclick={startNew}>{$_('panels.new_note')}</button>
	</header>
	{#if error}<div class="note-error" role="alert">{error} <button type="button" onclick={() => void load()}>{$_('common.retry')}</button></div>{/if}
	{#if status && !error}<p class="note-status" role="status">{status}</p>{/if}
	<div class="notes-body">
		<aside class="notes-list" aria-label={$_('shared_notes.aria_list')}>
			{#if loading}<p class="notes-empty">{$_('shared_notes.opening')}</p>
			{:else if !notes.length}<p class="notes-empty">{$_('shared_notes.empty_list')}</p>
			{/if}
			{#each notes as note (note.id)}
				<button type="button" class="note-row" class:selected={selectedId === note.id} onclick={() => select(note)}>
					<strong>{note.title}</strong>
					<span>{displayAuthor(note)} · {new Date(note.updatedAt).toLocaleDateString()}</span>
					<small>{note.locked ? $_('shared_notes.unavailable') : note.encrypted ? $_('privacy.state.experimental_encryption') : $_('shared_notes.server_readable_note')}</small>
				</button>
			{/each}
		</aside>
		<div class="note-detail">
			{#if selectedId === 'new' || selected}
				{#if selected?.locked}
					<div class="note-empty"><h4>{$_('shared_notes.cannot_open')}</h4><p>{selected.openError}</p></div>
				{:else}
					<div class="detail-top">
						<span class="scope-label">{selectedId === 'new' ? $_('shared_notes.private_draft') : selected?.encrypted ? $_('shared_notes.enc_conv') : $_('shared_notes.readable_shared')}</span>
						{#if remoteChange}<button type="button" disabled={busy} onclick={() => selected && bringIn(selected)}>{$_('shared_notes.load_newer')}</button>{/if}
					</div>
					<input class="note-title" aria-label={$_('shared_notes.title_aria')} placeholder={$_('notebook.note_title')} maxlength="120" bind:value={title} readonly={!canEdit || busy}/>
					<textarea aria-label={$_('shared_notes.text_aria')} placeholder={$_('shared_notes.text_placeholder')} maxlength="20000" bind:value={text} readonly={!canEdit || busy}></textarea>
					<footer>
						<span class="save-state" role="status">{busy ? $_('shared_notes.saving') : changed ? $_('common.unsaved_changes') : selectedId === 'new' ? $_('shared_notes.draft_device') : $_('shared_notes.saved_everyone')}</span>
						{#if canEdit}<button type="button" class="save-note" disabled={busy || !changed || !title.trim()} onclick={save}>{selectedId === 'new' ? $_('shared_notes.share_note') : $_('shared_notes.save_changes')}</button>{/if}
						{#if selected && canEdit}<button type="button" class="remove-note" disabled={busy} onclick={remove}>{$_('shared_notes.remove')}</button>{/if}
					</footer>
				{/if}
			{:else}
				<div class="note-empty"><h4>{$_('shared_notes.keep_title')}</h4><p>{$_('shared_notes.keep_body')}</p></div>
			{/if}
		</div>
	</div>
	<p class="privacy-hint">{privacyMode === 'encrypted' ? $_('shared_notes.privacy_encrypted') : privacyMode === 'pending' ? $_('shared_notes.privacy_pending') : privacyMode === 'unconfirmed' ? $_('shared_notes.privacy_unconfirmed') : privacyMode === 'readable' ? $_('shared_notes.privacy_readable') : $_('shared_notes.privacy_default')}</p>
</section>

<style>
	.shared-notes { height: 100%; min-height: 0; display: flex; flex-direction: column; container-type: inline-size; color: var(--w-text); background: var(--w-bg2); }
	.notes-header { display: flex; justify-content: space-between; gap: 12px; align-items: center; padding: 14px 16px; border-bottom: 1px solid var(--w-line); }
	.notes-header h3 { margin: 0; font-size: 1rem; color: var(--w-text); }
	.notes-header p { margin: 3px 0 0; color: var(--w-mute); font-size: .75rem; line-height: 1.35; }
	button, input, textarea { font: inherit; color: inherit; }
	button { cursor: pointer; border: 1px solid var(--w-line); border-radius: calc(10px * var(--w-rs, 1)); background: var(--w-raise); padding: 7px 10px; }
	button:hover:not(:disabled) { background: var(--w-raise); }
	button:disabled { opacity: .5; cursor: default; }
	button:focus-visible, input:focus-visible, textarea:focus-visible { outline: 2px solid var(--w-accent); outline-offset: 1px; }
	.new-note, .save-note { color: var(--w-text); border-color: var(--w-accent); white-space: nowrap; }
	.notes-body { flex: 1; min-height: 0; display: grid; grid-template-columns: minmax(150px, 36%) minmax(0, 1fr); }
	.notes-list { min-width: 0; overflow-y: auto; border-right: 1px solid var(--w-line); background: var(--w-sink); padding: 8px; }
	.note-row { display: flex; flex-direction: column; align-items: flex-start; text-align: left; gap: 4px; width: 100%; border-color: transparent; background: transparent; margin-bottom: 4px; overflow-wrap: anywhere; }
	.note-row.selected { border-color: var(--w-line); background: var(--w-raise); }
	.note-row strong { color: var(--w-text); font-size: .84rem; }
	.note-row span, .note-row small { color: var(--w-mute); font-size: .7rem; }
	.notes-empty { color: var(--w-mute); font-size: .82rem; line-height: 1.5; padding: 14px 8px; margin: 0; }
	.note-detail { min-width: 0; min-height: 0; display: flex; flex-direction: column; }
	.detail-top { padding: 12px 16px 0; display: flex; gap: 8px; align-items: center; justify-content: space-between; }
	.scope-label { color: var(--w-mute); font-size: .73rem; }
	.note-title { border: 0; border-bottom: 1px solid var(--w-line); background: transparent; padding: 12px 16px; font-size: 1.15rem; font-weight: 650; }
	.note-detail textarea { flex: 1; min-height: 100px; width: 100%; resize: none; border: 0; background: transparent; padding: 14px 16px; line-height: 1.55; }
	.note-detail footer { display: flex; gap: 8px; align-items: center; padding: 10px 16px; border-top: 1px solid var(--w-line); }
	.save-state { color: var(--w-mute); font-size: .73rem; margin-right: auto; }
	.remove-note { color: var(--w-mute); }
	.note-empty { margin: auto; padding: 24px; text-align: center; max-width: 320px; }
	.note-empty h4 { margin: 0 0 7px; color: var(--w-text); }
	.note-empty p { margin: 0; color: var(--w-mute); line-height: 1.5; font-size: .82rem; }
	.note-error, .note-status { margin: 0; padding: 8px 14px; font-size: .78rem; background: var(--w-raise); }
	.note-error { color: var(--w-danger); }
	.note-error button { margin-left: 8px; }
	.privacy-hint { margin: 0; padding: 8px 14px; color: var(--w-mute); border-top: 1px solid var(--w-line); font-size: .69rem; line-height: 1.4; }
	@container (max-width: 520px) {
		.notes-body { grid-template-columns: minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); }
		.notes-list { display: flex; gap: 6px; overflow-x: auto; overflow-y: hidden; max-height: 100px; border-right: 0; border-bottom: 1px solid var(--w-line); }
		.note-row { flex: 0 0 145px; }
		.notes-empty { flex: 1; }
	}
</style>
