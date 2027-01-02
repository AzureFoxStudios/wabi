/** Theo calls his group in a small window. Nora and Jun pick up on computers of their own: all of them make their keys, as everybody's apps do. */
export const look = { width: 560, height: 440 };
export default async ({ page, open, visit }) => {
	const others = [await visit('nora'), await visit('jun')];
	await open.chat('Secret level');
	await page.getByRole('button', { name: 'Conversation actions' }).click();
	await page.getByRole('menuitem', { name: 'Call Secret level', exact: true }).click();
	for (const one of others) await one.page.locator('.incoming-call-modal').getByRole('button', { name: 'Answer', exact: true }).click();
	await page.getByRole('region', { name: /Secret level/ }).getByRole('button', { name: 'Open', exact: true }).click();
	const line = page.locator('.call-lock-line');
	await line.getByText('Experimental encryption', { exact: true }).waitFor();
	const faces = page.locator('.media-tile, .cstage-person');
	await faces.nth(2).waitFor();
	return [page.locator('.call-head'), faces.nth(2)];
};
