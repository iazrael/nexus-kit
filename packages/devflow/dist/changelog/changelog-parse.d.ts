/**
 * CHANGELOG.md 解析纯逻辑（供 release 子命令核对落款小节）。
 *
 * 与 @nexus-kit/vite 的 changelog.ts 保持同口径但独立维护，避免 @nexus-kit/devflow
 * 为几十行纯字符串解析依赖前端构建包。
 */
/** 内部条目前缀：以此开头的条目不作为对外变更 */
export declare const INTERNAL_PREFIX = "\u5185\u90E8\uFF1A";
/** 未开放功能条目前缀：发版整合时留在 Unreleased 不随版落款 */
export declare const WIP_PREFIX = "WIP\uFF1A";
export interface ChangelogOptions {
    /** 留档前缀：以此开头的条目被剔除（传 [] 保留全量条目） */
    hiddenPrefixes?: readonly string[];
}
/** CHANGELOG 里的单个已发版本 */
export interface ChangelogRelease {
    version: string;
    /** 标题行日期（YYYY-MM-DD），缺失为空串 */
    date: string;
    notes: string[];
}
/**
 * 全部已发版历史：按文件内小节顺序返回（约定新版本在前），
 * Unreleased 不进历史；剔除留档前缀后无条目的小节不出现。
 */
export declare function parseChangelogHistory(markdown: string, opts?: ChangelogOptions): ChangelogRelease[];
