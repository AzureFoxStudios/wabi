export default async ({ page, open }) => {
	await open.room('handbook');
	await page.locator('.wiki-contents-page').filter({ hasText: 'Start here' }).click({ button: 'right', position: { x: 4, y: 26 } });
	return page.locator('[role=menu]');
};
export const look = { as: 'mira', margin: 90 }; // she may delete the page
