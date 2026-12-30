/** Asks a server what it takes in a shared spreadsheet (`sheetRules`), and remembers the answer on this device. */
import { request, type Scope } from '../bridge';
import type { Takes } from './sharedLimits';

const KEY = 'wabi-sheet-rules:';
/** What this server said last time, for the moments before it answers and without a connection. */
export function rememberedTakes(server: string): Takes {
    try {
        const kept: unknown = JSON.parse(localStorage.getItem(KEY + server) ?? 'null');
        return Array.isArray(kept) ? new Set(kept.filter((rule) => typeof rule === 'string')) : null;
    } catch { return null; }
}
export async function askTakes(scope: Scope): Promise<ReadonlySet<string>> {
    const { sheetRules } = await request<{ sheetRules?: unknown }>(scope, '/capabilities');
    const rules = Array.isArray(sheetRules) ? sheetRules.filter((rule) => typeof rule === 'string') : [];
    try { localStorage.setItem(KEY + scope.server, JSON.stringify(rules)); } catch { /* It is asked again next time. */ }
    return new Set(rules);
}
