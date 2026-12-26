import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import en from '../../i18n/locales/en.json';
import es from '../../i18n/locales/es.json';
import th from '../../i18n/locales/th.json';
import { ICONS } from '../ui/icons';
import { stagedFileKind, stagedFileMeta, stagedTotalSize } from './stagedFiles';

// The selected-files card above the composer: one row per file, described the way the sent
// attachment will be, with every control drawn all the time (nothing appears only on hover).
// The card has no send action of its own: the composer's send key sends the files.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const card = read('./FileUploadPreview.svelte');
const composer = read('./ChatComposer.svelte');
const markup = card.slice(card.indexOf('</script>'));
const sheet = read('../../../styles/components/chat-upload.css').replace(/\/\*[\s\S]*?\*\//g, '');
const cardRules = sheet.slice(0, sheet.indexOf('.drag-overlay'));

describe('staged file descriptions', () => {
	test('a row says type and size the way a sent attachment does', () => {
		expect(stagedFileMeta({ name: 'Budget (final).pdf', size: 277_600 })).toBe('PDF · 271.1 KB');
		expect(stagedFileMeta({ name: 'big-recording.bin', size: 6 * 1024 * 1024 })).toBe('BIN · 6.0 MB');
		expect(stagedFileMeta({ name: 'notes.txt', size: 11 })).toBe('TXT · 11 B');
	});

	test('a name without an extension is a FILE, and an empty file states no size', () => {
		expect(stagedFileMeta({ name: 'Makefile', size: 11 })).toBe('FILE · 11 B');
		expect(stagedFileMeta({ name: 'empty.txt', size: 0 })).toBe('TXT');
	});

	test('the combined size is only stated for more than one file', () => {
		expect(stagedTotalSize([])).toBe('');
		expect(stagedTotalSize([{ size: 5_000_000 }])).toBe('');
		expect(stagedTotalSize([{ size: 1024 * 1024 }, { size: 512 * 1024 }])).toBe('1.5 MB');
		expect(stagedTotalSize([{ size: 600 }, { size: Number.NaN }])).toBe('600 B');
	});

	test('the square shows a picture or a player only for what the browser can be asked to show', () => {
		expect(stagedFileKind({ type: 'image/jpeg' }, true)).toBe('image');
		expect(stagedFileKind({ type: 'video/webm' }, true)).toBe('video');
		expect(stagedFileKind({ type: 'audio/wav' }, true)).toBe('audio');
		expect(stagedFileKind({ type: 'application/pdf' }, true)).toBe('file');
		expect(stagedFileKind({ type: '' }, true)).toBe('file');
	});

	test('no preview URL, or a preview that failed to load, falls back to the drawn page', () => {
		expect(stagedFileKind({ type: 'image/jpeg' }, false)).toBe('file');
		expect(stagedFileKind({ type: 'image/heic' }, true, true)).toBe('file');
		expect(stagedFileKind({ type: 'video/x-matroska' }, true, true)).toBe('file');
	});
});

describe('selected-files card markup', () => {
	test('no emoji or text glyphs: every mark comes from the icon registry', () => {
		expect(card).not.toMatch(/\p{Extended_Pictographic}/u);
		expect(markup).not.toMatch(/[✕✖×▶⏸]/);
		expect(markup).not.toContain('<svg');
		for (const name of ['file', 'x', 'play', 'pause'] as const) expect(typeof ICONS[name]).toBe('string');
		expect(markup).toContain('<Icon name="file" size={30} stroke={1.5} />');
		expect(markup).toContain('<Icon name="x" size={16} />');
		expect(markup).toContain("<Icon name={playing === file ? 'pause' : 'play'}");
	});

	test('a plain file is the drawn page with its extension, like the sent attachment (§7.19)', () => {
		expect(markup).toContain('<span class="file-glyph" aria-hidden="true">');
		expect(markup).toContain('<span class="file-glyph__ext">{fileExtLabel(file.name)}</span>');
		expect(markup).toContain('<span class="staged-file__name" title={file.name}>{file.name}</span>');
		expect(markup).toContain('<span class="staged-file__meta">{stagedFileMeta(file)}</span>');
	});

	test('rows are keyed, so play state and focus never slide onto a neighbour when one is removed', () => {
		expect(markup).toContain('{#each filePreviews as { file, preview }, index (preview || file)}');
		expect(card).toContain('let playing: File | null = null;');
		// The removed row stops playing, and only one file plays at a time.
		expect(card).toContain('node.pause();');
		expect(card).toContain('if (playing) players.get(playing)?.pause();');
	});

	test('audio and video get a play key named for the file; nothing uses native controls', () => {
		expect(markup).not.toMatch(/<(video|audio)[^>]*\scontrols/);
		expect(markup).toContain("$_('file_upload_preview.play_file', { values: { name: file.name } })");
		expect(markup).toContain("$_('file_upload_preview.pause_file', { values: { name: file.name } })");
		expect(markup).toContain('<video src={preview} playsinline preload="metadata" use:player={file}></video>');
		expect(markup).toContain('<audio src={preview} preload="metadata" use:player={file}></audio>');
	});

	test('a preview that fails to draw or play is marked, not left as a broken picture', () => {
		expect(markup).toContain('on:error={() => markFailed(file)}');
		expect(card).toContain("node.addEventListener('error', broken);");
		expect(markup).toContain('stagedFileKind(file, Boolean(preview), failed.has(file))');
	});

	test('the card has no send action of its own: no primary, no Upload, no Cancel', () => {
		expect(markup).not.toContain('w-btn--primary');
		expect(markup).not.toContain("'common.cancel'");
		expect(markup).not.toMatch(/upload_files_(one|many)/);
		expect(card).not.toContain('onUploadSelectedFiles');
	});

	test('the controls are the kit: icon keys to remove, switches for the options', () => {
		expect(markup).toContain('class="w-ibtn w-ibtn--sm staged-file__remove"');
		expect(markup.match(/<Switch /g)).toHaveLength(2);
		expect(markup).not.toContain('type="checkbox"');
		expect(markup).not.toContain('settings-switch');
	});

	test('"Remove all" is words, and only offered when there is more than one file', () => {
		const head = markup.slice(markup.indexOf('<div class="staged-head">'), markup.indexOf('<ul class="staged-list"'));
		const clear = head.slice(head.indexOf('{#if count > 1}'));
		expect(clear).toContain('<button type="button" class="w-btn w-btn--sm w-btn--quiet staged-head__clear" on:click={onCancelUpload}>');
		expect(clear).toContain("{$_('file_upload_preview.remove_all')}");
		expect(markup.match(/on:click=\{onCancelUpload\}/g)).toHaveLength(1);
	});

	test('each switch is named by the words beside it, and the words are part of its target', () => {
		expect(markup).toContain('<Switch bind:checked={markAsSpoiler} disabled={spoilerLocked} label={spoilerLabel} />');
		expect(markup).toContain('<span>{spoilerLabel}</span>');
		expect(markup).toContain("<Switch checked={createAlbumFromUpload} label={$_('file_upload_preview.album_toggle')} onchange={onAlbumUploadToggle} />");
		expect(markup.match(/<label class="staged-option"/g)).toHaveLength(2);
	});

	test('removing a row keeps keyboard focus in the list', () => {
		expect(markup).toContain('on:click={() => void removeAt(index)}');
		expect(card).toContain('onRemoveFile(index);');
		expect(card).toContain('keys[Math.min(index, keys.length - 1)].focus();');
	});

	test('the card is a named group, and its parts no longer borrow GalleryChannel class names', () => {
		expect(markup).toContain('<div class="file-gallery" role="group" aria-label={countLabel}>');
		expect(markup).not.toMatch(/class="[^"]*\bgallery-(header|grid|item|count|footer|preview)\b/);
		expect(cardRules).not.toMatch(/\.gallery-(header|grid|item)\b/);
	});
});

