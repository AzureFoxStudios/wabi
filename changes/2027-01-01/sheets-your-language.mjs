// The way to the picture of this change: node scripts/changes.mjs picture sheets-your-language
import { choose, create, open as openFile } from '../../frontend/scripts/office-files.mjs';

export default async ({ page, open }) => {
	await open.workspace('Sheets');
	await openFile(page, 'sheets', await create(page, 'sheets', 'ทริปเกาะ', { A1: 'เรือ', B1: '38', A2: 'ที่พัก', B2: '126.5', A3: 'อาหาร', B3: '64' }));
	await page.evaluate(async () => (await import('/src/lib/i18n/index.ts')).setAppLocale('th'));
	await choose(page, 'B2');
	await page.getByRole('button', { name: 'เครื่องมือสเปรดชีตเพิ่มเติม', exact: true }).click();
	const menu = page.getByRole('menu').last();
	await menu.waitFor();
	return menu;
};
