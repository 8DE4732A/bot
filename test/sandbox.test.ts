import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { defaultSandbox } from "../src/config/sandbox-defaults.ts";
import { afterAll, describe, expect, it } from "bun:test";
import { linkSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PathGuard } from "../src/sandbox/path-guard.ts";
import { hardlinkBlocked, SandboxedExecutionEnv } from "../src/sandbox/execution-env.ts";

describe("Sandbox hardlink guard", () => {
  it("blocks hardlink creation commands", () => {
    expect(hardlinkBlocked("ln a b")).toBe(true);
    expect(hardlinkBlocked("ln -f a b")).toBe(true);
    expect(hardlinkBlocked("/bin/ln a b")).toBe(true);
    expect(hardlinkBlocked("link a b")).toBe(true);
    expect(hardlinkBlocked("cp -l a b")).toBe(true);
    expect(hardlinkBlocked("cp --link a b")).toBe(true);
    expect(hardlinkBlocked("cp -rl a b")).toBe(true);
    expect(hardlinkBlocked("echo ok; ln a b")).toBe(true);
    // wrapper / 间接执行形态
    expect(hardlinkBlocked("env ln a b")).toBe(true);
    expect(hardlinkBlocked("command ln a b")).toBe(true);
    expect(hardlinkBlocked("busybox ln a b")).toBe(true);
    expect(hardlinkBlocked("sudo ln a b")).toBe(true);
    expect(hardlinkBlocked("bash -c 'ln a b'")).toBe(true);
    expect(hardlinkBlocked("find . -exec ln a b \\;")).toBe(true);
    expect(hardlinkBlocked("python3 -c 'os.link(\"a\", \"b\")'")).toBe(true);
    expect(hardlinkBlocked("node -e 'require(\"fs\").linkSync(\"a\",\"b\")'")).toBe(true);
    expect(hardlinkBlocked('l"n" a b')).toBe(true);
    expect(hardlinkBlocked('/bin/l""n a b')).toBe(true);
    expect(hardlinkBlocked("sudo -u root ln a b")).toBe(true);
    expect(hardlinkBlocked("env PATH=/tmp ln a b")).toBe(true);
    expect(hardlinkBlocked("xargs ln a b")).toBe(true);
  });

  it("allows symlinks, ordinary copies and read-only queries", () => {
    expect(hardlinkBlocked("ln -s a b")).toBe(false);
    expect(hardlinkBlocked("ln -sf a b")).toBe(false);
    expect(hardlinkBlocked("bash -c 'ln -s a b'")).toBe(false);
    expect(hardlinkBlocked("cp a b")).toBe(false);
    expect(hardlinkBlocked("cp -r a b")).toBe(false);
    expect(hardlinkBlocked("/bin/cp a b")).toBe(false);
    expect(hardlinkBlocked("grep ln file.txt")).toBe(false);
    expect(hardlinkBlocked("echo 'ln a b'")).toBe(false);
    expect(hardlinkBlocked("printf 'link'")).toBe(false);
    expect(hardlinkBlocked("which ln")).toBe(false);
    expect(hardlinkBlocked("man ln")).toBe(false);
    expect(hardlinkBlocked("command -v ln")).toBe(false);
    // 参数里出现 link 不应误杀
    expect(hardlinkBlocked("git checkout link")).toBe(false);
    expect(hardlinkBlocked("npm run link")).toBe(false);
    expect(hardlinkBlocked("rm link")).toBe(false);
    expect(hardlinkBlocked("chmod +x link")).toBe(false);
    expect(hardlinkBlocked("cp file link")).toBe(false);
  });
});

describe("Sandbox PathGuard", () => {
  const workspace = "/tmp/sandbox-agent-ws";
  const guard = new PathGuard(workspace, {
    enabled: true,
    network: { allowedDomains: ["github.com"], deniedDomains: [] },
    filesystem: {
      allowWrite: [workspace, "/tmp/allowed"],
      denyRead: ["~/.ssh", "~/.aws", ".env*"],
      denyWrite: [".git", "*.pem"],
    },
  });

  it("should allow writing inside allowed directories", () => {
    const res = guard.checkCanWrite(`${workspace}/index.ts`);
    expect(res.allowed).toBe(true);

    const resTmp = guard.checkCanWrite("/tmp/allowed/output.txt");
    expect(resTmp.allowed).toBe(true);
  });

  it("should block writing outside allowed directories", () => {
    const res = guard.checkCanWrite("/etc/hosts");
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("outside allowed write paths");
  });

  it("should block writing to denyWrite patterns", () => {
    const res = guard.checkCanWrite(`${workspace}/secret.pem`);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("denyWrite");
  });

  it("should block reading sensitive denyRead patterns", () => {
    const res = guard.checkCanRead("~/.ssh/id_rsa");
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("Read access denied");

    const resEnv = guard.checkCanRead(`${workspace}/.env.production`);
    expect(resEnv.allowed).toBe(false);
  });

  it("should allow reading ordinary files in workspace", () => {
    const res = guard.checkCanRead(`${workspace}/README.md`);
    expect(res.allowed).toBe(true);
  });
});

