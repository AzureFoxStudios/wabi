/** Session-memory drafts only. Never serializes text, replies or files to disk. */
export class ComposerDraftMemory<T> {
  private realm: string | null = null;
  private entries = new Map<string, {
    value: T | undefined; owner: object; channel: string; send: object | null;
    /** What the open editor shows right now; undefined when it may not be taken over. */
    live: (() => T | undefined) | null;
    listeners: Set<(pending: boolean, update?: (draft: T) => T) => void>;
  }>();
  constructor(private context: () => string | null) {}
  private sync() {
    const realm = this.context();
    if (realm !== this.realm) { this.entries.clear(); this.realm = realm; }
    return realm;
  }
  clear() { this.entries.clear(); }
  remove(channel: string) {
    for (const [key, entry] of this.entries) if (entry.channel === channel) this.entries.delete(key);
  }
  /** What is in every editor right now, and what the closed ones left. */
  all(): Array<{ channel: string; surface: string; value: T }> {
    this.sync();
    return [...this.entries].flatMap(([key, entry]) => {
      const value = entry.live?.() ?? entry.value;
      return value === undefined ? [] : [{ channel: entry.channel, surface: JSON.parse(key)[1] as string, value }];
    });
  }
  /**
   * A draft from another window. An open editor shows it at once, otherwise the next one does.
   * `join` gets what is here; it returns null, and this false, when that must stay as it is.
   */
  bring(channel: string, surface: string, join: (here: T | undefined) => T | null): boolean {
    if (this.sync() === null) return false;
    const key = JSON.stringify([channel, surface]);
    const entry = this.entries.get(key);
    let taken: boolean | null = null;
    for (const listener of entry?.listeners ?? []) listener(entry!.send !== null, (draft) => {
      const next = join(draft);
      taken = next !== null;
      return next ?? draft;
    });
    if (taken !== null) return taken;
    const next = join(entry?.value);
    if (next === null) return false;
    if (entry) entry.value = next;
    else this.entries.set(key, { value: next, owner: {}, channel, send: null, live: null, listeners: new Set() });
    return true;
  }
  open(channel: string, allowed: () => boolean = () => true, surface = 'main') {
    const realm = this.sync();
    const key = JSON.stringify([channel, surface]);
    const owner = {};
    const entry = this.entries.get(key) ?? { value: undefined, owner, channel, send: null, live: null,
      listeners: new Set<(pending: boolean, update?: (draft: T) => T) => void>() };
    // A panel that floats or docks opens its new editor before the old one is gone, so what is
    // typed there comes along now: the old one may not save once it is replaced.
    const shown = entry.live?.();
    if (shown !== undefined) entry.value = shown;
    entry.live = null;
    entry.owner = owner;
    this.entries.set(key, entry);
    const slotCurrent = () => this.sync() === realm && realm !== null && this.entries.get(key) === entry && allowed();
    const current = () => slotCurrent() && entry.owner === owner;
    const notify = (update?: (draft: T) => T) => {
      for (const listener of entry.listeners) listener(entry.send !== null, update);
    };
    return {
      initial: entry.value,
      read: () => current() ? entry.value : undefined,
      current,
      hold: (snapshot: () => T) => { if (current()) entry.live = () => current() ? snapshot() : undefined; },
      release: () => { if (entry.owner === owner) entry.live = null; },
      save: (value: T) => { if (current()) entry.value = value; },
      clear: () => { if (current()) { entry.value = undefined; entry.send = null; notify(); } },
      isSending: () => slotCurrent() && entry.send !== null,
      onSendState: (listener: (pending: boolean, update?: (draft: T) => T) => void) => {
        entry.listeners.add(listener);
        return () => { entry.listeners.delete(listener); };
      },
      beginSend: () => {
        if (!current() || entry.send) return null;
        const transaction = {};
        entry.send = transaction;
        notify();
        const canSettle = () => slotCurrent() && entry.send === transaction;
        return {
          // A handoff already in flight can settle after editor remount. It may
          // never start more work there or alter another realm/revoked slot.
          settle: (update: (draft: T) => T) => {
            if (!canSettle()) return;
            if (entry.value !== undefined) entry.value = update(entry.value);
            notify(update);
          },
          finish: () => {
            if (!canSettle()) return;
            entry.send = null;
            notify();
          }
        };
      }
    };
  }
}
