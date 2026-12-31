import { parseTaskConfig } from "../task/config.ts";
import type { TaskConfig } from "../task/types.ts";
import type { PackageManager } from "../worktree/worktree-deps.ts";
import { compileDisposablePattern, type DirNaming } from "../worktree/worktree-lib.ts";
/**
 * nexus.config.json（宿主仓库根）的读取与校验：devflow 各命令（docs-audit、
 * check-changelog、deploy、worktree、release）共用这一份配置。外部文件先作 unknown 校验，字段非法即抛错
 * 指明哪一项——不静默套默认值掩盖写错的配置。
 *
 * 部署参数允许环境变量覆盖（NEXUS_DEPLOY_TARGET / _ROOT / _PUBLIC_URL / _KEEP），便于临时
 * 换目标机；主机地址不是密钥，但 ssh 凭据一律走本机 ssh 配置，不进任何文件。
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

export interface DeployConfig {
  /** ssh 目标，如 root@1.2.3.4 */
  target: string;
  /** 服务器部署根（其下 releases/ 与 current 软链） */
  remoteRoot: string;
  /** 公网地址（边缘 TTL 探针用；空串 = 不探） */
  publicUrl: string;
  /** 服务器回环端口（nginx 只监听 127.0.0.1 的端口，冒烟走它） */
  localPort: number;
  /** 保留最近几版 */
  keep: number;
  /** 只允许从哪个分支部署 */
  branch: string;
  /** 必须带 Cache-Control: private 的路径（更新链关键文件） */
  privateRequired: string[];
  /** 必须 gzip 下发的路径 */
  gzipRequired: string[];
  /** 公网边缘 TTL 探针：不带哈希、每版都在的常驻文件 */
  edgeTtlProbes: string[];
}

export interface WorktreeSyncDepsConfig {
  /** 显式指定包管理器；省略时按目标目录 lockfile 自动探测 */
  pm?: PackageManager;
  /** 同步目标子目录（相对仓库根）；省略时默认为 appRoot（"." 时为仓库根） */
  dir?: string;
}

export interface WorktreeConfig {
  /** 工作树父目录（相对主仓库根）；未配置默认 ".worktrees"；null = 主仓库同级的「<仓库目录名>-worktrees」 */
  dir: string | null;
  /** 主干分支：合入目标，也是新工作树的默认起点 */
  base: string;
  /** 主仓库的预览端口；工作树从 portBase + portStep 起按 portStep 分配 */
  portBase: number;
  portStep: number;
  /** 是否在主工作树/主干分支启用防误改与防直提守卫（默认 true） */
  protectMain: boolean;
  /** 工作树目录命名策略：slug（/ 转 -，默认）或 basename（仅取末段） */
  dirNaming: DirNaming;
  /** 多端口偏移声明（环境变量名 → 相对基准端口的偏移）；null 表示单端口模式 */
  ports: Record<string, number> | null;
  /** 建树时写入端口表的相对路径；配了 ports 时默认 ".env.worktree"，设为 null 关闭落盘 */
  envFile: string | null;
  /** 建树完成后打印的开发启动提示；null 时使用默认 --port 提示 */
  devHint: string | null;
  /** 不入 git、建树时软链回主仓库共享的路径（相对仓库根） */
  share: string[];
  /** share 里允许隔离成本树副本的项（isolate 与建树 --isolate 的可选名字），缺省等于 share；只读原料不列进来 */
  isolatable: string[];
  /** 回收时视为可再生的额外被忽略路径（.gitignore 风格规则，双星跨段、尾斜杠只认目录；不支持取反） */
  disposable: string[];
  /** 内置依赖自动同步（null 表示关闭）；开启时建树走 APFS 克隆/回落安装，合入后按锁文件指纹按需安装 */
  syncDeps: WorktreeSyncDepsConfig | null;
  /** 建树后在新工作树里依次执行的命令（argv 数组） */
  postCreate: string[][];
  /** 合入后在主仓库依次执行的命令；失败即非零退出 */
  postMerge: string[][];
}

export interface ReleaseConfig {
  /** 发版链里部署前后的固定步骤（argv 数组，主仓库执行），每步之后核对 HEAD 未变 */
  steps: string[][];
  /** 发版链放锁的有效分钟数（进程被强杀留残锁时到期自动失效） */
  lockTtlMin: number;
  /** release --lock 手动放锁的默认有效分钟数（落款与门禁期间冻结主干） */
  holdTtlMin: number;
  /** 打 tag 后推送主干与 tag 到 origin */
  push: boolean;
  /** 推送后用 gh 创建 GitHub Release（正文 = 落款小节全量条目） */
  githubRelease: boolean;
}

