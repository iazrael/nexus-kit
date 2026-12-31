/**
 * CHANGELOG.md 解析纯逻辑（供 release 子命令核对落款小节）。
 *
 * 与 @nexus-kit/vite 的 changelog.ts 保持同口径但独立维护，避免 @nexus-kit/devflow
 * 为几十行纯字符串解析依赖前端构建包。
 */

/** 未落款小节名：日常条目先记在这里，发版时整合落款为版本号 */
const UNRELEASED = "Unreleased";

/** 内部条目前缀：以此开头的条目不作为对外变更 */
export const INTERNAL_PREFIX = "内部：";

/** 未开放功能条目前缀：发版整合时留在 Unreleased 不随版落款 */
export const WIP_PREFIX = "WIP：";

const DEFAULT_HIDDEN_PREFIXES: readonly string[] = [INTERNAL_PREFIX, WIP_PREFIX];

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

/** 从小节正文提取条目：`- ` / `* ` 列表行，剔除留档条目 */
function extractEntries(body: string, hidden: readonly string[]): string[] {
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- ") || line.startsWith("* "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean)
    .filter((line) => !hidden.some((prefix) => line.startsWith(prefix)));
}

/**
 * 全部已发版历史：按文件内小节顺序返回（约定新版本在前），
 * Unreleased 不进历史；剔除留档前缀后无条目的小节不出现。
 */
export function parseChangelogHistory(markdown: string, opts: ChangelogOptions = {}): ChangelogRelease[] {
  const hidden = opts.hiddenPrefixes ?? DEFAULT_HIDDEN_PREFIXES;
  const sectionRe = /^##\s+\[([^\]]+)\](.*)$/gm;
  const heads: Array<{ name: string; headerRest: string; headerIndex: number; bodyStart: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = sectionRe.exec(markdown)) !== null) {
    const lineEnd = markdown.indexOf("\n", match.index);
    heads.push({
      name: match[1] ?? "",
      headerRest: match[2] ?? "",
      headerIndex: match.index,
      bodyStart: lineEnd === -1 ? markdown.length : lineEnd + 1,
    });
  }
  return heads
    .map((head, i) => ({
      name: head.name,
      headerRest: head.headerRest,
      body: markdown.slice(head.bodyStart, i + 1 < heads.length ? (heads[i + 1]?.headerIndex ?? markdown.length) : markdown.length),
    }))
    .filter((section) => section.name !== UNRELEASED)
    .map((section) => ({
      version: section.name,
      date: /(\d{4}-\d{2}-\d{2})/.exec(section.headerRest)?.[1] ?? "",
      notes: extractEntries(section.body, hidden),
    }))
    .filter((release) => release.notes.length > 0);
}
