// The way to the picture of this change: node scripts/changes.mjs picture sheets-type-days-and-money
import { choose, create, open as openFile, type } from '../../frontend/scripts/office-files.mjs';

export default async ({ page, open }) => {
	await open.workspace('Sheets');
	await openFile(page, 'sheets', await create(page, 'sheets', 'The trip', { A1: 'What', B1: 'When', C1: 'At', D1: 'Costs' }));
	for (const [row, ...cells] of [[2, 'Ferry', '12/30/2026', '7:45', '$38'], [3, 'Hostel', '12/30/2026', '14:00', '$126.5'], [4, 'Boat to the reef', '12/31/2026', '9:30', '$1,240'], [5, 'Tip for the crew', '12/31/2026', '16:15', '5%'], [7, 'All of it', '', '', '=SUM(D2:D4)*(1+D5)']]) {
		for (const [c, text] of cells.entries()) if (text) await type(page, `${'ABCD'[c]}${row}`, text);
	}
	await choose(page, 'D7');
	return [page.locator('.sheet-formula__name'), page.locator('.sheet-grid tbody tr[aria-rowindex="10"] td').nth(4)];
};