export interface NexusConfig {
  /** 仓库根（配置文件所在目录） */
  repoRoot: string;
  /** 应用根（package.json、CHANGELOG.md、dist/ 所在），相对仓库根，默认 "." */
  appRoot: string;
  /** CHANGELOG 门禁：源码目录前缀（相对仓库根）与 CHANGELOG 路径 */
  changelog: { path: string; sourceDirs: string[] };
  /** 文档审计：文档根、存档目录、设计稿目录、索引文件（活文档必须登记在这里） */
  docs: { root: string; archiveDir: string; designDir: string; index: string };
  deploy: DeployConfig | null;
  worktree: WorktreeConfig;
  release: ReleaseConfig;
  task: TaskConfig | null;
}

export const CONFIG_FILE = "nexus.config.json";

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(o: Obj, key: string, where: string, fallback?: string): string {
  const v = o[key];
  if (v === undefined && fallback !== undefined) return fallback;
  if (typeof v !== "string" || v === "") throw new Error(`[nexus.config] ${where}.${key} 必须是非空字符串`);
  return v;
}
function strList(o: Obj, key: string, where: string, fallback: string[]): string[] {
  const v = o[key];
  if (v === undefined) return fallback;
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`[nexus.config] ${where}.${key} 必须是字符串数组`);
  return v as string[];
}
function posInt(o: Obj, key: string, where: string, fallback: number): number {
  const v = o[key];
  if (v === undefined) return fallback;
  if (typeof v !== "number" || !Number.isInteger(v) || v < 1) throw new Error(`[nexus.config] ${where}.${key} 必须是正整数`);
  return v;
}

function bool(o: Obj, key: string, where: string, fallback: boolean): boolean {
  const v = o[key];
  if (v === undefined) return fallback;
  if (typeof v !== "boolean") throw new Error(`[nexus.config] ${where}.${key} 必须是布尔值`);
  return v;
}
function section(raw: Obj, key: string): Obj {
  const v = raw[key];
  if (v === undefined) return {};
  if (!isObj(v)) throw new Error(`[nexus.config] ${key} 必须是对象`);
  return v;
}
/** 仓库内相对路径：不得绝对、不得含 .. 段（会拼进软链与删除判定）；尾斜杠去掉 */
function relPathList(o: Obj, key: string, where: string, fallback: string[]): string[] {
  return strList(o, key, where, fallback).map((p) => {
    if (p === "" || p.startsWith("/") || p.split("/").includes("..")) {
      throw new Error(`[nexus.config] ${where}.${key} 的 ${JSON.stringify(p)} 必须是仓库内相对路径（不以 / 开头、不含 ..）`);
    }
    return p.replace(/\/+$/, "");
  });
}

/**
 * worktree.disposable 的 .gitignore 风格规则：与 relPathList 的差别是尾斜杠有语义（只匹配目录及其
 * 内容）所以不剥，通配符原样保留；语法合法性由 compileDisposablePattern 配置期验证，回收时直接用。
 */
function disposablePatterns(o: Obj, key: string, where: string, fallback: string[]): string[] {
  return strList(o, key, where, fallback).map((p) => {
    if (p.split("/").includes("..")) {
      throw new Error(`[nexus.config] ${where}.${key} 的 ${JSON.stringify(p)} 必须是仓库内路径规则（不含 ..）`);
    }
    compileDisposablePattern(p);
    return p;
  });
}
/** 命令清单：每条是非空字符串数组（argv，不经 shell） */
function commandList(o: Obj, key: string, where: string, fallback: string[][], allowEmpty: boolean): string[][] {
  const v = o[key];
  if (v === undefined) return fallback;
  const ok =
    Array.isArray(v) &&
    (allowEmpty || v.length > 0) &&
    v.every((c) => Array.isArray(c) && c.length > 0 && c.every((x) => typeof x === "string" && x !== ""));
  if (!ok) throw new Error(`[nexus.config] ${where}.${key} 必须是${allowEmpty ? "" : "非空的"}命令数组，每条形如 ["pnpm", "build"]`);
  return v as string[][];
}

export const DEFAULT_PRIVATE_REQUIRED = ["/", "/sw.js", "/version.json", "/manifest.webmanifest"];

