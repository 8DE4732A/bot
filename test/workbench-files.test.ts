import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateFile } from "../src/gateway/uploads.ts";
test("desk file bounds, MIME and untrusted names", () => {
  for (const name of ["../input", "a/b", "a\\b", "\n"])
    expect(() =>
      validateFile(name, "text/plain", Buffer.from("data")),
    ).toThrow();
  for (const mime of [
    "image/png",
    "text/html",
    "image/svg+xml",
    "application/pdf",
  ])
    expect(() => validateFile("fake", mime, Buffer.from("data"))).toThrow();
  expect(() =>
    validateFile("big", "text/plain", Buffer.alloc(8388609, 65)),
  ).toThrow();
});
test("authenticated attachment ownership, rollback, queue restart and sandbox read", () => {
  const cwd = mkdtempSync(join(tmpdir(), "desk-queue-"));
  try {
    for (const stage of ["write", "recover"]) {
      const r = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dir, "../scripts/workbench-queue.ts"),
          stage,
        ],
        { cwd, timeout: 20000 },
      );
      if (r.exitCode !== 0) throw Error(r.stderr.toString());
    }
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
}, 45000);
