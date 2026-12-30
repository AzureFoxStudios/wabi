export default async ({ page, open }) => {
	await open.project('Calendar');
	return page.locator('.pcal');
};
