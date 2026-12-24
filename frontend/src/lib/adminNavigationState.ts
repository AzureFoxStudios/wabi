import { writable } from 'svelte/store';
import { layoutStore } from './layoutStore';
import type { AdminSection } from './adminNavigation';

/** One selected Admin destination shared by its entry points; not a saved layout. */
export const adminSection = writable<AdminSection>('overview');

export function openAdminSection(section: AdminSection = 'overview'): void {
	adminSection.set(section);
	layoutStore.showAdminCenterStage();
}

/** The owner's first-time set-up, shown in place of the Admin pages. `first`: it opened by itself on a
 *  new server; `again`: the owner opened it from the Rules overview. Not a saved layout. */
export const ownerSetup = writable<'closed' | 'first' | 'again'>('closed');

export function openOwnerSetup(why: 'first' | 'again'): void {
	ownerSetup.set(why);
	openAdminSection('rules');
}
