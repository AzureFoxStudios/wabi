import { expect, test } from 'bun:test';
import { withoutComments } from './withoutComments';

test('comments go, and code on the same line stays', () => {
	for (const comment of ['// load()', '\t// load()', '/* load()', '/* load() */', ' * load()', ' */', '/** load()', ' *', ' **/']) {
		expect([comment, withoutComments(comment).includes('load')]).toEqual([comment, false]);
	}
	for (const code of ['/* old */ load()', ' */ load()', ' * old */ load()', '<!-- old --> load()', '\t*load() {}', 'load() // old', "accept('image/*'); load(); accept('*/*')"]) {
		expect([code, withoutComments(code).includes('load()')]).toEqual([code, true]);
	}
	expect(withoutComments('/*\n * a\n */ load();\nrest();')).toContain('load();\nrest();');
});
