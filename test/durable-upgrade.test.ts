import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

// 1.7.0 Harness 生成的 v2 数据库 SQL dump，仅将任务启动和重试时间固定到过去。
const fixture = readFileSync(join(import.meta.dir, "fixtures/durable-1.7.sql"), "utf8");

for (const invalid of ["\u0000", "\ud800"]) {
  test(`v3 拒绝非法历史索引 U+${invalid.charCodeAt(0).toString(16)}，完整回滚后允许重试`, async () => {
    const dir = mkdtempSync(join(tmpdir(), "bot-migration-"));
    const path = join(dir, "conversations.sqlite");
    const db = new Database(path);
    try {
      db.exec(fixture);
      db.run("UPDATE documents SET key_value = ? WHERE id = 3", [JSON.stringify(invalid)]);
      await expect(openNodeSqliteStorage(path)).rejects.toThrow();
      const version = () => db.query("SELECT version FROM durable_schema").get();
      expect(version()).toEqual({ version: 2 });
      expect(db.query("SELECT kind FROM tasks WHERE id=10").get()).toEqual({ kind: '"bot.scheduled-prompt"' });
      expect(db.query("SELECT request_id FROM submissions").get()).toEqual({ request_id: '"schedule:legacy:0:1000"' });
      db.run("UPDATE documents SET key_value = ? WHERE id = 3", ['""']);
      for (let i = 0; i < 2; i++) {
        const storage = await openNodeSqliteStorage(path);
        await storage.close(context);
        expect(version()).toEqual({ version: 3 });
        expect(db.query("SELECT kind, key_value FROM documents WHERE id=3").get()).toEqual({ kind: "pi.live", key_value: "" });
        expect(db.query("SELECT request_id FROM submissions").get()).toEqual({ request_id: "schedule:legacy:0:1000" });
        expect(db.query("SELECT kind FROM tasks WHERE id=10").get()).toEqual({ kind: "bot.scheduled-prompt" });
        expect(db.query("SELECT json_extract(record, '$.data') AS data FROM entries").get()).toEqual({ data: "历史消息" });
      }
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
