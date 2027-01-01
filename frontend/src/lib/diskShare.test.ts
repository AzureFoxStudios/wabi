import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'bun:test';
import { readShare, shareTyped, USUAL_SHARE } from './diskShare';

test('reads the number as the server does', () => {
	expect(readShare({ percent: 20, changedBy: 1 })).toEqual({ percent: 20, damaged: false });
	for (const bad of [null, undefined, 'x', {}, { percent: 0 }, { percent: 101 }, { percent: '50' }]) expect(readShare(bad)).toEqual({ percent: USUAL_SHARE, damaged: true });
});

test('takes whole numbers from 1 to 100', () => {
	expect([1, 50, 100].map(shareTyped)).toEqual([1, 50, 100]);
	for (const bad of [0, 101, 2.5, null, undefined, '5', Number.NaN]) expect(shareTyped(bad)).toBeNull();
});

test('has the usual number of the server', () => {
	const server = readFileSync(join(import.meta.dir, '../../../core/crates/wabi-server/src/upload_share.rs'), 'utf8');
	expect(server).toContain(`DEFAULT: Self = Self { percent: ${USUAL_SHARE} };`);
	expect(server).toContain('(1..=100).contains(');
});
