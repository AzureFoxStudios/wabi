// The project strip has direct destinations and two menus, which are one "More" where the row is tight. A menu shows its current page.
export async function view(tab, name) {
	const strip = tab.locator('.project-tabs');
	const groups = [['Project tools', 'Decisions', 'Reviews', 'Workroom', 'Automations', 'Connections'], ['Resources', 'Wiki', 'Forum', 'Gallery']];
	const group = groups.find(names => names.includes(name));
	if (!group) return strip.getByRole('button', { name, exact: true }).click();
	const words = await strip.evaluate(node => node.classList.contains('folded')) ? ['More', ...groups.flat()] : group;
	await strip.getByRole('button', { name: new RegExp('^(' + words.join('|') + ')$') }).click();
	await tab.getByRole('menuitemradio', { name, exact: true }).click();
}
