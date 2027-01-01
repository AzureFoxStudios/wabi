export default async ({ page, open }) => {
	await open.room('Loud Room');
	await page.locator('.call-dock').getByRole('button', { name: 'Record', exact: true }).click();
	// The open menu lies over everything else, so the call bar is given as a place.
	return [page.getByRole('menu'), await page.locator('.call-dock').boundingBox()];
};