describe("Sandbox PathGuard (hardened semantics)", () => {
  const root = mkdtempSync(join(tmpdir(), "bot-guard-hardened-"));
  const ws = join(root, "ws");
  const guardSecret = join(root, "guard-secret.sqlite");
  const guard = new PathGuard(ws, {
    enabled: true,
    network: { allowedDomains: [], deniedDomains: [] },
    filesystem: {
      allowWrite: [ws],
      denyRead: ["~/.ssh", ".env*"],
      denyWrite: [".git"],
    },
  }, [guardSecret]);
  mkdirSync(ws, { recursive: true });
  writeFileSync(guardSecret, "secret");

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("blocks platform deny list regardless of agent config", () => {
    const res = guard.checkCanRead(guardSecret);
    expect(res.allowed).toBe(false);
    expect(res.reason).toContain("platform rule");
  });

  it("matches bare-name deny patterns at any directory depth", () => {
    expect(guard.checkCanRead(ws + "/.env.production").allowed).toBe(false);
    expect(guard.checkCanRead(ws + "/sub/dir/.env.local").allowed).toBe(false);
    // 同名语义对写侧 deny 也生效 (嵌套 .git)
    expect(guard.checkCanWrite(ws + "/sub/.git/config").allowed).toBe(false);
    // 非 deny 内容正常放行
    expect(guard.checkCanRead(ws + "/notes.txt").allowed).toBe(true);
  });

  it("collects inode fingerprints from glob and directory entries (hard link defense)", () => {
    const secretFile = join(root, "secret.sqlite");
    const guardLogs = join(root, "guard-logs");
    writeFileSync(secretFile, "keys");
    mkdirSync(guardLogs, { recursive: true });
    writeFileSync(join(guardLogs, "bot.log"), "log");

    // 模拟生产清单形态: glob (bot.sqlite*) 与目录条目的文件都要进指纹集
    const guard2 = new PathGuard(ws, {
      enabled: true,
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { allowWrite: [ws], denyRead: [], denyWrite: [] },
    }, [join(root, "secret.sqlite*"), guardLogs]);

    // 硬链接 (同 inode 第二名字) 读必须被拒
    linkSync(secretFile, join(ws, "leak-hard"));
    expect(guard2.checkCanRead(join(ws, "leak-hard")).allowed).toBe(false);
    linkSync(join(guardLogs, "bot.log"), join(ws, "leak-log"));
    expect(guard2.checkCanRead(join(ws, "leak-log")).allowed).toBe(false);
    // 非 protect 文件不受影响
    expect(guard2.checkCanRead(join(ws, "plain.txt")).allowed).toBe(true);
  });

  it("resolves symlinks before policy matching", () => {
    // workspace 内的 symlink 指向平台保护文件: 读必须被拒
    symlinkSync(guardSecret, join(ws, "leak"));
    const readRes = guard.checkCanRead(join(ws, "leak"));
    expect(readRes.allowed).toBe(false);

    // workspace 内的 symlink 指向 allowWrite 之外: 写必须被拒
    symlinkSync(join(root, "outside-target"), join(ws, "escape"));
    const writeRes = guard.checkCanWrite(join(ws, "escape"));
    expect(writeRes.allowed).toBe(false);
  });
});

it("上游新增执行环境方法必须经过沙盒审计", () => {
  // 路径计算无 I/O，readTextLines 委托已受保护的 openTextLineReader，cleanup 回收进程。
  const inherited = Object.getOwnPropertyNames(NodeExecutionEnv.prototype)
    .filter((name) => !Object.hasOwn(SandboxedExecutionEnv.prototype, name));
  expect(inherited.sort()).toEqual(["absolutePath", "cleanup", "joinPath", "readTextLines"]);
});

it("关闭沙盒时仍拒绝向平台保护目录写入", () => {
  const root = mkdtempSync(join(tmpdir(), "flush-guard-"));
  try {
    const config = defaultSandbox(root);
    config.enabled = false;
    const protectedDir = join(root, "protected");
    mkdirSync(protectedDir);
    const guard = new PathGuard(root, config, [protectedDir]);
    expect(guard.checkCanWrite(protectedDir).allowed).toBe(false);
    expect(guard.checkCanWrite(root).allowed).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
