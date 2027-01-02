<!-- All prose fields share provider selection, stale-result checks and keyboard ownership.
     Host editors supply the last step (message entities, plain text, or a CodeMirror transaction). -->
<script lang="ts">
	import { onDestroy, tick, untrack } from 'svelte';
	import { _ } from '$lib/i18n';
	import { authSessionGeneration } from '$lib/authSession';
	import { currentUser, serverMembers, users } from '$lib/presenceIdentity';
	import { loadReferences } from '$lib/referenceSources';
	import { referenceText } from '$lib/referenceText';
	import { activeServerUrl } from '$lib/serverUrl';
	import { channels } from '$lib/channelStore';
	import type { BotCommand } from '$lib/botCommands';
	import { emojis } from '$lib/emoji-store';
	import { listedMembers } from '$lib/guestMemberVisibility';
	import { computeMentionSuggestions, mentionDirectory, referenceSectionsNeeded } from './chat/mentionSuggestions';
	import type { MentionSuggestion } from './chat/types';
	import type { GameSelection } from '$lib/games/model';
	import SuggestionList from '$lib/suggestions/SuggestionList.svelte';
	import { complete, proseProviders, type Completion, type CompletionBatch, type SuggestionProvider } from '$lib/suggestions/providers';
	import { consumeKey } from '$lib/suggestions/navigation';

	interface Props {
		field: HTMLElement | null | undefined;
		value?: string;
		providers?: readonly SuggestionProvider[];
		includeGames?: boolean;
		botCommands?: readonly BotCommand[];
		/** An editor can expose a line rather than copying its entire document on every key. */
		read?: () => { before: string; offset: number; provider?: SuggestionProvider } | null;
		anchor?: () => DOMRect | null;
		replace?: (start: number, end: number, text: string, item: Completion) => void;
	}
	let { field, value = $bindable(''), providers = proseProviders, includeGames = false, botCommands = [], read, anchor, replace }: Props = $props();

	let batch = $state.raw<CompletionBatch | null>(null);
	let list = $state<SuggestionList>();
	// A guest can lose a room (and its directory entries) while the popup
	// is open. Recompute from the current snapshot without restarting lookups.
	let watch = $state.raw<{ kind: string; refresh: () => void; owner: string }>();
	$effect(() => {
		const source = watch;
		if (!source) return;
		if (source.owner !== scope()) { close(); return; }
		if (source.kind === 'mention') { void $channels; void $users; void $serverMembers; }
		if (source.kind === 'emoji') void $emojis;
		if (source.kind === 'command') void botCommands;
		untrack(source.refresh);
	});
	let revision = 0;
	let pending = false;
	let gameScope = '';
	let gameRequest: Promise<GameSelection[]> | undefined;
	let games: GameSelection[] = [];
	const scope = () => {
		const server = $activeServerUrl;
		return JSON.stringify([server, $currentUser?.dbUserId, authSessionGeneration(server)]);
	};

	export function close(): void {
		revision++;
		watch = undefined;
		live = undefined;
		pending = false;
		batch = null;
	}
	onDestroy(() => { ++revision; live = undefined; });

	function hint(item: MentionSuggestion): string {
		switch (item.kind) {
			case 'reference_menu': {
				const keys: Record<string, string> = {
					w: 'chat.mentions.menu_w', f: 'chat.mentions.menu_f', g: 'chat.mentions.menu_g',
					b: 'chat.mentions.menu_b', c: 'chat.mentions.menu_c'
				};
				return $_(keys[item.value[1]] ?? 'chat.mentions.kind_mention');
			}
			case 'wiki_page': return $_('chat.mentions.menu_w');
			case 'forum_post': return $_('chat.mentions.menu_f');
			case 'gallery_work': return $_('chat.mentions.menu_g');
			case 'code': return $_('chat.mentions.menu_c');
			case 'user': return $_('chat.mentions.kind_user');
			case 'channel': return $_('chat_header.channel_word');
			default: return $_('chat.mentions.kind_mention');
		}
	}

	function request() {
		if (!field || document.activeElement !== field) return null;
		if (read) return read();
		const input = field as HTMLTextAreaElement;
		if (input.selectionStart !== input.selectionEnd || input.readOnly || input.disabled) return null;
		return { before: input.value.slice(0, input.selectionStart), offset: 0, provider: undefined };
	}

	let live: (() => boolean) | undefined;
	let end = 0;
	export function update(): void {
		const current = request();
		if (!current || !current.provider && !/(?:^|[\s(\[{"'>])[@#^:]\S*$|^\/.*$/.test(current.before)) { close(); return; }
		const { before, offset, provider } = current;
		const id = ++revision;
		const started = scope();
		if (gameScope !== started) { gameRequest = undefined; games = []; gameScope = started; }
		list?.reset();
		end = before.length + offset;
		live = () => {
			if (revision !== id || scope() !== started) return false;
			const now = request();
			return now?.offset === offset && now.before === before;
		};
		const refresh = () => {
			if (id !== revision || !live?.()) return;
			const next = complete({
				before, atEnd: !read && (field as HTMLTextAreaElement)?.value.length === end, catalog: $emojis, hint, botCommands,
				mentions: () => computeMentionSuggestions(before, before.length,
					before.includes('@') ? mentionDirectory(listedMembers($serverMembers), $users) : [],
					$currentUser?.id, undefined, games)
			}, provider ? [provider] : providers);
			batch = next && { ...next, start: offset + next.start };
		};
		refresh();
		watch = batch ? { kind: batch.kind, refresh, owner: started } : undefined;
		const needed = batch?.kind === 'mention' ? referenceSectionsNeeded(before) : [];
		const game = includeGames && batch?.kind === 'mention' && /@game(?::[^\s]*)?$/i.test(before);
		pending = Boolean(needed.length || game);
		if (!pending) return;
		const finish = () => { if (revision === id) { pending = false; refresh(); } };
		if (game) {
			gameRequest ??= import('$lib/games/mentions').then(module => module.loadSharedGamesForMentions());
			void gameRequest.then(result => {
				if (gameScope === started) games = result;
			}, () => { if (gameScope === started) gameRequest = undefined; }).then(finish);
		} else {
			void loadReferences(needed, refresh).then(finish, finish);
		}
	}

	async function pick(index: number): Promise<void> {
		const item = batch?.items[index];
		if (!batch || !item || !field || !live?.()) { close(); return; }
		const start = batch.start;
		const text = item.mention ? referenceText(item.mention, $activeServerUrl || location.origin) : item.insert;
		const input = field as HTMLTextAreaElement;
		if (!read && input.maxLength >= 0 && input.value.length + text.length - (end - start) > input.maxLength) return;
		close();
		const id = revision;
		if (item.apply) item.apply();
		else if (replace) replace(start, end, text, item);
		else {
			const next = input.value.slice(0, start) + text + input.value.slice(end);
			value = next;
			input.value = next;
			input.setSelectionRange(start + text.length, start + text.length);
		}
		await tick();
		if (id !== revision || !field?.isConnected) return;
		field.focus({ preventScroll: true });
		if (item.again) update();
	}

	export function handleKey(event: KeyboardEvent): boolean {
		if (event.isComposing || event.keyCode === 229) return false;
		if (pending && event.key === 'Escape') { consumeKey(event); close(); return true; }
		if (!batch?.items.length || !list) return false;
		if (!live?.()) { close(); return false; }
		if (list.handleKey(event)) return true;
		if (['ArrowLeft', 'ArrowRight', 'End', 'Home', 'Tab'].includes(event.key)) close();
		return false;
	}

	$effect(() => {
		const host = field;
		if (!host) return;
		const moved = () => { if (live && !live()) close(); };
		// Removing a focused CodeMirror surface fires blur synchronously during
		// Svelte's teardown. Never write to a disposed component from that blur.
		const blur = () => {
			const id = revision;
			queueMicrotask(() => {
				if (id === revision && host.isConnected && host !== document.activeElement) close();
			});
		};
		host.addEventListener('click', moved);
		host.addEventListener('compositionstart', close);
		host.addEventListener('blur', blur);
		return () => {
			host.removeEventListener('click', moved);
			host.removeEventListener('compositionstart', close);
			host.removeEventListener('blur', blur);
		};
	});
</script>

{#if field && batch?.items.length}
	<SuggestionList bind:this={list} {field} {anchor} kind={batch.kind} items={batch.items} onpick={pick} onclose={close}
		label={batch.kind === 'emoji' ? $_('emoji_picker.tabs.emojis') : batch.kind === 'command' ? $_('chat.compose.commands') : batch.kind === 'value' ? $_('expressions.note_links') : $_('chat.mentions.kind_mention')} />
{/if}
