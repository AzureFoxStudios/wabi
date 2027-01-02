/**
 * What the app says about the place it runs itself, and the screen that belongs to it. Without a word
 * of text: the start page asks `shouldOpenHosting` before anything else is loaded.
 */
export interface HostStatus {
	running: boolean;
	ready: boolean;
	setupRequired: boolean | null;
	localUrl: string | null;
	/** Who gets in besides this computer: nobody, friends in other houses, or the Wi-Fi and other houses. */
	sharing: 'local' | 'away' | 'lan';
	/** Open for other houses, but private access is switched off in Admin: nobody gets in that way. */
	awayOff?: boolean;
	/** Somebody switched private access off in Admin. An invitation switches it on again. */
	accessOff?: boolean;
	/** With the next start of the app it opens without a press, for friends in other houses. */
	byItself: boolean;
	error: string | null;
	dataDirectory: string;
	logDirectory: string;
	backupIds: string[];
	binaryAvailable: boolean;
	buildRevision: string;
	testBuild: boolean;
	communityName: string | null;
	hasCommunity: boolean;
	serverId: string | null;
	/** Since the data moved into the database perhaps something is missing: what the server says about it. */
	olderFiles?: string | null;
}

export interface HostAccount {
	accessToken: string;
	refreshToken: string;
	user: { id: number; username: string };
}

export type HostCommand = <T>(name: string, args?: Record<string, unknown>) => Promise<T>;
export type HostState = 'starting' | 'ready' | 'stopped' | 'failed';

export function hostState(host: HostStatus | null, starting = false): HostState {
	if (starting) return 'starting';
	if (host?.error) return 'failed';
	if (host?.running) return host.ready ? 'ready' : 'starting';
	return 'stopped';
}

export function shouldOpenHosting(configuredUrl: string | null, host: HostStatus): boolean {
	return !configuredUrl || (host.hasCommunity && configuredUrl === host.localUrl && (!host.ready || host.setupRequired !== false));
}

/**
 * Does the app open with the hosting page? Only a place on this computer can want that. It may be
 * opening by itself right now, and the first start after an update can take minutes: then the page
 * says so and has a way out, and the app does not wait. `far`: the address leads to another house.
 */
export async function opensWithHosting(configuredUrl: string | null, far: boolean, status: () => Promise<HostStatus>, patience = 20_000): Promise<boolean> {
	if (!configuredUrl) return true;
	if (!configuredUrl.startsWith('http://127.0.0.1:')) return false;
	const late = new Promise<'late'>((resolve) => setTimeout(resolve, patience, 'late'));
	const host = await Promise.race([status(), late]).catch(() => null);
	return host === 'late' ? !far : !!host && shouldOpenHosting(configuredUrl, host);
}

/**
 * The screens of the hosting page, in the order somebody meets them. `start` is also the overview
 * once there is something to show; `closed` is the first one after every start of the computer.
 */
export type HostStep = 'start' | 'join' | 'servers' | 'make' | 'ready' | 'owner' | 'wifi' | 'code' | 'invites' | 'here' | 'closed' | 'moved' | 'settings';

/**
 * Is there a place on this computer that somebody owns? A first set-up that broke off leaves files behind,
 * and while the server is off it can't say that nobody owns them. Then the name tells, which is written with the
 * owner's account; for a place whose name was emptied later, `signedInHere`: somebody has been in there from this app.
 */
export function hasOwnPlace(host: HostStatus, signedInHere = false): boolean {
	return host.hasCommunity && host.setupRequired !== true && (host.running || !!host.communityName || signedInHere);
}

/** The screen the page begins with. `asked` is what stands behind the # in its address. */
export function firstHostStep(host: HostStatus, asked: string, configuredUrl: string | null, signedInHere = false): HostStep {
	// The server runs and nobody owns it: the first set-up was interrupted.
	if (host.ready && host.setupRequired) return 'make';
	if (!hasOwnPlace(host, signedInHere)) return 'start';
	if (asked === 'settings') return 'settings';
	if (asked === 'invite') return !host.running ? 'closed' : host.sharing === 'local' ? 'wifi' : 'code';
	// Whoever last stood in somebody else's community came here to look, not to be asked.
	if (!host.running && (!configuredUrl || configuredUrl === host.localUrl)) return 'closed';
	return 'start';
}
