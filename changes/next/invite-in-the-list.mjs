// The way to the picture of this change: node scripts/changes.mjs picture invite-in-the-list
export const look = { as: 'mira' };

export default async ({ page, open }) => {
	await open.room('general');
	await page.locator('.sb-invite').hover();
	return page.locator('.channel-sidebar').first();
};
