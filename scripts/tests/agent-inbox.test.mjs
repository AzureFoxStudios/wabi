import { test } from "node:test";
import assert from "node:assert/strict";
import { queue, kinds } from "../agent-inbox.mjs";
const note = {
  op: "add",
  kind: "gallery",
  channel: "art",
  target: "image1 / pin3",
  note: "Check the pose",
  limits: "Only pin 3",
  acceptance: "One observation",
};
function setup() {
  let time = 0;
  const q = queue(":memory:", () => time);
  q.admin({ op: "toggle", enabled: true });
  return { ...q, expire: () => (time += 900001) };
}
test("off by default and excludes private channels", async () => {
  const q = queue(":memory:");
  assert.throws(() => q.admin(note));
  await assert.rejects(q.agent("bob")("next"));
  q.admin({ op: "toggle", enabled: true });
  for (const kind of ["dm", "group", "__proto__"])
    assert.throws(() => q.admin({ ...note, kind }));
  for (const kind of Object.keys(kinds)) assert.ok(q.admin({ ...note, kind }));
  q.close();
});
test("one claim, one review, no recursive tasks", async () => {
  const q = setup(),
    a = q.agent("a"),
    b = q.agent("b"),
    id = q.admin(note);
  assert.throws(() => q.admin(note));
  const [first, second] = await Promise.all([a("next"), b("next")]);
  assert.equal(first.id, id);
  assert.ok(second.stop);
  const reply = {
    id,
    answer: "Adjust the elbow",
    evidence: "Pin 3 overlaps the torso",
  };
  await assert.rejects(b("reply", reply));
  await assert.rejects(a("source", { id }));
  await a("reply", reply);
  await assert.rejects(a("reply", reply));
  assert.ok((await b("next")).stop);
  assert.equal(q.admin({ op: "list" }).rows[0].answer, reply.answer);
  q.close();
});
test("expiry, close and disable invalidate outstanding claims", async () => {
  const q = setup(),
    a = q.agent("a"),
    b = q.agent("b"),
    id = q.admin(note);
  await a("next");
  q.expire();
  assert.equal((await b("next")).id, id);
  await assert.rejects(a("check", { id }));
  q.admin({ op: "close", id });
  await assert.rejects(b("check", { id }));
  q.admin(note);
  await a("next");
  for (const enabled of [false, true]) q.admin({ op: "toggle", enabled });
  assert.ok((await a("next")).stop);
  q.close();
});
test("source is bounded and cannot be redirected by worker", async () => {
  const q = setup(),
    id = q.admin({ ...note, kind: "planning", target: "task_1" });
  const a = q.agent("a", {
    channelId: "art",
    call: async (name, args) => {
      assert.equal(name, "read_card");
      assert.deepEqual(args, { taskId: "task_1" });
      return { description: "A".repeat(1300), secret: "hidden" };
    },
  });
  await a("next");
  await assert.rejects(a("source", { id, target: "other" }));
  const result = await a("source", { id });
  assert.equal(result.text.length, 1200);
  assert.equal(result.nextOffset, 1200);
  assert.ok(!result.secret);
  assert.equal((await a("source", { id, offset: 1200 })).text.length, 100);
  q.close();
});
test("revocation during wiki read suppresses response", async () => {
  const q = setup(),
    id = q.admin({ ...note, kind: "wiki", target: "page_1" });
  const a = q.agent("a", {
    channelId: "art",
    call: async () => {
      q.admin({ op: "close", id });
      return { body: "sensitive" };
    },
  });
  await a("next");
  await assert.rejects(a("source", { id }), /Stopped/);
  q.close();
});
test("directed notes stay with the intended worker and retries resume its claim", async () => {
  const q = setup(),
    id = q.admin({ ...note, recipient: "ink" }),
    ink = q.agent("ink");
  assert.ok((await q.agent("other")("next")).stop);
  assert.equal((await ink("next")).id, id);
  q.admin({ ...note, target: "another" });
  assert.equal((await ink("next")).id, id);
  q.close();
});
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
test("two connections deliver directed independent reviews without disclosing earlier answers", async () => {
  const dir = mkdtempSync(tmpdir() + "/wabi-wait-"),
    file = dir + "/work.db";
  const owner = queue(file),
    client = queue(file);
  try {
    owner.admin({ op: "toggle", enabled: true });
    const a = client.agent("a"),
      b = client.agent("b");
    const pending = a("next", { waitSeconds: 3 });
    owner.admin({ ...note, recipient: "a,b" });
    const item = await pending;
    assert.equal(item.kind, "gallery");
    await a("reply", {
      id: item.id,
      answer: "private critique",
      evidence: "pin 3",
    });
    const second = await b("next");
    assert.notEqual(second.id, item.id);
    assert.equal(second.note, item.note);
    assert.ok(!JSON.stringify(second).includes("private critique"));
    assert.throws(() => owner.admin({ ...note, recipient: "a,c" }));
    assert.equal(owner.admin({ op: "list" }).rows.length, 2);
    const wait = client.agent("c")("next", { waitSeconds: 3 });
    owner.admin({ op: "toggle", enabled: false });
    await assert.rejects(wait, /off/);
  } finally {
    owner.close();
    client.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
