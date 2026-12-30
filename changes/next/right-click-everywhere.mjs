export default async ({ page, open }) => {
	await open.room('handbook');
	const row = page.locator('[data-thing="wiki_page"][role=treeitem]').nth(1);
	await row.click({ button: 'right' });
	return [row, page.locator('[role=menu]')];
};
