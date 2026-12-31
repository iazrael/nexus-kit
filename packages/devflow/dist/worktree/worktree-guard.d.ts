export declare const MAIN_EDIT_FILE = "nexus-allow-main-edit";
/**
 * 规范化路径（兼容尚未创建的新文件与 macOS /var → /private/var 软链）：
 * 逐级向上找到最近存在的祖先做 realpathSync，再拼回剩余子路径。
 */
export declare function normalizePathForGuard(targetPath: string): string;
/** 核对环境变量里的发版令牌是否匹配当前有效（未过期）的发版锁 */
export declare function hasValidReleaseToken(commonDir: string, env?: NodeJS.ProcessEnv, now?: Date): boolean;
export type MainEditAction = "on" | "off" | "status";
/** 开启、关闭或查询临时主仓编辑开关（写入 <commonDir>/nexus-allow-main-edit） */
export declare function worktreeMainEdit(cwd: string, action: MainEditAction, now?: Date): string;
export interface GuardCommitResult {
    allow: boolean;
    reason?: string;
    notice?: string;
}
/** Git pre-commit 守卫：拦截主工作树或 worktree.base 直提 */
export declare function guardCommit(cwd: string, env?: NodeJS.ProcessEnv, now?: Date): GuardCommitResult;
export type HookDialect = "antigravity" | "claude" | "unknown";
export interface ExtractedWriteRequest {
    dialect: HookDialect;
    paths: string[];
    artifactDir: string | null;
    cwd: string;
}
/** 从 Antigravity 或 Claude Code 的 PreToolUse stdin JSON 中提取待写入路径 */
export declare function extractWritePaths(rawInput: unknown, fallbackCwd: string): ExtractedWriteRequest;
/**
 * AI 工具写前守卫（PreToolUse）：自动识别 Antigravity 与 Claude Code 协议。
 * 返回应写到 stdout 的 JSON 对象；调用方必须以 0 退出（Antigravity 非零退出会 fail-open）。
 */
export declare function guardWrite(cwd: string, rawInput: unknown, env?: NodeJS.ProcessEnv, now?: Date): Record<string, unknown>;
/** Antigravity SessionStart 提示：仅在主工作树受保护且未开临时编辑开关时注入一条系统提醒 */
export declare function guardSession(cwd: string, rawInput: unknown, env?: NodeJS.ProcessEnv, now?: Date): Record<string, unknown>;
