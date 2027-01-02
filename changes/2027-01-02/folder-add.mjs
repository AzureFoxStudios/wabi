export const look = { as: 'mira' };
export default async ({ page, open }) => {
	await open.rooms();
	const list = page.locator('.channel-sidebar');
	return [list.locator('.sb-sec').first(), list.locator('.category-channels').last()];
};
