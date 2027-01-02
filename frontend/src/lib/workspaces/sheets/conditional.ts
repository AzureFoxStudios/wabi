/**
 * Conditional formatting: a rule colours the cells of a range whose value meets a
 * condition. Rules are shared by everyone on the sheet, stored by stable row and
 * column ids (so they follow the cells when rows or columns move), and evaluated
 * only for display - they never change a cell's value.
 */
import { numberText, sameNumber } from './numbers';
import { typedNumber } from './values';
import { coveredBy, type Places } from './sharedLimits';
import { Told } from './told';

export type CfOp = 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | 'between' | 'contains' | 'notcontains' | 'begins' | 'ends' | 'empty' | 'notempty' | 'error';

export interface CfRule {
    id: string;
    r0: string; c0: string; r1: string; c1: string;
    op: CfOp;
    a?: string; b?: string;
    fill?: string; color?: string; bold?: boolean;
    order: number;
}

export const CF_OPS: { op: CfOp; key: string; args: 0 | 1 | 2; numeric?: boolean }[] = [
    { op: 'gt', key: 'office.sheets.op_gt', args: 1, numeric: true },
    { op: 'gte', key: 'office.sheets.op_gte', args: 1, numeric: true },
    { op: 'lt', key: 'office.sheets.op_lt', args: 1, numeric: true },
    { op: 'lte', key: 'office.sheets.op_lte', args: 1, numeric: true },
    { op: 'eq', key: 'office.sheets.op_eq', args: 1 },
    { op: 'neq', key: 'office.sheets.op_neq', args: 1 },
    { op: 'between', key: 'office.sheets.op_between', args: 2, numeric: true },
    { op: 'contains', key: 'office.sheets.op_contains', args: 1 },
    { op: 'notcontains', key: 'office.sheets.op_notcontains', args: 1 },
    { op: 'begins', key: 'office.sheets.op_begins', args: 1 },
    { op: 'ends', key: 'office.sheets.op_ends', args: 1 },
    { op: 'empty', key: 'office.sheets.op_empty', args: 0 },
    { op: 'notempty', key: 'office.sheets.op_notempty', args: 0 },
    { op: 'error', key: 'office.sheets.op_error', args: 0 },
];

export const CF_MAX_RULES = 50;
const HEX = /^#[0-9a-f]{6}$/i;

const asNumber = (text: string | undefined): number | null => {
    if (text === undefined || text.trim() === '') return null;
    const n = Number(text);
    return Number.isFinite(n) ? n : null;
};

/** Throws a readable message when a rule could not be stored or evaluated safely. */
export function validateCfRule(rule: Pick<CfRule, 'op' | 'a' | 'b' | 'fill' | 'color' | 'bold'>): void {
    const spec = CF_OPS.find(item => item.op === rule.op);
    if (!spec) throw new Told('office.sheets.rule_needs_value');
    if (spec.args >= 1 && (rule.a === undefined || rule.a === '' || rule.a.length > 200)) throw new Told('office.sheets.rule_needs_value');
    if (spec.args === 2 && (rule.b === undefined || rule.b === '' || rule.b.length > 200)) throw new Told('office.sheets.rule_needs_both');
    if (spec.numeric && (asNumber(rule.a) === null || (spec.args === 2 && asNumber(rule.b) === null))) throw new Told('office.sheets.rule_needs_number');
    if (rule.fill && !HEX.test(rule.fill)) throw new Error('Use a six-digit hexadecimal fill color.');
    if (rule.color && !HEX.test(rule.color)) throw new Error('Use a six-digit hexadecimal text color.');
    if (!rule.fill && !rule.color && !rule.bold) throw new Told('office.sheets.rule_needs_look');
}

/**
 * Does `value` (a cell's calculated value) satisfy the rule? `error` marks a formula error. `shown`: how the
 * number looks in its cell, $1,200.00 or 5 Jun 2024. A rule about letters means that, or the plain number.
 */
export function cfMatches(rule: Pick<CfRule, 'op' | 'a' | 'b'>, value: unknown, error = false, shown?: string): boolean {
    if (rule.op === 'error') return error;
    if (error) return false;
    const blank = value === null || value === undefined || value === '';
    if (rule.op === 'empty') return blank;
    if (rule.op === 'notempty') return !blank;
    const texts = [blank ? '' : (typeof value === 'number' ? numberText(value) : String(value)).toLowerCase(), ...(shown === undefined ? [] : [shown.toLowerCase()])], needle = (rule.a ?? '').toLowerCase();
    switch (rule.op) {
        case 'contains': return needle !== '' && texts.some((text) => text.includes(needle));
        case 'notcontains': return needle !== '' && !texts.some((text) => text.includes(needle));
        case 'begins': return needle !== '' && texts.some((text) => text.startsWith(needle));
        case 'ends': return needle !== '' && texts.some((text) => text.endsWith(needle));
        case 'eq': case 'neq': {
            const a = asNumber(rule.a) ?? typedNumber(rule.a ?? ''), same = texts.includes(needle) || (typeof value === 'number' && a !== null && sameNumber(value, a));
            return rule.op === 'eq' ? same : !same;
        }
        default: {
            if (typeof value !== 'number' || !Number.isFinite(value)) return false;
            const a = asNumber(rule.a), b = asNumber(rule.b);
            if (a === null) return false;
            switch (rule.op) {
                case 'gt': return value > a && !sameNumber(value, a);
                case 'gte': return value >= a || sameNumber(value, a);
                case 'lt': return value < a && !sameNumber(value, a);
                case 'lte': return value <= a || sameNumber(value, a);
                case 'between': return b !== null && (sameNumber(value, a) || sameNumber(value, b) || (value > Math.min(a, b) && value < Math.max(a, b)));
            }
            return false;
        }
    }
}

export interface CfResolved { rule: CfRule; covers: ReturnType<typeof coveredBy>; }
export interface CfStyle { fill?: string; color?: string; bold?: boolean; }

/** Each rule with the cells it covers, in the sheet's own order and never in somebody's sorted view. */
export const cfResolve = (rules: CfRule[], places: Places): CfResolved[] => rules.map((rule) => ({ rule, covers: coveredBy(places, rule) }));

/** The first matching rule that sets a property wins that property (rules run in their saved order). */
export function cfStyleAt(resolved: CfResolved[], row: string, column: string, value: unknown, error: boolean, shown?: string): CfStyle | undefined {
    let result: CfStyle | undefined;
    for (const item of resolved) {
        if (!item.covers('columns', column) || !item.covers('rows', row) || !cfMatches(item.rule, value, error, shown)) continue;
        result ??= {};
        if (item.rule.fill && result.fill === undefined) result.fill = item.rule.fill;
        if (item.rule.color && result.color === undefined) result.color = item.rule.color;
        if (item.rule.bold && result.bold === undefined) result.bold = true;
    }
    return result;
}
