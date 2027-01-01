<script lang="ts">
	import { _ } from '$lib/i18n';
	// Prism grammar components are loaded by $lib/prism (see that module for
	// why they must not be statically imported here).
	import Prism, { ensurePrismGrammars, grammarsHere } from '$lib/prism';
	import Icon from '$lib/components/ui/Icon.svelte';
	import Segmented from '$lib/components/ui/Segmented.svelte';

	interface Props {
		diff: string;
		mode: 'unified' | 'side-by-side';
		onModeChange: (mode: 'unified' | 'side-by-side') => void;
		/** File path — used to pick the Prism grammar for highlighted hunks. */
		filePath?: string;
	}

	let { diff, mode, onModeChange, filePath }: Props = $props();

	let copied = $state(false);

	function copyDiff() {
		navigator.clipboard.writeText(diff);
		copied = true;
		setTimeout(() => (copied = false), 2000);
	}

	interface DiffLine {
		type: 'add' | 'remove' | 'context';
		content: string;
		/** 1-based line numbers in the old/new file (null when not present). */
		oldNo: number | null;
		newNo: number | null;
	}
	interface Hunk {
		header: string;
		lines: DiffLine[];
	}

	function parseHunks(text: string): Hunk[] {
		const hunks: Hunk[] = [];
		const hunkRegex = /^@@ -(\d+),?(\d*) \+(\d+),?(\d*) @@(.*)?$/;
		let currentHunk: Hunk | null = null;
		let oldNo = 0;
		let newNo = 0;

		for (const raw of text.split('\n')) {
			const m = raw.match(hunkRegex);
			if (m) {
				oldNo = parseInt(m[1], 10);
				newNo = parseInt(m[3], 10);
				currentHunk = { header: raw, lines: [] };
				hunks.push(currentHunk);
				continue;
			}
			if (!currentHunk) continue;
			const h = currentHunk;
			if (raw.startsWith('+')) {
				h.lines.push({ type: 'add', content: raw, oldNo: null, newNo: newNo++ });
			} else if (raw.startsWith('-')) {
				h.lines.push({ type: 'remove', content: raw, oldNo: oldNo++, newNo: null });
			} else if (raw.startsWith(' ')) {
				h.lines.push({ type: 'context', content: raw, oldNo: oldNo++, newNo: newNo++ });
			} else if (raw.startsWith('\\')) {
				// "\ No newline at end of file" — annotate without numbers.
				h.lines.push({ type: 'context', content: raw, oldNo: null, newNo: null });
			}
		}
		return hunks;
	}

	/** Prism grammar for the file's language (null → plain text). */
	function grammarFor(path: string | undefined): { grammar: object; lang: string } | null {
		if (!path) return null;
		const ext = path.includes('.') ? path.split('.').pop()!.toLowerCase() : '';
		const map: Record<string, string> = {
			js: 'javascript',
			mjs: 'javascript',
			ts: 'typescript',
			py: 'python',
			java: 'java',
			c: 'c',
			h: 'c',
			cpp: 'cpp',
			cc: 'cpp',
			hpp: 'cpp',
			go: 'go',
			rs: 'rust',
			sh: 'bash',
			bash: 'bash',
			json: 'json',
			css: 'css',
			tsx: 'typescript',
			jsx: 'javascript'
		};
		const lang = map[ext];
		if (!lang) return null;
		if (!$grammarsHere) { void ensurePrismGrammars(); return null; } // in one color until then
		const grammar = (Prism.languages as Record<string, object | undefined>)[lang];
		return grammar ? { grammar, lang } : null;
	}

	/**
	 * Highlight a diff line's code portion (after the +/-/space marker).
	 * Prism escapes &, <, > while tokenizing, so the output is safe to embed.
	 */
	const highlightCache = new Map<string, string>();
	function highlight(line: DiffLine): string {
		const code = line.content.slice(1);
		const g = grammarFor(filePath);
		if (!g) return escapeHtml(code);
		const key = `${g.lang}\u0000${code}`;
		let html = highlightCache.get(key);
		if (html === undefined) {
			html = Prism.highlight(code, g.grammar as Prism.Grammar, g.lang);
			if (highlightCache.size > 5000) highlightCache.clear();
			highlightCache.set(key, html);
		}
		return html;
	}

	function escapeHtml(s: string): string {
		return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
	}

	let hunks = $derived(parseHunks(diff));
	let added = $derived(hunks.flatMap((h) => h.lines).filter((l) => l.type === 'add').length);
	let removed = $derived(hunks.flatMap((h) => h.lines).filter((l) => l.type === 'remove').length);
</script>