/** 发版链默认步骤：完成标准 → 构建 → 部署（部署自带冒烟与失败回滚） */
export const DEFAULT_RELEASE_STEPS: string[][] = [
  ["pnpm", "check"],
  ["pnpm", "build"],
  ["pnpm", "run", "deploy"],
];

function relFilePath(o: Obj, key: string, where: string): string {
  const v = str(o, key, where);
  if (v.startsWith("/") || v.endsWith("/") || v.split("/").includes("..")) {
    throw new Error(`[nexus.config] ${where}.${key} 的 ${JSON.stringify(v)} 必须是仓库内相对文件路径（不以 / 开头或结尾、不含 ..）`);
  }
  return v;
}

function parseDirNaming(o: Obj): DirNaming {
  const v = o.dirNaming;
  if (v === undefined) return "slug";
  if (v === "slug" || v === "basename") return v;
  throw new Error('[nexus.config] worktree.dirNaming 必须是 "slug" 或 "basename"');
}

function parsePorts(o: Obj): Record<string, number> | null {
  const v = o.ports;
  if (v === undefined || v === null) return null;
  if (!isObj(v)) throw new Error("[nexus.config] worktree.ports 必须是对象");
  const entries = Object.entries(v);
  if (entries.length === 0) throw new Error("[nexus.config] worktree.ports 不能为空对象");
  const out: Record<string, number> = {};
  const seenOffsets = new Set<number>();
  for (const [name, offset] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
      throw new Error(`[nexus.config] worktree.ports 的键 ${JSON.stringify(name)} 不是合法环境变量名`);
    }
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset >= 65_000) {
      throw new Error(`[nexus.config] worktree.ports.${name} 必须是 0 到 64999 的整数`);
    }
    if (seenOffsets.has(offset)) {
      throw new Error(`[nexus.config] worktree.ports 存在重复端口偏移 ${offset}`);
    }
    seenOffsets.add(offset);
    out[name] = offset;
  }
  return out;
}

/** 规范化可选相对子目录：去掉尾斜杠，空串与 "." 视为仓库根返回 undefined */
function normalizeOptionalSubDir(raw: string): string | undefined {
  const clean = raw.replace(/\/+$/, "");
  return clean === "" || clean === "." ? undefined : clean;
}

function parseSyncDeps(o: Obj, appRoot: string): WorktreeSyncDepsConfig | null {
  const v = o.syncDeps;
  if (v === undefined || v === false) return null;
  const normalizedAppRoot = normalizeOptionalSubDir(appRoot);
  if (v === true) return normalizedAppRoot === undefined ? {} : { dir: normalizedAppRoot };
  if (!isObj(v)) {
    throw new Error('[nexus.config] worktree.syncDeps 必须是布尔值或对象（{ pm?: "npm" | "pnpm", dir?: string }）');
  }
  const allowedKeys = new Set(["pm", "dir"]);
  for (const key of Object.keys(v)) {
    if (!allowedKeys.has(key)) {
      throw new Error(`[nexus.config] worktree.syncDeps 包含未知字段 ${JSON.stringify(key)}（仅支持 pm、dir）`);
    }
  }
  const out: WorktreeSyncDepsConfig = {};
  if (v.pm !== undefined) {
    if (v.pm !== "npm" && v.pm !== "pnpm") {
      throw new Error('[nexus.config] worktree.syncDeps.pm 必须是 "npm" 或 "pnpm"');
    }
    out.pm = v.pm;
  }
  if (v.dir !== undefined) {
    if (typeof v.dir !== "string" || v.dir === "" || v.dir.startsWith("/") || v.dir.split("/").includes("..")) {
      throw new Error(`[nexus.config] worktree.syncDeps.dir 的 ${JSON.stringify(v.dir)} 必须是仓库内相对路径（不以 / 开头、不含 ..）`);
    }
    const clean = normalizeOptionalSubDir(v.dir);
    if (clean !== undefined) out.dir = clean;
  } else if (normalizedAppRoot !== undefined) {
    out.dir = normalizedAppRoot;
  }
  return out;
}

