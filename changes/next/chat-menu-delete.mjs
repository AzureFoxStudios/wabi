export const look = { phone: true };
export default async ({ page, open }) => {
	await open.chat('Nora Ellis');
	await page.locator('.dm-header-more').click();
	// The whole sheet: the name on top stands outside the list of rows.
	const sheet = page.locator('.menu-sheet');
	await sheet.getByRole('menuitem', { name: 'Delete conversation', exact: true }).waitFor();
	return sheet;
};
