import { expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { amountForRoute, type RoutePreset } from './paymentSheetHelpers';

const read = (file: string) => readFileSync(new URL(file, import.meta.url), 'utf8');

// The sheet asked for its data in effects that waited for the answers: where the line refused them, it
// asked again without end. One effect per opening, and it depends on nothing it changes.
test('the payment sheet asks for its data once, as it opens', () => {
	const effects = [...read('./PaymentSheetImpl.svelte').matchAll(/\$effect\(\(\) => \{\n([^]*?)\n\t\}\);/g)].map((match) => match[1]);
	for (const ask of ['loadProviders()', 'refreshAccessStatus()', 'loadPaymentAccountLinks()']) {
		const asking = effects.filter((body) => body.includes(ask));
		expect(asking).toHaveLength(1);
		expect(asking[0]).toMatch(/if \(!isOpen\) return;\s*untrack\(/);
	}
});

test('a chat opens without the payment sheet, and says so when it cannot be loaded', () => {
	expect(read('./loadSheet.ts')).toContain("await import('./PaymentSheet.svelte')");
	expect(read('./ConversationPayment.svelte')).toMatch(/await loadPaymentSheet\(\)[^]*?catch[^]*?payment_sheet\.not_loaded/);
	for (const view of ['Chat', 'DMMessageView', 'DmConversationView']) {
		const source = read(`../components/${view}.svelte`);
		expect(source).not.toMatch(/from '\$lib\/payments\/PaymentSheet\.svelte'/);
		expect(source).toMatch(/\{#key \w+\}\s*<ConversationPayment/);
	}
});

test('a private chat that opens asks nothing about payments; a person who goes for them does', () => {
	for (const view of ['DMMessageView', 'DmConversationView']) expect(read(`../components/${view}.svelte`)).not.toContain('refreshPaymentAccess');
	expect(read('../components/chat/ChatComposer.svelte')).toContain('onpointerenter={askAboutPayments}');
});

test('another way to pay brings its own suggestion, but never touches an amount somebody typed', () => {
	const route = (defaultAmountInput?: string) => ({ key: 'BTC', currency: 'BTC', defaultAmountInput }) as RoutePreset;
	expect(amountForRoute('100.00', '100.00', route('0.001'))).toBe('0.001');
	expect(amountForRoute('  ', '100.00', route('0.001'))).toBe('0.001');
	expect(amountForRoute('0.001', '0.001', route())).toBe('0.001');
	// "/pay 10.00" and "/pay 100.00" are what the sheet suggests elsewhere.
	for (const typed of ['10.00', '100.00', '7,50']) expect(amountForRoute(typed, '', route('0.001'))).toBe(typed);
});
