export default async ({ page, open }) => {
	await open.room('handbook');
	await page.locator('.wiki-contents-page').filter({ hasText: 'Start here' }).click({ button: 'right', position: { x: 180, y: 12 } });
	return page.locator('[role=menu]');
};
export const look = { margin: 90 };
