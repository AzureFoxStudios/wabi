export default async ({ page, open }) => {
	await open.chat('Nora Ellis');
	const kept = page.locator('.dm-header .dm-header-kept');
	const time = (name) => page.locator('[role="menu"]').getByText(name, { exact: true });
	await kept.click();
	await time('7 days').click();
	await kept.getByText('Kept 7 days').waitFor();
	await kept.click();
	// An open menu lays a clear sheet over the page, so the header is given back as a place and not as a part.
	return [await page.locator('.dm-header').boundingBox(), time('14 days')];
};
