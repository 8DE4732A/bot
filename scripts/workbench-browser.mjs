import { chromium } from "playwright-core";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const shots = mkdtempSync(join(tmpdir(), "workbench-shots-"));
console.log("Screenshots", shots);
const fixture = spawn("bun", ["scripts/workbench-fixture.ts"], {
  stdio: ["ignore", "pipe", "inherit"],
});
const turns = [];
let outbound = 0;
try {
  const url = await new Promise((resolve, reject) => {
    fixture.on("error", reject);
    fixture.on("exit", () =>
      reject(new Error("Gateway exited before startup")),
    );
    createInterface({ input: fixture.stdout }).on("line", (line) => {
      if (line.startsWith("READY "))
        resolve("http://127.0.0.1:" + line.split(" ")[1] + "/");
      if (line.startsWith("TURN ")) turns.push(line);
      if (line === "OUTBOUND") outbound++;
    });
  });
  const b = await chromium.launch(
    process.env.CHROME_PATH
      ? { executablePath: process.env.CHROME_PATH }
      : { channel: "chrome" },
  );
  const p = await b.newPage({ viewport: { width: 1240, height: 840 } });
  p.setDefaultTimeout(12000);
  let sockets = 0;
  p.on("websocket", () => sockets++);
  p.on("pageerror", (e) => console.log(e.message));
  const t = (name) => p.getByText(name, { exact: true }).first(),
    btn = (name) => p.getByRole("button", { name, exact: true }),
    input = p.locator("textarea"),
    shot = (name) => p.screenshot({ path: join(shots, name + ".png") });
  await p.addInitScript(() => {
    const Original = window.WebSocket;
    window.WebSocket = class extends Original {
      constructor(...args) {
        super(...args);
        window.testSocket = this;
      }
    };
  });
  try {
    await p.goto(url);
    await btn("概览").waitFor();
    console.log("web overview OK");
    await p.goto(url + "?desktop=1#/chat");
    await btn("设置").waitFor();
    assert.equal(await p.locator("aside").count(), 1);
    assert.equal(await btn("概览").count(), 0);
    await t("版本发布").click();
    await p.getByText(/verify_build/).waitFor();
    await p.getByText(/已连接/).waitFor();
    console.log("chat sidebar and tools OK");
    await input.fill("再核对一下 SHA-256 校验值");
    await btn("提交给 Agent").click();
    await p.getByText(/check_artifacts/).waitFor();
    await input.fill("检查完以后把结果列成表格。");
    const started = sockets;
    await shot("chat");
    await btn("设置").click();
    await btn("模型服务商").click();
    await btn("对话渠道").click();
    await btn("定时任务").click();
    await shot("settings");
    await btn("返回会话").click();
    await p.getByText(/check_artifacts/).waitFor();
    assert.equal(sockets, started);
    assert.equal(await input.inputValue(), "检查完以后把结果列成表格。");
    console.log("settings stream continuity OK");
    await p.locator("input[type=search]").fill("飞书");
    await t("客户端研发").click();
    assert.equal(await input.inputValue(), "");
    await input.fill("另一个会话");
    await btn("新建会话").click();
    await p.getByLabel("选择 Agent").selectOption("agent-default");
    await shot("new");
    await btn("创建本地会话").click();
    assert.equal(await input.inputValue(), "");
    await input.fill("本地草稿");
    await p.reload();
    await input.waitFor();
    assert.equal(await input.inputValue(), "本地草稿");
    await t("版本发布").click();
    await p.getByText(/check_artifacts/).waitFor();
    assert.equal(await input.inputValue(), "检查完以后把结果列成表格。");
    console.log("agent selection, search, draft isolation and reload OK");
    await p.setViewportSize({ width: 420, height: 780 });
    await btn("会话列表").click();
    await btn("设置").click();
    await btn("返回会话").click();
    await input.waitFor();
    assert.equal(
      await p.evaluate(() => document.documentElement.scrollWidth),
      420,
    );
    await shot("narrow");
    await btn("会话列表").click();
    await t("客户端研发").click();
    assert.equal(await input.inputValue(), "另一个会话");
    console.log("narrow OK");
    await p.setViewportSize({ width: 1240, height: 840 });
    await t("版本发布").click();
    await p.getByText(/check_artifacts/).waitFor();
    const before = sockets;
    await p.evaluate(() => window.testSocket.close());
    await p.getByText(/连接中断/).waitFor();
    await p.waitForFunction(
      () => window.testSocket.readyState === WebSocket.OPEN,
    );
    assert.equal(sockets, before + 1);
    assert.equal(await input.inputValue(), "检查完以后把结果列成表格。");
    await p.getByText(/check_artifacts/).waitFor();
    await btn("停止并清队列").click();
    console.log("online OK");
    await t("客户端研发").click();
    await p.getByText(/已连接/).waitFor();
    await input.fill("核对截图和发布说明中的版本号");
    const paste = () =>
      input.evaluate(async (el) => {
        const c = document.createElement("canvas");
        c.width = 240;
        c.height = 160;
        const ctx = c.getContext("2d");
        ctx.fillStyle = "#3259b8";
        ctx.fillRect(0, 0, 240, 160);
        ctx.fillStyle = "white";
        ctx.font = "32px sans-serif";
        ctx.fillText("v1.6.0", 68, 94);
        const dt = new DataTransfer();
        dt.items.add(
          new File([await new Promise((r) => c.toBlob(r))], "版本.png", {
            type: "image/png",
          }),
        );
        el.dispatchEvent(
          new ClipboardEvent("paste", {
            clipboardData: dt,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
    await paste();
    await btn("移除 版本.png").waitFor();
    await p
      .locator("input[type=file]")
      .setInputFiles({
        name: "extra.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("extra"),
      });
    await btn("移除 extra.txt").click();
    await input.evaluate((el) => {
      const dt = new DataTransfer();
      dt.items.add(
        new File(["release notes"], "notes.txt", { type: "text/plain" }),
      );
      el.dispatchEvent(
        new DragEvent("drop", {
          dataTransfer: dt,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    await btn("移除 notes.txt").waitFor();
    await btn("设置").click();
    await btn("返回会话").click();
    await t("周末行程").click();
    assert.equal(await p.locator(".desk-files img").count(), 0);
    await t("客户端研发").click();
    await p.reload();
    await btn("移除 notes.txt").waitFor();
    await p.locator(".desk-compose img").waitFor();
    await t("梳理下一版的更新日志").waitFor();
    await shot("attachments");
    await btn("提交给 Agent").click();
    await p.locator(".chat__log img").waitFor();
    await p.reload();
    await p.locator(".chat__log img").waitFor();
    await paste();
    await btn("移除 版本.png").waitFor();
    await btn("提交给 Agent").click();
    await p.locator(".chat__log img").nth(1).waitFor();
    console.log(
      "paste, picker, drop, draft isolation, vision, files, image-only and history OK",
    );
  } catch (e) {
    await shot("error");
    throw e;
  } finally {
    await b.close();
  }
  assert.deepEqual(turns, [
    "TURN telegram-test:版本发布 desktop",
    "TURN feishu-test:客户端研发 desktop",
    "TURN feishu-test:客户端研发 desktop",
  ]);
  assert.equal(outbound, 0);
} finally {
  fixture.kill();
}
