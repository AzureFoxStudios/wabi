import { writable } from 'svelte/store';
import { layoutStore } from './layoutStore';
import type { AdminSection } from './adminNavigation';

/** One selected Admin destination shared by its entry points; not a saved layout. */
export const adminSection = writable<AdminSection>('overview');

export function openAdminSection(section: AdminSection = 'overview'): void {
	adminSection.set(section);
	layoutStore.showAdminCenterStage();
}

/** The server whose owner has neither done nor skipped the first-time set-up. Admin offers it; it never opens by itself. */
export const setupWaits = writable<string | null>(null);

/** The owner's first-time set-up, shown in place of the Admin pages. `first`: from the line that offers it
 *  on a new server; `again`: from the Rules overview. Not a saved layout. */
export const ownerSetup = writable<'closed' | 'first' | 'again'>('closed');

export function openOwnerSetup(why: 'first' | 'again'): void {
	ownerSetup.set(why);
	openAdminSection('rules');
}