function parseWorktreeConfig(raw: Obj, appRoot: string, defaultBase: string): WorktreeConfig {
  const wt = section(raw, "worktree");
  const base = str(wt, "base", "worktree", defaultBase);
  if (!/^[\w./-]+$/.test(base) || base.startsWith("-")) throw new Error("[nexus.config] worktree.base 不是合法分支名");
  const portBase = posInt(wt, "portBase", "worktree", 4173);
  if (portBase > 65_000) throw new Error("[nexus.config] worktree.portBase 必须小于 65000");
  const ports = parsePorts(wt);
  const envFile =
    wt.envFile === undefined
      ? ports !== null
        ? ".env.worktree"
        : null
      : wt.envFile === null
        ? null
        : relFilePath(wt, "envFile", "worktree");
  const devHint = wt.devHint === undefined || wt.devHint === null ? null : str(wt, "devHint", "worktree");
  const share = relPathList(wt, "share", "worktree", [join(appRoot, ".build-number")]);
  const isolatable = relPathList(wt, "isolatable", "worktree", share);
  for (const p of isolatable) {
    if (!share.includes(p)) throw new Error(`[nexus.config] worktree.isolatable 的 ${p} 不在 worktree.share 里——只能隔离共享项`);
  }
  const syncDeps = parseSyncDeps(wt, appRoot);
  return {
    dir: wt.dir === undefined ? ".worktrees" : wt.dir === null ? null : str(wt, "dir", "worktree"),
    base,
    portBase,
    portStep: posInt(wt, "portStep", "worktree", 10),
    protectMain: bool(wt, "protectMain", "worktree", true),
    dirNaming: parseDirNaming(wt),
    ports,
    envFile,
    devHint,
    share,
    isolatable,
    disposable: disposablePatterns(wt, "disposable", "worktree", []),
    syncDeps,
    postCreate: commandList(wt, "postCreate", "worktree", [], true),
    // 未启用 syncDeps 时保持旧默认（先按锁文件装依赖再构建）；启用后由内置 syncDeps 负责，默认仅构建避免重复安装
    postMerge: commandList(
      wt,
      "postMerge",
      "worktree",
      syncDeps === null
        ? [
            ["pnpm", "install", "--frozen-lockfile"],
            ["pnpm", "build"],
          ]
        : [["pnpm", "build"]],
      true,
    ),
  };
}

export function parseNexusConfig(raw: unknown, repoRoot: string, env: NodeJS.ProcessEnv = {}): NexusConfig {
  if (!isObj(raw)) throw new Error("[nexus.config] 顶层必须是对象");
  const docs = raw.docs === undefined ? {} : raw.docs;
  if (!isObj(docs)) throw new Error("[nexus.config] docs 必须是对象");
  const appRoot = str(raw, "appRoot", "", ".");

  let deploy: DeployConfig | null = null;
  if (raw.deploy !== undefined) {
    if (!isObj(raw.deploy)) throw new Error("[nexus.config] deploy 必须是对象");
    const d: Obj = { ...raw.deploy };
    if (env.NEXUS_DEPLOY_TARGET) d.target = env.NEXUS_DEPLOY_TARGET;
    if (env.NEXUS_DEPLOY_ROOT) d.remoteRoot = env.NEXUS_DEPLOY_ROOT;
    if (env.NEXUS_DEPLOY_PUBLIC_URL !== undefined) d.publicUrl = env.NEXUS_DEPLOY_PUBLIC_URL;
    if (env.NEXUS_DEPLOY_KEEP) d.keep = Number(env.NEXUS_DEPLOY_KEEP);
    const publicUrl = d.publicUrl === undefined ? "" : d.publicUrl;
    if (typeof publicUrl !== "string") throw new Error("[nexus.config] deploy.publicUrl 必须是字符串");
    deploy = {
      target: str(d, "target", "deploy"),
      remoteRoot: str(d, "remoteRoot", "deploy"),
      publicUrl: publicUrl.replace(/\/$/, ""),
      localPort: posInt(d, "localPort", "deploy", 8888),
      keep: posInt(d, "keep", "deploy", 5),
      branch: str(d, "branch", "deploy", "main"),
      privateRequired: strList(d, "privateRequired", "deploy", DEFAULT_PRIVATE_REQUIRED),
      gzipRequired: strList(d, "gzipRequired", "deploy", []),
      edgeTtlProbes: strList(d, "edgeTtlProbes", "deploy", []),
    };
    // 远端路径会拼进 ssh 命令：只允许安全字符，杜绝引号注入
    if (!/^\/[\w./-]+$/.test(deploy.remoteRoot))
      throw new Error("[nexus.config] deploy.remoteRoot 只能含字母、数字与 _ . / -，且以 / 开头");
    if (!/^[\w.@-]+$/.test(deploy.target)) throw new Error("[nexus.config] deploy.target 只能含字母、数字与 _ . @ -");
    for (const p of [...deploy.privateRequired, ...deploy.gzipRequired, ...deploy.edgeTtlProbes]) {
      if (!/^\/[\w./-]*$/.test(p)) throw new Error(`[nexus.config] deploy 路径 ${p} 只能含字母、数字与 _ . / -，且以 / 开头`);
    }
  }

  const worktree = parseWorktreeConfig(raw, appRoot, deploy?.branch ?? "main");

  const rel = section(raw, "release");
  const release: ReleaseConfig = {
    steps: commandList(rel, "steps", "release", DEFAULT_RELEASE_STEPS, false),
    lockTtlMin: posInt(rel, "lockTtlMin", "release", 30),
    holdTtlMin: posInt(rel, "holdTtlMin", "release", 120),
    push: bool(rel, "push", "release", true),
    githubRelease: bool(rel, "githubRelease", "release", false),
  };

  return {
    repoRoot,
    appRoot,
    changelog: parseChangelogConfig(raw),
    docs: {
      root: str(docs, "root", "docs", "docs"),
      archiveDir: str(docs, "archiveDir", "docs", "docs/存档"),
      designDir: str(docs, "designDir", "docs", "docs/设计"),
      index: str(docs, "index", "docs", "CLAUDE.md"),
    },
    deploy,
    worktree,
    release,
    task: raw.task === undefined ? null : parseTaskConfig(raw.task),
  };
}

