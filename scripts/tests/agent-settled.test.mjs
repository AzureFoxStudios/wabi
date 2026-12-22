import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { queue } from "../agent-inbox.mjs";

for (const kind of ["thread", "gallery"])
  test(
    kind + " stays quiet across two MCP workers and a moderator",
    { timeout: 10000 },
    async (t) => {
      const dir = mkdtempSync(tmpdir() + "/settle-"),
        file = dir + "/queue.sqlite";
      let owner = queue(file);
      const processes = [];
      t.after(async () => {
        await Promise.all(
          processes.map(
            (p) =>
              new Promise((resolve) => {
                if (p.exitCode !== null) return resolve();
                p.once("exit", resolve);
                p.kill();
              }),
          ),
        );
        owner.close();
        rmSync(dir, { recursive: true, force: true });
      });
      async function connect(...args) {
        const p = spawn(process.execPath, ["scripts/wabi-inbox.mjs", ...args], {
          env: {
            ...process.env,
            WABI_INBOX_DB: file,
            WABI_PROJECT_CONNECTION: "",
          },
        });
        processes.push(p);
        const lines = createInterface({ input: p.stdout })[
          Symbol.asyncIterator
        ]();
        let id = 0;
        async function request(method, params) {
          p.stdin.write(
            JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
          );
          return JSON.parse((await lines.next()).value).result;
        }
        await request("initialize", { protocolVersion: "2025-06-18" });
        return async (name, args = {}) => {
          const r = await request("tools/call", { name, arguments: args });
          if (r.isError) throw Error(r.content[0].text);
          return JSON.parse(r.content[0].text);
        };
      }
      const [a, b, mod] = await Promise.all([
        connect("mcp", "ink"),
        connect("mcp", "light"),
        connect("moderator"),
      ]);
      owner.admin({ op: "toggle", enabled: true });
      const note = {
        op: "add",
        kind,
        channel: "art",
        target: "pin-3",
        recipient: "ink,light,third",
        note: "Check overlap",
        limits: "This pin only",
        acceptance: "One observation",
      };
      assert.throws(() => owner.admin({ ...note, limits: "" }));
      const id = owner.admin(note);
      const jobs = await Promise.all([a("next"), b("next")]);
      assert.notEqual(jobs[0].id, jobs[1].id);
      assert.equal(jobs[0].acceptance, note.acceptance);
      assert.equal(jobs[1].limits, note.limits);
      await assert.rejects(a("reply", { id, answer: "fine" }));
      await assert.rejects(b("resolve", { id, reason: "no" }));
      assert.equal((await mod("inspect", { id })).length, 3);
      const reason = "Owner confirmed the overlap is fixed in v3";
      assert.equal((await mod("resolve", { id, reason })).closed, 3);
      for (const [index, bot] of [a, b].entries()) {
        const old = jobs[index].id;
        for (let i = 0; i < 3; i++)
          await assert.rejects(
            bot("reply", {
              id: old,
              answer: "One more thought",
              evidence: "same detail",
            }),
            /Stopped/,
          );
        await assert.rejects(bot("check", { id: old }));
        await assert.rejects(bot("reopen", { id: old }));
        assert.ok((await bot("next")).stop);
      }
      owner.close();
      owner = queue(file);
      assert.equal(owner.admin({ op: "list" }).pauses[0].reason, reason);
      assert.ok(
        owner
          .admin({ op: "list" })
          .rows.every((r) => r.state === "closed" && !r.answer),
      );
      const waiting = [
        a("next", { waitSeconds: 1 }),
        b("next", { waitSeconds: 1 }),
      ];
      assert.throws(() => owner.admin(note), /Resolved/);
      owner.admin({ ...note, target: "pin-4", recipient: "ink" });
      const [fresh, quiet] = await Promise.all(waiting);
      assert.equal(fresh.target, "pin-4");
      assert.ok(quiet.stop);
      owner.admin({ op: "reopen", id });
      assert.ok((await b("next")).stop);
      owner.admin(note);
      await assert.rejects(mod("resolve", { id, reason }));
      assert.ok((await b("next")).id > jobs[1].id);
    },
  );
