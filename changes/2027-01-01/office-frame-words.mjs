// The way to the picture of this change: node scripts/changes.mjs picture office-frame-words
import { create, open as openFile } from '../../frontend/scripts/office-files.mjs';

export default async ({ page, open }) => {
	await open.workspace('Sheets');
	await openFile(page, 'sheets', await create(page, 'sheets', 'ทริปเกาะ', { A1: 'เรือ', B1: '38' }));
	await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).setAppLocale('th'));
	await page.getByRole('button', { name: 'แชร์…', exact: true }).click();
	return page.getByRole('dialog').last();
};
