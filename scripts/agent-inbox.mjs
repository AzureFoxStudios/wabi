import { watch } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const kinds = {
  planning: "Project card ID",
  wiki: "Wiki page ID",
  gallery: "Work / version / pin",
  forum: "Thread / reply",
  map: "Map / marker",
  lore: "Commit / path / lines",
  text: "Message / thread",
  public: "Public message",
  thread: "Thread / reply",
  voice: "Approved notes / time",
  stage: "Approved notes / time",
  reception: "Welcome step",
  category: "Channel guide",
};
function check(ok, message = "Invalid request") {
  if (!ok) throw Error(message);
}
function clean(s, n) {
  check(
    typeof s === "string" &&
      s.trim() &&
      s.length <= n &&
      !/[\x00-\x08\x0b-\x1f]/.test(s),
  );
  return s.trim();
}
export function queue(file, now = Date.now) {
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA busy_timeout=3000;
    CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, enabled INTEGER);
    INSERT OR IGNORE INTO settings VALUES(1,0);
    CREATE TABLE IF NOT EXISTS pauses(kind TEXT,channel TEXT,target TEXT,decision INTEGER,reason TEXT,actor TEXT,
      PRIMARY KEY(kind,channel,target));
    CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY, kind TEXT, channel TEXT, target TEXT,
      note TEXT, state TEXT DEFAULT 'open', worker TEXT, until INTEGER, answer TEXT, recipient TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS active ON notes(kind,channel,target,ifnull(recipient,''))
      WHERE state IN ('open','claimed','review');`);
  const run = (sql, ...a) => db.prepare(sql).run(...a);
  const one = (sql, ...a) => db.prepare(sql).get(...a);
  const enabled = () =>
    !!one("SELECT enabled FROM settings WHERE id=1").enabled;
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = db
      .prepare("PRAGMA table_info(notes)")
      .all()
      .map((x) => x.name);
    for (const field of ["limits", "acceptance", "evidence"]) {
      if (!columns.includes(field))
        db.exec("ALTER TABLE notes ADD COLUMN " + field + " TEXT");
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }

  function discussion(id) {
    check(Number.isSafeInteger(id));
    const item = one(
      "SELECT kind,channel,target FROM notes WHERE id=? AND state!='closed'",
      id,
    );
    check(item, "Discussion already closed");
    return [item.kind, item.channel, item.target];
  }
  function settle(id, reason, actor) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (actor === "moderator") check(enabled(), "AI use off. Stop.");
      const key = discussion(id);
      run(
        "INSERT INTO pauses VALUES(?,?,?,?,?,?)",
        ...key,
        id,
        clean(reason, 300),
        actor,
      );
      const count = run(
        "UPDATE notes SET state='closed',until=NULL WHERE kind=? AND channel=? AND target=? AND state!='closed'",
        ...key,
      ).changes;
      db.exec("COMMIT");
      return { closed: count, stop: true };
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function moderate(op, args) {
    check(enabled(), "AI use off. Stop.");
    if (op === "resolve") return settle(args.id, args.reason, "moderator");
    check(op === "inspect");
    const key = discussion(args.id);
    return db
      .prepare(
        "SELECT id,note,limits,acceptance,answer,evidence,state FROM notes WHERE kind=? AND channel=? AND target=? AND state!='closed'",
      )
      .all(...key);
  }
  function admin({ op, id, ...data }) {
    if (op === "list")
      return {
        enabled: enabled(),
        kinds,
        pauses: db.prepare("SELECT * FROM pauses ORDER BY decision DESC").all(),
        rows: db
          .prepare(
            "SELECT * FROM notes ORDER BY state='closed', id DESC LIMIT 100",
          )
          .all(),
      };
    if (op === "toggle") {
      check(typeof data.enabled === "boolean");
      db.exec("BEGIN IMMEDIATE");
      try {
        run("UPDATE settings SET enabled=?", Number(data.enabled));
        if (!data.enabled)
          run(
            "UPDATE notes SET state='closed',until=NULL WHERE state IN ('claimed','open')",
          );
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return;
    }
    if (op === "resolve") return settle(id, data.reason, "owner");
    if (op === "reopen") {
      check(
        run("DELETE FROM pauses WHERE decision=?", id).changes,
        "No current pause",
      );
      return;
    }
    if (op === "close") {
      run("UPDATE notes SET state='closed',until=NULL WHERE id=?", id);
      return;
    }
    check(enabled() && op === "add" && Object.hasOwn(kinds, data.kind));
    const names = data.recipient?.trim()
      ? data.recipient.split(",").map((s) => clean(s, 48))
      : [null];
    check(names.length <= 8 && new Set(names).size === names.length);
    db.exec("BEGIN IMMEDIATE");
    try {
      const fields = [
        data.kind,
        clean(data.channel, 96),
        clean(data.target, 160),
      ];
      check(
        !one(
          "SELECT 1 FROM pauses WHERE kind=? AND channel=? AND target=?",
          ...fields,
        ),
        "Resolved. Owner must reopen first.",
      );
      check(
        !one(
          "SELECT id FROM notes WHERE kind=? AND channel=? AND target=? AND state!='closed'",
          ...fields,
        ),
        "Already routed",
      );
      let first;
      for (const name of names) {
        const result = run(
          "INSERT INTO notes(kind,channel,target,note,recipient,limits,acceptance) SELECT ?,?,?,?,?,?,? WHERE (SELECT enabled FROM settings)=1",
          ...fields,
          clean(data.note, 600),
          name,
          clean(data.limits, 240),
          clean(data.acceptance, 240),
        );
        check(result.changes);
        first ??= result.lastInsertRowid;
      }
      db.exec("COMMIT");
      return first;
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  }
  function waitForWork(take, seconds, signal) {
    check(
      file !== ":memory:" &&
        Number.isInteger(seconds) &&
        seconds > 0 &&
        seconds <= 60,
    );
    return new Promise((resolve, reject) => {
      let timer,
        watcher,
        done = false;
      function finish(value, error) {
        done = true;
        clearTimeout(timer);
        watcher?.close();
        signal?.removeEventListener("abort", cancel);
        if (error) reject(error);
        else resolve(value);
      }
      function cancel() {
        finish(null, Error("Cancelled"));
      }
      function attempt(final = false) {
        if (done) return;
        try {
          const note = take();
          if (!note.stop || final) finish(note);
        } catch (e) {
          finish(null, e);
        }
      }
      watcher = watch(file, () => attempt());
      watcher.on("error", () => finish(null, Error("Watch stopped")));
      timer = setTimeout(() => attempt(true), seconds * 1000);
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      else attempt();
    });
  }
  function agent(worker, project) {
    check(clean(worker, 48) === worker && !worker.includes(","));
    const owned = (id) =>
      one(
        `SELECT id,kind,channel,target,note,limits,acceptance,until FROM notes WHERE id=? AND worker=?
      AND state='claimed' AND until>? AND (SELECT enabled FROM settings)=1`,
        id,
        worker,
        now(),
      );
    return async (op, args = {}, signal) => {
      check(enabled(), "AI use off. Stop.");
      check(
        Object.keys(args).every((k) =>
          ({
            next: ["waitSeconds"],
            check: ["id"],
            source: ["id", "offset"],
            reply: ["id", "answer", "evidence"],
          })[op]?.includes(k),
        ),
      );
      const { id, offset = 0 } = args;
      if (op === "next") {
        const take = () => {
          check(enabled(), "AI use off. Stop.");
          const t = now();
          const current = one(
            "SELECT id FROM notes WHERE worker=? AND state='claimed' AND until>?",
            worker,
            t,
          );
          if (current) return owned(current.id) || { stop: "Assignment ended" };
          if (
            !one(
              "SELECT id FROM notes WHERE (recipient IS NULL OR recipient=?) AND (state='open' OR (state='claimed' AND until<=?)) LIMIT 1",
              worker,
              t,
            )
          )
            return { stop: "No open notes" };
          const row = one(
            `UPDATE notes SET worker=?,until=?,state='claimed'
          WHERE id=(SELECT id FROM notes WHERE (recipient IS NULL OR recipient=?) AND (state='open' OR (state='claimed' AND until<=?)) ORDER BY id LIMIT 1)
          AND (SELECT enabled FROM settings)=1 RETURNING id,kind,channel,target,note,limits,acceptance,until`,
            worker,
            t + 900000,
            worker,
            t,
          );
          return row || { stop: "No open notes" };
        };
        return args.waitSeconds === undefined
          ? take()
          : waitForWork(take, args.waitSeconds, signal);
      }
      check(Number.isSafeInteger(id));
      const item = owned(id);
      check(item, "Stopped, expired or assigned elsewhere");
      if (op === "check") return { active: true, until: item.until };
      if (op === "reply") {
        check(
          run(
            `UPDATE notes SET state='review',answer=?,evidence=?,until=NULL WHERE id=? AND worker=?
          AND state='claimed' AND until>? AND (SELECT enabled FROM settings)=1`,
            clean(args.answer, 900),
            clean(args.evidence, 480),
            id,
            worker,
            now(),
          ).changes,
        );
        return { review: id, stop: true };
      }
      check(op === "source" && Number.isSafeInteger(offset) && offset >= 0);
      check(
        project &&
          item.channel === project.channelId &&
          ["planning", "wiki"].includes(item.kind),
        "Note only. Ask the owner for a relevant excerpt.",
      );
      const wiki = item.kind === "wiki";
      const data = await project.call(
        wiki ? "read_wiki" : "read_card",
        wiki ? { pageId: item.target, offset } : { taskId: item.target },
        signal,
      );
      check(owned(id), "Stopped during read");
      const body = wiki
        ? data.body
        : [data.description, data.notes].filter(Boolean).join("\n");
      const text = body.slice(wiki ? 0 : offset, (wiki ? 0 : offset) + 1200);
      return {
        title: String(data.title ?? "").slice(0, 200),
        revision: data.revision ?? data.updatedAtMicros,
        text,
        nextOffset:
          text.length &&
          offset + text.length < (wiki ? data.totalCharacters : body.length)
            ? offset + text.length
            : null,
      };
    };
  }
  return { admin, agent, moderate, close: () => db.close() };
}
