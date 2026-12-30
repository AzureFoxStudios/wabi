// The way to the picture of this change: node scripts/changes.mjs picture sheets-excel-files
import { fileURLToPath } from 'node:url';
import { cell, choose } from '../../frontend/scripts/office-files.mjs';

export default async ({ page, open }) => {
	await open.workspace('Sheets');
	const input = page.locator('.sheets-library input[type="file"]'), on = page.getByRole('button', { name: 'Turn on Sheets' });
	await input.or(on).first().waitFor({ state: 'attached' });
	if (await on.isVisible()) await on.click();
	await input.setInputFiles(fileURLToPath(new URL('../../frontend/scripts/fixtures/household.xlsx', import.meta.url)));
	await page.getByRole('button', { name: 'Open as a private spreadsheet', exact: true }).click();
	await page.locator('.sheet-grid').waitFor();
	await choose(page, 'E7');
	await page.locator('.sheet-grid').evaluate((grid) => { grid.scrollLeft = 0; });
	return [cell(page, 'A1'), cell(page, 'E9')];
};