/** CHANGELOG 门禁只消费应用根与 changelog 段，不校验任务、部署等无关配置。 */
function parseChangelogConfig(raw: Obj): NexusConfig["changelog"] {
  const appRoot = str(raw, "appRoot", "", ".");
  const cl = section(raw, "changelog");
  return {
    path: str(cl, "path", "changelog", join(appRoot, "CHANGELOG.md")),
    sourceDirs: strList(cl, "sourceDirs", "changelog", [join(appRoot, "src") + "/"]),
  };
}

function readConfigFile(dir: string): unknown {
  const file = join(dir, CONFIG_FILE);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch (error) {
    throw new Error(`[nexus.config] ${file} 无法读取或不是合法 JSON：${String(error).slice(0, 120)}`, { cause: error });
  }
}

/** 只读 dir 下的配置，不向上查找：合入后不能借用上级目录里别的项目的配置。 */
export function loadNexusConfigAt(dir: string, env: NodeJS.ProcessEnv = process.env): NexusConfig {
  if (!existsSync(join(dir, CONFIG_FILE))) throw new Error(`[nexus.config] ${join(dir, CONFIG_FILE)} 不存在`);
  return parseNexusConfig(readConfigFile(dir), dir, env);
}

function findConfigDir(cwd: string): string {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir;
    const parent = resolve(dir, "..");
    if (parent === dir) throw new Error(`[nexus.config] 从 ${cwd} 向上找不到 ${CONFIG_FILE}`);
    dir = parent;
  }
}

export function loadNexusConfig(cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): NexusConfig {
  return loadNexusConfigAt(findConfigDir(cwd), env);
}

export function loadChangelogConfig(cwd: string = process.cwd()): Pick<NexusConfig, "repoRoot" | "changelog"> {
  const repoRoot = findConfigDir(cwd);
  const raw = readConfigFile(repoRoot);
  if (!isObj(raw)) throw new Error("[nexus.config] 顶层必须是对象");
  return { repoRoot, changelog: parseChangelogConfig(raw) };
}

/** 守卫与工作树轻量命令只消费 appRoot、deploy.branch 与 worktree 段，不校验 task/deploy 等无关配置。 */
export function loadWorktreeConfig(cwd: string = process.cwd()): Pick<NexusConfig, "repoRoot" | "worktree"> {
  const repoRoot = findConfigDir(cwd);
  const raw = readConfigFile(repoRoot);
  if (!isObj(raw)) throw new Error("[nexus.config] 顶层必须是对象");
  const appRoot = str(raw, "appRoot", "", ".");
  const defaultBase = isObj(raw.deploy) && typeof raw.deploy.branch === "string" && raw.deploy.branch !== "" ? raw.deploy.branch : "main";
  return { repoRoot, worktree: parseWorktreeConfig(raw, appRoot, defaultBase) };
}
