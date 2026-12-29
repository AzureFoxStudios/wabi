// The project strip has direct destinations and two menus. A menu shows its current page.
export async function view(tab, name) {
	const strip = tab.locator('.project-tabs');
	const groups = [['Project tools', 'Decisions', 'Reviews', 'Workroom', 'Automations', 'Connections'], ['Resources', 'Wiki', 'Forum', 'Gallery']];
	const group = groups.find(names => names.includes(name));
	if (!group) return strip.getByRole('button', { name, exact: true }).click();
	await strip.getByRole('button', { name: new RegExp('^(' + group.join('|') + ')$') }).click();
	await tab.getByRole('menuitemradio', { name, exact: true }).click();
}
