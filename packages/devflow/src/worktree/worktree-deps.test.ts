import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cloneDirApfs,
  computeDepsStamp,
  DEPS_STAMP_FILE,
  detectPackageManager,
  partitionEntries,
  readDepsStamp,
  syncWorktreeDeps,
  type SyncDepsDeps,
} from "./worktree-deps.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepoWithWorktree(lockFile = "pnpm-lock.yaml", lockContent = "lockfileVersion: '9.0'\n") {
  const base = mkdtempSync(join(tmpdir(), "nexus-deps-"));
  dirs.push(base);
  const main = join(base, "repo");
  mkdirSync(main, { recursive: true });
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.email", "t@e.st");
  git(main, "config", "user.name", "t");
  writeFileSync(join(main, lockFile), lockContent);
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "init");
  const wt = join(main, ".worktrees/feat-a");
  git(main, "worktree", "add", "-q", wt, "-b", "feat/a");
  return { main: realpathSync(main), wt: realpathSync(wt) };
}

function fakeDeps(over: Partial<SyncDepsDeps> = {}): { deps: SyncDepsDeps; logs: string[]; installs: string[]; clones: number } {
  const logs: string[] = [];
  const installs: string[] = [];
  let clones = 0;
  const deps: SyncDepsDeps = {
    platform: "darwin",
    arch: "arm64",
    nodeAbi: "127",
    cloneDir: (src, dest) => {
      clones += 1;
      cpSync(src, dest, { recursive: true });
    },
    runInstall: (cmd, args, cwd) => {
      installs.push(`${cmd} ${args.join(" ")}`);
      mkdirSync(join(cwd, "node_modules"), { recursive: true });
    },
    log: (m) => logs.push(m),
    ...over,
  };
  return {
    deps,
    logs,
    installs,
    get clones() {
      return clones;
    },
  };
}

describe("detectPackageManager & stamp", () => {
  it("按 lockfile 自动识别 pnpm / npm，缺失时报错", () => {
    const dir = mkdtempSync(join(tmpdir(), "nexus-pm-"));
    dirs.push(dir);
    expect(() => detectPackageManager(dir)).toThrow(/--pm/);
    writeFileSync(join(dir, "package-lock.json"), "{}\n");
    expect(detectPackageManager(dir)).toBe("npm");
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    expect(detectPackageManager(dir)).toBe("pnpm");
  });
});

