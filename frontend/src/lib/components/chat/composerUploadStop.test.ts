import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import en from '../../i18n/locales/en.json';
import es from '../../i18n/locales/es.json';
import th from '../../i18n/locales/th.json';

// The upload row had words, a count and a line, and no way to stop. Stop is offered while the
// bytes are going up; it cancels the request, posts nothing and leaves the files selected.

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
const composer = read('./ChatComposer.svelte');
const upload = composer.slice(composer.indexOf('async function uploadSelectedFiles()'), composer.indexOf('async function handlePhotoCapture('));

describe('composer upload: Stop', () => {
	test('the progress row ends with Stop while the upload can still be stopped', () => {
		const progress = composer.slice(composer.indexOf('<div class="composer__progress">'), composer.indexOf('<input type="file"'));
		expect(progress).toContain("{#if uploadStopState !== 'none'}<button type=\"button\" class=\"w-btn w-btn--sm composer__progress-stop\"");
		expect(progress).toContain("aria-label={$_('chat.upload.stop_label')}");
		expect(progress).toContain("disabled={uploadStopState === 'stopping'}");
		expect(progress).toContain("onclick={stopUpload}>{$_('chat.upload.stop')}</button>");
	});

	test('Stop reaches the request in flight, and a stopped upload never posts a message', () => {
		expect(upload).toContain('const stop = new AbortController();');
		expect(upload).toContain('const uploadCurrent = () => operationCurrent() && !stop.signal.aborted;');
		expect(upload).toContain('isCurrent: uploadCurrent, signal: stop.signal });');
		// A Stop that lands as the last byte finishes still stops: the check sits before the send.
		const stopped = upload.indexOf("if (stop.signal.aborted) throw new Error('Upload stopped');");
		expect(stopped).toBeGreaterThan(-1);
		expect(stopped).toBeLessThan(upload.indexOf('draftOwner.beginSend()'));
		// Once the message is being handed off there is nothing left to stop, so Stop is withdrawn.
		const withdrawn = upload.indexOf("uploadStopState = 'none';");
		expect(withdrawn).toBeGreaterThan(stopped);
		expect(withdrawn).toBeLessThan(upload.indexOf('draftOwner.beginSend()'));
	});

	test('a stopped upload says so in its own words, not as a failure', () => {
		expect(upload).toContain("else if (stop.signal.aborted) { showToast($_('chat_composer.upload_stopped'), 'info');");
		expect(upload).toContain("else { console.error('Upload error:', error); showToast($_('chat_composer.upload_failed'), 'error'); }");
		expect(upload).toContain("finally { isUploading = false; uploadStop = null; uploadStopState = 'none';");
	});

	test('every locale has the words, and they say what is true about the server', () => {
		for (const locale of [en, es, th]) {
			for (const key of ['stop', 'stop_label', 'stopping'] as const) expect(typeof locale.chat.upload[key]).toBe('string');
			expect(typeof locale.chat_composer.upload_stopped).toBe('string');
		}
		expect(en.chat.upload.stop).toBe('Stop');
		expect(en.chat.upload.stop_label).toBe('Stop upload');
		// Nothing is posted, the selection stays, and the bytes already sent are not claimed gone.
		expect(en.chat_composer.upload_stopped).toBe('Upload stopped. Nothing was posted, and your files are still selected. What was already sent stays on the server.');
	});
});
