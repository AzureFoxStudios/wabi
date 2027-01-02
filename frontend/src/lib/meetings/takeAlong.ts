/** A meeting as plain text that any other program reads (Markdown): what is left when its time in Wabi is up. */
export interface Words { title: string; when: string; place: string; note: string; people: { label: string; names: string }[] }

export const takeAlongText = ({ title, when, place, note, people }: Words): string =>
	[`# ${title.replace(/\s+/g, ' ').trim()}`, [when, place].filter(Boolean).join('  \n'), note.trim(), people.map(({ label, names }) => `- ${label}: ${names}`).join('\n')].filter(Boolean).join('\n\n') + '\n';
