export const look = { phone: true };
export default async ({ page, open }) => {
	await open.chat('Nora Ellis');
	await page.locator('.dm-header-more').click();
	const menu = page.getByRole('menu');
	await menu.getByRole('menuitem', { name: 'Delete conversation', exact: true }).waitFor();
	return menu;
};
