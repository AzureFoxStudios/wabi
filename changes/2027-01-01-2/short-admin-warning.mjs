// The way to the picture of this change: node scripts/changes.mjs picture short-admin-warning
export const look = { as: 'mira', before: 'e50a136f6' };

export default async ({ page, open }) => {
	await open.admin('Roles');
	await page.locator('.peer-row').waitFor();
	return page.locator('.community-roles');
};
