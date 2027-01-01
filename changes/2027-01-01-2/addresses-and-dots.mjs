export default async ({ page, open }) => {
	await open.project('Board');
	await page.locator('[data-thing=card]').first().click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Open', exact: true }).click();
	await page.locator('.w-dialog__menu').click();
	return page.locator('[role=menu]');
};
export const look = { margin: 110 }; // the head of the card with the dots
