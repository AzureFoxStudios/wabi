// The way to the picture of this change: node scripts/changes.mjs picture slides-in-your-language
import { create, open as openFile } from '../../frontend/scripts/office-files.mjs';

export const look = { as: 'mira' };
export default async ({ page, open }) => {
	await open.workspace('Present');
	await openFile(page, 'present', await create(page, 'present', 'ทริปเกาะ'));
	await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).setAppLocale('th'));
	await page.locator('.present-film [data-slide]').first().click({ button: 'right' });
	await page.getByRole('menu').last().waitFor();
	return page.locator('.wabi-workspace');
};
