/**
 * 主工作树与主干保护守卫：
 * - Git 提交层（guardCommit）：挂在 .githooks/pre-commit，拦截主工作树或 worktree.base 直提，
 *   自动放行新仓首次提交（无 HEAD）、MERGE_HEAD、ALLOW_MAIN_COMMIT=1、临时 main-edit 开关与有效发版锁令牌。
 * - AI 工具写前层（guardWrite）：挂在 Antigravity .agents/hooks.json 与 Claude Code .claude/settings.json 的 PreToolUse，
 *   精准拦截指向主工作树的写文件工具调用，放行 .worktrees/、任意已登记子工作树、对话产物目录、仓外路径与发版令牌会话。
 * - 会话启动提示（guardSession）：挂在 Antigravity SessionStart，主工作树打开时注入一句提醒。
 * - 临时开关（worktreeMainEdit）：读写 <commonDir>/nexus-allow-main-edit，控制临时主仓编辑豁免。
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { loadWorktreeConfig } from "../config/config.ts";
import { readReleaseLock, RELEASE_LOCK, TOKEN_ENV } from "../release/release.ts";
import { isInside } from "./worktree-lib.ts";
import { listRepoWorktrees, resolveRepoLayout } from "./worktree.ts";

export const MAIN_EDIT_FILE = "nexus-allow-main-edit";

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * 规范化路径（兼容尚未创建的新文件与 macOS /var → /private/var 软链）：
 * 逐级向上找到最近存在的祖先做 realpathSync，再拼回剩余子路径。
 */
export function normalizePathForGuard(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let current = abs;
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return abs;
    tail.unshift(basename(current));
    current = parent;
  }
  const realBase = realpathSync(current);
  return tail.length === 0 ? realBase : join(realBase, ...tail);
}

/** 核对环境变量里的发版令牌是否匹配当前有效（未过期）的发版锁 */
export function hasValidReleaseToken(commonDir: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): boolean {
  const token = env[TOKEN_ENV];
  if (typeof token !== "string" || token === "") return false;
  const lock = readReleaseLock(join(commonDir, RELEASE_LOCK));
  if (lock === null) return false;
  return lock.expires > Math.floor(now.getTime() / 1000) && lock.token === token;
}

export type MainEditAction = "on" | "off" | "status";

/** 开启、关闭或查询临时主仓编辑开关（写入 <commonDir>/nexus-allow-main-edit） */
export function worktreeMainEdit(cwd: string, action: MainEditAction, now: Date = new Date()): string {
  const { worktree } = loadWorktreeConfig(cwd);
  const layout = resolveRepoLayout(cwd, worktree.dir);
  const file = join(layout.commonDir, MAIN_EDIT_FILE);
  if (action === "on") {
    writeFileSync(file, `${JSON.stringify({ enabledAt: now.toISOString(), pid: process.pid }, null, 2)}\n`);
    return `[worktree] 已开启主工作树临时编辑开关（${file}）。完成后请及时执行 nexus-devflow worktree main-edit off`;
  }
  if (action === "off") {
    if (!existsSync(file)) return "[worktree] 主工作树临时编辑开关本就是关闭状态";
    rmSync(file, { force: true });
    return "[worktree] 已关闭主工作树临时编辑开关，恢复主仓保护";
  }
  if (!existsSync(file)) return "[worktree] 主工作树保护：开启中（临时编辑开关未启用）";
  let detail = "";
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (isObj(raw) && typeof raw.enabledAt === "string") detail = `（开启于 ${raw.enabledAt}）`;
  } catch {
    // 非 JSON 内容仍视为开启
  }
  return `[worktree] 主工作树临时编辑开关：已开启${detail}，用完请执行 nexus-devflow worktree main-edit off`;
}

export interface GuardCommitResult {
  allow: boolean;
  reason?: string;
  notice?: string;
}

