/**
 * Who is around in a Discord server, from the server's own public widget.
 *
 * The widget is Discord's official way to show this on other sites. Whoever runs the server has to
 * switch it on, it needs no sign-in, and it holds no messages: how many are online, the voice
 * channels everybody may see, and up to a hundred names. The browser asks Discord itself; nothing of
 * it goes through a Wabi server or to an AI, and nothing is kept.
 */
import { discordPicture, isSnowflake } from './discordLinks';

export interface WidgetPerson {
	name: string;
	pictureUrl: string | null;
}
export interface WidgetVoice {
	id: string;
	name: string;
	people: WidgetPerson[];
}
export interface DiscordWidget {
	online: number;
	voice: WidgetVoice[];
}
/** `off`: that server doesn't show one. `null`: no answer this time. */
export type WidgetAnswer = DiscordWidget | 'off' | null;

const word = (value: unknown) => (typeof value === 'string' ? value.trim().slice(0, 100) : '');

export function readWidget(body: unknown): DiscordWidget | null {
	const from = body as { presence_count?: unknown; channels?: unknown; members?: unknown } | null;
	if (!from || typeof from !== 'object' || !Array.isArray(from.channels)) return null;
	const members = Array.isArray(from.members) ? from.members.slice(0, 100) : [];
	const voice = from.channels
		.filter((channel) => isSnowflake(channel?.id) && word(channel.name))
		.sort((a, b) => (Number(a.position) || 0) - (Number(b.position) || 0))
		.map((channel): WidgetVoice => ({
			id: channel.id,
			name: word(channel.name),
			people: members
				.filter((member) => member?.channel_id === channel.id && word(member.username))
				.map((member) => ({ name: word(member.username), pictureUrl: discordPicture(member.avatar_url) }))
		}));
	return { online: Number.isSafeInteger(from.presence_count) ? Math.max(0, from.presence_count as number) : 0, voice };
}

export async function askWidget(guildId: string, signal: AbortSignal, ask: typeof fetch = fetch): Promise<WidgetAnswer> {
	if (!isSnowflake(guildId)) return null;
	try {
		const answer = await ask(`https://discord.com/api/guilds/${guildId}/widget.json`, { credentials: 'omit', referrerPolicy: 'no-referrer', signal });
		if (!answer.ok) void answer.body?.cancel().catch(() => {});
		if (answer.status === 403 || answer.status === 404) return 'off';
		return answer.ok ? readWidget(await answer.json()) : null;
	} catch {
		return null;
	}
}
