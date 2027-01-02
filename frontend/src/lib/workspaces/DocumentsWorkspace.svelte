<!--
	Documents (design contract §8.8, documents-wabi-ink.png): the library, or one document on a
	writing page.

	- Row A is the editor header (ArtifactShell): crumb, PREVIEW, title, locality, save state, the
	  Write | Read segment, Share… and ⋯ (Export: the text as Markdown, HTML or plain text).
	- The page grid: CONTENTS and FACTS in the left aside (sticky), a 680 column with the display
	  title, the meta line (who, and when it was started on this device), a hairline, then the
	  writing page (CollaborativeText on the shared WritingFrame). A right margin balances it.
	  Narrower stages drop the right margin, then the aside.
	- Read renders the same .w-prose on the page background with the markers gone: there is no
	  separate preview panel and no theme-independent paper colour.
	- Opening, creating or importing shows the 2px line; a failure is a notice at the top of the
	  page (with Export recovery when a document is open), never text after the editor.
-->
<script lang="ts">
	import { shownUrl } from '$lib/fileLinks/uploadLinkStore';
	import { onMount, onDestroy, tick as settle } from 'svelte';
	import DOMPurify from 'dompurify';
	import { marked } from 'marked';
	import ArtifactShell from './ArtifactShell.svelte';
	import ArtifactLibrary from './ArtifactLibrary.svelte';
	import CollaborativeText from './CollaborativeText.svelte';
	import type { OfficeHeaderModes } from './OfficeEditorHeader.svelte';
	import { askCounts, bytes, characters, DOCUMENT_TEXT, tooMany, type Counts } from './textLimits';
	import { ArtifactSession, createArtifact, openArtifact, listLocal, download, editText, Y, from64 } from './session';
	import { captureScope, targets, type Scope, type Target } from './bridge';
	import { currentHeading, documentFacts, documentHeadings, documentOutline, startedOn } from './documentPage';
	import { currentUser, serverMembers } from '$lib/presenceIdentity';
	import PlannerAvatar from '$lib/components/business/PlannerAvatar.svelte';
	import LoadLine from '$lib/components/ui/LoadLine.svelte';
	import Notice from '$lib/components/ui/Notice.svelte';
	import type { MenuEntry } from '$lib/components/context-menu/ContextMenu.svelte';
	import { toast } from '$lib/toast';
	import { _, dateLocale } from '$lib/i18n';
	import { Said, spoken } from './serverWords';
	import './workspace.css';
	import './documents.css';

	let scope = $state<Scope | null>(null), active = $state<ArtifactSession | null>(null);
	let error = $state(''), errorDetail = $state<unknown>(null), loading = $state(true), initialShare = $state<'snapshot' | 'live' | undefined>();
	let tick = $state(0), selectionAnchor = $state<string | null>(null), focusAnchor = $state<string | null>(null);
	let mode = $state<'write' | 'read'>('write'), caret = $state(0), pageWidth = $state(0);
	let shell = $state<ArtifactShell>();
	let editor = $state<CollaborativeText>();
	let reading = $state<HTMLElement | null>(null);
	let stop = () => {}, unsubscribe = () => {}, generation = 0, alive = true, previousTarget: unknown;

	const text = $derived.by(() => { tick; return active ? active.body.toString() : ''; });
	const title = $derived.by(() => { tick; return active ? active.title : ''; });
	const canRename = $derived.by(() => { tick; return !!active && active.editable && mode === 'write'; });
	/** The page title is the document's name: click it and type, like the heading of a Word page. */
	function renameTitle(value: string) {
		if (!active || !value.trim()) return;
		editText(active.doc.getText('title'), value.replace(/\s*\n\s*/g, ' '), active.origin);
	}
	/** Grow with the text, so a long title wraps instead of scrolling inside a one-line box. */
	function fitTitle(node: HTMLTextAreaElement) {
		const fit = () => { node.style.height = 'auto'; node.style.height = `${node.scrollHeight}px`; };
		fit();
		node.addEventListener('input', fit);
		const observer = new ResizeObserver(fit);
		observer.observe(node);
		return { destroy() { node.removeEventListener('input', fit); observer.disconnect(); } };
	}
	const format = $derived(active?.record.format ?? 'markdown');
	const headings = $derived(documentHeadings(text, format));
	const outline = $derived(documentOutline(headings));
	const section = $derived(currentHeading(headings, caret));
	const sectionId = $derived(section >= 0 ? String(headings[section].offset) : null);
	/** Counting a long text takes a moment, so that waits until nobody types. One just opened is counted at once. */
	let counted = $state(''), countedFile: ArtifactSession | null = null;
	$effect(() => {
		const now = text;
		if (now.length < 20_000 || active !== countedFile) { counted = now; countedFile = active; return; }
		const timer = setTimeout(() => (counted = now), 600);
		return () => clearTimeout(timer);
	});
	const facts = $derived.by(() => { tick; return active ? documentFacts(counted, format, active.record.updatedAt, Date.now(), $dateLocale) : null; });
	const shared = $derived.by(() => { tick; return !!active?.record.meta; });
	const author = $derived.by(() => {
		tick;
		const owner = active?.record.meta?.ownerUserId;
		const me = $currentUser;
		if (!owner || (me?.dbUserId && me.dbUserId === owner)) return me ? { name: me.username, color: me.color, src: me.profilePicture } : null;
		const person = $serverMembers.find((user) => user.dbUserId === owner);
		return person ? { name: person.username, color: person.color, src: person.profilePicture } : null;
	});
	const started = $derived.by(() => { tick; return active?.record.createdAt ? $_('office.words.started', { values: { date: startedOn(active.record.createdAt, Date.now(), $dateLocale) } }) : ''; });

	// Page tiers by the page's own width: the full grid, then no right margin, then one column.
	const tier = $derived(pageWidth >= 1160 ? 'wide' : pageWidth >= 1000 ? 'mid' : 'narrow');
	const hang = $derived(tier !== 'narrow' || (pageWidth - 680) / 2 >= 56);

	const html = $derived.by(() => {
		tick;
		if (!active || mode !== 'read') return '';
		const body = active.body.toString();
		const rendered = active.record.format === 'text' || active.record.format === 'code' ? `<pre>${body.replaceAll('&', '&amp;').replaceAll('<', '&lt;')}</pre>` : active.record.format === 'html' ? body : marked.parse(body, { async: false });
		return DOMPurify.sanitize(rendered, { FORBID_TAGS: ['img', 'iframe', 'video', 'audio', 'object', 'embed', 'style', 'form'], FORBID_ATTR: ['style', 'srcset', 'target'], ALLOW_DATA_ATTR: false });
	});

	const modes = $derived<OfficeHeaderModes>({
		label: $_('office.words.mode'),
		options: [{ value: 'write', label: $_('office.words.write') }, { value: 'read', label: $_('office.words.read') }],
		value: mode,
		onchange: (value: string) => {
			mode = value === 'read' ? 'read' : 'write';
			// Read has no text selection: the header and ⋯ stop offering one.
			if (mode === 'read') selectionAnchor = null;
		}
	});
	const exportAs: Record<string, { label: string; extension: string; type: string }> = $derived({
		markdown: { label: 'Markdown (.md)', extension: 'md', type: 'text/markdown;charset=utf-8' },
		html: { label: 'HTML (.html)', extension: 'html', type: 'text/html;charset=utf-8' },
		text: { label: $_('office.words.plain'), extension: 'txt', type: 'text/plain;charset=utf-8' },
		code: { label: $_('office.words.plain'), extension: 'txt', type: 'text/plain;charset=utf-8' }
	});
	const exports = $derived.by((): MenuEntry[] => {
		const as = exportAs[format] ?? exportAs.text;
		const entries: MenuEntry[] = [];
		// Word first for Markdown pages: it is the file most people expect to take away, and the headline Download uses the first entry.
		if (format === 'markdown') entries.push({ id: 'export-docx', label: 'Word (.docx)', icon: 'download', hint: $_('office.words.word_hint'), keepCase: true, onSelect: () => { void exportDocx(); } });
		entries.push({ id: 'export-text', label: as.label, icon: 'download', hint: $_('office.words.text_hint'), keepCase: true, onSelect: () => { if (active) download(`${active.title}.${as.extension}`, active.body.toString(), as.type); } });
		return entries;
	});
	async function exportDocx() {
		if (!active) return;
		try {
			const { markdownToDocx, DOCX_MIME } = await import('./docx/docxExport');
			download(`${active.title || $_('office.frame.untitled')}.docx`, await markdownToDocx(active.body.toString(), active.title), DOCX_MIME);
		} catch (e) { fail(e, $_('office.words.word_failed')); }
	}

	const current = (own: number, owner: Scope) => alive && own === generation && owner.isCurrent();
	/**
	 * What the notice says: our own sentences (a plain Error or the server's WorkspaceError) say
	 * what happened and what to do; anything else (a browser or parser error) is only logged, and
	 * the cause of the action stands in for it.
	 */
	function fail(e: unknown, cause: string) {
		errorDetail = e;
		error = spoken(e, $_, $_('office.trouble.document'), cause);
	}
	async function adopt(candidate: ArtifactSession, own: number, owner: Scope) {
		if (!current(own, owner)) { await candidate.close(); return; }
		if (candidate === active) { await candidate.close(); return; }
		const old = active;
		if (old && !(await old.close())) { await candidate.close(); throw new Said($_('office.words.not_saved_yet')); }
		if (!current(own, owner)) { await candidate.close(); return; }
		stop();
		active = candidate;
		selectionAnchor = null;
		caret = 0;
		stop = candidate.state.subscribe(() => tick++);
	}
	async function run(fn: (owner: Scope, own: number) => Promise<void>, cause = $_('office.words.open_failed')) {
		const owner = scope;
		if (!owner) return;
		const own = ++generation;
		loading = true;
		error = '';
		try { await fn(owner, own); }
		catch (e) { if (current(own, owner)) fail(e, cause); }
		finally { if (current(own, owner)) loading = false; }
	}
	async function open(id: string) {
		await run(async (owner, own) => { initialShare = undefined; focusAnchor = null; await adopt(await openArtifact(owner, id, 'document'), own, owner); });
	}
	async function create() {
		await run(async (owner, own) => { initialShare = undefined; focusAnchor = null; await adopt(await createArtifact(owner, 'document', $_('office.words.untitled'), () => {}, 'markdown'), own, owner); }, $_('office.words.start_failed'));
	}
	async function library() {
		await run(async (owner, own) => {
			const old = active;
			if (old && !(await old.close())) throw new Said($_('office.words.not_saved_yet'));
			if (current(own, owner)) { stop(); active = null; initialShare = undefined; selectionAnchor = null; focusAnchor = null; }
		}, $_('office.words.back_failed'));
	}
	/** One document takes only so much text. Said before one is made. */
	function fits(body: string) {
		if (tooMany(body, DOCUMENT_TEXT)) throw new Said($_('office.limits.document_import', { values: { count: characters(body), max: DOCUMENT_TEXT } }));
	}
	// A server from before Wabi counted characters takes less in some scripts. It is asked only when that matters.
	let counts = $state<Counts>('characters');
	const near = $derived(shared && text.length * 3 > DOCUMENT_TEXT && bytes(text) > DOCUMENT_TEXT);
	$effect(() => { void tick; if (near && active) void askCounts(active.scope).then((answer) => { counts = answer; }, () => {}); });
	const over = $derived(near ? tooMany(text, DOCUMENT_TEXT, counts) : 0);
	const cause = $derived(over ? $_('office.limits.document', { values: { over } }) : null);
	async function obstacle(): Promise<string | null> {
		if (!active || bytes(text) <= DOCUMENT_TEXT) return null;
		const long = tooMany(text, DOCUMENT_TEXT, await askCounts(active.scope).catch((): Counts => 'characters'));
		return long ? $_('office.limits.document', { values: { over: long } }) : null;
	}
	async function importFile(file: File) {
		await run(async (owner, own) => {
			if (file.size > 12 * 1024 * 1024) throw new Said($_('office.words.too_large', { values: { max: 12 } }));
			if (/\.docx$/i.test(file.name)) {
				// A Word file is read into Markdown here, on this device; the original is kept with the document.
				const { docxToMarkdown } = await import('./docx/docxImport');
				const imported = await docxToMarkdown(await file.arrayBuffer());
				if (!current(own, owner)) return;
				fits(imported.markdown);
				initialShare = undefined;
				focusAnchor = null;
				await adopt(await createArtifact(owner, 'document', imported.title || file.name.replace(/\.docx$/i, ''), (doc) => doc.getText('body').insert(0, imported.markdown), 'markdown', undefined, { name: file.name, type: file.type, blob: file }), own, owner);
				if (imported.warnings.length) toast(imported.warnings.map(({ key, values }) => $_(key, { values })).join(' '), { tone: 'info', timeout: 9000 });
				return;
			}
			const raw = await file.text();
			if (!current(own, owner)) return;
			let name = file.name, kind = /\.html?$/i.test(file.name) ? 'html' : /\.md$/i.test(file.name) ? 'markdown' : 'text', body = raw;
			if (file.name.endsWith('.wabi.json')) {
				const value = JSON.parse(raw);
				if (value.schema !== 1 || value.kind !== 'document' || typeof value.update !== 'string' || !['text', 'markdown', 'html', 'code'].includes(value.format)) throw new Said($_('office.words.not_backup'));
				const source = new Y.Doc();
				try { Y.applyUpdate(source, from64(value.update)); name = source.getText('title').toString(); body = source.getText('body').toString(); kind = value.format; }
				finally { source.destroy(); }
			}
			fits(body);
			initialShare = undefined;
			focusAnchor = null;
			await adopt(await createArtifact(owner, 'document', name, (doc) => doc.getText('body').insert(0, body), kind, undefined, { name: file.name, type: file.type, blob: file }), own, owner);
		}, $_('office.words.import_failed'));
	}
	async function target(input: Target) {
		await run(async (owner, own) => {
			initialShare = input.shareMode;
			focusAnchor = input.anchor || null;
			if (input.id) { await adopt(await openArtifact(owner, input.id, 'document'), own, owner); return; }
			if (input.source) {
				const source = input.source, rows = await listLocal(owner, 'document');
				if (!current(own, owner)) return;
				const old = rows.find((row) => row.sourceKey === source.sourceKey);
				if (!old) fits(source.content);
				const candidate = old ? await openArtifact(owner, old.id, 'document') : await createArtifact(owner, 'document', source.title, (doc) => doc.getText('body').insert(0, source.content), source.format, source.sourceKey);
				await adopt(candidate, own, owner);
			}
		});
	}
	async function useCopy(copy: ArtifactSession) {
		const owner = scope;
		if (!owner) { await copy.close(); return; }
		await adopt(copy, ++generation, owner);
		initialShare = undefined;
		focusAnchor = null;
	}

	/** CONTENTS: Write puts the caret on the heading; Read scrolls its rendered heading in. */
	async function jump(index: number) {
		const heading = index >= 0 ? headings[index] : null;
		if (mode === 'write') {
			editor?.reveal(heading ? heading.offset : 0);
			caret = heading ? heading.offset : 0;
			return;
		}
		await settle();
		const target = heading ? reading?.querySelectorAll('h1, h2, h3, h4, h5, h6')[index] : reading;
		target?.scrollIntoView({ block: 'start', behavior: 'smooth' });
		caret = heading ? heading.offset : 0;
	}

	onMount(() => {
		void (async () => {
			try {
				const owner = await captureScope();
				if (!alive || !owner.isCurrent()) return;
				scope = owner;
				loading = false;
				unsubscribe = targets.subscribe((value) => {
					if (value.documents && value.documents !== previousTarget) { previousTarget = value.documents; void target(value.documents); }
				});
			} catch (e) {
				if (alive) { loading = false; fail(e, $_('office.words.tool_failed')); }
			}
		})();
	});
	onDestroy(() => { alive = false; generation++; unsubscribe(); stop(); if (active) void active.close(); });