<div class="diff-viewer mode-{mode}">
	<div class="diff-toolbar">
		<span class="stat add">+{added}</span>
		<span class="stat remove">−{removed}</span>
		{#if filePath}<span class="stat path" title={filePath}>{filePath.split('/').pop()}</span>{/if}
		<Segmented mode="pressed" class="diff-mode" label={$_('lore_diff.view')} options={[{ value: 'unified', label: $_('lore_diff.unified') }, { value: 'side-by-side', label: $_('lore_diff.side_by_side') }]} value={mode} onchange={(value) => onModeChange(value as 'unified' | 'side-by-side')} />
		<button type="button" class="w-ibtn w-ibtn--sm" onclick={copyDiff} aria-label={$_('lore_diff.copy')} title={copied ? $_('lore_diff.copied') : $_('lore_diff.copy')}><Icon name={copied ? 'check' : 'copy'} size={16} /></button>
	</div>

	{#if mode === 'unified'}
		<div class="diff-content unified">
			{#each hunks as hunk}
				<div class="hunk">
					<div class="hunk-header">
						<span class="hunk-text">{hunk.header}</span>
					</div>
					<pre class="hunk-lines"><code>
						{#each hunk.lines as line}
							<div class="diff-line {line.type}">
								<span class="ln old">{line.oldNo ?? ''}</span>
								<span class="ln new">{line.newNo ?? ''}</span>
								<span class="marker">{line.type === 'add' ? '+' : line.type === 'remove' ? '−' : ' '}</span>
								<span class="code"><!-- eslint-disable-next-line svelte/no-at-html-tags -->{@html highlight(line)}</span>
							</div>
						{/each}
					</code></pre>
				</div>
			{/each}
		</div>
	{:else}
		<div class="diff-content side-by-side">
			{#each hunks as hunk}
				<div class="sbs-hunk">
					<div class="sbs-header">{hunk.header}</div>
					<div class="sbs-pans">
						<div class="sbs-pane old">
							{#each hunk.lines as line}
								{#if line.type === 'remove' || line.type === 'context'}
									<div class="diff-line {line.type}">
										<span class="ln">{line.oldNo ?? ''}</span>
										<span class="marker">{line.type === 'remove' ? '−' : ' '}</span>
										<span class="code"><!-- eslint-disable-next-line svelte/no-at-html-tags -->{@html highlight(line)}</span>
									</div>
								{/if}
							{/each}
						</div>
						<div class="sbs-pane new">
							{#each hunk.lines as line}
								{#if line.type === 'add' || line.type === 'context'}
									<div class="diff-line {line.type}">
										<span class="ln">{line.newNo ?? ''}</span>
										<span class="marker">{line.type === 'add' ? '+' : ' '}</span>
										<span class="code"><!-- eslint-disable-next-line svelte/no-at-html-tags -->{@html highlight(line)}</span>
									</div>
								{/if}
							{/each}
						</div>
					</div>
				</div>
			{/each}
		</div>
	{/if}
</div>

<style>
	.diff-viewer { display: flex; flex-direction: column; height: 100%; font: var(--w-t-mono); }
	.diff-toolbar { display: flex; align-items: center; gap: 8px 12px; min-height: 44px; padding: 6px 12px; border-bottom: var(--w-bw) solid var(--w-line); }
	.diff-toolbar > :global(.diff-mode) { margin-inline-start: auto; }
	.stat { flex: none; font-variant-numeric: tabular-nums; }
	.stat.add { color: var(--w-ok); }
	.stat.remove { color: var(--w-danger); }
	.stat.path { flex: 0 1 auto; min-width: 0; overflow: hidden; color: var(--w-mute); text-overflow: ellipsis; white-space: nowrap; }
	.diff-content { flex: 1; min-height: 0; overflow: auto; }
	.hunk, .sbs-hunk { min-width: max-content; }
	.sbs-hunk { min-width: 0; }
	:is(.hunk-header, .sbs-header) { padding: 5px 12px; border-block: var(--w-bw) solid var(--w-line); background: var(--w-lift); color: var(--w-faint); }
	:is(.hunk, .sbs-hunk):first-child > :first-child { border-top: 0; }
	/* The template's indentation between rows is not content. */
	.hunk-lines { margin: 0; padding: 0; overflow: visible; background: none; font: inherit; white-space: normal; }
	.hunk-lines code { font: inherit; }
	/* Only the code keeps its spacing: whitespace between the row's spans is markup. */
	.diff-line { display: flex; padding-inline-end: 12px; line-height: 20px; white-space: normal; }
	.diff-line .code { flex: 1; min-width: 0; white-space: pre; }
	.ln { flex: none; width: 3.5em; padding-inline-end: 8px; color: var(--w-faint); text-align: end; user-select: none; font-variant-numeric: tabular-nums; }
	.marker { flex: none; width: 1.6em; text-align: center; user-select: none; }
	.diff-line.add { background: color-mix(in srgb, var(--w-ok) 11%, transparent); }
	.diff-line.remove { background: color-mix(in srgb, var(--w-danger) 11%, transparent); }
	.diff-line.add .marker { color: var(--w-ok); }
	.diff-line.remove .marker { color: var(--w-danger); }
	.diff-line.context { color: var(--w-mute); }
	.sbs-pans { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
	.sbs-pane { overflow-x: auto; }
	.sbs-pane.new { border-inline-start: var(--w-bw) solid var(--w-line); }
	.sbs-pane .diff-line { min-width: max-content; }

	/* Code colours (namespaced to diff code), from the theme's own roles. */
	.code :global(:is(.token.comment, .token.prolog, .token.doctype, .token.cdata)) { color: var(--w-faint); font-style: italic; }
	.code :global(.token.punctuation) { color: var(--w-mute); }
	.code :global(:is(.token.keyword, .token.selector, .token.important, .token.operator)) { color: var(--w-sig); }
	.code :global(:is(.token.string, .token.char, .token.attr-value)) { color: var(--w-ok); }
	.code :global(:is(.token.function, .token.class-name, .token.builtin)) { color: var(--w-info); }
	.code :global(:is(.token.number, .token.boolean)) { color: var(--w-warn); }
</style>