describe('sending staged files', () => {
	test('the send key is the one way to send them, and it is named for what it will do', () => {
		expect(composer).toContain("const sendLabel = $derived(selectedFiles.length === 1 ? $_('chat.upload.upload_files_one', { values: { count: 1 } }) : selectedFiles.length > 1 ? $_('chat.upload.upload_files_many', { values: { count: selectedFiles.length } }) : $_('chat.compose.send_message'));");
		expect(composer).toContain('aria-label={sendLabel}');
		// Enter sends files too, so the tooltip says so whenever the key is ready.
		expect(composer).toContain("<Tooltip text={sendLabel} shortcut={sendReady ? 'Enter' : undefined}>");
		expect(composer).not.toContain('onUploadSelectedFiles');
	});

	test('files go through the same checks as a message: busy, stale editor, then the send cooldown', () => {
		const submit = composer.slice(composer.indexOf('async function handleSubmit() {'), composer.indexOf('void uploadSelectedFiles();'));
		expect(submit).toContain('if (isSending || commandBusy || isUploading || !operationCurrent()) return;');
		expect(submit).toContain('if (sendCooldownUntil > Date.now()) {');
		// Apart from handleSubmit, only the camera and the voice recorder upload (their own capture).
		expect(composer.match(/void uploadSelectedFiles\(\);/g)).toHaveLength(1);
		expect(composer.match(/await uploadSelectedFiles\(\);/g)).toHaveLength(2);
		expect(composer.match(/uploadSelectedFiles\b/g)).toHaveLength(4);
	});

	test('staging files puts the cursor in the field on desktop, so a caption and Enter follow', () => {
		expect(composer).toContain("if (!operationCurrent() || prepared.length === 0) return; applySelectedFiles(prepared, mode); if (!$isMobile) textareaElement?.focus(); }");
	});
});

