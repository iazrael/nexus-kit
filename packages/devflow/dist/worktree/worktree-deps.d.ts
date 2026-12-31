export declare const DEPS_STAMP_FILE = ".nexus-deps-stamp.json";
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
export declare function defaultSyncDepsDeps(log?: (message: string) => void): SyncDepsDeps;
/** 根据目标目录 lockfile 探测包管理器 */
export declare function detectPackageManager(targetDir: string): PackageManager;
export declare function computeDepsStamp(targetDir: string, pm: PackageManager, envInfo: Pick<SyncDepsDeps, "nodeAbi" | "platform" | "arch">): DepsStamp | null;
export declare function readDepsStamp(nodeModulesDir: string): DepsStamp | null;
/** 同步工作树或主仓的 node_modules 依赖 */
export declare function syncWorktreeDeps(opts: SyncDepsOptions, deps?: SyncDepsDeps): SyncDepsResult;
