export const look = { as: 'mira' };
export default async ({ page, open }) => {
	await open.workspace('Documents');
	const { create, open: openFile } = await import('../../frontend/scripts/office-files.mjs');
	await openFile(page, 'documents', await create(page, 'documents', 'Game night rules'));
	await page.getByRole('button', { name: 'Share…', exact: true }).click();
	const share = page.getByRole('dialog', { name: /^Share / }), person = share.getByLabel('Person', { exact: true });
	await person.selectOption({ index: 1 });
	await share.getByRole('button', { name: 'Add person', exact: true }).click();
	await share.getByRole('button', { name: 'Share', exact: true }).click();
	await share.waitFor({ state: 'hidden' });
	await page.getByRole('button', { name: 'Review', exact: true }).click();
	const panel = page.locator('.workspace-reviews');
	for (const text of ['Who brings the dice?', 'Can we start at eight?']) {
		await panel.locator('textarea').fill(text);
		await panel.getByRole('button', { name: 'Comment', exact: true }).click();
		await panel.getByText(text, { exact: true }).waitFor();
	}
	await panel.getByRole('button', { name: 'Resolve', exact: true }).first().click();
	await panel.getByRole('button', { name: 'Reopen', exact: true }).waitFor();
	await page.setViewportSize({ width: page.viewportSize().width, height: 560 });
	return panel;
};
