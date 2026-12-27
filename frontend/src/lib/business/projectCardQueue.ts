type Card = { taskId: string; status: string; isArchived: boolean };
type StorageAccess = Pick<Storage, 'getItem' | 'setItem'>;
type Saved = { seen: string[]; queue: string[]; lastBatch: number | null };

export interface CardBatch {
	queue: string[];
	added: string[];
	transient: boolean;
	slam: boolean;
}

function ids(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(id => typeof id === 'string' && id.length > 0);
}

/** One instance per visit. Only complete, successful board reads advance the baseline. */
export class ProjectCardQueue {
	private readonly key: string;
	private seen = new Set<string>();
	private queue: string[] = [];
	private lastBatch: number | null = null;
	private initialized = false;
	private firstRead = true;
	private created = new Set<string>();

	constructor(server: string, account: number, board: string, private storage?: StorageAccess) {
		this.key = 'wabi.projectCards.v1.' + JSON.stringify([server, account, board]);
		try {
			this.storage ??= window.localStorage;
		} catch { /* Blocked storage starts a fresh visit. */ }
		this.sync();
	}

	private read(): Saved | null {
		try {
			const saved: Saved = JSON.parse(this.storage?.getItem(this.key) ?? 'null');
			if (!ids(saved?.seen) || !ids(saved.queue)) return null;
			if (saved.lastBatch !== null && !Number.isFinite(saved.lastBatch)) return null;
			return saved;
		} catch { return null; /* Missing, blocked or damaged. */ }
	}

	/** Another tab may have written since. A card it knows and no longer holds was dismissed there. */
	private sync(): Saved | null {
		const saved = this.read();
		if (!saved) return null;
		const known = new Set(saved.seen);
		const held = new Set(saved.queue);
		if (this.initialized) this.queue = this.queue.filter(id => !known.has(id) || held.has(id));
		else {
			this.seen = known;
			this.queue = [...held].filter(id => known.has(id));
			this.initialized = true;
		}
		if (saved.lastBatch !== null) this.lastBatch = Math.max(this.lastBatch ?? saved.lastBatch, saved.lastBatch);
		return saved;
	}

	/** `saved` is what `sync` read: a card only the other tab has met stays in its stack. */
	private save(saved: Saved | null) {
		const theirs = saved?.queue.filter(id => !this.seen.has(id)) ?? [];
		try {
			this.storage?.setItem(this.key, JSON.stringify({
				seen: [...new Set([...this.seen, ...saved?.seen ?? []])], queue: [...theirs, ...this.queue], lastBatch: this.lastBatch
			}));
		} catch { /* Keep tracking in memory even if storage is full. */ }
	}

	/** The POST receipt identifies this creation, including when the next refresh fails. */
	createdHere(id: string) {
		if (!this.seen.has(id)) this.created.add(id);
	}

	observe(cards: Card[], now = Date.now()): CardBatch | null {
		const previousLength = this.queue.length;
		const saved = this.sync();
		// Met and put away in another tab, before this one saw it.
		const putAway = new Set(saved?.seen.filter(id => !saved.queue.includes(id)));
		const added: string[] = [];
		const archived = new Set<string>();
		const previousSize = this.seen.size;
		for (const card of cards) {
			const id = card.taskId;
			if (card.isArchived || card.status === 'archived') archived.add(id);
			if (!this.seen.has(id) && !archived.has(id) && (this.created.has(id) || this.initialized && !putAway.has(id))) {
				added.push(id);
			}
			this.seen.add(id);
		}

		const transient = added.length === 1 && this.created.has(added[0]);
		for (const id of this.created) if (this.seen.has(id)) this.created.delete(id);
		const slam = added.length > 0 && (this.lastBatch === null || now - this.lastBatch >= 60_000);
		if (added.length) this.lastBatch = now;

		// Absence alone never erases history. An explicit archive retires its preview.
		if (archived.size) this.queue = this.queue.filter(id => !archived.has(id));
		const removed = previousLength !== this.queue.length;
		if (added.length && !transient) this.queue = [...added, ...this.queue];
		if (!this.initialized || previousSize !== this.seen.size || removed) this.save(saved);
		this.initialized = true;
		const restore = this.firstRead && this.queue.length > 0;
		this.firstRead = false;
		return added.length || removed || restore ? { queue: this.queue, added, transient, slam } : null;
	}

	/** Puts away these cards only. What is left had not been shown yet. */
	dismiss(shown: string[]): string[] {
		const saved = this.sync();
		this.queue = this.queue.filter(id => !shown.includes(id));
		this.save(saved);
		return this.queue;
	}
}
