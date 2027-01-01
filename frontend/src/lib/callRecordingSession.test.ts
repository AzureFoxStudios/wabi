import { expect, mock, test } from 'bun:test';

mock.module('./addonInventory', () => ({ hasAddonCapability: async () => false, capabilityToPluginRecord: () => null, fetchPluginInventory: async () => [], resetAddonCapabilityCache: () => {} })); // looks for the add-ons in the way of the build
const { NothingRecorded } = await import('./callRecordingFile');
const { CallRecordingSession } = await import('./callRecordingSession');

const whole = (id: string) => async () => ({ file: { id }, keep: {} });
const fails = (error: Error) => async () => { throw error; };
/** Only what the end of a recording looks at. */
const finish = (...ends: (() => Promise<unknown>)[]) =>
	CallRecordingSession.prototype.finish.call({ startedAt: 1, files: new Map(ends.map((end, index) => [String(index), { finish: end }])) } as never);

test('the recording comes first, and says when it is only single voices', async () => {
	const all = await finish(whole('all'), whole('mic'));
	expect([all.files.map((file) => file.id), all.onlyVoices]).toEqual([['all', 'mic'], false]);
	const voices = await finish(fails(new NothingRecorded()), whole('mic'));
	expect([voices.files.map((file) => file.id), voices.onlyVoices]).toEqual([['mic'], true]);
});

test('nothing at all, or a recording that broke, is no recording', async () => {
	expect(finish(fails(new NothingRecorded()), fails(new NothingRecorded()))).rejects.toBeInstanceOf(NothingRecorded);
	expect(finish(fails(new Error('broke')), whole('mic'))).rejects.toThrow('broke');
});
