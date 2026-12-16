// Run after cargo build --release. Uses a disposable Project and isolated Codex home.
import { createServer } from "node:http";
import {
  mkdtemp,
  writeFile,
  rm,
  stat,
  readFile,
  mkdir,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
const helper = fileURLToPath(
  new URL("../target/release/wabi-project-helper", import.meta.url),
);
const dir = await mkdtemp(tmpdir() + "/wabi-sync-");
const env = {
  ...process.env,
  HOME: dir,
  CODEX_HOME: dir + "/codex",
  NO_PROXY: "127.0.0.1",
  no_proxy: "127.0.0.1",
};
const run = (cmd, args) =>
  promisify(execFile)(cmd, args, { env, timeout: 12000, cwd: dir });
const token = "fixture-private-secret";
let requests = 0;
const server = createServer((req, res) => {
  assert.equal(req.headers.authorization, "Bot " + token);
  assert.equal(req.method, "GET");
  assert.ok(
    ["/api/projects/ch_one/tasks", "/api/wiki/ch_one/pages"].includes(req.url),
  );
  requests++;
  res.setHeader("content-type", "application/json");
  res.end('{"tasks":[],"pages":[]}');
});
try {
  await mkdir(env.CODEX_HOME);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const input = dir + "/test's download.json";
  const raw = JSON.stringify({
    version: 1,
    serverUrl: "http://127.0.0.1:" + server.address().port,
    channelId: "ch_one",
    botUserId: 1,
    botToken: token,
  });
  await writeFile(input, raw);
  const digest = createHash("sha256").update(raw).digest("hex");
  const sync = (app, hash = digest) => run(helper, ["sync", app, input, hash]);
  await assert.rejects(sync("codex", "bad"), /Wrong download/);
  assert.equal(requests, 0);
  const { stdout } = await sync("json");
  assert.ok(!stdout.includes(token));
  const [name] = Object.keys(JSON.parse(stdout).mcpServers);
  const saved = JSON.parse(stdout).mcpServers[name].args[2];
  assert.equal((await stat(saved)).mode & 0o777, 0o600);
  assert.equal(await readFile(saved, "utf8"), raw);
  await sync("codex");
  const config = await readFile(env.CODEX_HOME + "/config.toml", "utf8");
  assert.ok(
    config.includes(name) && config.includes(saved) && !config.includes(token),
  );
  assert.equal(requests, 4);
  // Capture Hermes arguments without changing a real profile.
  await writeFile(dir + "/hermes", '#!/bin/sh\nprintf "%s\\n" "$@"', {
    mode: 0o700,
  });
  env.PATH = dir + ":" + env.PATH;
  assert.deepEqual((await sync("hermes")).stdout.split("\n").slice(0, 9), [
    "mcp",
    "add",
    name,
    "--command",
    helper,
    "--args",
    "mcp",
    "--connection",
    saved,
  ]);
  console.log(
    "PASS: digest, scoped reads, saved key mode, isolated Codex CLI registration, Hermes argv",
  );
} finally {
  server.close();
  await rm(dir, { recursive: true, force: true });
}
