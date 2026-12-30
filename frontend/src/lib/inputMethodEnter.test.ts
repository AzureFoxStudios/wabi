import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

/**
 * Japanese, Chinese and Korean are typed through an input method, and there Enter accepts the word
 * it offers. A field that takes that Enter for its own sends or saves half a word.
 */
const fields: Array<[file: string, handler: string]> = [
	['components/chat/ChatComposer.svelte', 'function handleKeyDown('],
	['components/GalleryLightbox.svelte', 'function handleComposerKeydown('],
	['components/UserPopoutImpl.svelte', 'function handleNoteKeydown('],
	['components/UserPopoutImpl.svelte', 'function handleNicknameKeydown('],
	['components/sidebar/CreateChannelForm.svelte', 'function submitOnEnter('],
	['components/ServerSwitcherPanel.svelte', 'function editorKeydown('],
	['components/media-albums/MediaAlbumsTabImpl.svelte', 'bind:value={newAlbumName}'],
	['components/settings/addons/UtilitiesSection.svelte', 'bind:value={editingAliasDraft}'],
	['games/GameFind.svelte', 'function onkeydown(']
];

for (const [file, handler] of fields) {
	test(`${file}: ${handler} leaves Enter to the input method`, () => {
		const source = readFileSync(new URL(file, import.meta.url), 'utf8');
		expect(source).toContain(handler);
		const from = source.slice(source.indexOf(handler));
		const composing = from.search(/isComposing (\|\||&&) \w+\.keyCode [!=]== 229/);
		expect(composing).toBeGreaterThan(0);
		expect(composing).toBeLessThan(from.indexOf("'Enter'"));
	});
}
