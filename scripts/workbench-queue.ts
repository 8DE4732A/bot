// Run each stage in its own process and directory supplied by the offline suite.
import assert from "node:assert/strict";
import { existsSync, renameSync, writeFileSync, readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { DatabaseStore } from "../src/config/database-store.ts";
import { AdminWebServer } from "../src/server/server.ts";
import { commitFiles, prepareFiles } from "../src/gateway/uploads.ts";
import { SandboxedExecutionEnv } from "../src/sandbox/execution-env.ts";
import { defaultSandbox } from "../src/config/sandbox-defaults.ts";
const store = new DatabaseStore(),
  agent = "desk-unit",
  session = "local:00000000-0000-4000-8000-000000000001",
  cwd = process.cwd() + "/work";
if (process.argv[2] === "write") {
  store.saveAgent({
    id: agent,
    name: "Test",
    model: { provider: "test", modelId: "test" },
    instructions: "",
    workspaceDir: cwd,
  } as any);
  const server = new AdminWebServer(0, "127.0.0.1", { authToken: "fixture" });
  const port = await server.start();
  const url =
    "http://127.0.0.1:" +
    port +
    "/api/desk-files?agentId=" +
    agent +
    "&sessionId=" +
    session;
  const upload = (token: string, type = "text/plain") =>
    fetch(url, {
      method: "POST",
      headers: {
        "x-bot-token": token,
        "content-type": type,
        "x-file-name": "notes.txt",
      },
      body: "hello sandbox",
    });
  assert.equal((await upload("wrong")).status, 401);
  assert.equal((await upload("fixture", "image/png")).status, 400);
  const { id } = (await (await upload("fixture")).json()) as any;
  assert.ok(id);
  const save = (a: string, s: string, ids = [id]) =>
    commitFiles(a, s, undefined, ids, "", (msg) =>
      store.enqueueQueuedPrompt(a, s, msg, "desktop"),
    );
  assert.throws(() => save(agent, session.slice(0, -1) + "2"));
  assert.throws(() => save("agent-default", session));
  assert.throws(() => save(agent, session, [id, id]));
  save(agent, session);
  assert.throws(() => save(agent, session));
  for (let i = 0; i < 16; i++)
    assert.equal((await upload("fixture")).status, 200);
  assert.equal((await upload("fixture")).status, 400);
  process.exit(0);
}
const [head] = store.listQueuedPrompts();
assert.equal(head.source, "desktop");
const turn = await prepareFiles(agent, session, head.message);
const file = turn.text.split("\n").at(-1)!;
const env = new SandboxedExecutionEnv({
  cwd,
  agentId: agent,
  sandboxConfig: defaultSandbox(cwd),
});
const read = await env.readTextFile(file, BACKGROUND_CONTEXT);
assert.ok(read.ok);
assert.equal(read.value, "hello sandbox");
turn.cleanup();
assert.ok(!existsSync(file));

const second = await prepareFiles(agent, session, head.message);
const path = second.text.split("\n").at(-1)!;
renameSync(path, path + ".saved");
writeFileSync(path, "replacement");
second.complete();
second.cleanup();
assert.equal(readFileSync(path, "utf8"), "replacement");
await assert.rejects(prepareFiles(agent, session, head.message));
