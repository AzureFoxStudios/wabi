export default async ({ page, open }) => {
	await open.project('Board');
	await page.locator('[data-thing=card] [data-thing-link], [data-thing=card] button').first().click();
	await page.locator('.w-dialog__menu').click();
	return [page.locator('.project-card-dialog .w-dialog__head'), page.locator('[role=menu]')];
};
