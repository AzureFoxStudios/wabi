import type { DraftShelf } from './draftShelf';

const memories: Array<{ goAlong(): void }> = [];
/** A guest became a member. Called right after the new sign-in is stored, before anything asks for a draft. */
export function draftsGoAlong(): void { for (const memory of memories) memory.goAlong(); }

/**
 * What the editors of one kind hold while it is not sent. It lives in the memory of this page: a message
 * can belong to an encrypted chat or to a room that keeps nothing, so its text, its reply and its files
 * never go to the disk. Kinds whose words the server keeps readable anyway get a `shelf` (draftShelf.ts),
 * and with it they survive a reload.
 */
export class ComposerDraftMemory<T> {
  private realm: string | null = null;
  private entries = new Map<string, {
    value: T | undefined; owner: object; channel: string; send: object | null; realm: string | null;
    /** What the open editor shows right now; undefined when it may not be taken over. */
    live: (() => T | undefined) | null;
    listeners: Set<(pending: boolean, update?: (draft: T) => T) => void>;
  }>();
  constructor(private context: () => string | null, private shelf?: DraftShelf<T>) { memories.push(this); }
  /** The same person under another realm: what is being written stays. */
  goAlong() {
    this.realm = this.context();
    for (const entry of this.entries.values()) entry.realm = this.realm;
  }
  private sync() {
    const realm = this.context();
    if (realm !== this.realm) { this.entries.clear(); this.realm = realm; }
    return realm;
  }
  clear() { this.entries.clear(); }
  remove(channel: string) {
    this.shelf?.remove(this.context(), channel);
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
    let taken: boolean | null = null, came: T | undefined;
    for (const listener of entry?.listeners ?? []) listener(entry!.send !== null, (draft) => {
      const next = join(draft);
      taken = next !== null;
      if (next !== null) came = next;
      return next ?? draft;
    });
    if (taken !== null) {
      if (came !== undefined) this.shelf?.own(this.realm, channel, surface, came);
      return taken;
    }
    const next = join(entry?.value ?? this.shelf?.read(this.realm, channel, surface));
    if (next === null) return false;
    if (entry) entry.value = next;
    else this.entries.set(key, { value: next, owner: {}, channel, realm: this.realm, send: null, live: null, listeners: new Set() });
    this.shelf?.own(this.realm, channel, surface, next);
    this.rest(channel, surface);
    return true;
  }
  /** Nobody has it open and nothing of it is on its way: the device holds it, if it can. */
  private rest(channel: string, surface: string): void {
    const entry = this.entries.get(JSON.stringify([channel, surface]));
    if (!entry || entry.live || entry.send || entry.value === undefined) return;
    if (this.shelf?.rest(this.realm, channel, surface, entry.value)) entry.value = undefined;
  }
  /** Where in a room something waits to be finished, also from before a reload. */
  places(channel: string): string[] {
    const realm = this.sync(), shelf = this.shelf;
    if (realm === null || !shelf) return [];
    const open = this.all().filter((one) => one.channel === channel);
    const written = shelf.places(realm, channel).filter((surface) => !open.some((one) => one.surface === surface));
    return [...open.filter((one) => shelf.hasWords(one.value)).map((one) => one.surface), ...written];
  }
  /** What waits there, without opening it. */
  peek(channel: string, surface: string): T | undefined {
    const realm = this.sync();
    return this.all().find((one) => one.channel === channel && one.surface === surface)?.value
      ?? (realm === null ? undefined : this.shelf?.peek(realm, channel, surface));
  }
  /** Thrown away from outside its editor. */
  drop(channel: string, surface: string): void {
    const realm = this.sync();
    // An editor that has it open goes on, with nothing kept until something is typed.
    const entry = this.entries.get(JSON.stringify([channel, surface]));
    if (entry) entry.value = undefined;
    this.shelf?.read(realm, channel, surface);
    this.shelf?.put(realm, channel, surface, undefined);
  }
  /** Drafts of this room would survive a reload. */
  keeps(channel: string): boolean { return this.shelf?.keeps(this.sync(), channel) ?? false; }
  /** Something typed here would be gone with the page: no room on the device, a guest, or a chosen file. */
  wouldBeLost(): boolean {
    return this.all().some(({ channel, surface, value }) => !this.shelf || this.shelf.wouldLose(this.realm, channel, surface, value));
  }
  open(channel: string, allowed: () => boolean = () => true, surface = 'main') {
    const realm = this.sync();
    const key = JSON.stringify([channel, surface]);
    const owner = {};
    const entry = this.entries.get(key) ?? { value: undefined, owner, channel, realm, send: null, live: null,
      listeners: new Set<(pending: boolean, update?: (draft: T) => T) => void>() };
    // A panel that floats or docks opens its new editor before the old one is gone, so what is
    // typed there comes along now: the old one may not save once it is replaced.
    const shown = entry.live?.();
    if (shown !== undefined) entry.value = shown;
    if (entry.value === undefined && allowed()) entry.value = this.shelf?.read(realm, channel, surface);
    entry.live = null;
    entry.owner = owner;
    this.entries.set(key, entry);
    const slotCurrent = () => this.sync() === entry.realm && entry.realm !== null && this.entries.get(key) === entry && allowed();
    const current = () => slotCurrent() && entry.owner === owner;
    const keep = () => this.shelf?.put(entry.realm, channel, surface, entry.value);
    const notify = (update?: (draft: T) => T) => {
      for (const listener of entry.listeners) listener(entry.send !== null, update);
    };
    return {
      initial: entry.value,
      read: () => current() ? entry.value : undefined,
      current,
      hold: (snapshot: () => T) => { if (current()) entry.live = () => current() ? snapshot() : undefined; },
      release: () => { if (entry.owner === owner) { entry.live = null; if (slotCurrent()) this.rest(channel, surface); } },
      save: (value: T) => { if (current()) { entry.value = value; keep(); } },
      clear: () => { if (current()) { entry.value = undefined; entry.send = null; keep(); notify(); } },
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
            if (entry.value !== undefined) { entry.value = update(entry.value); keep(); }
            notify(update);
          },
          finish: () => {
            if (!canSettle()) return;
            entry.send = null;
            notify();
            if (!entry.listeners.size) this.rest(channel, surface);
          }
        };
      }
    };
  }
}
