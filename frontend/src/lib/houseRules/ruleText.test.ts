import { expect, test } from 'bun:test';
import { cutRules, rulesFromText, rulesToText } from './ruleText';

const plain = (text: string) => { const { rules, left } = cutRules(text); return { rules: rules.map(({ name, more }) => (more ? [name, more] : [name])), left }; };

test('numbers, with what follows after an empty line left out and named', () => {
	expect(plain('1. Be respectful: no insults.\n2. No spam\n3) Keep it in the right room - ask if unsure\n\nThanks!')).toEqual({
		rules: [['Be respectful', 'no insults.'], ['No spam'], ['Keep it in the right room', 'ask if unsure']], left: ['Thanks!']
	});
});
test('a heading from Discord, keycaps and bold', () => {
	expect(plain('# 📜 **Server rules**\n1️⃣ **Be kind**\nno insults\n2️⃣ __No ads__\n🔟 Have fun')).toEqual({
		rules: [['Be kind', 'no insults'], ['No ads'], ['Have fun']], left: ['📜 Server rules']
	});
});
test('"Rule 3:" and its Thai sister', () => {
	expect(plain('Rule 1: Be kind\nRule 2 - No spam').rules).toEqual([['Be kind'], ['No spam']]);
	expect(plain('ข้อ 1 สุภาพต่อกัน\nข้อ 2 ห้ามสแปม').rules).toEqual([['สุภาพต่อกัน'], ['ห้ามสแปม']]);
});
test('a number alone on its line, with the rule below it', () => {
	expect(plain('Rule 1\nBe kind\nAlways.\n\nRule 2\nNo spam').rules).toEqual([['Be kind', 'Always.'], ['No spam']]);
});
test('dots, dashes, and dots below a number', () => {
	expect(plain('- Be kind\n- No spam').rules).toEqual([['Be kind'], ['No spam']]);
	expect(plain('• Be kind\n• No spam').rules).toEqual([['Be kind'], ['No spam']]);
	expect(plain('1. Be kind\n- no insults\n- no piling on\n2. No spam').rules).toEqual([['Be kind', 'no insults\nno piling on'], ['No spam']]);
});
test('no marks: paragraphs, or a line each', () => {
	expect(plain('Be kind\nAlways.\n\nNo spam').rules).toEqual([['Be kind', 'Always.'], ['No spam']]);
	expect(plain('Be kind\nNo spam\nHave fun').rules).toEqual([['Be kind'], ['No spam'], ['Have fun']]);
});
test('a rule that begins with a number is no mark', () => {
	expect(plain('18 and older only\n2 warnings, then a ban').rules).toEqual([['18 and older only'], ['2 warnings, then a ban']]);
});
test('every word of a pasted text is in a rule or named as left out', () => {
	for (const text of ['Hello all\n\n1. One\n2. Two\nmore of two\n\nbye\nbye again', 'Intro\n- a thing\n- b thing\nend', '1.\n2. Two\n3. Three', 'One. Two. Three.\n\nFour']) {
		const { rules, left } = cutRules(text);
		const said = [...rules.flatMap((rule) => [rule.name, rule.more]), ...left].join(' ');
		for (const word of text.match(/\p{L}{2,}/gu) ?? []) expect(said).toContain(word);
	}
});
test('the text the server keeps comes back as the same list', () => {
	const rules = [{ name: 'Be kind', more: 'No insults.\nNo piling on.' }, { name: 'No *spam*, no [ads](x)', more: '' }, { name: '1. is not a mark', more: '- nor this' }, { name: '', more: '' }, { name: '', more: 'only more' }];
	const text = rulesToText(rules);
	expect(text.split('\n')[0]).toBe('1. **Be kind**  ');
	expect(rulesFromText(text)?.map(({ name, more }) => ({ name, more }))).toEqual([rules[0], rules[1], rules[2], { name: 'only more', more: '' }]);
	expect(rulesToText(Array.from({ length: 11 }, (_, at) => ({ name: `Rule ${at}`, more: 'x' }))).split('\n').at(-1)).toBe('    x');
});
test('a text somebody wrote by hand stays a text', () => {
	expect(rulesFromText('')).toEqual([]);
	for (const text of ['Be nice.', '1. One\n\n2. Two', '# Rules\n1. One', '2. Two', '1. *One*']) expect(rulesFromText(text)).toBeNull();
});
