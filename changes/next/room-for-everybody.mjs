export const look = { as: 'mira' };

export default async ({ page, open }) => {
	await open.admin('Storage');
	return page.locator('#disk-share');
};
