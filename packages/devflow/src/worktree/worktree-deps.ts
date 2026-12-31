/**
 * 工作树 APFS 秒级依赖同步（nexus-devflow worktree sync-deps）：
 * - post-create：工作树与主仓 lockfile SHA-256 及 Node ABI / OS / Arch 一致且在 macOS 上时，
 *   用 cp -Rc 先克隆到同目录临时目录再原子改名替换 node_modules；失败或条件不满足自动回落到包管理器安装。
 * - post-merge：主仓合入后对比 lockfile SHA-256 + 运行环境指纹，未变直接跳过，有变才执行安装并刷新 stamp。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { isInside } from "./worktree-lib.ts";
import { resolveRepoLayout } from "./worktree.ts";

export const DEPS_STAMP_FILE = ".nexus-deps-stamp.json";

export type PackageManager = "npm" | "pnpm";
export type SyncDepsMode = "post-create" | "post-merge";

export interface DepsStamp {
  pm: PackageManager;
  lockFile: string;
  lockHash: string;
  nodeAbi: string;
  platform: string;
  arch: string;
}

export interface SyncDepsDeps {
  platform: string;
  arch: string;
  nodeAbi: string;
  cloneDir(src: string, dest: string): void;
  runInstall(cmd: string, args: readonly string[], cwd: string): void;
  log(message: string): void;
}

export interface SyncDepsOptions {
  cwd: string;
  mode: SyncDepsMode;
  pm?: PackageManager;
  dir?: string;
}

export interface SyncDepsResult {
  action: "cloned" | "installed" | "skipped";
  pm: PackageManager;
  targetDir: string;
}

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

export function defaultSyncDepsDeps(log: (message: string) => void = (m) => console.log(m)): SyncDepsDeps {
  return {
    platform: process.platform,
    arch: process.arch,
    nodeAbi: process.versions.modules,
    cloneDir: (src, dest) => {
      execFileSync("cp", ["-Rc", src, dest], { stdio: ["ignore", "pipe", "pipe"] });
    },
    runInstall: (cmd, args, cwd) => {
      execFileSync(cmd, args, { cwd, stdio: ["ignore", 2, 2] });
    },
    log,
  };
}

/** 根据目标目录 lockfile 探测包管理器 */
export function detectPackageManager(targetDir: string): PackageManager {
  if (existsSync(join(targetDir, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(targetDir, "package-lock.json")) || existsSync(join(targetDir, "npm-shrinkwrap.json"))) return "npm";
  throw new Error(`[sync-deps] 在 ${targetDir} 找不到 pnpm-lock.yaml 或 package-lock.json，请用 --pm npm|pnpm 指定`);
}

function lockFileOf(targetDir: string, pm: PackageManager): string | null {
  if (pm === "pnpm") return existsSync(join(targetDir, "pnpm-lock.yaml")) ? "pnpm-lock.yaml" : null;
  if (existsSync(join(targetDir, "package-lock.json"))) return "package-lock.json";
  if (existsSync(join(targetDir, "npm-shrinkwrap.json"))) return "npm-shrinkwrap.json";
  return null;
}

export function computeDepsStamp(
  targetDir: string,
  pm: PackageManager,
  envInfo: Pick<SyncDepsDeps, "nodeAbi" | "platform" | "arch">,
): DepsStamp | null {
  const lockFile = lockFileOf(targetDir, pm);
  if (lockFile === null) return null;
  const lockHash = createHash("sha256")
    .update(readFileSync(join(targetDir, lockFile)))
    .digest("hex");
  return {
    pm,
    lockFile,
    lockHash,
    nodeAbi: envInfo.nodeAbi,
    platform: envInfo.platform,
    arch: envInfo.arch,
  };
}

export function readDepsStamp(nodeModulesDir: string): DepsStamp | null {
  const file = join(nodeModulesDir, DEPS_STAMP_FILE);
  if (!existsSync(file)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
    const o = raw as Record<string, unknown>;
    if (
      (o.pm !== "npm" && o.pm !== "pnpm") ||
      typeof o.lockFile !== "string" ||
      typeof o.lockHash !== "string" ||
      typeof o.nodeAbi !== "string" ||
      typeof o.platform !== "string" ||
      typeof o.arch !== "string"
    ) {
      return null;
    }
    return {
      pm: o.pm,
      lockFile: o.lockFile,
      lockHash: o.lockHash,
      nodeAbi: o.nodeAbi,
      platform: o.platform,
      arch: o.arch,
    };
  } catch {
    return null;
  }
}

function stampsEqual(a: DepsStamp | null, b: DepsStamp | null): boolean {
  if (a === null || b === null) return false;
  return (
    a.pm === b.pm &&
    a.lockFile === b.lockFile &&
    a.lockHash === b.lockHash &&
    a.nodeAbi === b.nodeAbi &&
    a.platform === b.platform &&
    a.arch === b.arch
  );
}

function writeStamp(nodeModulesDir: string, stamp: DepsStamp | null): void {
  if (stamp === null || !existsSync(nodeModulesDir)) return;
  writeFileSync(join(nodeModulesDir, DEPS_STAMP_FILE), `${JSON.stringify(stamp, null, 2)}\n`);
}

function installArgs(pm: PackageManager, hasLock: boolean): string[] {
  if (pm === "pnpm") return hasLock ? ["install", "--frozen-lockfile"] : ["install"];
  return hasLock
    ? ["ci", "--include=dev", "--no-audit", "--no-fund", "--prefer-offline"]
    : ["install", "--include=dev", "--no-audit", "--no-fund", "--prefer-offline"];
}

function validateSubDir(dir: string | undefined): string {
  if (dir === undefined || dir === "" || dir === ".") return "";
  if (dir.startsWith("/") || dir.split("/").includes("..")) {
    throw new Error(`[sync-deps] --dir 必须是仓库内相对路径（不以 / 开头、不含 ..）：${dir}`);
  }
  return dir.replace(/\/+$/, "");
}

function syncInPlace(targetDir: string, pm: PackageManager, deps: SyncDepsDeps): SyncDepsResult {
  const nm = join(targetDir, "node_modules");
  const current = computeDepsStamp(targetDir, pm, deps);
  if (current !== null && existsSync(nm) && stampsEqual(readDepsStamp(nm), current)) {
    deps.log(`[sync-deps] 依赖未变化（${current.lockFile}），跳过安装`);
    return { action: "skipped", pm, targetDir };
  }
  const args = installArgs(pm, current !== null);
  deps.log(`[sync-deps] 执行 ${pm} ${args.join(" ")}（${targetDir}）`);
  deps.runInstall(pm, args, targetDir);
  writeStamp(nm, current);
  return { action: "installed", pm, targetDir };
}

/** 同步工作树或主仓的 node_modules 依赖 */
export function syncWorktreeDeps(opts: SyncDepsOptions, deps: SyncDepsDeps = defaultSyncDepsDeps()): SyncDepsResult {
  const subDir = validateSubDir(opts.dir);
  const wtRoot = realpathSync(git(opts.cwd, "rev-parse", "--show-toplevel"));
  const { mainRoot } = resolveRepoLayout(opts.cwd, null);
  const targetDir = subDir === "" ? wtRoot : resolve(wtRoot, subDir);
  if (!existsSync(targetDir)) throw new Error(`[sync-deps] 目标目录不存在：${targetDir}`);
  if (!isInside(realpathSync(targetDir), wtRoot)) {
    throw new Error(`[sync-deps] --dir 解析后越出仓库根目录：${opts.dir ?? ""}`);
  }
  const pm = opts.pm ?? detectPackageManager(targetDir);

  if (opts.mode === "post-merge" || wtRoot === mainRoot) {
    return syncInPlace(targetDir, pm, deps);
  }

  const wtNm = join(targetDir, "node_modules");
  const wtStamp = computeDepsStamp(targetDir, pm, deps);
  if (wtStamp !== null && existsSync(wtNm) && stampsEqual(readDepsStamp(wtNm), wtStamp)) {
    deps.log(`[sync-deps] 工作树依赖已是最新（${wtStamp.lockFile}），跳过同步`);
    return { action: "skipped", pm, targetDir };
  }

  const mainTarget = subDir === "" ? mainRoot : resolve(mainRoot, subDir);
  const mainNm = join(mainTarget, "node_modules");
  const canTryClone = (() => {
    if (deps.platform !== "darwin" || wtStamp === null || !existsSync(mainNm)) return false;
    const mainStamp = readDepsStamp(mainNm);
    if (mainStamp !== null) return stampsEqual(mainStamp, wtStamp);
    const computedMain = computeDepsStamp(mainTarget, pm, deps);
    return stampsEqual(computedMain, wtStamp) && readdirSync(mainNm).length > 0;
  })();

  if (canTryClone) {
    const tmp = join(targetDir, `.node_modules.nexus-sync-${process.pid}-${Date.now()}`);
    try {
      deps.cloneDir(mainNm, tmp);
      rmSync(wtNm, { recursive: true, force: true });
      renameSync(tmp, wtNm);
      writeStamp(wtNm, wtStamp);
      deps.log(`[sync-deps] 已通过 APFS CoW 从主仓克隆 node_modules（${targetDir}）`);
      return { action: "cloned", pm, targetDir };
    } catch (error) {
      deps.log(`[sync-deps] APFS 克隆失败，回落到 ${pm} 安装：${String(error).slice(0, 160)}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  const args = installArgs(pm, wtStamp !== null);
  deps.log(`[sync-deps] 执行 ${pm} ${args.join(" ")}（${targetDir}）`);
  deps.runInstall(pm, args, targetDir);
  writeStamp(wtNm, wtStamp);
  return { action: "installed", pm, targetDir };
}
