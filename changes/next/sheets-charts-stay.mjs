// The way to the picture of this change: node scripts/changes.mjs picture sheets-charts-stay
import { choose, create, open as openFile } from '../../frontend/scripts/office-files.mjs';

export default async ({ page, open }) => {
	await open.workspace('Sheets');
	const months = [['October', 410, 180], ['November', 380, 240], ['December', 520, 310], ['January', 295, 150]];
	await openFile(page, 'sheets', await create(page, 'sheets', 'The crew’s money', { A1: 'Month', B1: 'Food', C1: 'Trips', ...Object.fromEntries(months.flatMap((row, i) => row.map((text, c) => [`${'ABC'[c]}${i + 2}`, String(text)]))) }));
	await choose(page, 'A1:C5');
	await page.getByRole('button', { name: 'Chart', exact: true }).click();
	await page.getByRole('menuitem', { name: 'Bar chart' }).click();
	const chart = page.locator('.sheet-charts');
	await chart.locator('svg').first().waitFor();
	await chart.scrollIntoViewIfNeeded();
	return chart;
};
