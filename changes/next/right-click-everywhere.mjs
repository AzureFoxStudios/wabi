export default async ({ page, open }) => {
	await open.room('handbook');
	const row = page.locator('.wiki-contents-page').filter({ hasText: 'Start here' });
	await row.click({ button: 'right', position: { x: 180, y: 12 } });
	return [row, page.locator('[role=menu]')];
};
