import { PlainProblem } from './hosting/plainProblem.ts';
import { communityServerBefore, hasForeignScheme, type Ask } from './serverAddress.ts';

/** No auth credentials are accepted in an address. Invitation secrets stay in
 * fragments (not server logs/referrers) and are redeemed only on registration. */
export interface JoinInvitation { server: string; token: string; door?: FarDoor }
/** The way in from another home: the place's private address, and the key that opens it for joining only. */
export interface FarDoor { address: string; port: number; key: string }
const FAR = /wabi:\/\/join#invite=([a-f0-9]{64})&door=(tc[\w-]{1,500})&at=(\d{1,5})&key=([a-f0-9]{64})/;
export async function parseJoinAddress(value: string, request: Ask = fetch): Promise<string> {
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > 4096) throw new Error('Enter a Wabi invitation or server address.');
    if (hasForeignScheme(trimmed)) throw new Error('Enter a Wabi invitation or server address.');
    const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
    // "wabi.example.org/test" is what a browser shows in a place with an address of its own (place.ts). The server is what comes before it, once that server says so.
    const confirmed = await communityServerBefore(withScheme, request);
    if (confirmed === 'unreachable') {
        throw new PlainProblem(/^http:\/\//i.test(withScheme) ? 'join_page.problem_unreachable_home' : 'join_page.problem_unreachable');
    }
    return invitationServer(confirmed ?? withScheme);
}
export function invitationServer(value: string): string {
    const url = new URL(value);
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
        throw new Error('Use the server origin only, without credentials, paths, queries or fragments.');
    }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
    const match = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(url.hostname);
    const lan = !!match && (Number(match[1]) === 10 || (Number(match[1]) === 192 && Number(match[2]) === 168) || (Number(match[1]) === 172 && Number(match[2]) >= 16 && Number(match[2]) <= 31));
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && (local || lan))) {
        throw new Error('Internet invitations require HTTPS. Plain HTTP is only for localhost or a trusted private LAN.');
    }
    return url.origin;
}
function shareableServer(value: string): string {
    const origin = invitationServer(value);
    const host = new URL(origin).hostname.toLowerCase().replace(/\.$/, '');
    // URL normalizes integer, shortened and hexadecimal IPv4 forms first.
    const selfAddress = host === 'localhost' || host.endsWith('.localhost')
        || /^127\./.test(host) || host === '0.0.0.0' || host === '255.255.255.255'
        || ['[::]', '[::1]', '[::ffff:0:0]'].includes(host)
        || /^\[::(?:ffff:)?7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
    if (selfAddress) {
        throw new Error('This address cannot identify your computer to a guest. Use a LAN address or a reachable HTTPS address.');
    }
    return origin;
}
export function makeInvitation(server: string, token: string): string {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid invitation credential.');
    return `${shareableServer(server)}/join#invite=${token}`;
}
/** Works in the app on a computer, whatever house it is in. It has no server: the app finds its way by the address. */
export function makeFarInvitation(token: string, { address, port, key }: FarDoor): string {
    const made = `wabi://join#invite=${token}&door=${address}&at=${port}&key=${key}`;
    if (FAR.exec(made)?.[0] !== made) throw new Error('Invalid invitation credential.');
    return made;
}
/** The invitation in whatever somebody copied: the whole message, also when a field has swallowed its line breaks. */
export function findInvitation(text: string): string | null {
    return FAR.exec(text)?.[0] ?? /.*(https?:\/\/[^\s#]+\/join#invite=[a-f0-9]{64}(?![\w&]))/is.exec(text)?.[1] ?? null;
}
export function parseInvitation(value: string): JoinInvitation {
    const far = FAR.exec(value.trim());
    if (far && far[0] === value.trim()) {
        const port = Number(far[3]);
        if (port < 1 || port > 65535) throw new Error('The invitation is missing or invalid.');
        return { server: '', token: far[1], door: { address: far[2], port, key: far[4] } };
    }
    if (value.length > 4096) throw new Error('Invitation is too long.');
    const url = new URL(value.trim());
    if (url.username || url.password) throw new Error('Invitation links must not contain embedded credentials.');
    if (url.pathname !== '/join' || url.search) throw new Error('Use the complete Wabi /join invitation.');
    const params = new URLSearchParams(url.hash.slice(1));
    const token = params.get('invite') || '';
    if (Array.from(params).length !== 1 || !/^[a-f0-9]{64}$/.test(token)) throw new Error('The invitation is missing or invalid.');
    return { server: shareableServer(url.origin), token };
}