describe('selected-files card rules', () => {
	test('nothing is hidden until hover, and nothing moves or resizes under the pointer', () => {
		expect(cardRules).not.toMatch(/opacity:\s*0\b/);
		expect(cardRules).not.toContain('@media (hover:');
		const hoverBlocks = [...cardRules.matchAll(/[^{}]*:hover[^{}]*\{([^}]*)\}/g)].map((match) => match[1]);
		expect(hoverBlocks.length).toBeGreaterThan(0);
		for (const block of hoverBlocks) expect(block).not.toMatch(/\b(width|height|padding|margin|transform|translate|scale|font|top|left|right|bottom|inset)\s*:/);
	});

	test('the play key shows keyboard focus the contract way', () => {
		expect(cardRules).toMatch(/\.staged-file__thumb--play:focus-visible\s*\{\s*outline: 2px solid var\(--w-accent\);\s*outline-offset: 2px;/);
	});

	test('the list leaves room for focus rings at its scrolling edge', () => {
		const list = cardRules.slice(cardRules.indexOf('.file-gallery .staged-list {'));
		const rule = list.slice(0, list.indexOf('}'));
		expect(rule).toContain('overflow-y: auto;');
		expect(rule).toContain('margin: -4px;');
		expect(rule).toContain('padding: 4px;');
	});

	test('a transparent picture keeps a backing, and pictures fill their square', () => {
		expect(cardRules).toMatch(/\.staged-file__thumb\s*\{[^}]*background: var\(--w-sink\);/);
		expect(cardRules).toMatch(/\.staged-file__thumb img,\s*\.file-gallery \.staged-file__thumb video\s*\{[^}]*object-fit: cover;/);
	});
});

describe('selected-files card words', () => {
	test('every locale names the play and pause keys with the file', () => {
		for (const locale of [en, es, th]) {
			expect(locale.file_upload_preview.play_file).toContain('{name}');
			expect(locale.file_upload_preview.pause_file).toContain('{name}');
			expect(locale.file_upload_preview.remove_file).toContain('{name}');
			expect(typeof locale.file_upload_preview.remove_all).toBe('string');
			// The send key's name with files selected.
			expect(locale.chat.upload.upload_files_one).toContain('{count}');
			expect(locale.chat.upload.upload_files_many).toContain('{count}');
		}
		expect(en.file_upload_preview.remove_all).toBe('Remove all');
		expect(en.file_upload_preview.play_file).toBe('Play {name}');
		expect(en.file_upload_preview.pause_file).toBe('Pause {name}');
	});

	test('the spoiler-only channel label is words, with no emoji in any locale', () => {
		expect(en.file_upload_preview.spoiler_channel).toBe('Spoiler channel');
		for (const locale of [en, es, th]) expect(locale.file_upload_preview.spoiler_channel).not.toMatch(/\p{Extended_Pictographic}/u);
	});
});
