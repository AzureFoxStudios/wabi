export default async ({ page, open }) => {
	await open.chat('Nora Ellis');
	const kept = page.locator('.dm-header .dm-header-kept');
	const time = (name) => page.locator('[role="menu"]').getByText(name, { exact: true });
	await kept.click();
	await time('7 days').click();
	await kept.getByText('Kept 7 days').waitFor();
	await kept.click();
	return [page.locator('.dm-header'), time('14 days')];
};
