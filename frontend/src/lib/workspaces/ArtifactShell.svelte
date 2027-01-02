<!--
	The frame around an open document, spreadsheet or deck (design contract §7.23, §8.8).

	Row A of the stage masthead is the editor header (OfficeEditorHeader, registered with
	setStageHeader): crumb back to the library, PREVIEW, the title, the locality truth and the save
	state, then Share… and ⋯. There are no extra bands: everything the old button wall held lives
	in ⋯ (Export, private copy, links, drafts, discussion, undo), errors show as one notice above the
	content and passing confirmations as toasts. Comments on shared files are a 320px aside.
-->
<script lang="ts">
	import ArtifactHandoff from './ArtifactHandoff.svelte';
	import OfficeEditorHeader, { type OfficeHeaderModes } from './OfficeEditorHeader.svelte';
	import { onDestroy, type Snippet } from 'svelte';
	import { get } from 'svelte/store';
	import { serverMembers, currentUser } from '$lib/presenceIdentity';
	import { channels } from '$lib/channelStore';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { canFriendUser } from '$lib/friendshipRelation';
	import { workspaceLink, openWorkspace, WorkspaceError, type Role, type Review } from './bridge';
	import { Said, serverWords, Told } from './serverWords';
	import { ArtifactSession, atLimit, download, editText, makePrivateCopy, type PrivateDraft } from './session';
	import { describeAnchor, linkAnchor, type Described } from './anchors';
	import { askCounts, bytes, DOCUMENT_TEXT, SUGGESTED_WORDINGS, tooMany } from './textLimits';
	import { setWorkspaceAddonEnabled } from './addonState';
	import { together } from './wordings';
	import { answersTo, fullOf, stillOpen } from './comments';
	import { compactStatus } from './officeStatus';
	import { officeKeyAction, keyTarget } from './officeKeys';
	import { shortcutsFor } from './officeShortcuts';
	import { requestPersistence } from './persistentStorage';
	import { clearStageHeader, setStageHeader, type StageHeaderAction } from '$lib/stageHeader';
	import { confirmAction } from '$lib/confirm';
	import { isMobile } from '$lib/layoutStoreStates';
	import { toast } from '$lib/toast';
	import { _, dateLocale } from '$lib/i18n';
	import BaseModal from '$lib/components/BaseModal.svelte';
	import Menu from '$lib/components/ui/Menu.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import './workspace.css';

	let {
		session,
		onlibrary,
		initialShare,
		children,
		selectionAnchor = null,
		onanchor,
		oncopy,
		beforeshare,
		cause = null,
		modes = null,
		exports = [],
		actions = [],
		tools = []
	}: {
		session: ArtifactSession;
		onlibrary: () => void | Promise<void>;
		initialShare?: 'snapshot' | 'live';
		children: Snippet;
		selectionAnchor?: string | null;
		onanchor?: (anchor: string) => void;
		oncopy?: (copy: ArtifactSession) => void | Promise<void>;
		/** Why this file can't be shared yet, in one sentence; null when nothing stands in the way. */
		beforeshare?: () => Promise<string | null>;
		/** What in this file its server refuses, when the tool knows it: one sentence that names the place. */
		cause?: string | null;
		/** The tool's mode segment for row A (Documents: Write | Read). */
		modes?: OfficeHeaderModes | null;
		/** Tool exports for the ⋯ Export group, each with its format truth as the hint. */
		exports?: MenuEntry[];
		/** The tool's own row A actions, before Share… (Present: the "Present ▾" split primary). */
		actions?: StageHeaderAction[];
		/** The tool's own ⋯ entries, first in the menu (Present on a phone: the ways to present). */
		tools?: MenuEntry[];
	} = $props();

	const sessionState = session.state;
	const HEADER_OWNER = 'office-editor';
	const KNOWN = new Set(['comment', 'suggestion', 'open', 'resolved', 'accepted', 'rejected']);
	const tool = $derived(session.record.kind === 'document' ? 'documents' : session.record.kind);
	const toolName = $derived($_(`places.${tool}`));
	/** "this spreadsheet", for the sentences about syncing. */
	const file = $derived($_(`office.trouble.${session.record.kind}`));
	const trouble = $derived($sessionState.trouble);
	const troubleTitle = $derived(trouble ? $_(`office.trouble.${trouble}.title`, { values: { file } }) : '');

	let shareOpen = $state(false), error = $state(''), unexplained = $state(false), busy = $state(false), reviewOpen = $state(false), recoveryOpen = $state(false);
	let moreAnchor = $state<HTMLElement | null>(null), moreOpen = $state(false);
	let handoff = $state<ArtifactHandoff>();
	let mode = $state<'snapshot' | 'live'>(initialShare || 'live'), recipient = $state(''), recipientRole = $state<Role>('editor');
	let grants = $state<Record<string, Role>>({}), channelId = $state(''), channelRole = $state<Role>('viewer'), accessRevision = $state(0);
	let openedInitial = false, alive = true;
	let comment = $state(''), proposal = $state(''), suggestion = $state(false), wordingStart = $state<string | null>(null), wordingClash = $state<false | 'place' | 'unknown'>(false), reviewAnchor = $state<string | null>(null), replyTo = $state<string | null>(null);
	let reviewId: string = crypto.randomUUID();
	let draftId = $state('review:' + crypto.randomUUID());

	const editable = $derived.by(() => { $sessionState.meta; return session.editable; });
	/** An editor whose owner froze the file reads along until it is opened again. */
	const frozen = $derived($sessionState.meta?.mode === 'snapshot' && $sessionState.meta.role === 'editor');
	const title = $derived.by(() => { $sessionState.tick; return session.title; });
	const references = $derived.by(() => { $sessionState.tick; return Object.fromEntries($sessionState.reviews.map((item) => [item.id, describeAnchor(session.doc, item.anchor)])); });
	const stagedReviews = $derived(Object.entries($sessionState.drafts).filter(([, draft]) => draft.kind === 'review'));
	const draftCount = $derived(Object.keys($sessionState.drafts).length);
	/** Also an answer under a resolved one: somebody isn't done with it. */
	const openReviews = $derived($sessionState.reviews.filter((item) => item.state === 'open').length);
	/** An older server can't delete comments and refuses to be asked. */
	const canDelete = $derived($sessionState.meta?.reviewDelete === true);
	/** The server takes no more comments for this file, and why. */
	const full = $derived(fullOf($sessionState.reviews, canDelete ? 'open' : 'all'));
	const fullWords = $derived(full === 'open' ? $_('office.comments.full_open', { values: { max: stillOpen($sessionState.reviews) } }) : $_('office.comments.full', { values: { max: $sessionState.reviews.length } }) + (canDelete ? ` ${$_('office.comments.full_delete')}` : ''));
	const comments = $derived(new Map($sessionState.reviews.map((item) => [item.id, item])));
	/** What is written here answers a comment that somebody deleted since. */
	const parentGone = $derived(!!replyTo && !comments.has(replyTo));
	const selectedReference = $derived.by(() => { $sessionState.tick; return describeAnchor(session.doc, selectionAnchor); });
	const isOwner = $derived(!$sessionState.meta || $sessionState.meta.role === 'owner');
	const isAdmin = $derived(['owner', 'admin'].includes($currentUser?.highestRole ?? ''));
	/** The server opens files only for people with an account: no guests, no AIs. */
	const people = $derived(listedMembers($serverMembers).filter((user) => canFriendUser(user) && !(String(user.dbUserId) in grants)));
	const serverHost = $derived.by(() => { try { return new URL(session.scope.server).host; } catch { return session.scope.server; } });

	async function run(fn: () => Promise<unknown>) {
		if (busy) return;
		busy = true;
		error = '';
		try { await fn(); } catch (e) { if (alive) stop(e); }
		finally { if (alive) busy = false; }
	}
	/** A sentence of our own says what to do next. After anything else it helps to hear that nothing is lost. */
	function stop(e: unknown) { unexplained = !(e instanceof Said); error = say(e); }
	function say(e: unknown): string {
		// What the session itself ran into has its own words in the notice.
		if (e === $sessionState.error) return '';
		// What the browser throws when no answer comes.
		if (e instanceof TypeError || e instanceof DOMException) { console.error('[office]', e); return $_('office.trouble.later.title'); }
		if (e instanceof WorkspaceError) return $_(serverWords(e), { values: { file } });
		if (e instanceof Told) return $_(e.key, { values: e.values });
		if (e instanceof Said) return e.message;
		console.error('[office]', e);
		return $_('office.trouble.failed');
	}
	/** What a comment or a link is about. The name somebody's selection had, or a word for its kind. */
	const placeName = (place?: Described) => place?.label || $_(`office.reference.${place?.kind ?? 'old'}`);
	const roleWord = (role: Role) => $_(role === 'owner' ? 'server_policy.role_owner' : `office.share.${role}`);
	/** The server's word for what a comment is and how it stands; one this page doesn't know stays as it is. */
	const word = (value: string, of: 'kind' | 'state') => (KNOWN.has(value) ? $_(`office.comments.${of}_${value}`) : value);
	/** A passing confirmation: a toast, never a band that moves the editor. */
	function note(message: string) {
		toast(message, { tone: 'info', timeout: 7000 });
	}

	/**
	 * Ctrl/Cmd+S, Z and Y while focus is inside this editor (rules in officeKeys.ts). Save writes the
	 * file where it lives and says where that is, so the key never opens the browser's own Save dialog.
	 */
	let root = $state<HTMLElement | null>(null);
	let helpOpen = $state(false);
	const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
	const shortcutGroups = $derived(shortcutsFor(tool, isMac, (key) => $_(key)));
	async function saveNow() {
		await run(async () => {
			await session.flush();
			if (!alive) return;
			if (session.record.meta) {
				await session.sync();
				if (alive) note($_(`office.saved.${$sessionState.waiting ?? 'synced'}`, { values: { button: $_('office.saved.publish') } }));
			} else {
				// Saving is a deliberate action, so it is the moment to ask the browser to keep the file, and to say how that went.
				const persistence = await requestPersistence();
				if (alive) note($_(`office.state.${persistence}`));
			}
		});
	}
	/** The full, searchable list of every shortcut lives on Settings > Keyboard. */
	function openKeyboardSettings() {
		helpOpen = false;
		window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'keyboard' } }));
	}
	function onOfficeKey(event: KeyboardEvent) {
		if (!root || !(event.target instanceof Node) || !root.contains(event.target)) return;
		const action = officeKeyAction(event, keyTarget(event.target));
		if (!action) return;
		event.preventDefault();
		if (action === 'help') { helpOpen = !helpOpen; return; }
		if (action === 'save') { void saveNow(); return; }
		if (!editable || busy) return;
		if (action === 'undo') session.undo.undo();
		else session.undo.redo();
	}

	function showSharing() {
		const meta = session.record.meta;
		mode = initialShare || meta?.mode || 'live';
		grants = { ...(meta?.grants || {}) };
		channelId = meta?.channelId || '';
		channelRole = meta?.channelRole || 'viewer';
		accessRevision = meta?.accessRevision || 0;
		error = '';
		shareOpen = true;
	}
	$effect(() => { if (initialShare && !openedInitial) { openedInitial = true; showSharing(); } });
	async function share() {
		if (!session.record.meta) {
			const obstacle = await beforeshare?.();
			if (obstacle) throw new Said(obstacle);
		}
		try { await session.publish(mode); }
		catch (e) {
			// My newest changes wait for room. Who may open the file is decided now all the same.
			if (atLimit(e) && mode === 'live' && session.record.meta?.mode === 'live') return access();
			if (session.record.meta || !(e instanceof WorkspaceError) || ![400, 413, 422].includes(e.status)) throw e;
			console.error('[office] sharing refused', e);
			throw new Said($_('office.trouble.refused.title', { values: { file } }));
		}
		await access();
	}
	async function access() {
		await session.access(grants, channelId || null, channelRole, mode, accessRevision || session.record.meta!.accessRevision);
		if (alive) shareOpen = false;
	}
	async function freezeLiveEditing() {
		if (session.record.meta?.role !== 'owner' || session.record.meta.mode !== 'live') throw new Said($_('office.freeze.only_owner'));
		const freeze = await confirmAction({
			title: $_('office.freeze.title'),
			body: $_('office.freeze.body'),
			confirm: $_('office.menu.freeze'),
			cancel: $_('common.cancel')
		});
		if (!freeze) return;
		await session.sync();
		if (!alive || !session.scope.isCurrent()) return;
		const meta = session.record.meta;
		if (!meta || meta.role !== 'owner' || meta.mode !== 'live') throw new Said($_('office.freeze.changed'));
		// Preserve the current grants and compare the ACL revision. The server increments the
		// mode generation, rejecting late old-generation writes.
		await session.access(meta.grants || {}, meta.channelId || null, meta.channelRole, 'snapshot', meta.accessRevision);
		if (alive) note($_('office.freeze.done'));
	}
	function addRecipient() {
		if (!/^[1-9]\d*$/.test(recipient)) return;
		grants = { ...grants, [recipient]: recipientRole };
		recipient = '';
	}
	function recipientName(id: string) {
		return $serverMembers.find((user) => String(user.dbUserId) === id)?.username || $_('office.frame.no_longer_here');
	}
	function stageReview() {
		try {
			session.stageDraft(draftId, { kind: 'review', text: comment, context: { proposal, suggestion, ...(suggestion && wordingStart !== null ? { wordingStart, wordingClash } : {}), reviewId, anchor: reviewAnchor, parentId: replyTo }, updatedAt: Date.now() });
		} catch (e) { stop(e); }
	}
	function changeComment(value: string) {
		if (!comment && !proposal && !replyTo) reviewAnchor = selectionAnchor;
		comment = value;
		stageReview();
	}
	function prepareSuggestion() {
		suggestion = !suggestion;
		replyTo = null;
		if (suggestion) { proposal = wordingStart = session.body.toString(); reviewAnchor = selectionAnchor; }
		else { proposal = ''; wordingStart = null; }
		wordingClash = false;
		stageReview();
	}
	function resetComposer() {
		reviewId = crypto.randomUUID();
		draftId = 'review:' + crypto.randomUUID();
		comment = ''; proposal = ''; suggestion = false; wordingStart = null; wordingClash = false; reviewAnchor = null; replyTo = null;
	}
	/**
	 * Somebody wrote in the file since this wording was begun: their changes belong in it. Gives back which state of
	 * the file it goes with, or null when both changed the same place and the person has to look first.
	 */
	function catchUp(): number | null {
		// Both in one step: the wording and its number belong to the same text.
		const now = session.body.toString(), sequence = session.record.meta?.sequence ?? 0;
		if (now === wordingStart) return sequence;
		const both = wordingStart === null ? { text: proposal, clash: 'unknown' as const } : together(wordingStart, proposal, now);
		if (!both.clash && both.text !== proposal) note($_('office.comments.caught_up'));
		proposal = both.text;
		wordingStart = now;
		wordingClash = both.clash;
		stageReview();
		return both.clash ? null : sequence;
	}
	/** What is on its way must not change under it. Everything else that runs leaves the box alone. */
	let sending = $state(false);
	async function sendIt() {
		sending = true;
		try { await addReview(); } finally { sending = false; }
	}
	async function addReview() {
		// They have seen what stands there now, and press again.
		wordingClash = false;
		for (let left = 3; ; left--) {
			let sequence: number | null = null;
			if (suggestion) {
				await sizeOfWording();
				await session.sync();
				if (!alive || (sequence = catchUp()) === null) return;
			}
			try { return await sendReview(sequence); }
			// Somebody wrote again in the moment between.
			catch (e) { if (!suggestion || !left || !alive || !(e instanceof WorkspaceError) || e.status !== 409) throw e; }
		}
	}
	async function sizeOfWording() {
		if (bytes(proposal) > DOCUMENT_TEXT) {
			const over = tooMany(proposal, DOCUMENT_TEXT, await askCounts(session.scope));
			if (over) throw new Said($_('office.limits.wording', { values: { over } }));
		}
		if ($sessionState.reviews.reduce((sum, item) => sum + bytes(item.proposal ?? ''), bytes(proposal)) > SUGGESTED_WORDINGS) throw new Said($_('office.limits.wordings') + (canDelete ? ` ${$_('office.limits.wordings_delete')}` : ''));
	}
	async function sendReview(sequence: number | null) {
		const sent = { id: reviewId, body: comment, proposal: suggestion ? proposal : null };
		await session.flush();
		const arrived = session.review({ action: 'add', id: sent.id, kind: suggestion ? 'suggestion' : 'comment', body: comment, anchor: reviewAnchor, ...(replyTo ? { parentId: replyTo } : {}), ...(suggestion ? { proposal, baseSequence: sequence } : {}) });
		try { await (replyTo ? arrived.catch((e) => unlessGone(e, 'parent_gone')) : arrived); }
		catch (e) {
			if (e instanceof WorkspaceError && e.status === 400) {
				await session.look().catch(() => {});
				// Somebody else's took the last place a moment ago. The line above the button says so, unless they closed it meanwhile.
				if (full && reviewOpen) return;
				if (full) throw new Said(fullWords);
			}
			throw e;
		}
		const there = session.record.reviews.find((item) => item.id === sent.id);
		if (there && (there.body !== sent.body || there.proposal !== sent.proposal)) {
			// It had arrived before, only the answer got lost, and what was corrected since isn't in it.
			// Whoever has left by now finds it in the private drafts.
			if (!alive) return;
			reviewId = crypto.randomUUID();
			stageReview();
			await session.flush();
			throw new Said($_('office.comments.earlier_arrived'));
		}
		session.stageDraft(draftId, null);
		await session.flush();
		if (alive) resetComposer();
	}
	/** Somebody deleted the comment this was about. Everything else is for others to say. */
	async function unlessGone(e: unknown, gone = 'gone'): Promise<never> {
		if (!(e instanceof WorkspaceError) || e.status !== 410) throw e;
		await session.look().catch(() => {});
		throw new Said($_(`office.comments.${gone}`));
	}
	const onComment = (id: string, action: string) => session.review({ action, id }).catch((e) => unlessGone(e));
	const mine = (item: Review) => item.authorUserId === Number($currentUser?.dbUserId);
	/** With the answers under it. What others wrote there goes only after a question that names them, and only what stood there when it was asked. So does an answer of their own that came from another device meanwhile. */
	async function deleteComment(id: string) {
		const own = new Set(answersTo(session.record.reviews, id).filter(mine).map((item) => item.id)), agreed = new Set<string>();
		for (let left = 3; ; left--) {
			const answers = answersTo(session.record.reviews, id), others = answers.filter((item) => !own.has(item.id));
			if (others.some((item) => !agreed.has(item.id))) {
				const names = new Intl.ListFormat($dateLocale, { type: 'conjunction' }).format(new Set(others.map((item) => item.authorName)));
				if (!(await confirmAction({
					title: $_('office.comments.delete_title'),
					body: $_('office.comments.delete_answers', { values: { count: others.length, names } }),
					confirm: $_('office.comments.delete_yes'),
					cancel: $_('common.cancel'),
					danger: true
				}))) return;
				for (const item of others) agreed.add(item.id);
			}
			if (!alive) return;
			try { await session.review({ action: 'delete', id, answers: answers.map((item) => item.id) }); break; }
			catch (e) {
				// An answer came since.
				if (!left || !alive || !(e instanceof WorkspaceError) || e.status !== 409) throw e;
				try { await session.look(); } catch { throw e; }
			}
		}
		if (alive && parentGone && !comment && !proposal) await clearComposer();
	}
	/** A wording is for one text. Once that changed, applying it would take away what was written since. */
	async function applyWording(id: string) {
		try { await onComment(id, 'accept'); }
		catch (e) { throw e instanceof WorkspaceError && e.status === 409 ? new Said($_('office.comments.outdated')) : e; }
	}
	function restoreReview(id: string, draft: PrivateDraft) {
		if (sending || comment || proposal) { stop(new Said($_('office.drafts.one_at_a_time'))); return; }
		draftId = id;
		comment = draft.text;
		proposal = typeof draft.context.proposal === 'string' ? draft.context.proposal : '';
		suggestion = draft.context.suggestion === true;
		wordingStart = typeof draft.context.wordingStart === 'string' ? draft.context.wordingStart : null;
		wordingClash = draft.context.wordingClash === 'unknown' ? 'unknown' : draft.context.wordingClash ? 'place' : false;
		reviewId = typeof draft.context.reviewId === 'string' ? draft.context.reviewId : crypto.randomUUID();
		reviewAnchor = typeof draft.context.anchor === 'string' ? draft.context.anchor : null;
		replyTo = typeof draft.context.parentId === 'string' ? draft.context.parentId : null;
		reviewOpen = true;
		recoveryOpen = false;
	}
	function reply(item: Review) {
		if (sending || comment || proposal) { stop(new Said($_('office.drafts.before_reply'))); return; }
		replyTo = item.id;
		reviewAnchor = item.anchor;
		reviewOpen = true;
		stageReview();
	}
	async function clearComposer() {
		sending = true;
		try { session.stageDraft(draftId, null); await session.flush(); resetComposer(); }
		finally { sending = false; }
	}
	function backup() {
		const value = JSON.parse(session.recovery());
		if (comment || proposal) value.visibleReviewRecovery = { comment, proposal, suggestion, wordingStart, reviewId, anchor: reviewAnchor, parentId: replyTo };
		download(`${session.title}.wabi.json`, JSON.stringify(value, null, 2));
	}
	async function privateCopy() {
		const copy = await makePrivateCopy(session);
		if (!alive || !session.scope.isCurrent()) { await copy.close(); return; }
		if (oncopy) await oncopy(copy);
		else { const id = copy.id, kind = copy.record.kind; await copy.close(); openWorkspace(kind === 'document' ? 'documents' : kind, { id }); }
	}
	async function copyLink() {
		await navigator.clipboard.writeText(workspaceLink(session.scope.server, session.id, session.record.kind));
		if (alive) note($_('office.menu.link_copied'));
	}
	async function copyReference() {
		if (!session.record.meta) throw new Said($_('office.share.before_link'));
		await navigator.clipboard.writeText(workspaceLink(session.scope.server, session.id, session.record.kind, linkAnchor(selectionAnchor)));
		if (alive) note($_('office.menu.selection_copied'));
	}
	function exportOriginal() {
		const original = session.record.original;
		if (original) download(original.name, original.blob);
	}
	async function turnOffTool() {
		if (tool !== 'sheets' && tool !== 'present') return;
		const off = await confirmAction({
			title: $_('office.off.title', { values: { tool: toolName } }),
			body: $_('office.off.body', { values: { tool: toolName } }),
			confirm: $_('office.off.confirm', { values: { tool: toolName } }),
			cancel: $_('common.cancel')
		});
		if (!off) return;
		await session.flush();
		await setWorkspaceAddonEnabled(tool, false);
	}
	/** Open Comments on the current selection (the writing page's bubble on a shared document). */
	export function commentOnSelection() {
		if (!sending) reviewAnchor = selectionAnchor;
		reviewOpen = true;
	}
	function openServerSettings() {
		window.dispatchEvent(new CustomEvent('wabi:open-settings', { detail: { tab: 'admin' } }));
	}

	const menuItems = $derived.by((): MenuEntry[] => {
		const meta = $sessionState.meta;
		const items: MenuEntry[] = [
			// On a phone Share… steps out of row A too (the title keeps its room): it is the first row here.
			...($isMobile && isOwner ? [{ id: 'share', label: $_('office.editor.share'), icon: 'share', disabled: busy, onSelect: showSharing } satisfies MenuEntry] : []),
			// On a phone the crumb steps out of row A for the title; the library is reachable here.
			...($isMobile ? [{ id: 'library', label: $_('office.frame.tool_library', { values: { tool: toolName } }), icon: 'arrowLeft', onSelect: () => void run(async () => { await session.flush(); if (alive) await onlibrary(); }) } satisfies MenuEntry] : []),
			// …and so do the tool's modes (Write | Read), as radio rows.
			...($isMobile && modes
				? [
						{ id: 'k-mode', type: 'kicker', label: modes.label } satisfies MenuEntry,
						...modes.options.map((option) => ({ id: `mode-${option.value}`, label: option.label, role: 'menuitemradio', checked: modes!.value === option.value, onSelect: () => modes!.onchange(option.value) }) satisfies MenuEntry)
					]
				: []),
			...tools,
			{ id: 'k-export', type: 'kicker', label: $_('office.editor.export') },
			...exports,
			{ id: 'backup', label: $_('office.menu.backup'), icon: 'download', hint: $_('office.menu.backup_hint'), onSelect: backup },
			...(session.record.original ? [{ id: 'original', label: $_('office.editor.original_file'), icon: 'file', hint: session.record.original.name, keepCase: true, onSelect: exportOriginal } satisfies MenuEntry] : []),
			{ id: 'sep-1', type: 'separator', label: '' },
			{ id: 'copy', label: $_('office.editor.make_private_copy'), icon: 'copy', disabled: busy, onSelect: () => void run(privateCopy) }
		];
		if (meta) {
			items.push({ id: 'link', label: $_('office.menu.copy_link'), icon: 'link', hint: $_('office.menu.copy_link_hint'), onSelect: () => void run(copyLink) });
			if (selectionAnchor) {
				items.push(
					{ id: 'comment-sel', label: $_('office.menu.comment_selection'), icon: 'chat', hint: placeName(selectedReference), onSelect: commentOnSelection },
					{ id: 'link-sel', label: $_('office.menu.copy_selection_link'), icon: 'link', onSelect: () => void run(copyReference) }
				);
			}
			if (meta.role === 'owner') {
				if (meta.mode === 'live') items.push({ id: 'freeze', label: $_('office.menu.freeze'), icon: 'lock', disabled: busy, onSelect: () => void run(freezeLiveEditing) });
				else items.push({ id: 'resume', label: $_('office.menu.resume'), icon: 'users', disabled: busy, onSelect: () => { showSharing(); mode = 'live'; } });
			}
		}
		if (draftCount) items.push({ id: 'drafts', label: $_('office.editor.private_drafts', { values: { count: draftCount } }), icon: 'history', onSelect: () => { recoveryOpen = !recoveryOpen; } });
		items.push(
			{ id: 'discuss', label: $_('office.editor.discuss_in_chat'), icon: 'chat', disabled: busy || !meta, hint: meta ? undefined : $_('office.menu.share_first'), onSelect: () => handoff?.showDiscussion() },
			{ id: 'task', label: $_('office.editor.create_private_task'), icon: 'calendarCheck', disabled: busy || !meta, hint: meta ? undefined : $_('office.menu.share_first'), onSelect: () => void handoff?.createTask() },
			{ id: 'sep-2', type: 'separator', label: '' },
			{ id: 'undo', label: $_('office.menu.undo'), icon: 'undo', shortcut: 'Ctrl Z', disabled: !editable || busy, onSelect: () => { session.undo.undo(); } },
			{ id: 'redo', label: $_('office.menu.redo'), icon: 'redo', shortcut: 'Ctrl Shift Z', disabled: !editable || busy, onSelect: () => { session.undo.redo(); } },
			{ id: 'shortcuts', label: $_('office.menu.shortcuts'), icon: 'info', shortcut: 'Ctrl /', onSelect: () => { helpOpen = true; } }
		);
		if (tool === 'sheets' || tool === 'present' || isAdmin) items.push({ id: 'sep-3', type: 'separator', label: '' });
		if (tool === 'sheets' || tool === 'present') items.push({ id: 'off', label: $_('office.editor.turn_off', { values: { tool: toolName } }), icon: 'eyeOff', onSelect: () => void run(turnOffTool) });
		if (isAdmin) items.push({ id: 'server', label: $_('office.editor.server_sharing_settings'), icon: 'gear', hint: $_('office.menu.admins'), onSelect: openServerSettings });
		return items;
	});

	const headerActions = $derived.by((): StageHeaderAction[] => {
		const meta = $sessionState.meta;
		const list: StageHeaderAction[] = [];
		if (meta) list.push({ id: 'review', label: openReviews ? $_('office.menu.review_open', { values: { count: openReviews } }) : $_('office.menu.review'), icon: 'chat', iconOnly: true, pressed: reviewOpen, onSelect: () => { reviewOpen = !reviewOpen; } });
		if (meta?.mode === 'snapshot' && meta.role === 'owner') list.push({ id: 'publish', label: $_('office.saved.publish'), icon: 'upload', variant: 'default', disabled: busy, onSelect: () => void run(() => session.sync(true)) });
		list.push(...actions);
		// Taking a copy away is one click, not a trip into ⋯: the tool's first export is its headline format
		// (XLSX, Markdown, PPTX). On a phone it stays in ⋯ > Export, so the title keeps its room.
		const headline = exports.find((entry) => !entry.disabled && typeof entry.onSelect === 'function' && entry.type !== 'separator' && entry.type !== 'kicker');
		if (headline && !$isMobile) list.push({ id: 'download', label: $_('office.menu.download_copy', { values: { kind: headline.label } }), icon: 'download', iconOnly: true, disabled: busy, onSelect: () => { headline.onSelect?.(); } });
		// On a phone Share… is the first row of ⋯ instead, so the title keeps its room.
		if (isOwner && !$isMobile) list.push({ id: 'share', label: $_('office.editor.share'), icon: 'share', variant: 'default', folds: true, disabled: busy, onSelect: showSharing });
		list.push({ id: 'more', label: $_('office.frame.tool_options', { values: { tool: toolName } }), icon: 'more', iconOnly: true, onSelect: (anchor) => { moreAnchor = anchor; moreOpen = !moreOpen; } });
		return list;
	});

	// When the session's words last changed: "Saved 09:41" names the save, not the render.
	let statusAt = $state(new Date());
	let lastStatus = '';
	const status = (where?: 'device' | 'server') => { const { key, time } = compactStatus($sessionState.status, statusAt, where, $dateLocale); return key ? $_(key, { values: { time } }) : $sessionState.status; };
	$effect(() => {
		const status = $sessionState.status;
		if (status !== lastStatus) { lastStatus = status; statusAt = new Date(); }
	});

	$effect(() => {
		const meta = $sessionState.meta;
		setStageHeader(HEADER_OWNER, {
			view: tool,
			title,
			component: OfficeEditorHeader,
			props: {
				tool,
				title,
				editable,
				ontitle: (value: string) => editText(session.doc.getText('title'), value, session.origin),
				onlibrary: () => void run(async () => { await session.flush(); if (alive) await onlibrary(); }),
				shared: meta ? { role: meta.role, mode: meta.mode } : null,
				status: status(meta ? 'server' : 'device'),
				selection: selectionAnchor ? placeName(selectedReference) : null,
				modes
			},
			actions: headerActions
		});
	});

	onDestroy(() => {
		alive = false;
		clearStageHeader(HEADER_OWNER);
	});
