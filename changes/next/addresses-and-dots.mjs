export default async ({ page, open }) => {
	await open.project('Board');
	await page.locator('[data-thing=card]').first().click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Open', exact: true }).click();
	await page.locator('.w-dialog__menu').click();
	return [page.locator('.project-card-dialog .w-dialog__title'), page.locator('[role=menu]')];
};
