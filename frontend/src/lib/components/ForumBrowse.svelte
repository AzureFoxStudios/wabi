<script lang="ts">
	/** "Browse topics": every label with what it is for and its newest threads. Staff set the labels here. */
	import { tick } from 'svelte';
	import { _ } from '$lib/i18n';
	import type { ForumPost } from '$lib/forumStore';
	import { labelColor, labelsOf, sameLabel, type CountedLabel, type ForumLabel } from '$lib/forumLabels';
	import { sortForumThreads } from '$lib/forumView';
	import { inkFor } from '$lib/theme/identity';
	import EmptyState from './ui/EmptyState.svelte';
	import Icon from './ui/Icon.svelte';
	import Notice from './ui/Notice.svelte';
	import { thing, type Thing } from '$lib/context-menu/thing';

	export let labels: CountedLabel[];
	/** The ones staff set, as they are saved. */
	export let saved: ForumLabel[];
	export let threads: ForumPost[];
	export let canEdit = false;
	export let onLabel: (name: string) => void;
	export let onOpen: (thread: ForumPost) => void;
	export let threadThing: (thread: ForumPost) => Thing;
	/** Saves the list and gives threads a changed name. Null when it worked, else what went wrong. */
	export let onSave: (labels: ForumLabel[], renamed: { from: string; to: string }[]) => Promise<{ title: string; text: string; error: string } | null>;

	const NEWEST = 3;
	type Row = ForumLabel & { was: string; id: number };
	let rows: Row[] | null = null;
	let nextId = 0;
	let saving = false;
	let problem: { title: string; text: string; error: string } | null = null;
	let form: HTMLFormElement | null = null;

	$: newest = sortForumThreads(threads, 'newest');
	$: tiles = labels.map((label) => ({ ...label, threads: newest.filter((thread) => labelsOf(thread).some((name) => sameLabel(name, label.name))).slice(0, NEWEST) }));
	$: unlabelled = newest.filter((thread) => labelsOf(thread).length === 0);

	async function edit() {
		problem = null;
		// Labels that only threads carry are listed too, so that staff can say what they are for.
		const known = saved.length > 0 ? saved : labels;
		rows = known.map(({ name, about }) => ({ name, about, was: name, id: nextId++ }));
		if (rows.length === 0) add();
		await tick();
		form?.querySelector('input')?.focus();
	}

	async function add() {
		const id = nextId++;
		rows = [...(rows ?? []), { name: '', about: '', was: '', id }];
		await tick();
		form?.querySelector<HTMLInputElement>(`[data-row="${id}"] input`)?.focus();
	}

	function move(index: number, by: number) {
		if (!rows) return;
		const next = [...rows];
		next.splice(index + by, 0, ...next.splice(index, 1));
		rows = next;
	}

	async function save() {
		if (!rows || saving) return;
		saving = true;
		const kept = rows.filter((row) => row.name.trim());
		try {
			problem = await onSave(
				kept.map(({ name, about }) => ({ name: name.trim(), about: about.trim() })),
				kept.filter((row) => row.was && row.was !== row.name.trim()).map((row) => ({ from: row.was, to: row.name.trim() }))
			);
			if (!problem) rows = null;
		} finally {
			saving = false;
		}
	}
</script>

