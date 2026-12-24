import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { bannerKey, checkpointKey, projectHasRunning, readBotsPaused, runWaitNoteKey } from './projectAssistantQueue';

const read = (path: string) => readFileSync(join(import.meta.dir, path), 'utf8');
const texts = ['en', 'es', 'th'].map((locale) => JSON.parse(read(`../i18n/locales/${locale}.json`)).project_assistant);

test('only a clear yes reads as a pause', () => {
	expect(readBotsPaused({ botsPaused: true })).toBe(true);
	for (const other of [{}, { botsPaused: 'yes' }, null, undefined]) expect(readBotsPaused(other)).toBe(false);
});

test('a waiting request says what holds it up', () => {
	expect(projectHasRunning([{ status: 'queued' }, { status: 'running' }])).toBe(true);
	expect(projectHasRunning([])).toBe(false);
	const note = (status: string, paused: boolean, running: boolean) => runWaitNoteKey({ status }, paused, running)?.replace('project_assistant.', '') ?? null;
	expect(note('queued', true, true)).toBe('waiting_behind_running');
	expect(note('queued', false, true)).toBe('waiting_behind_running');
	expect(note('queued', true, false)).toBe('waiting_bots_paused');
	expect(note('running', true, true)).toBe('running_bots_paused');
	expect([note('queued', false, false), note('running', false, true), note('paused', true, false), note('completed', true, true)]).toEqual([null, null, null, null]);
	const own = (paused: boolean, running: boolean) => runWaitNoteKey({ status: 'queued', aiPaused: true }, paused, running)?.replace('project_assistant.', '');
	expect([own(false, false), own(true, false), own(false, true)]).toEqual(['waiting_ai_paused', 'waiting_bots_paused', 'waiting_behind_running']);
	expect(runWaitNoteKey({ status: 'running', aiPaused: true }, false, true)).toBeNull();
	expect(bannerKey(false, false)).toBeNull();
	expect(bannerKey(true, false)).not.toBe(bannerKey(true, true));
});

test('a run that was stopped because of who pays says so in the reader’s language', () => {
	const server = read('../../../../core/crates/wabi-server/src/bot_sponsor.rs');
	for (const name of ['WAITING', 'WAITING_UNREADABLE']) {
		const said = new RegExp(`const ${name}: &str = "([^"]+)"`).exec(server)![1];
		expect(texts[0][checkpointKey({ status: 'paused', checkpoint: said })!.split('.')[1]]).toBeTruthy();
		expect(checkpointKey({ status: 'queued', checkpoint: said })).toBeNull();
	}
	expect(checkpointKey({ status: 'paused', checkpoint: 'Paused by a project member' })).toBeNull();
});

test('the screen uses them and keeps its buttons', () => {
	const source = read('ProjectAssistant.svelte');
	for (const part of ['readBotsPaused(data)', 'projectHasRunning(runs)', 'runWaitNoteKey(run', 'bannerKey(botsPaused, readOnly)', 'checkpointKey(run)', 'pausedAi(members, Number(bot)) && !botsPaused', "project_assistant.cancel_run"]) expect(source).toContain(part);
	for (const word of ['waits', 'cancel', 'can start', 'worker program']) expect(texts[0].bots_paused_banner).toContain(word);
	for (const word of ['deleted', 'refused']) expect(texts[0].bots_paused_banner).not.toContain(word);
	expect(texts[0].waiting_behind_running).toContain('resumes, cancels or takes over');
	for (const key of ['bots_paused_banner', 'bots_paused_banner_readonly', 'waiting_bots_paused', 'running_bots_paused', 'waiting_behind_running', 'waiting_not_shared', 'waiting_for_person', 'waiting_unreadable', 'waiting_ai_paused', 'ai_paused_title', 'ai_paused_note', 'no_program_title', 'no_program_note'])
		expect(new Set(texts.map((text) => text[key] || '')).size).toBe(3);
});
