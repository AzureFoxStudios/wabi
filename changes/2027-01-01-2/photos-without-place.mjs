export const look = { height: 560 };
export default async ({ page, open }) => {
	await open.settings('Privacy & security', 'Files & galleries');
	return page.locator('.settings-block').filter({ hasText: 'Take the place out of photos I send' });
};
