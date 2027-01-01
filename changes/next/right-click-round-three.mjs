export default async ({ page, open }) => {
	await open.room('art');
	await page.locator('.work').first().click({ button: 'right', position: { x: 60, y: 60 } });
	return page.locator('[role=menu]');
};
export const look = { as: 'theo', margin: 90 };
