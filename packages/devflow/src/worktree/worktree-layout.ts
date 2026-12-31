/**
 * 仓库布局解析（无内部模块依赖，供 worktree.ts 与 worktree-deps.ts 共享，避免运行时循环依赖）。
 */
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 解析出的仓库布局：主仓库根、git 公共目录、工作树父目录 */
export interface Layout {
  mainRoot: string;
  commonDir: string;
  worktreesDir: string;
}

export function resolveRepoLayout(cwd: string, dir: string | null): Layout {
  const commonDir = realpathSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  let mainRoot = dirname(commonDir);
  if (basename(commonDir) !== ".git") {
    // 子模块的公共目录在父仓库内；core.worktree 相对于该公共目录定位主工作区。
    const configuredRoot = git(cwd, "config", "--local", "--default", "", "--get", "core.worktree");
    if (configuredRoot === "") throw new Error("[worktree] 缺少主工作区路径，拒绝操作其他仓库");
    mainRoot = realpathSync(resolve(commonDir, configuredRoot));
    const mainCommonDir = realpathSync(git(mainRoot, "rev-parse", "--path-format=absolute", "--git-common-dir"));
    if (mainCommonDir !== commonDir) throw new Error("[worktree] 无法确认主工作区：Git 公共目录不匹配，拒绝操作其他仓库");
  }
  const worktreesDir = dir === null ? resolve(mainRoot, "..", `${basename(mainRoot)}-worktrees`) : resolve(mainRoot, dir);
  return { mainRoot, commonDir, worktreesDir };
}