describe("syncWorktreeDeps", () => {
  it("post-create：macOS 且主仓无 stamp 但 lockfile 一致时 APFS 克隆并写 stamp，再次运行跳过", () => {
    const { main, wt } = makeRepoWithWorktree();
    mkdirSync(join(main, "node_modules/pkg"), { recursive: true });
    writeFileSync(join(main, "node_modules/pkg/index.js"), "export default 1;\n");

    const f = fakeDeps();
    const r1 = syncWorktreeDeps({ cwd: wt, mode: "post-create" }, f.deps);
    expect(r1.action).toBe("cloned");
    expect(f.clones).toBe(1);
    expect(f.installs).toEqual([]);
    expect(existsSync(join(wt, "node_modules/pkg/index.js"))).toBe(true);
    expect(readDepsStamp(join(wt, "node_modules"))?.pm).toBe("pnpm");

    const r2 = syncWorktreeDeps({ cwd: wt, mode: "post-create" }, f.deps);
    expect(r2.action).toBe("skipped");
  });

  it("post-create：APFS 克隆失败时清理临时目录并回落到包管理器安装", () => {
    const { main, wt } = makeRepoWithWorktree("package-lock.json", '{"lockfileVersion":3}\n');
    mkdirSync(join(main, "node_modules/a"), { recursive: true });
    const f = fakeDeps({
      cloneDir: (_src, dest) => {
        mkdirSync(dest, { recursive: true });
        throw new Error("EXDEV: cross-device link");
      },
    });
    const r = syncWorktreeDeps({ cwd: wt, mode: "post-create" }, f.deps);
    expect(r.action).toBe("installed");
    expect(f.installs).toEqual(["npm ci --include=dev --no-audit --no-fund --prefer-offline"]);
    expect(f.logs.some((l) => l.includes("回落"))).toBe(true);
    expect(readDepsStamp(join(wt, "node_modules"))?.pm).toBe("npm");
  });

  it("post-create：无 lockfile 且指定 --pm npm 时附加 --include=dev 与离线参数", () => {
    const { wt } = makeRepoWithWorktree("README.md", "# empty\n");
    const f = fakeDeps();
    const r = syncWorktreeDeps({ cwd: wt, mode: "post-create", pm: "npm" }, f.deps);
    expect(r.action).toBe("installed");
    expect(f.installs).toEqual(["npm install --include=dev --no-audit --no-fund --prefer-offline"]);
  });

  it("post-create：非 macOS 或主仓 stamp Node ABI 不匹配时直接走包管理器安装", () => {
    const { main, wt } = makeRepoWithWorktree();
    mkdirSync(join(main, "node_modules/a"), { recursive: true });
    const staleStamp = computeDepsStamp(main, "pnpm", { nodeAbi: "115", platform: "darwin", arch: "arm64" })!;
    writeFileSync(join(main, "node_modules", DEPS_STAMP_FILE), JSON.stringify(staleStamp));

    const f1 = fakeDeps();
    expect(syncWorktreeDeps({ cwd: wt, mode: "post-create" }, f1.deps).action).toBe("installed");
    expect(f1.installs).toEqual(["pnpm install --frozen-lockfile"]);

    const f2 = fakeDeps({ platform: "linux" });
    rmSync(join(wt, "node_modules"), { recursive: true, force: true });
    expect(syncWorktreeDeps({ cwd: wt, mode: "post-create" }, f2.deps).action).toBe("installed");
  });

  it("post-merge：stamp 一致时跳过安装，lockfile 变化后重装并刷新 stamp", () => {
    const { main } = makeRepoWithWorktree();
    const f = fakeDeps();
    expect(syncWorktreeDeps({ cwd: main, mode: "post-merge" }, f.deps).action).toBe("installed");
    expect(syncWorktreeDeps({ cwd: main, mode: "post-merge" }, f.deps).action).toBe("skipped");

    writeFileSync(join(main, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n# changed\n");
    expect(syncWorktreeDeps({ cwd: main, mode: "post-merge" }, f.deps).action).toBe("installed");
    expect(f.installs).toHaveLength(2);
  });

  it("支持 --dir 子目录并拒绝越界路径", () => {
    const { main, wt } = makeRepoWithWorktree();
    mkdirSync(join(main, "server/node_modules/a"), { recursive: true });
    writeFileSync(join(main, "server/package-lock.json"), '{"v":1}\n');
    mkdirSync(join(wt, "server"), { recursive: true });
    writeFileSync(join(wt, "server/package-lock.json"), '{"v":1}\n');

    const f = fakeDeps();
    const r = syncWorktreeDeps({ cwd: wt, mode: "post-create", dir: "server", pm: "npm" }, f.deps);
    expect(r.action).toBe("cloned");
    expect(r.targetDir).toBe(join(wt, "server"));
    expect(() => syncWorktreeDeps({ cwd: wt, mode: "post-create", dir: "../escape" }, f.deps)).toThrow(/相对路径/);
    expect(() => syncWorktreeDeps({ cwd: wt, mode: "post-create", dir: "missing" }, f.deps)).toThrow(/不存在/);
  });

  it("fallbackDir（appRoot）：子目录有 lockfile 时优先子目录；workspace monorepo 仅根有 lockfile 时自动回落仓库根；显式 dir 不回落", () => {
    const { main, wt } = makeRepoWithWorktree("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    mkdirSync(join(main, "node_modules/root-pkg"), { recursive: true });
    mkdirSync(join(wt, "apps/web"), { recursive: true });

    const f1 = fakeDeps();
    const rRoot = syncWorktreeDeps({ cwd: wt, mode: "post-create", fallbackDir: "apps/web" }, f1.deps);
    expect(rRoot.action).toBe("cloned");
    expect(rRoot.targetDir).toBe(wt);

    // 显式指定 dir: "apps/web" 且无 lockfile 时不回落，直接报错
    expect(() => syncWorktreeDeps({ cwd: wt, mode: "post-create", dir: "apps/web" }, f1.deps)).toThrow(/找不到/);

    // 子目录自带 lockfile 时优先同步子目录
    mkdirSync(join(main, "apps/web/node_modules/sub-pkg"), { recursive: true });
    writeFileSync(join(main, "apps/web/package-lock.json"), '{"v":1}\n');
    writeFileSync(join(wt, "apps/web/package-lock.json"), '{"v":1}\n');
    const f2 = fakeDeps();
    const rSub = syncWorktreeDeps({ cwd: wt, mode: "post-create", fallbackDir: "apps/web" }, f2.deps);
    expect(rSub.action).toBe("cloned");
    expect(rSub.targetDir).toBe(join(wt, "apps/web"));
    expect(rSub.pm).toBe("npm");

    // 显式 dir: "." 时严格走仓库根（即便子目录有 lockfile）
    rmSync(join(wt, "node_modules"), { recursive: true, force: true });
    const f3 = fakeDeps();
    const rExplicitRoot = syncWorktreeDeps({ cwd: wt, mode: "post-create", dir: "." }, f3.deps);
    expect(rExplicitRoot.targetDir).toBe(wt);
    expect(rExplicitRoot.pm).toBe("pnpm");
  });
});

describe("partitionEntries & cloneDirApfs", () => {
  it("按并发数均匀轮询分桶并处理边界情况", () => {
    expect(partitionEntries([], 8)).toEqual([]);
    expect(partitionEntries(["a", "b"], 8)).toEqual([["a"], ["b"]]);
    expect(partitionEntries(["a", "b", "c", "d", "e"], 2)).toEqual([
      ["a", "c", "e"],
      ["b", "d"],
    ]);
    expect(partitionEntries(["a", "b", "c"], 1)).toEqual([["a", "b", "c"]]);
  });

  it.skipIf(process.platform !== "darwin")("macOS 并发分片克隆保留嵌套目录、隐藏文件与软链", () => {
    const base = mkdtempSync(join(tmpdir(), "nexus-apfs-"));
    dirs.push(base);
    const src = join(base, "src");
    const dest = join(base, "dest");
    mkdirSync(join(src, "@scope/pkg"), { recursive: true });
    mkdirSync(join(src, ".bin"), { recursive: true });
    writeFileSync(join(src, "@scope/pkg/index.js"), "export const ok = 1;\n");
    writeFileSync(join(src, ".hidden"), "secret=1\n");
    writeFileSync(join(src, "plain.txt"), "hello\n");
    symlinkSync("../@scope/pkg/index.js", join(src, ".bin/tool"));

    cloneDirApfs(src, dest, 4);
    expect(readFileSync(join(dest, "@scope/pkg/index.js"), "utf8")).toBe("export const ok = 1;\n");
    expect(readFileSync(join(dest, ".hidden"), "utf8")).toBe("secret=1\n");
    expect(readFileSync(join(dest, "plain.txt"), "utf8")).toBe("hello\n");
    expect(lstatSync(join(dest, ".bin/tool")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(dest, ".bin/tool"))).toBe("../@scope/pkg/index.js");
  });
});
