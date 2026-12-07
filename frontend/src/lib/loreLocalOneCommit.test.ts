import { describe, expect, test } from 'bun:test';
import { publishStaged, stageChange, type Change, type WorkspaceState } from './loreLocalChanges';

const change = (path: string, localHash: string | null): Change =>
	({ path, kind: localHash === null ? 'deleted' : 'added', localHash, remoteEtag: localHash === null ? 'old' : null, size: 1 }) as Change;

function run(changes: Change[], failAt = '') {
	const state = { version: 1, identity: 'x', baselines: {}, staged: {} } as unknown as WorkspaceState;
	for (const c of changes) state.staged[c.path] = stageChange(c);
	const calls: string[] = [];
	const done = publishStaged(state, changes, 'msg', {
		active: () => true,
		save: async () => {},
		commit: async () => { calls.push('commit'); },
		publish: async (stage) => {
			if (stage.path === failAt) throw new Error('boom');
			calls.push(stage.path);
			return { localHash: stage.localHash, remoteEtag: stage.localHash, pendingReview: false };
		}
	});
	return { state, calls, done };
}

describe('publishing as one commit', () => {
	test('stages every file, then commits once, deletions first', async () => {
		const r = run([change('a', '1'), change('b', '2'), change('gone', null)]);
		await r.done;
		expect(r.calls).toEqual(['gone', 'a', 'b', 'commit']);
		expect(Object.keys(r.state.staged)).toEqual([]);
	});
	test('a failure partway still commits what arrived and keeps the rest', async () => {
		const r = run([change('a', '1'), change('b', '2')], 'b');
		await expect(r.done).rejects.toThrow('boom');
		expect(r.calls).toEqual(['a', 'commit']);
		expect(Object.keys(r.state.staged)).toEqual(['b']);
	});
});
