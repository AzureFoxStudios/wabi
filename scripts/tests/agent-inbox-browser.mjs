import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_PATH || "playwright");
const dir = mkdtempSync(tmpdir() + "/wabi-test-");
const start = (...args) =>
  spawn(process.execPath, ["scripts/wabi-inbox.mjs", ...args], {
    env: {
      ...process.env,
      WABI_INBOX_DB: dir + "/demo.sqlite",
      WABI_PROJECT_CONNECTION: "",
    },
  });
const ui = start("ui"),
  mcp = start("mcp", "ink");
let browser;
try {
  const lines = createInterface({ input: mcp.stdout })[Symbol.asyncIterator]();
  let i = 0;
  async function rpc(method, params = {}) {
    mcp.stdin.write(
      JSON.stringify({ id: ++i, jsonrpc: "2.0", method, params }) + "\n",
    );
    return JSON.parse((await lines.next()).value).result;
  }
  const url = (
    await createInterface({ input: ui.stdout })[Symbol.asyncIterator]().next()
  ).value;
  browser = await chromium.launch({
    executablePath: process.env.CHROME,
    args: ["--no-proxy-server"],
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", console.error);
  await page.goto(url);
  await page.waitForSelector("#power:enabled");
  assert.equal(await page.isChecked("#power"), false);
  await page.click("#power");
  await page.selectOption("select", "gallery");
  await page.fill("[name=channel]", "ch_art");
  await page.fill("[name=target]", "Poster v2 / pin 3");
  await page.fill("textarea", "Check the silhouette");
  await page.fill("[name=limits]", "Pin 3 only");
  await page.fill("[name=acceptance]", "Give one observation");
  await page.click("form button");
  await page.waitForSelector("article");
  await rpc("initialize", { protocolVersion: "2025-06-18" });
  assert.deepEqual(
    (await rpc("tools/list")).tools.map((t) => t.name),
    ["next", "check", "source", "reply"],
  );
  const task = JSON.parse(
    (await rpc("tools/call", { name: "next" })).content[0].text,
  );
  assert.equal(task.kind, "gallery");
  assert.equal(
    (
      await rpc("tools/call", {
        name: "reply",
        arguments: {
          id: task.id,
          answer: "<b>Move the elbow</b>",
          evidence: "Pin 3 overlaps the body",
        },
      })
    ).isError,
    undefined,
  );
  await page.getByText("<b>Move the elbow</b>").waitFor();
  await page.getByText("Evidence · Pin 3 overlaps the body").waitFor();
  page.once("dialog", (d) => d.accept("Fixed in v3"));
  await page.getByText("Resolve discussion").click();
  await page.getByText("Reopen", { exact: true }).waitFor();
  await page.getByText(/closed/).waitFor();
  console.log("Passed browser + MCP round trip");
} finally {
  ui.kill();
  mcp.kill();
  await browser?.close();
  rmSync(dir, { recursive: true, force: true });
}
