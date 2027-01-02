/** Theo sits down in the Lounge, in a small window. Nora and Jun are there already, on computers of their own: all of them make their keys, as everybody's apps do. */
export const look = { width: 560, height: 480 };
export default async ({ page, open, visit }) => {
	for (const who of ['nora', 'jun']) await (await visit(who)).open.room('Lounge');
	await open.room('Lounge');
	await page.locator('.call-lock-line').getByText('Experimental encryption', { exact: true }).waitFor();
	const faces = page.locator('.media-tile, .cstage-person');
	await faces.nth(2).waitFor();
	return [page.locator('.call-head'), faces.nth(2)];
};
