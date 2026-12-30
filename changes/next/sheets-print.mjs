// The way to the picture of this change: node scripts/changes.mjs picture sheets-print
import { choose, create, open as openFile } from '../../frontend/scripts/office-files.mjs';

export default async ({ page, open }) => {
	await open.workspace('Sheets');
	await openFile(page, 'sheets', await create(page, 'sheets', 'What the reef trip cost', { A1: 'What', B1: 'Paid', A2: 'Ferry', B2: '38', A3: 'Hostel', B3: '126.5', A4: 'Boat', B4: '240', A5: 'All of it', B5: '=SUM(B2:B4)' }));
	await choose(page, 'B5');
	await page.getByRole('button', { name: 'Sheets options', exact: true }).click();
	const row = page.getByRole('menuitem', { name: /^Print or save as PDF/ });
	await row.hover();
	return [page.locator('.oeh-title'), page.getByRole('menu').last()];
};
