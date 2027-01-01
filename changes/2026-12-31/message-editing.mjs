export const look = { phone: true, before: '15bb956de' };
export default async ({ page, open }) => {
	await open.room('game-night');
	await page.locator('.message', { hasText: 'there is always a lever' }).last().click({ button: 'right' });
	await page.getByRole('menuitem', { name: 'Edit message', exact: true }).first().click();
	return page.locator('.message', { has: page.locator('.edit-textarea') });
};
