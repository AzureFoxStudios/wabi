import { describe, expect, test } from 'bun:test';
import { getCurrencyMinorUnit, parseMajorAmountInput } from './paymentAmounts';

describe('getCurrencyMinorUnit', () => {
	test('fiat currencies default to 2', () => {
		expect(getCurrencyMinorUnit('EUR')).toBe(2);
		expect(getCurrencyMinorUnit('USD')).toBe(2);
		expect(getCurrencyMinorUnit('THB')).toBe(2);
	});

	test('crypto decimals match the Rust addon crates', () => {
		expect(getCurrencyMinorUnit('USDC')).toBe(6);
		expect(getCurrencyMinorUnit('USDT')).toBe(6);
		expect(getCurrencyMinorUnit('BTC')).toBe(8);
		expect(getCurrencyMinorUnit('XMR')).toBe(12);
	});
});

describe('parseMajorAmountInput', () => {
	test('parses fiat amounts into cents', () => {
		expect(parseMajorAmountInput('12.34', 'EUR')).toBe(1234);
		expect(parseMajorAmountInput('27', 'EUR')).toBe(2700);
		expect(parseMajorAmountInput('0.2', 'USD')).toBe(20);
	});

	test('parses USDC/USDT into 6-decimal minor units', () => {
		expect(parseMajorAmountInput('1.25', 'USDC')).toBe(1_250_000);
		expect(parseMajorAmountInput('10', 'USDT')).toBe(10_000_000);
	});

	test('parses BTC into satoshis and XMR into piconero', () => {
		expect(parseMajorAmountInput('0.001', 'BTC')).toBe(100_000);
		expect(parseMajorAmountInput('0.1', 'XMR')).toBe(100_000_000_000);
	});

	test('truncates excess decimals instead of rounding', () => {
		expect(parseMajorAmountInput('1.23456789', 'USDC')).toBe(1_234_567);
		expect(parseMajorAmountInput('0.000000000001234', 'XMR')).toBe(1);
	});
});

describe('an amount as people type it', () => {
	const cents = (typed: string, currency = 'EUR') => parseMajorAmountInput(typed, currency);

	test('the cents stand behind a comma or a dot, with the sign of the currency or without', () => {
		for (const typed of ['12,50', '12.50', '12,5', '€12,50', '12,50€', '12,50 €', '12.50 EUR', 'eur 12.50']) expect([typed, cents(typed)]).toEqual([typed, 1250]);
		expect([cents(',50'), cents('.50'), cents('5,')]).toEqual([50, 50, 500]);
		expect([cents('0,001', 'BTC'), cents('₿0.001', 'BTC'), cents('$5', 'USD')]).toEqual([100_000, 100_000, 500]);
	});

	test('thousands may be grouped the way any country does', () => {
		for (const typed of ['1250.50', '1,250.50', '1.250,50', "1'250.50", '1’250.50', '1 250,50', '1\u202f250,50']) expect([typed, cents(typed)]).toEqual([typed, 125_050]);
		expect([cents('1,250'), cents('1.250'), cents('1.250.000'), cents('1,00,000')]).toEqual([125_000, 125_000, 125_000_000, 10_000_000]);
	});

	test('a coin has places for three digits, so a comma before them could be either', () => {
		expect([cents('1.250', 'USDC'), cents('0,125', 'USDC'), cents('1,25', 'USDC'), cents('1,250.5', 'USDC')]).toEqual([1_250_000, 125_000, 1_250_000, 1_250_500_000]);
		expect([cents('1,250', 'USDC'), cents('12,500', 'BTC'), cents('1,250', 'KWD')]).toEqual([0, 0, 0]);
	});

	test('what could mean two things is no amount, and neither is another currency', () => {
		for (const typed of ['', 'five', '1,2,3', '12.34.56', '1,250,50', '1.25,000.5', '1 2', '-5', '5 pizzas', '5%', '$5', '5 USD', '€']) expect([typed, cents(typed)]).toEqual([typed, 0]);
	});
});
