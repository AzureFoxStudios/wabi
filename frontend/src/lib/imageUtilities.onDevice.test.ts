import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { staysOnDevice } from './imageUtilities';

test('a picture that is only on this device has no link to share, copy or search for', () => {
	expect(['data:image/png;base64,AA', 'blob:https://wabi.test/1', ' DATA:image/png,1'].every(staysOnDevice)).toBe(true);
	expect(['https://wabi.test/uploads/a.png', '/uploads/data:.png'].some(staysOnDevice)).toBe(false);
	const viewer = readFileSync(new URL('./components/ImageLightbox.svelte', import.meta.url), 'utf8');
	for (const action of ["id: 'link'", "id: 'search'"]) expect(viewer).toContain(`...(local ? [] : [{ ${action}`);
	expect(viewer).toMatch(/#if !local\}\{@render tool\(\$_\('messages\.viewer\.forward_share'/);
});
