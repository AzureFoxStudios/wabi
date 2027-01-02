/**
 * MessageList's handlers cannot be mounted in bun (2,400 lines, dozens of live stores), so this
 * is a structural check on the component's parsed script (svelte's own parser, not a text grep):
 * every handler that hands content to a server-readable feature calls its guard
 * (message/messageListGuards.ts, tested in privacy/contentEgress.test.ts) before its first
 * network call or await. The render-side gates are tested by rendering the real components in
 * message/keptContent.render.test.ts.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { parse } from 'svelte/compiler';

const source = readFileSync(new URL('./MessageList.svelte', import.meta.url), 'utf8');
const ast: any = parse(source, { modern: true });
const script: any = ast.instance.content;

function functionSource(name: string): string {
	let found: any = null;
	const visit = (node: any) => {
		if (!node || typeof node !== 'object' || found) return;
		if (node.type === 'FunctionDeclaration' && node.id?.name === name) {
			found = node;
			return;
		}
		for (const value of Object.values(node)) {
			if (Array.isArray(value)) value.forEach(visit);
			else if (value && typeof value === 'object' && typeof (value as any).type === 'string') visit(value);
		}
	};
	visit(script);
	expect(found, `function ${name} exists`).not.toBeNull();
	return source.slice(found.start, found.end);
}

/** The guard call appears, and before anything that could reach the network. */
function guardsFirst(name: string, guard: string): void {
	const body = functionSource(name);
	const at = body.indexOf(guard);
	expect(at, `${name} calls ${guard}`).toBeGreaterThan(-1);
	for (const sink of ['await ', 'fetch(', 'addMediaAlbumItem(', 'createMediaAlbum(', 'listMediaAlbums(', 'showForwardDialog = true', 'showPromoteModal = true', '.click()']) {
		const sinkAt = body.indexOf(sink);
		if (sinkAt !== -1) expect(at, `${name}: ${guard} before ${sink}`).toBeLessThan(sinkAt);
	}
}

describe('MessageList hands nothing kept to a server-readable feature', () => {
	test('albums', () => {
		// Kept content goes to an album only when every member agreed (roomAlbumsOpen), and the
		// server is asked again before a readable copy is uploaded.
		guardsFirst('handleAddToAlbum', "serverReadableActionBlock('album', targetMessage, roomKeep, { album: roomAlbumsOpen })");
		const addToAlbum = functionSource('handleAddToAlbum');
		expect(addToAlbum.indexOf('confirmAlbumsAgreed(scope.scopeId)')).toBeGreaterThan(-1);
		expect(addToAlbum.indexOf('confirmAlbumsAgreed(scope.scopeId)')).toBeLessThan(addToAlbum.indexOf('addMessageAttachmentsToAlbum('));
		expect(addToAlbum.indexOf('confirmAlbumsAgreed(scope.scopeId)')).toBeLessThan(addToAlbum.indexOf('uploadAlbumFile('));
		guardsFirst('handleAlbumAnnouncementActivate', "blockedForServerReadable('album', message)");
		guardsFirst('triggerAlbumAnnouncementUpload', "blockedForServerReadable('album', message)");
		guardsFirst('uploadFilesToAlbumAnnouncement', "blockedForServerReadable('album', message)");
		expect(functionSource('handleAlbumAnnouncementUploadChange')).toContain('uploadFilesToAlbumAnnouncement(targetMeta, files, targetMessage)');
	});

	test('galleries: only by the person\'s own setting', () => {
		guardsFirst('handleAddToGallery', "serverReadableActionBlock('gallery', targetMessage, roomKeep, { gallery: $privateMediaToGallery })");
	});

	test('forward and Lore', () => {
		guardsFirst('handleForward', "blockedForServerReadable('forward', contextMenuMessage)");
		guardsFirst('handleForwardFromBar', "blockedForServerReadable('forward', message)");
		guardsFirst('handlePromoteToLore', "blockedForServerReadable('lore', contextMenuMessage)");
		expect(functionSource('handleContextMenu')).toContain('shouldFetchPromotes(loreAvailable, message, roomKeep)');
	});

	test('a message this device has not opened yet is neither answered nor edited', () => {
		for (const [name, sink] of [['handleReply', 'onReply('], ['handleUtilityEdit', 'editText = ']]) {
			const body = functionSource(name);
			expect(body.indexOf('stillOpening('), name).toBeGreaterThan(-1);
			expect(body.indexOf('stillOpening('), name).toBeLessThan(body.indexOf(sink));
		}
	});

	test('manual translation asks before sending', () => {
		const body = functionSource('handleTranslate');
		const ask = body.indexOf('await mayTranslate(');
		expect(ask).toBeGreaterThan(-1);
		expect(body).toContain('reason: keepReasonFor(targetMessage, roomKeep)');
		expect(body).toContain('if (!allowed) return;');
		expect(ask).toBeLessThan(body.indexOf('requestTranslationDetailed('));
	});

	test('a translation goes once the message says something else', () => {
		expect(source).toContain('{@const translation = translationOf(translations[message.id], message.text)}');
		const body = functionSource('handleTranslate');
		expect(body).toContain('translationOf(translations[targetMessage.id], targetMessage.text)');
		// Two answers can come in the other order, also behind a press that took the translation away.
		expect(body.indexOf('translationTurn(targetMessage.id);')).toBeLessThan(body.indexOf('translations = rest;'));
		expect(body.indexOf('const isNewest = translationTurn(targetMessage.id);')).toBeGreaterThan(body.indexOf('if (!allowed) return;'));
		expect(body.match(/if \(isNewest\(\)\)/g)).toHaveLength(2);
		expect(readFileSync(new URL('./MessageItem.svelte', import.meta.url), 'utf8')).toContain("translationOf(autoTranslation, message.text || '')");
	});

	test('the room answer comes from the shared derivation and reaches the menu', () => {
		expect(source).toMatch(/\$: roomKeep = roomContentKeepReason\(activeChannelId, activeMessageChannel\?\.type \?\? null, \$e2eeStatusRevision\);/);
		expect(source).toMatch(/\$: if \(browser && activeChannelIsPrivateConversation && activeChannelId\) ensureE2eeStatus\(activeChannelId\);/);
		expect(source).toContain('{contextMenuKeepReason}');
		expect(functionSource('blockedForServerReadable')).toContain('serverReadableActionBlock(action, message, roomKeep)');
	});
});

