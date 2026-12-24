/**
 * The colour a server's stamp is drawn in while it has no icon: its own accent when it told us one,
 * else one picked from its address, so the same server looks the same on every visit.
 *
 * It is a seed, not a paint: `$inkFor` (theme/identity.ts) turns it into a fill and an initial that
 * read on the theme in use.
 */
const SEEDS = ['#4f8f6b', '#4f7fb0', '#8a6fc0', '#b5654d', '#a8863a', '#3f8f93', '#a85c86', '#6f8a3c'];

export function serverTint(server: { url: string; effectiveAccentColor?: string | null }): string {
	if (server.effectiveAccentColor) return server.effectiveAccentColor;
	let hash = 0;
	for (const char of server.url.trim().toLowerCase().replace(/\/+$/, '')) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
	return SEEDS[hash % SEEDS.length];
}
