import { expect, mock, test } from 'bun:test';
import { get } from 'svelte/store';

const shown: string[] = [];
mock.module('./layoutStore', () => ({ layoutStore: { showAdminCenterStage: () => shown.push('admin') } }));
const { adminSection, openOwnerSetup, ownerSetup } = await import('./adminNavigationState');

test('opening it goes to the Admin area, over the Rules overview', () => {
	for (const why of ['first', 'again'] as const) {
		ownerSetup.set('closed');
		openOwnerSetup(why);
		expect([get(ownerSetup), get(adminSection), shown.pop()]).toEqual([why, 'rules', 'admin']);
	}
	ownerSetup.set('closed');
});
