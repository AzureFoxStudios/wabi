/** Theo calls Nora in a small window, and she picks up on her own computer: both make their keys, as everybody's apps do. */
export const look = { width: 560, height: 470 };
export default async ({ page, open, visit }) => {
	const nora = await visit('nora');
	await open.chat('Nora Ellis');
	await page.getByRole('button', { name: 'Conversation actions' }).click();
	await page.getByRole('menuitem', { name: 'Call Nora Ellis', exact: true }).click();
	await nora.page.locator('.incoming-call-modal').getByRole('button', { name: 'Answer', exact: true }).click();
	await page.getByRole('region', { name: 'Call with Nora Ellis' }).getByRole('button', { name: 'Open', exact: true }).click();
	const line = page.locator('.call-lock-line');
	await line.getByText('Experimental encryption', { exact: true }).waitFor();
	const faces = page.locator('.media-tile, .cstage-person');
	await faces.nth(1).waitFor();
	return [page.locator('.call-head'), faces.nth(1)];
};
