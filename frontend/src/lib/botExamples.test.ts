import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { exampleFile, filledExample } from './botExamples';

const file = (name: string) => readFileSync(new URL(`../../../examples/bots/${name}`, import.meta.url), 'utf8');

test('the page shows the same programs as examples/bots', () => {
	for (const language of ['js', 'py'] as const) {
		// Changed one? Copy its text into PROGRAMS in botExamples.ts, with \ ` and ${ written as \\ \` and \${.
		expect(filledExample(language, '{{SERVER}}', '{{KEY}}')).toBe(file(exampleFile(language)));
	}
});

test('address and key are filled in, once each and between the quotes', () => {
	for (const language of ['js', 'py'] as const) {
		const program = filledExample(language, 'https://wabi.example', 'wbt_$&abc');
		expect(program).toContain('https://wabi.example');
		expect(program).toContain('wbt_$&abc');
		expect(program).not.toContain('{{');
		expect(filledExample(language, `https://x'"\\\n;evil()`, 'k')).toContain('https://x;evil()');
	}
});
