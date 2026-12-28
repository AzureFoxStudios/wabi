/** One kind called Project. Whether it keeps files is a checkbox, not a second kind. */
import { expect, test } from 'bun:test';
import { registerSvelteServerPlugin } from '../../../../test/svelteServerPlugin';

registerSvelteServerPlugin();
(await import('$lib/i18n')).initI18n();
const { render } = await import('svelte/server');
const { default: Form } = await import('./CreateChannelForm.svelte');
const nothing = () => {};
const html = (newChannelType: string, loreAvailable: boolean, more: object = {}): string => render(Form as never, { props: {
	showCreateInput: true, canCreate: true, newChannelName: '', newChannelDescription: '', newChannelType, loreAvailable,
	onNameChange: nothing, onDescriptionChange: nothing, onTypeChange: nothing, onSubmit: nothing, ...more
} } as never).body;
const radios = (shown: string): string[] => shown.match(/<input[^>]*name="create-channel-kind"[^>]*>/g) ?? [];
const files = (shown: string) => /create-files[\s\S]*?(<input[^>]*>)/.exec(shown)?.[1];

test('a project with files and one without are the same kind', () => {
	for (const type of ['lore', 'planning']) {
		const shown = html(type, true);
		expect(radios(shown).filter((radio) => radio.includes('checked')).map((radio) => /value="(\w+)"/.exec(radio)?.[1])).toEqual(['planning']);
		expect(shown).not.toContain('value="lore"');
		expect(files(shown)?.includes('checked')).toBe(type === 'lore');
	}
});

test('without the Lore add-on the files say why they cannot be had', () => {
	const shown = html('planning', false);
	expect(files(shown)).toContain('disabled');
	expect(shown).toContain('Needs the Lore add-on');
	// Asked for with files before the server answered: it can still be unticked.
	expect(files(html('lore', false))).not.toContain('disabled');
});

test('other kinds are not asked about files', () => {
	expect(files(html('text', true))).toBeUndefined();
});

test('a picked rank stands above the search and says how to take it off', () => {
	const shown = html('text', true, { access: { minRole: 'admin', roleIds: [] } });
	expect(shown).toContain('aria-label="Remove Admins and owner"');
	expect(shown).toContain('role="combobox"');
	expect(html('text', true)).toContain('All signed-in accounts');
	// Welcome and folders have rules of their own.
	expect(html('reception', true)).not.toContain('pick__find');
});

test('a spoiler channel hides its own switch; the box is still there', () => {
	expect(html('text', true, { forceSpoiler: true })).toMatch(/spoiler-switch--on[\s\S]*?<input[^>]*checked/);
	expect(html('text', true)).not.toContain('spoiler-switch--on');
});
