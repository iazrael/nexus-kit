export declare const DEPS_STAMP_FILE = ".nexus-deps-stamp.json";
export declare const DEFAULT_CLONE_WORKERS = 8;
/** 将顶层目录条目轮询分入最多 workers 个桶，用于并发 APFS 克隆 */
export declare function partitionEntries(entries: readonly string[], workers: number): string[][];
/** macOS APFS 并发分片克隆目录：顶层条目分桶并行跑 cp -Rc，单条目或单并发退回单次 cp -Rc */
export declare function cloneDirApfs(src: string, dest: string, workers?: number): void;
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
    /** 显式目标子目录（相对仓库根）；提供时不自动回落到仓库根 */
    dir?: string;
    /** 未显式指定 dir 时的候选子目录（如 appRoot）：该目录无 lockfile 且仓库根有 lockfile 时回落仓库根 */
    fallbackDir?: string;
}
export interface SyncDepsResult {
    action: "cloned" | "installed" | "skipped";
    pm: PackageManager;
    targetDir: string;
}
export declare function defaultSyncDepsDeps(log?: (message: string) => void): SyncDepsDeps;
/** 根据目标目录 lockfile 探测包管理器 */
export declare function detectPackageManager(targetDir: string): PackageManager;
export declare function computeDepsStamp(targetDir: string, pm: PackageManager, envInfo: Pick<SyncDepsDeps, "nodeAbi" | "platform" | "arch">): DepsStamp | null;
export declare function readDepsStamp(nodeModulesDir: string): DepsStamp | null;
/** 同步工作树或主仓的 node_modules 依赖 */
export declare function syncWorktreeDeps(opts: SyncDepsOptions, deps?: SyncDepsDeps): SyncDepsResult;