/** Git pre-commit 守卫：拦截主工作树或 worktree.base 直提 */
export function guardCommit(cwd: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): GuardCommitResult {
  const { worktree } = loadWorktreeConfig(cwd);
  if (!worktree.protectMain) return { allow: true };

  const gitDir = realpathSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-dir"));
  const commonDir = realpathSync(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"));
  const branch = git(cwd, "branch", "--show-current");
  const inMainWorktree = gitDir === commonDir;
  const onBaseBranch = branch === worktree.base;
  if (!inMainWorktree && !onBaseBranch) return { allow: true };

  // 新仓库尚无 HEAD 时无法建 worktree，放行首次初始化提交
  try {
    git(cwd, "rev-parse", "-q", "--verify", "HEAD");
  } catch {
    return { allow: true };
  }

  if (existsSync(join(gitDir, "MERGE_HEAD"))) return { allow: true };
  if (env.ALLOW_MAIN_COMMIT === "1") return { allow: true };
  if (existsSync(join(commonDir, MAIN_EDIT_FILE))) {
    return {
      allow: true,
      notice: "[worktree] 已通过临时主仓编辑开关放行本次提交；完成后请执行 nexus-devflow worktree main-edit off",
    };
  }
  if (hasValidReleaseToken(commonDir, env, now)) return { allow: true };

  const where = inMainWorktree ? `主工作树（当前分支 ${branch || "detached"}）` : `主干分支 ${worktree.base}`;
  return {
    allow: false,
    reason:
      `[worktree] 禁止在${where}直接提交（worktree.protectMain=true）。\n` +
      `  正常开发：先建工作树 nexus-devflow worktree new <分支名>，改完验证后 worktree merge 合回；\n` +
      `  确需临时直提：执行 ALLOW_MAIN_COMMIT=1 git commit ...，或先 nexus-devflow worktree main-edit on。`,
  };
}

export type HookDialect = "antigravity" | "claude" | "unknown";

export interface ExtractedWriteRequest {
  dialect: HookDialect;
  paths: string[];
  artifactDir: string | null;
  cwd: string;
}

/** 从 Antigravity 或 Claude Code 的 PreToolUse stdin JSON 中提取待写入路径 */
export function extractWritePaths(rawInput: unknown, fallbackCwd: string): ExtractedWriteRequest {
  if (!isObj(rawInput)) return { dialect: "unknown", paths: [], artifactDir: null, cwd: fallbackCwd };
  const baseCwd = typeof rawInput.cwd === "string" && rawInput.cwd !== "" ? rawInput.cwd : fallbackCwd;

  if (isObj(rawInput.toolCall)) {
    const args = isObj(rawInput.toolCall.args) ? rawInput.toolCall.args : {};
    const artifactDir =
      typeof rawInput.artifactDirectoryPath === "string" && rawInput.artifactDirectoryPath !== "" ? rawInput.artifactDirectoryPath : null;
    const found = new Set<string>();
    for (const key of ["Path", "TargetFile", "AbsolutePath"]) {
      const v = args[key];
      if (typeof v === "string" && v !== "") found.add(resolve(baseCwd, v));
    }
    if (Array.isArray(args.edits)) {
      const editBase = typeof args.cwd === "string" && args.cwd !== "" ? args.cwd : baseCwd;
      for (const item of args.edits) {
        if (isObj(item) && typeof item.path === "string" && item.path !== "") {
          found.add(resolve(editBase, item.path));
        }
      }
    }
    return { dialect: "antigravity", paths: [...found], artifactDir, cwd: baseCwd };
  }

  if (typeof rawInput.tool_name === "string") {
    const input = isObj(rawInput.tool_input) ? rawInput.tool_input : {};
    const found = new Set<string>();
    for (const key of ["file_path", "notebook_path", "path"]) {
      const v = input[key];
      if (typeof v === "string" && v !== "") found.add(resolve(baseCwd, v));
    }
    return { dialect: "claude", paths: [...found], artifactDir: null, cwd: baseCwd };
  }

  return { dialect: "unknown", paths: [], artifactDir: null, cwd: baseCwd };
}

/**
 * AI 工具写前守卫（PreToolUse）：自动识别 Antigravity 与 Claude Code 协议。
 * 返回应写到 stdout 的 JSON 对象；调用方必须以 0 退出（Antigravity 非零退出会 fail-open）。
 */
export function guardWrite(
  cwd: string,
  rawInput: unknown,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Record<string, unknown> {
  const extracted = extractWritePaths(rawInput, cwd);
  if (extracted.dialect === "unknown" || extracted.paths.length === 0) return {};

  const { worktree } = loadWorktreeConfig(cwd);
  if (!worktree.protectMain) return {};

  const layout = resolveRepoLayout(cwd, worktree.dir);
  if (existsSync(join(layout.commonDir, MAIN_EDIT_FILE))) return {};
  if (hasValidReleaseToken(layout.commonDir, env, now)) return {};

  const normMain = normalizePathForGuard(layout.mainRoot);
  const normWtDir = normalizePathForGuard(layout.worktreesDir);
  const normArtifact = extracted.artifactDir !== null ? normalizePathForGuard(extracted.artifactDir) : null;
  const linkedPaths = listRepoWorktrees(layout)
    .filter((w) => !w.main)
    .map((w) => normalizePathForGuard(w.path));

  const blocked: string[] = [];
  for (const target of extracted.paths) {
    const norm = normalizePathForGuard(target);
    if (normArtifact !== null && isInside(norm, normArtifact)) continue;
    if (!isInside(norm, normMain)) continue;
    if (isInside(norm, normWtDir)) continue;
    if (linkedPaths.some((wt) => isInside(norm, wt))) continue;
    blocked.push(target);
  }

  if (blocked.length === 0) return {};

  const reason =
    `[worktree] 禁止直接修改主工作树文件（${blocked.join("、")}）。` +
    `请先用 nexus-devflow worktree new <分支名> 建工作树并在工作树内修改；` +
    `确需临时改主仓请先执行 nexus-devflow worktree main-edit on。`;

  if (extracted.dialect === "antigravity") {
    return { decision: "deny", reason };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
}

/** Antigravity SessionStart 提示：仅在主工作树受保护且未开临时编辑开关时注入一条系统提醒 */
export function guardSession(
  cwd: string,
  rawInput: unknown,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): Record<string, unknown> {
  const { worktree } = loadWorktreeConfig(cwd);
  if (!worktree.protectMain) return {};

  const layout = resolveRepoLayout(cwd, worktree.dir);
  if (existsSync(join(layout.commonDir, MAIN_EDIT_FILE))) return {};
  if (hasValidReleaseToken(layout.commonDir, env, now)) return {};

  const sessionCwd = isObj(rawInput) && typeof rawInput.cwd === "string" && rawInput.cwd !== "" ? rawInput.cwd : cwd;
  const normSession = normalizePathForGuard(sessionCwd);
  const normMain = normalizePathForGuard(layout.mainRoot);
  const normWtDir = normalizePathForGuard(layout.worktreesDir);
  if (!isInside(normSession, normMain) || isInside(normSession, normWtDir)) return {};
  const inLinked = listRepoWorktrees(layout).some((w) => !w.main && isInside(normSession, normalizePathForGuard(w.path)));
  if (inLinked) return {};

  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage:
            `[nexus-devflow] 当前位于受保护的主工作树（${worktree.base}）。直接修改主仓文件与直提 ${worktree.base} 会被钩子拦截；` +
            `请先用 nexus-devflow worktree new <分支名> 建工作树开发，确需临时改主仓可执行 nexus-devflow worktree main-edit on。`,
        },
      },
    ],
  };
}
