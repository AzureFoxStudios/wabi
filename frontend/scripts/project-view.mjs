// The project strip has its pages and two menus. Where the row is tight the menus are one "More", which can hold pages
// too. A menu wears the name of its open page. A page with something begun on it says "Draft".
export const MENUS = [['Project tools', 'Decisions', 'Reviews', 'Workroom', 'Automations', 'Connections'], ['Resources', 'Wiki', 'Forum', 'Gallery']];
export async function view(tab, name) {
	const strip = tab.locator('.project-tabs');
	const group = MENUS.find(names => names.includes(name));
	const page = strip.locator('button:not(.view-group)').filter({ hasText: new RegExp(`^\\s*${name}\\s*$`) });
	const menu = strip.locator('.view-group');
	await menu.first().waitFor();
	// A panel that closes makes room, and then one menu becomes two.
	for (let before = 0; before !== await menu.count();) { before = await menu.count(); await tab.waitForTimeout(150); }
	if (!group && (await page.count() || await menu.count() !== 1)) return page.click();
	await (await menu.count() === 1 ? menu : menu.filter({ hasText: new RegExp('^\\s*(' + group.join('|') + ')\\s*$') })).click();
	await tab.getByRole('menuitemradio', { name: new RegExp(`^${name}( Draft)?$`) }).click();
}
