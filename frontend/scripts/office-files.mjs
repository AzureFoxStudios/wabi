// For browser checks of the office tools: files made by the app's own code, and a hand in the grid.
/** Opens a file the way its link does. */
export async function open(page, tool, { id, title }) {
	await page.evaluate(async ([tool, id]) => { (await import('/src/lib/workspaces/bridge.ts')).openWorkspace(tool, { id }); }, [tool, id]);
	const editor = page.locator(`[data-workspace-tool="${tool}"] .wabi-workspace`), on = page.getByRole('button', { name: /^Turn on (Sheets|Present)$/ });
	await editor.or(on).first().waitFor({ timeout: 60_000 });
	if (await on.isVisible()) await on.click();
	await editor.waitFor();
	await page.waitForFunction((title) => document.querySelector('.oeh-title')?.value === title, title);
}
/** A new private file of this person, made by the app's own code. `cells` of a spreadsheet: what somebody typed, like { A1: '5' }; two entries in a list are two people's, at the same moment. */
export const create = (page, tool, title, cells = {}) => page.evaluate(async ([tool, title, cells]) => {
	const [{ captureScope }, { createArtifact }] = await Promise.all([import('/src/lib/workspaces/bridge.ts'), import('/src/lib/workspaces/session.ts')]);
	const model = tool === 'documents' ? null : await import(/* @vite-ignore */ `/src/lib/workspaces/${tool}/model.ts`);
	const file = await createArtifact(await captureScope(), tool === 'documents' ? 'document' : tool, title, (doc) => {
		const data = doc.getMap('data');
		model?.initialize(data);
		if (!Object.keys(cells).length) return;
		const { id, value: sheet } = model.orderedSheets(data)[0], rows = model.axes(sheet, 'rows'), columns = model.axes(sheet, 'columns');
		for (const [name, typed] of Object.entries(cells)) for (const input of [typed].flat()) model.setCell(data, id, rows[Number(name.slice(1)) - 1].id, columns[name.charCodeAt(0) - 65].id, input, 'fixture', undefined, []);
	}, tool === 'documents' ? 'markdown' : 'native');
	const { id } = file;
	await file.close();
	return { id, title };
}, [tool, title, cells]);
export const choose = async (page, cell) => { const name = page.locator('.sheet-formula__name'); await name.fill(cell); await name.press('Enter'); };
export const type = async (page, cell, text) => { await choose(page, cell); const bar = page.locator('.sheet-formula__input'); await bar.fill(text); await bar.press('Enter'); };
export const cell = (page, name) => page.locator(`.sheet-grid tbody tr[aria-rowindex="${Number(name.slice(1)) + 1}"] td`).nth(name.charCodeAt(0) - 65);
export const shows = (page, name, text) => cell(page, name).getByText(text, { exact: true }).waitFor({ timeout: 30_000 });
