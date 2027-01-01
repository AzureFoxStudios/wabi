import type { BusinessDataSnapshot } from './types';
import { mergePlanner } from './mergePlanner';
import { isPlannerConflict, type PlannerPersistence } from './persistence';

export interface PlannerOwner { scopeId: string; isCurrent(): boolean }
/** One account/window's draft. Writes always capture this scope and snapshot. */
export class PlannerSession {
	data: BusinessDataSnapshot;
	/** What is saved under `revision`: what another window saves after it is compared with this. */
	private saved: BusinessDataSnapshot;
	revision: number;
	dirty = false;
	error: string | null = null;
	private generation = 0;
	private pending: Promise<boolean> | null = null;
	readonly draftId = crypto.randomUUID();
	constructor(readonly scope: string, data: BusinessDataSnapshot, revision: number,
		private persistence: PlannerPersistence, private changed: () => void,
		/** Another window saved first: `data` holds the changes of both now, and the page has to show them. */
		private joined: (data: BusinessDataSnapshot) => void = () => {}) {
		this.data = structuredClone(data); this.saved = this.data; this.revision = revision;
	}
	edit(data: BusinessDataSnapshot): void {
		this.data = structuredClone(data); this.generation++; this.dirty = true;
		this.changed();
	}
	/** What another tab saved, unless something here still waits to be saved: then that counts. */
	adopt(saved: { revision: number; data: BusinessDataSnapshot }): boolean {
		if (this.dirty || this.pending || saved.revision <= this.revision) return false;
		this.data = structuredClone(saved.data); this.saved = this.data; this.revision = saved.revision; this.error = null;
		return true;
	}
	async flush(): Promise<boolean> {
		if (this.pending) return this.pending;
		if (!this.dirty) return !this.error;
		this.pending = this.save();
		try { return await this.pending; } finally { this.pending = null; }
	}
	private async save(): Promise<boolean> {
		while (this.dirty) {
			const generation = this.generation;
			const data = structuredClone(this.data);
			try {
				this.revision = await this.persistence.write(this.scope, this.revision, data, this.draftId);
				this.saved = data;
				this.error = null;
				this.dirty = generation !== this.generation;
				this.changed();
			} catch (error) {
				if (isPlannerConflict(error) && await this.join()) continue;
				this.error = error instanceof Error ? error.message : 'Planner could not be saved. Export your draft and retry.';
				this.changed(); return false;
			}
		}
		return true;
	}
	/** Puts what is changed here onto what the other window saved. False when that cannot be read. */
	private async join(): Promise<boolean> {
		const theirs = await this.persistence.read(this.scope).catch(() => null);
		if (!theirs || theirs.revision <= this.revision) return false;
		this.data = structuredClone(mergePlanner(this.saved, this.data, theirs.data));
		this.saved = theirs.data; this.revision = theirs.revision;
		this.joined(this.data);
		return true;
	}
}
