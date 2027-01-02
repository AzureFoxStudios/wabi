import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';

const composer = readFileSync(new URL('./ChatComposer.svelte', import.meta.url), 'utf8');
const between = (from: string, to: string) => composer.slice(composer.indexOf(from), composer.indexOf(to));

// Files waiting in the card were thrown away when somebody took a photo or recorded a message.
test('a photo or recording joins the files that wait and never takes their place', () => {
	const captures = between('async function handlePhotoCapture(', 'function ensureEmojiPickerLoaded(');
	expect(captures).toContain('captureDraft(snapshotDraft(), file, forWabi(');
	expect(captures).toContain('selectedFiles = [...selectedFiles, file];');
	expect(captures).not.toContain('clearFilePreviews(');
	// The dialogs close themselves. Closing them after the upload threw away a recording begun meanwhile.
	expect(captures).not.toMatch(/showCameraCapture|showAudioRecorder/);
});

test('the upload sends what it was given, not what the field holds by then', () => {
	const upload = between('async function uploadDraft(', 'async function handlePhotoCapture(');
	expect(upload).not.toMatch(/selectedFiles|messageInput(?!:)|createAlbumFromUpload/);
});

test('Enter saves an edit before it sends the files beside it', () => {
	const submit = between('async function handleSubmit(', 'async function handleGifSelect(');
	expect(submit).toContain('if (hasFiles && !((editingMessage || corrected) && hasText)) {');
	expect(submit.indexOf('uploadSelectedFiles()')).toBeLessThan(submit.indexOf('editMessage('));
	expect(composer).toMatch(/const sendLabel = \$derived\(editingMessage && messageInput\.trim\(\) \? \$_\('common\.save'\)/);
});

test('files that are not going up stay in their card, and “Remove all” there leaves the ones that are', () => {
	expect(composer).toContain('const waitingPreviews = $derived(filePreviews.filter(({ file }) => !goingUp.includes(file)));');
	expect(composer).toContain('{#if waitingPreviews.length > 0}<FileUploadPreview filePreviews={waitingPreviews}');
	expect(composer).toContain('onCancelUpload={() => { waitingFiles.forEach(removeFile); noAlbum(); }}');
	expect(between('async function uploadDraft(', 'function stopUpload(')).toContain('goingUp = submitted.files;');
});

// `/poll Where do we eat?` went out as the caption of the GIF somebody picked next.
test('`/poll` is not the caption of a GIF: that line gets its form, and stays in the field until the form is there', () => {
	expect(composer).toContain('const forWabi = (typed: string) => isForWabi(typed, ');
	const gif = between('async function handleGifSelect(', 'async function sendSticker(');
	expect(gif).toContain('!forWabi(typed)');
	// A field of its own for captions holds no commands, and an edit is no new message.
	expect(gif).toContain('const pollCommand = gifCaptionerEnabled && !dedicatedCaption && !editingMessage ? readPollCommand(typed) : null;');
	expect(gif).toContain('if (pollCommand && messageInput === submittedInput) void addPoll(pollCommand.question, messageInput);');
});

// A bot's command is a message, so it may be a caption. Asked first, a bot could have taken `/poll` along.
test('`/poll` opens its form before a bot, a file or a command of the room gets the line', () => {
	expect(composer).toContain('const forWabi = (typed: string) => isForWabi(typed, userHasModeratorTools($currentUser), botCommands);');
	const submit = between('async function handleSubmit(', 'async function handleGifSelect(');
	const order = ['readPollCommand(typed)', 'await addPoll(pollCommand.question, messageInput);', 'isForABot(typed, botCommands)', 'readSettingsCommand(typed)', 'readRoomLine(typed, ', 'uploadSelectedFiles()'].map((step) => submit.indexOf(step));
	expect(order).not.toContain(-1);
	expect(order).toEqual([...order].sort((a, b) => a - b));
});