</script>

{#snippet failure()}
	{#if error}
		<Notice class="document-notice" title={error} text={active ? $_('office.words.still_here') : $_('office.words.nothing_changed')} error={errorDetail}>
			{#snippet actions()}
				{#if active}<button type="button" class="w-btn w-btn--sm" onclick={() => download(`${active!.title}.wabi.json`, active!.recovery())}>{$_('office.trouble.export')}</button>{/if}
			{/snippet}
		</Notice>
	{/if}
{/snippet}

{#if scope && active}
	{#key active.id}
		<ArtifactShell bind:this={shell} session={active} onlibrary={library} {initialShare} {selectionAnchor} onanchor={(anchor) => (focusAnchor = anchor)} oncopy={useCopy} beforeshare={obstacle} {cause} {modes} {exports}>
			<div class="document-page document-page--{tier}" class:document-page--read={mode === 'read'} bind:clientWidth={pageWidth}>
				<LoadLine active={loading} label={$_('office.words.opening')} class="document-line" />
				{@render failure()}
				<div class="document-grid">
					{#if tier !== 'narrow'}
						<aside class="document-aside" aria-label={$_('office.words.about')}>
							<nav class="w-outline document-outline" aria-label={$_('office.words.contents')}>
								<p class="w-outline__title">{$_('office.words.contents')}</p>
								<ol>
									<li>
										<button type="button" aria-current={section < 0 ? 'location' : undefined} onclick={() => void jump(-1)}>{title}</button>
										{#if outline.length}
											<ol>
												{#each outline as entry (entry.id)}
													<li>
														<button type="button" aria-current={sectionId === entry.id ? 'location' : undefined} onclick={() => void jump(headings.findIndex((heading) => String(heading.offset) === entry.id))}>{entry.text}</button>
														{#if entry.children.length}
															<ol class="document-outline__deep">
																{#each entry.children as child (child.id)}
																	<li><button type="button" aria-current={sectionId === child.id ? 'location' : undefined} onclick={() => void jump(headings.findIndex((heading) => String(heading.offset) === child.id))}>{child.text}</button></li>
																{/each}
															</ol>
														{/if}
													</li>
												{/each}
											</ol>
										{/if}
									</li>
								</ol>
							</nav>
							{#if facts}
								<p class="w-outline__title document-facts-title">{$_('office.words.facts')}</p>
								<dl class="w-facts document-facts">
									<dt>{$_('office.words.words')}</dt><dd>{facts.words}</dd>
									<dt>{$_('office.words.reading')}</dt><dd>{facts.minutes ? $_('office.words.minutes', { values: { count: facts.minutes } }) : '—'}</dd>
									<dt>{$_('office.words.edited')}</dt><dd>{facts.edited}</dd>
									<dt>{$_('office.words.format')}</dt><dd>{format === 'text' || format === 'code' ? $_(`office.words.format_${format}`) : facts.format}</dd>
								</dl>
							{/if}
						</aside>
					{/if}
					<article class="document-sheet" aria-label={title}>
						<header class="document-head">
							<h1 class="document-title">
								{#if canRename}
									<textarea
										class="document-title__input"
										rows="1"
										maxlength="200"
										spellcheck="true"
										placeholder={$_('office.frame.untitled')}
										aria-label={$_('office.words.title_field')}
										value={title}
										use:fitTitle
										oninput={(event) => renameTitle(event.currentTarget.value)}
										onkeydown={(event) => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); editor?.focus(); } }}
										onblur={(event) => { if (!event.currentTarget.value.trim()) event.currentTarget.value = title; }}
									></textarea>
								{:else}
									{title}
								{/if}
							</h1>
							{#if author || started}
								<p class="document-meta">
									{#if author}<PlannerAvatar name={author.name} color={author.color} src={shownUrl(author.src)} size="sm" /><span class="document-meta__who">{author.name}</span>{/if}
									{#if author && started}<span class="document-meta__sep" aria-hidden="true">·</span>{/if}
									{#if started}<span>{started}</span>{/if}
								</p>
							{/if}
						</header>
						<hr class="document-rule" />
						{#if mode === 'write'}
							<CollaborativeText bind:this={editor} session={active} {hang} onselection={(anchor) => (selectionAnchor = anchor)} oncaret={(at) => (caret = at)} {focusAnchor} oncomment={shared ? () => shell?.commentOnSelection() : undefined} />
						{:else}
							<div class="w-prose document-read" bind:this={reading}>{@html html}</div>
						{/if}
					</article>
				</div>
			</div>
		</ArtifactShell>
	{/key}
{:else if scope}
	<section class="wabi-workspace document-library">
		<LoadLine active={loading} label={$_('office.words.opening')} class="document-line" />
		{@render failure()}
		<ArtifactLibrary {scope} kind="document" label={$_('places.documents')} onopen={open} onnew={create} onimport={importFile} accept=".txt,.md,.markdown,.html,.htm,.docx,.wabi.json" />
	</section>
{:else}
	<section class="wabi-workspace document-library">
		<LoadLine active={loading} label={$_('office.words.opening_tool')} class="document-line" />
		{@render failure()}
	</section>
{/if}
