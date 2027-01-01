// The way to the picture of this change: node scripts/changes.mjs picture phone-figures
export const look = { phone: true, as: 'mira', before: '18aec9c86' };

export default async ({ page, open }) => {
	await open.admin('Overview');
	return page.locator('.admin-home-card').filter({ has: page.locator('.admin-moderation-grid') });
};
