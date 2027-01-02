import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { filledExample } from './botExamples';

test('the page shows the same programs as examples/bots', () => {
	const js = readFileSync(new URL('../../../examples/bots/dice.mjs', import.meta.url), 'utf8');
	const py = readFileSync(new URL('../../../examples/bots/dice.py', import.meta.url), 'utf8');
	expect(filledExample('js', '{{SERVER}}', '{{KEY}}')).toBe(js);
	expect(filledExample('py', '{{SERVER}}', '{{KEY}}')).toBe(py);
	expect(filledExample('js', 'https://wabi.example', 'wbt_abc')).toContain('https://wabi.example');
	expect(filledExample('js', 'https://wabi.example', 'wbt_abc')).toContain('wbt_abc');
	expect(filledExample('js', 'https://wabi.example', 'wbt_abc')).not.toContain('{{');
});
