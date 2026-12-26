/**
 * How much is left of the AI subscriptions of the person who is signed in. Their own computer
 * reports it to Wabi through the T3 bridge; Wabi never asks an AI company itself.
 */
export type AiLimitWindow = { id: string; windowMinutes: number | null; leftPercent: number | null; resetsAtMillis: number | null };
export type AiLimits = {
	computerConnected: boolean;
	providers: { provider: string; checkedAtMillis: number; windows: AiLimitWindow[] }[];
};

const NAMES: Record<string, string> = { codex: 'Codex (GPT)', claudeAgent: 'Claude', antigravity: 'Antigravity', muse: 'Muse' };
export const limitName = (provider: string): string => NAMES[provider] ?? provider;

/** What a window is called: 5 hours and a week are known, one for a single model carries its name. */
export function limitWindow(window: AiLimitWindow): { key: 'week' | 'hours' | 'other'; hours: number; model: string } {
	const minutes = window.windowMinutes ?? 0;
	const model = /^(primary|secondary|five_hour|seven_day)$/.test(window.id) ? '' : window.id.replace(/^seven_day_/, '').replaceAll('_', ' ');
	return { key: minutes === 10_080 ? 'week' : minutes ? 'hours' : 'other', hours: Math.round(minutes / 60), model };
}

/** null when it could not be read; an older server has no such address. */
export async function loadAiLimits(origin: string, token: string | null, get: typeof fetch = fetch): Promise<AiLimits | null> {
	try {
		const response = await get(`${origin}/api/ai-connections/limits`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
		const found = response.ok ? await response.json() : null;
		return Array.isArray(found?.providers) ? found : null;
	} catch { return null; }
}
