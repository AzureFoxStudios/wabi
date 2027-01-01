import { expect, spyOn, test } from 'bun:test';
import { parseStructure, runMathRecognitionTests } from './mathRecognition';

test('what is written by hand is read as the formula it is', () => {
	const said: string[] = [], log = spyOn(console, 'log').mockImplementation((line: string) => void said.push(line));
	const { pass, fail } = runMathRecognitionTests();
	log.mockRestore();
	expect(said.filter((line) => line.startsWith('FAIL'))).toEqual([]);
	expect([pass > 10, fail]).toEqual([true, 0]);
});

test('an integral keeps the letter it runs over', () => {
	const letter = (symbolId: string, x: number) => ({ symbolId, latex: symbolId, bbox: { x, y: 30, width: 30, height: 50 }, confidence: 1 });
	const over = (name: string) => parseStructure([{ symbolId: '∫', latex: '\\int', bbox: { x: 0, y: 10, width: 25, height: 80 }, confidence: 1 }, letter('x', 40), letter('d', 90), letter(name, 130)]);
	expect(['x', 't', 'y'].map(over)).toEqual(['\\int x \\,dx', '\\int x \\,dt', '\\int x \\,dy']);
});