<div class="forum-browse">
	<div class="forum-browse-inner">
		<header class="forum-browse-head">
			<h2 class="forum-browse-title">{$_('forum_labels.browse')}</h2>
			{#if canEdit && !rows}
				<button type="button" class="w-btn w-btn--sm" on:click={() => void edit()}><Icon name="pencil" size={14} />{$_('forum_labels.edit')}</button>
			{/if}
		</header>
		{#if problem}<Notice title={problem.title} text={problem.text} error={problem.error} ondismiss={() => (problem = null)} />{/if}

		{#if rows}
			<form class="forum-label-editor" bind:this={form} on:submit|preventDefault={() => void save()}>
				<ol>
					{#each rows as row, index (row.id)}
						<li data-row={row.id}>
							<input class="w-field" maxlength="40" aria-label={$_('forum_labels.name_of', { values: { n: index + 1 } })} placeholder={$_('forum_labels.name')} bind:value={row.name} disabled={saving} />
							<input class="w-field" maxlength="160" aria-label={$_('forum_labels.about_of', { values: { n: index + 1 } })} placeholder={$_('forum_labels.about')} bind:value={row.about} disabled={saving} />
							<span class="forum-label-editor-tools">
								<button type="button" class="w-ibtn" aria-label={$_('forum_labels.move_up', { values: { name: row.name || index + 1 } })} disabled={saving || index === 0} on:click={() => move(index, -1)}><Icon name="chevUp" size={16} /></button>
								<button type="button" class="w-ibtn" aria-label={$_('forum_labels.move_down', { values: { name: row.name || index + 1 } })} disabled={saving || index === rows.length - 1} on:click={() => move(index, 1)}><Icon name="chevDown" size={16} /></button>
								<button type="button" class="w-ibtn" aria-label={$_('forum_labels.take_out', { values: { name: row.name || index + 1 } })} disabled={saving} on:click={() => (rows = (rows ?? []).filter((other) => other.id !== row.id))}><Icon name="x" size={16} /></button>
							</span>
						</li>
					{/each}
				</ol>
				<p class="forum-label-hint">{$_('forum_labels.edit_hint')}</p>
				<div class="forum-label-editor-actions">
					<button type="button" class="w-btn w-btn--quiet" disabled={saving || rows.length >= 30} on:click={() => void add()}><Icon name="plus" size={16} />{$_('forum_labels.add_one')}</button>
					<button type="button" class="w-btn w-btn--quiet" disabled={saving} on:click={() => { rows = null; problem = null; }}>{$_('common.cancel')}</button>
					<button type="submit" class="w-btn w-btn--primary" aria-busy={saving} disabled={saving}>{$_('forum_labels.save')}</button>
				</div>
			</form>
		{:else if tiles.length === 0 && unlabelled.length === 0}
			<EmptyState icon="forum" title={$_('forum_labels.none_title')} text={canEdit ? $_('forum_labels.none_staff') : $_('forum_labels.none_text')} />
		{:else}
			<ul class="forum-tiles">
				{#each tiles as tile (tile.name.toLowerCase())}
					<li class="forum-tile">
						<h3 class="forum-tile-head">
							<button type="button" class="forum-tile-open" on:click={() => onLabel(tile.name)}>
								<span class="forum-label-dot" style={$inkFor(labelColor(tile.name))} aria-hidden="true"></span>{tile.name}
							</button>
							<span class="forum-label-count">{$_('forum_labels.threads', { values: { count: tile.count } })}</span>
						</h3>
						{#if tile.about}<p class="forum-tile-about">{tile.about}</p>{/if}
						{#if tile.threads.length > 0}
							<ul class="forum-tile-threads">
								{#each tile.threads as thread (thread.post_id)}
									<li use:thing={threadThing(thread)}><button type="button" data-thing-link on:click={() => onOpen(thread)}>
										<span class="forum-tile-thread">{thread.title}</span>
										{#if thread.reply_count !== undefined}<span class="forum-label-count"><Icon name="reply" size={12} />{$_('forum.replies', { values: { count: thread.reply_count } })}</span>{/if}
									</button></li>
								{/each}
							</ul>
						{/if}
					</li>
				{/each}
				{#if unlabelled.length > 0}
					<li class="forum-tile">
						<h3 class="forum-tile-head"><span class="forum-tile-open">{$_('forum_labels.without')}</span><span class="forum-label-count">{$_('forum_labels.threads', { values: { count: unlabelled.length } })}</span></h3>
						<ul class="forum-tile-threads">
							{#each unlabelled.slice(0, NEWEST) as thread (thread.post_id)}
								<li use:thing={threadThing(thread)}><button type="button" data-thing-link on:click={() => onOpen(thread)}><span class="forum-tile-thread">{thread.title}</span></button></li>
							{/each}
						</ul>
					</li>
				{/if}
			</ul>
		{/if}
	</div>
</div>