describe('the rest of the kept-content plumbing', () => {
	const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');

	test('the menu receives the room answer from the overlays', () => {
		const overlays: any = parse(read('./message/MessageListOverlays.svelte'), { modern: true });
		const menu = JSON.stringify(overlays.fragment);
		expect(menu).toContain('"name":"roomKeepReason"');
		expect(read('./message/MessageListOverlays.svelte')).toContain('roomKeepReason={contextMenuKeepReason}');
	});

	test('a flow map in a kept message is not sent on from the map, which is what Forward does', () => {
		const content = read('./message/MessageContent.svelte');
		expect(content).toContain("mapKept = serverReadableActionBlock('forward', message, roomKeep)");
		expect(content.match(/use:flowMaps=\{\{[^}]*kept: mapKept[^}]*\}\}/g)).toHaveLength(content.match(/use:flowMaps/g)!.length);
		expect(read('./ReaderTabImpl.svelte')).toContain("kept: kept && (origin?.roomId ? forwardHint(kept) : $_('flow.kept_unknown'))");
		expect(read('../flow/FlowCard.svelte')).toContain('openFlowMaker({ source, kept: kept?.() })');
		expect(read('../flow/FlowMaker.svelte')).toMatch(/disabled=\{nothing \|\| !!kept\}[^>]*onclick=\{send\}/);
	});

	test('a kept long message opens in the Reader with remote media off', () => {
		expect(read('./message/MessageContent.svelte')).toMatch(/<LongMessagePreview[\s\S]*?\{keepReason\}[\s\S]*?\/>/);
		expect(read('./message/LongMessagePreview.svelte')).toContain('openPostInReader(message, text, room, { keepReason })');
		expect(read('../posts/openPost.ts')).toContain('remoteMedia: !options.keepReason');
		expect(read('./ReaderTabImpl.svelte')).toContain('{ remoteMedia: $readerSelection.remoteMedia !== false }');
	});
});

test('what is copied from a message under a cover keeps one, as a quote and as it is', () => {
	expect(functionSource('handleCopyQuote')).toContain('text: quoteSource(contextMenuMessage)');
	expect(functionSource('handleCopyText')).toContain('staysSpoiler(contextMenuMessage) ? coverLines(text) : text');
	expect(readFileSync(new URL('./message/MessageListOverlays.svelte', import.meta.url), 'utf8')).toContain('onCopyText={handleCopyText}');
	expect(source).toMatch(/const quoteSource = [^\n]*staysSpoiler\(message\) \? coverLines\(/);
});
