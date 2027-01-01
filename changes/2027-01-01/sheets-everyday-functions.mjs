// The way to the picture of this change: node scripts/changes.mjs picture sheets-everyday-functions
import { choose, create, open as openFile } from '../../frontend/scripts/office-files.mjs';

export default async ({ page, open }) => {
	await open.workspace('Sheets');
	const who = ['Nora', 'Sofia', 'Nora', 'Theo', 'Sofia', 'Nora'], what = [12, 30, 8, 15, 22, 40];
	await openFile(page, 'sheets', await create(page, 'sheets', 'Who paid', {
		A1: 'Who', B1: 'Paid', D1: 'Together', ...Object.fromEntries(who.flatMap((name, i) => [[`A${i + 2}`, name], [`B${i + 2}`, String(what[i])]])),
		D2: '=SORT(UNIQUE(A2:A7))', E2: '=SUMIF(A2:A7,D2,B2:B7)', E3: '=SUMIF(A2:A7,D3,B2:B7)', E4: '=SUMIF(A2:A7,D4,B2:B7)'
	}));
	await choose(page, 'D2');
	return [page.locator('.sheet-formula__name'), page.locator('.sheet-grid tbody tr[aria-rowindex="9"] td').nth(4)];
};
