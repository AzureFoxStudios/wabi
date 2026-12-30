// The project strip has direct destinations and two menus, which are one "More" where the row is tight. A menu shows its current page.
export const MENUS = [['Project tools', 'Decisions', 'Reviews', 'Workroom', 'Automations', 'Connections'], ['Resources', 'Wiki', 'Forum', 'Gallery']];
export async function view(tab, name) {
	const strip = tab.locator('.project-tabs');
	const group = MENUS.find(names => names.includes(name));
	if (!group) return strip.getByRole('button', { name, exact: true }).click();
	const words = await strip.evaluate(node => node.classList.contains('folded')) ? ['More', ...MENUS.flat()] : group;
	await strip.getByRole('button', { name: new RegExp('^(' + words.join('|') + ')$') }).click();
	await tab.getByRole('menuitemradio', { name, exact: true }).click();
}