</script>

<svelte:window onkeydown={onOfficeKey} />
<section class="wabi-workspace" aria-label={$_('office.frame.tool_editor', { values: { tool: toolName } })} bind:this={root}>
	{#if error || trouble}
		<Notice class="workspace-notice" tone={!error && trouble === 'later' ? 'warn' : 'danger'} title={error || troubleTitle} error={error ? undefined : $sessionState.error}
			ondismiss={error ? () => (error = '') : undefined} dismissLabel={$_('common.dismiss')}
			text={error ? (unexplained || trouble ? $_('office.trouble.kept') : undefined) : trouble === 'refused' && cause ? cause : $_(`office.trouble.${trouble}.text`, { values: { file } })}>
			{#snippet actions()}
				{#if trouble || unexplained}
					<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => run(async () => { await session.flush(); await session.sync(); session.startPolling(); })}>{$_('common.retry')}</button>
					<button type="button" class="w-btn w-btn--sm w-btn--quiet" onclick={backup}>{$_('office.trouble.export')}</button>
				{/if}
			{/snippet}
		</Notice>
	{:else if frozen}
		<Notice class="workspace-notice" tone="info" icon="lock" title={$_('office.frozen.title', { values: { file } })} text={$_(`office.frozen.${$sessionState.waiting ? 'waiting' : 'text'}`)}>
			{#snippet actions()}
				<button type="button" class="w-btn w-btn--sm" disabled={busy} onclick={() => run(privateCopy)}>{$_('office.editor.make_private_copy')}</button>
			{/snippet}
		</Notice>
	{/if}
	{#if recoveryOpen}
		<section class="workspace-recovery" aria-label={$_('office.drafts.region')}>
			<div class="workspace-recovery__head">
				<h2 class="workspace-recovery__title">{$_('office.drafts.title')}</h2>
				<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.drafts.close')} onclick={() => (recoveryOpen = false)}><Icon name="x" /></button>
			</div>
			<p class="workspace-recovery__text">{$_('office.drafts.text')}</p>
			{#each stagedReviews as [id, draft] (id)}
				<div class="workspace-recovery__row">
					<span class="workspace-recovery__draft">{draft.text.slice(0, 140) || $_('office.drafts.wording')}</span>
					<button type="button" class="w-btn w-btn--sm" onclick={() => restoreReview(id, draft)}>{$_('office.drafts.restore')}</button>
				</div>
			{/each}
			{#if Object.values($sessionState.drafts).some((draft) => draft.kind === 'cell')}
				<p class="workspace-recovery__text">{$_('office.drafts.cells')}</p>
			{/if}
			<div class="workspace-recovery__foot"><button type="button" class="w-btn w-btn--sm" onclick={backup}>{$_('office.drafts.export')}</button></div>
		</section>
	{/if}
	<div class="workspace-body">
		<main class="workspace-content">{@render children()}</main>
		{#if reviewOpen}
			<aside class="workspace-reviews" aria-label={$_('office.comments.title')}>
				<div class="workspace-reviews__head">
					<h2 class="workspace-reviews__title">{$_('office.comments.title')}</h2>
					<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.comments.close')} onclick={() => (reviewOpen = false)}><Icon name="x" /></button>
				</div>
				{#if $sessionState.meta?.role !== 'viewer'}
					<div class="workspace-reviews__composer">
						{#if replyTo}
							<p class="workspace-reviews__context">{parentGone ? $_('office.comments.parent_gone') : $_('office.comments.reply_to', { values: { name: recipientName(String($sessionState.reviews.find((item) => item.id === replyTo)?.authorUserId || '')) } })}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={sending} onclick={() => { replyTo = null; stageReview(); }}>{$_('office.comments.new_thread')}</button></p>
						{/if}
						{#if reviewAnchor}
							<p class="workspace-reviews__context">{$_('office.comments.on', { values: { place: placeName(describeAnchor(session.doc, reviewAnchor)) } })}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={!!replyTo || sending} onclick={() => { reviewAnchor = null; stageReview(); }}>{$_('office.comments.whole')}</button></p>
						{/if}
						<textarea class="w-field workspace-reviews__field" aria-label={$_('office.comments.field')} value={comment} readonly={sending} oninput={(event) => changeComment(event.currentTarget.value)} maxlength="8192" placeholder={$_('office.comments.placeholder')}></textarea>
						{#if session.record.kind === 'document'}
							<button type="button" class="w-btn w-btn--quiet w-btn--sm" aria-pressed={suggestion} disabled={sending} onclick={prepareSuggestion}>{suggestion ? $_('office.comments.no_suggestion') : $_('office.comments.suggest')}</button>
						{/if}
						{#if suggestion}
							<p class="workspace-reviews__hint">{$_('office.comments.suggest_hint')}</p>
							<textarea class="w-field workspace-reviews__field workspace-reviews__field--tall" aria-label={$_('office.comments.proposed_field')} value={proposal} readonly={sending} oninput={(event) => { proposal = event.currentTarget.value; stageReview(); }} maxlength="1048576"></textarea>
						{/if}
						{#if wordingClash}<p class="workspace-reviews__hint workspace-reviews__hint--stop" role="alert">{$_(wordingClash === 'unknown' ? 'office.comments.clash_unknown' : 'office.comments.clash')}</p>{/if}
						{#if full}<p class="workspace-reviews__hint workspace-reviews__hint--stop" role="status">{fullWords}</p>{/if}
						<div class="workspace-reviews__actions">
							{#if comment || proposal}
								<span class="workspace-reviews__hint">{$_('office.comments.not_sent')}</span>
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={() => run(clearComposer)}>{$_('office.comments.discard')}</button>
							{/if}
							<button type="button" class="w-btn w-btn--primary w-btn--sm" disabled={busy || !!full || parentGone || (!comment.trim() && !suggestion)} onclick={() => run(sendIt)}>{wordingClash ? $_('office.comments.send_anyway') : $_('office.comments.send')}</button>
						</div>
					</div>
				{/if}
				{#each $sessionState.reviews as item (item.id)}
					<article class="workspace-review">
						<p class="workspace-review__by"><strong>{item.authorName}</strong><span class="workspace-review__meta">{#if !item.parentId}{' · '}{word(item.kind, 'kind')}{/if}{#if !item.parentId || item.state !== 'open'}{' · '}{word(item.state, 'state')}{/if}</span></p>
						{#if item.parentId && comments.has(item.parentId)}{@const to = comments.get(item.parentId)!}<p class="workspace-review__to">{$_('office.comments.reply_to', { values: { name: to.authorName } })}{#if to.body}: {[...to.body.slice(0, 300)].slice(0, 140).join('')}{/if}</p>{/if}
						{#if item.anchor}
							<button type="button" class="workspace-review__anchor" disabled={!onanchor || references[item.id]?.missing} onclick={() => onanchor?.(item.anchor!)}>{references[item.id]?.missing ? $_('office.comments.removed', { values: { place: placeName(references[item.id]) } }) : placeName(references[item.id])}</button>
							{#if references[item.id]?.quote}<blockquote class="workspace-review__quote">{references[item.id].quote}</blockquote>{/if}
						{/if}
						<p class="workspace-review__body">{item.body}</p>
						{#if item.proposal !== null}<details class="workspace-review__proposal"><summary>{$_('office.comments.proposed')}</summary><pre>{item.proposal}</pre></details>{/if}
						<div class="workspace-review__actions">
							{#if $sessionState.meta?.role !== 'viewer'}<button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={() => reply(item)}>{$_('office.comments.reply')}</button>{/if}
							{#if editable}
								{#if item.kind === 'suggestion' && item.state === 'open'}
									<button type="button" class="w-btn w-btn--sm" disabled={busy || $sessionState.meta?.mode !== 'live'} onclick={() => run(() => applyWording(item.id))}>{$_('office.comments.apply')}</button>
									<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={() => run(() => onComment(item.id, 'reject'))}>{$_('office.comments.reject')}</button>
								{/if}
								<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={() => run(() => onComment(item.id, item.state === 'resolved' ? 'reopen' : 'resolve'))}>{item.state === 'resolved' ? $_('office.comments.reopen') : $_('office.comments.resolve')}</button>
							{/if}
							{#if canDelete && ($sessionState.meta?.role === 'owner' || mine(item))}<button type="button" class="w-btn w-btn--quiet w-btn--sm" disabled={busy} onclick={() => run(() => deleteComment(item.id))}>{$_('common.delete')}</button>{/if}
						</div>
					</article>
				{:else}
					<p class="workspace-reviews__empty">{$_('office.comments.empty')}</p>
				{/each}
			</aside>
		{/if}
	</div>
</section>

<ArtifactHandoff bind:this={handoff} {session} anchor={selectionAnchor} />

{#if moreAnchor}
	<Menu items={menuItems} label={$_('office.frame.tool_options', { values: { tool: toolName } })} anchor={moreAnchor} bind:open={moreOpen} align="end" heading={title} subheading={[...($isMobile && $sessionState.meta ? [$_('maturity.preview')] : []), $sessionState.meta ? $_('office.frame.shared_as', { values: { role: roleWord($sessionState.meta.role) } }) : $_('office.frame.private_here'), ...($sessionState.meta ? [$_('privacy.state.server_readable')] : []), status()].join(' · ')} />
{/if}

<BaseModal isOpen={helpOpen} onClose={() => { helpOpen = false; }} size="md" padded title={$_('office.menu.shortcuts')} ariaLabel={$_('office.menu.shortcuts')}>
	<div class="workspace-keys">
		{#each shortcutGroups as group (group.title)}
			<section>
				<h3 class="workspace-keys__title">{group.title}</h3>
				<dl class="workspace-keys__list">
					{#each group.rows as row (row.keys)}<dt>{row.keys}</dt><dd>{row.action}</dd>{/each}
				</dl>
			</section>
		{/each}
		<p class="workspace-keys__more"><button type="button" class="w-btn w-btn--quiet w-btn--sm" onclick={openKeyboardSettings}>{$_('office.menu.every_shortcut')}</button></p>
	</div>
</BaseModal>

<BaseModal isOpen={shareOpen} onClose={() => { if (!busy) shareOpen = false; }} size="md" padded title={$_('office.share.title', { values: { name: title } })} ariaLabel={$_('office.share.dialog')}>
	<form class="workspace-share" id="workspace-share-form" onsubmit={(event) => { event.preventDefault(); void run(share); }}>
		<p class="workspace-share__truth"><Icon name="lockOpen" size={16} /><span>{$_('office.share.truth', { values: { host: serverHost } })}</span></p>

		<div class="workspace-share__field">
			<span class="w-label" id="share-mode-label">{$_('office.share.mode')}</span>
			<Segmented class="workspace-share__modes" labelledby="share-mode-label" options={[{ value: 'live', label: $_('office.library.live') }, { value: 'snapshot', label: $_('office.library.snapshot') }]} bind:value={mode} />
			<p class="workspace-share__hint">{$_(`office.frame.${mode}_hint`)}</p>
		</div>

		<div class="workspace-share__field">
			<span class="w-label">{$_('office.share.add_people')}</span>
			<div class="workspace-share__add">
				<label class="w-field workspace-share__person"><select aria-label={$_('office.share.person')} bind:value={recipient}><option value="">{$_('office.share.choose_person')}</option>{#each people as user (user.dbUserId)}<option value={String(user.dbUserId)}>{user.username}</option>{/each}</select><Icon name="chevDown" /></label>
				<label class="w-field workspace-share__role"><select aria-label={$_('office.share.person_may')} bind:value={recipientRole}>{#each ['viewer', 'commenter', 'editor'] as const as one (one)}<option value={one}>{roleWord(one)}</option>{/each}</select><Icon name="chevDown" /></label>
				<button type="button" class="w-btn" disabled={!recipient} onclick={addRecipient}>{$_('office.share.add_person')}</button>
			</div>
		</div>

		{#if Object.keys(grants).length}
			<ul class="workspace-share__people" aria-label={$_('office.share.with_access')}>
				{#each Object.entries(grants) as [id, role] (id)}
					<li class="workspace-share__grant">
						<span class="workspace-share__name">{recipientName(id)}</span>
						<label class="w-field workspace-share__role"><select aria-label={$_('office.share.may', { values: { name: recipientName(id) } })} value={role} onchange={(event) => (grants = { ...grants, [id]: event.currentTarget.value as Role })}>{#each ['viewer', 'commenter', 'editor'] as const as one (one)}<option value={one}>{roleWord(one)}</option>{/each}</select><Icon name="chevDown" /></label>
						<button type="button" class="w-ibtn w-ibtn--sm" aria-label={$_('office.share.remove', { values: { name: recipientName(id) } })} onclick={() => { const next = { ...grants }; delete next[id]; grants = next; }}><Icon name="x" /></button>
					</li>
				{/each}
			</ul>
		{/if}

		<div class="workspace-share__field">
			<span class="w-label">{$_('office.share.or_channel')}</span>
			<div class="workspace-share__add">
				<label class="w-field workspace-share__person"><select aria-label={$_('office.share.channel')} bind:value={channelId}><option value="">{$_('office.share.no_channel')}</option>{#each $channels as channel (channel.id)}<option value={channel.id}>{channel.name}</option>{/each}</select><Icon name="chevDown" /></label>
				{#if channelId}<label class="w-field workspace-share__role"><select aria-label={$_('office.share.channel_may')} bind:value={channelRole}>{#each ['viewer', 'commenter', 'editor'] as const as one (one)}<option value={one}>{roleWord(one)}</option>{/each}</select><Icon name="chevDown" /></label>{/if}
			</div>
			{#if channelId}<p class="workspace-share__hint">{$_('office.share.private_channels')}</p>{/if}
		</div>

		{#if error || trouble}<p class="workspace-share__error" role="alert"><Icon name="alert" size={16} />{error || troubleTitle}</p>{/if}
	</form>
	<div slot="footer" class="w-dialog__foot">
		<button type="button" class="w-btn w-btn--quiet" disabled={busy} onclick={() => (shareOpen = false)}>{$_('common.cancel')}</button>
		<button type="submit" form="workspace-share-form" class="w-btn w-btn--primary" disabled={busy}>{busy ? $_('office.share.sharing') : $_('office.share.share')}</button>
	</div>
</BaseModal>
