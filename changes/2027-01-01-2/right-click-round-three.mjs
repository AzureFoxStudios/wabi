export default async ({ page, open }) => {
	await open.room('sketches');
	await page.locator('.gallery-card[aria-label="Open lantern-lake.webp"]').last().click({ button: 'right', position: { x: 60, y: 60 } });
	return page.locator('[role=menu]');
};
export const look = { as: 'theo', margin: 90 };
