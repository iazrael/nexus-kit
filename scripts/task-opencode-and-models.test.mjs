import { createHash as cryptoHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  asyncRun,
  configure,
  defaultOpencode,
  detachedScenario,
  editTask,
  executor,
  executorConfig,
  finished,
  git,
  opencodeConfig,
  ready,
  repo,
  run,
  success,
  until,
} from "./task-test-helpers.mjs";

test("opencode 执行器完整交付，登记执行器、会话与最终回复", async () => {
  const root = repo();
  ready(root);
  defaultOpencode(root);
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.equal(preview.executor, "opencode");
  assert.equal(preview.model, "opencode/test-model");
  assert.match(preview.prompt, /--owner opencode/);
  const done = success(await asyncRun(root, "complete", "dispatch", "cancel-buy").result);
  assert.equal(done.state, "completed");
  assert.equal(done.executor, "opencode");
  assert.equal(done.conversationId, "ses-fixture-session");
  assert.equal(done.result.response, "delivered");
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("opencode 失败后按原会话续跑，现场不重建", async () => {
  const root = repo();
  ready(root);
  defaultOpencode(root);
  const failed = JSON.parse((await asyncRun(root, "fail", "dispatch", "cancel-buy").result).stdout);
  assert.equal(failed.state, "failed");
  assert.equal(failed.exitCode, 7);
  const resumed = success(await asyncRun(root, "complete", "resume", "cancel-buy", "--conversation", "ses-fixture-session").result);
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.resume, true);
  assert.equal(resumed.conversationId, "ses-fixture-session");
  assert.match(readFileSync(resumed.stdout, "utf8"), /resumed/);
});

test("opencode 从输出流提前登记会话，未知格式回退最终输出", async () => {
  const root = repo();
  ready(root);
  defaultOpencode(root);
  const execution = asyncRun(root, "early-session", "dispatch", "cancel-buy");
  const t = await until(root, (t) => t.run?.conversationId);
  assert.equal(t.run.state, "running");
  assert.equal(t.run.conversationId, "ses-early-fixture-session");
  const ended = await execution.result;
  assert.equal(ended.status, 1);
  assert.equal(JSON.parse(ended.stdout).conversationId, "ses-early-fixture-session");
  const resumed = success(await asyncRun(root, "early-resume", "resume", "cancel-buy").result);
  assert.equal(resumed.conversationId, "ses-early-fixture-session");
  assert.equal(resumed.sessionSource, "startup-log");
  const fallback = repo();
  ready(fallback);
  defaultOpencode(fallback);
  const r = await asyncRun(fallback, "unknown-log", "dispatch", "cancel-buy").result;
  const result = JSON.parse(r.stdout);
  assert.equal(r.status, 0);
  assert.equal(result.conversationId, "ses-fixture-session");
  // opencode 的会话日志就是标准输出本身，最终事件行同样被扫描器认出，不存在回退路径。
  assert.equal(result.sessionSource, "startup-log");
  assert.equal(result.sessionWarning, undefined);
});

test("opencode 停在计划确认时按回复文本分类，续跑后交付", async () => {
  const root = repo();
  ready(root);
  defaultOpencode(root);
  const stopped = JSON.parse((await asyncRun(root, "plan-stop", "dispatch", "cancel-buy").result).stdout);
  assert.equal(stopped.endReason, "needs_approval");
  const log = join(root, "research/local/task-control/cancel-buy/notify.log");
  assert.match(readFileSync(log, "utf8"), /needs_approval/);
  const resumed = success(await asyncRun(root, "complete", "resume", "cancel-buy").result);
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.endReason, "delivered");
  assert.match(readFileSync(log, "utf8"), /delivered/);
});

test("任务可用 execution.executor 指定 opencode；agy 档位字段被拒绝", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  opencodeConfig(root);
  editTask(root, (s) => {
    s.execution = { executor: "opencode" };
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "task executor");
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.equal(preview.executor, "opencode");
  assert.match(preview.prompt, /--owner opencode/);
  const done = success(await asyncRun(root, "complete", "dispatch", "cancel-buy").result);
  assert.equal(done.executor, "opencode");
  assert.equal(done.conversationId, "ses-fixture-session");

  const conflict = repo();
  ready(conflict);
  executorConfig(conflict);
  opencodeConfig(conflict);
  editTask(conflict, (s) => {
    s.execution = { executor: "opencode", effort: "high" };
  });
  git(conflict, "add", ".");
  git(conflict, "commit", "-m", "conflict");
  const rejected = run(conflict, "dispatch", "cancel-buy", "--dry-run");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /effort\/mode 覆盖/);
});

test("dispatch --model 记录到快照，续跑可直接换模型", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run", "--model", "cli-model"));
  assert.equal(preview.model, "cli-model");
  assert.equal(existsSync(join(root, "research/local/task-control/cancel-buy")), false, "dry-run 不落快照");
  success(detachedScenario(root, "fail", "dispatch", "cancel-buy", "--model", "cli-model"));
  const done = await finished(root);
  assert.equal(done.run.state, "failed");
  const snapshot = JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8"));
  assert.equal(snapshot.config.executors.agy.model, "cli-model");
  const wt = join(root, ".worktrees/cancel-buy");
  success(detachedScenario(wt, "complete", "resume", "cancel-buy", "--conversation", "fixture-session", "--model", "other-model"));
  assert.equal(
    JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8")).config.executors.agy.model,
    "other-model",
  );
  assert.equal((await finished(root)).run.state, "completed");
});

test("opencode 失败时把最后一条报错事件接进 error，限流给出换模型提示；成功运行不附带", async () => {
  const root = repo();
  ready(root);
  defaultOpencode(root);
  success(detachedScenario(root, "oc-quota", "dispatch", "cancel-buy"));
  const quota = (await finished(root)).run;
  assert.equal(quota.state, "failed");
  assert.equal(quota.endReason, "failed");
  assert.equal(quota.exitCode, 1);
  assert.match(quota.error, /^执行器退出码 1，信号 无；执行器最后一条报错 provider\.quota：Rate limit exceeded/);
  assert.match(quota.error, /task dispatch cancel-buy --model <模型>/);
  const notify = readFileSync(join(root, "research/local/task-control/cancel-buy/notify.log"), "utf8");
  assert.match(notify, /provider\.quota/);

  const noisy = repo();
  ready(noisy);
  defaultOpencode(noisy);
  success(detachedScenario(noisy, "oc-error-noise", "dispatch", "cancel-buy"));
  const last = (await finished(noisy)).run;
  assert.doesNotMatch(last.error, /第一条报错|tool\.failed/, "只取最后一条");
  assert.ok(![...last.error].some((c) => c.codePointAt(0) < 32), "控制字符清洗");
  assert.ok(last.error.length < 500, "外部文本截断");

  const ok = repo();
  ready(ok);
  defaultOpencode(ok);
  success(await asyncRun(ok, "complete", "dispatch", "cancel-buy").result);
  assert.equal((await finished(ok)).run.error, undefined);
});

test("执行器建树前失败，主仓 dispatch --refresh-definition 可换模型重派；已建树时缺树明确报错", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "fail-before-start", "dispatch", "cancel-buy", "--model", "cli-model"));
  assert.equal((await finished(root)).run.state, "failed");
  assert.equal(existsSync(join(root, ".worktrees/cancel-buy")), false, "执行器未建树");
  const control = join(root, "research/local/task-control/cancel-buy");
  const original = readFileSync(join(control, "definition.json"), "utf8");
  editTask(root, (s) => {
    s.branch = "task/other";
  });
  git(root, "commit", "-am", "rename branch");
  const renamed = run(root, "dispatch", "cancel-buy", "--refresh-definition", "--model", "other-model");
  assert.notEqual(renamed.status, 0);
  assert.match(renamed.stderr, /不能更换任务分支或工作树/);
  git(root, "revert", "--no-edit", "HEAD");
  success(detachedScenario(root, "complete", "dispatch", "cancel-buy", "--refresh-definition", "--model", "other-model"));
  assert.equal(JSON.parse(readFileSync(join(control, "definition.json"), "utf8")).config.executors.agy.model, "other-model");
  const archived = readdirSync(join(control, "definitions"));
  assert.equal(archived.length, 1, "旧快照归档");
  assert.equal(readFileSync(join(control, "definitions", archived[0]), "utf8"), original, "归档保留原始字节");
  assert.equal((await finished(root)).run.state, "completed");

  const gone = repo();
  ready(gone);
  executorConfig(gone);
  success(detachedScenario(gone, "fail", "dispatch", "cancel-buy"));
  assert.equal((await finished(gone)).run.state, "failed");
  rmSync(join(gone, ".worktrees/cancel-buy"), { recursive: true, force: true });
  git(gone, "worktree", "prune");
  const rejected = run(gone, "dispatch", "cancel-buy", "--refresh-definition", "--model", "other-model");
  assert.notEqual(rejected.status, 0);
  assert.doesNotMatch(rejected.stderr, /ENOENT/);
  assert.match(rejected.stderr, /原任务工作树/);
});

test("包内 task.config.example.json 原样拷入即可通过配置解析", () => {
  const root = repo();
  const example = JSON.parse(readFileSync(new URL("../packages/devflow/templates/task.config.example.json", import.meta.url), "utf8"));
  configure(root, (cfg) => {
    for (const key of Object.keys(cfg)) delete cfg[key];
    Object.assign(cfg, example.task, { controlDir: "research/local/task-control" });
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "example config");
  success(run(root, "status"));
});

test("旧 task.agy 配置段按单执行器等价读取", async () => {
  const root = repo();
  ready(root);
  configure(root, (cfg) => {
    delete cfg.executor;
    delete cfg.executors;
    cfg.agy = {
      command: [process.execPath, executor],
      model: "legacy-model",
      effort: "medium",
      mode: "accept-edits",
      permissionArgs: [],
    };
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "legacy config");
  assert.equal(success(run(root, "status")).tasks[0].status, "待认领");
  const done = success(await asyncRun(root, "complete", "dispatch", "cancel-buy").result);
  assert.equal(done.executor, "agy");
  assert.equal(done.conversationId, "fixture-session");
});

test("任务级 execution.model 覆盖冻结进快照", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  editTask(root, (s) => {
    s.execution = { model: "task-model" };
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "task model");
  assert.equal(success(run(root, "dispatch", "cancel-buy", "--dry-run")).model, "task-model");
  success(detachedScenario(root, "fail", "dispatch", "cancel-buy"));
  await finished(root);
  assert.equal(
    JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8")).config.executors.agy.model,
    "task-model",
  );
});

test("0.7.0 旧形状快照可以直接续跑和换模型", async () => {
  const root = repo();
  ready(root);
  configure(root, (cfg) => {
    delete cfg.executor;
    delete cfg.executors;
    delete cfg.executorEnvDeny;
    cfg.agy = { command: [process.execPath, executor], model: "legacy-model", effort: "medium", mode: "accept-edits", permissionArgs: [] };
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "legacy config");
  success(detachedScenario(root, "fail", "dispatch", "cancel-buy"));
  await finished(root);
  // Rewrite the snapshot exactly as kit 0.7.0 froze it: parsed config with a top-level agy section.
  const file = join(root, "research/local/task-control/cancel-buy/definition.json"),
    snap = JSON.parse(readFileSync(file, "utf8")),
    c = snap.config;
  snap.config = {
    version: 1,
    tasksDir: c.tasksDir,
    controlDir: c.controlDir,
    rules: c.rules,
    agy: c.executors.agy,
    worktreeDir: c.worktreeDir,
    postCreate: c.postCreate,
    budgetMinutes: c.budgetMinutes,
    progressMinutes: c.progressMinutes,
    hardTimeoutMinutes: c.hardTimeoutMinutes,
  };
  snap.configHash = cryptoHash("sha256").update(JSON.stringify(snap.config)).digest("hex");
  writeFileSync(file, JSON.stringify(snap));
  success(detachedScenario(root, "complete", "resume", "cancel-buy", "--conversation", "fixture-session", "--model", "other-model"));
  assert.equal((await finished(root)).run.state, "completed");
});

test("配置换新形状不阻断旧快照，显式刷新仍可继续", async () => {
  const root = repo();
  ready(root);
  configure(root, (cfg) => {
    delete cfg.executor;
    delete cfg.executors;
    cfg.agy = {
      command: [process.execPath, executor],
      model: "legacy-model",
      effort: "medium",
      mode: "accept-edits",
      permissionArgs: [],
    };
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "legacy config");
  success(detachedScenario(root, "fail", "dispatch", "cancel-buy"));
  await finished(root);
  configure(root, (cfg) => {
    delete cfg.agy;
    cfg.executor = "agy";
    cfg.executors = {
      agy: {
        command: [process.execPath, executor],
        model: "legacy-model",
        effort: "medium",
        mode: "accept-edits",
        permissionArgs: [],
      },
    };
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "new config shape");
  success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  const wt = join(root, ".worktrees/cancel-buy");
  const resumed = success(
    await asyncRun(wt, "complete", "resume", "cancel-buy", "--conversation", "fixture-session", "--refresh-definition").result,
  );
  assert.equal(resumed.state, "completed");
});

test("opencode 坏输出与缺会话不能冒充成功", async () => {
  for (const scenario of ["invalid", "missing-session"]) {
    const root = repo();
    ready(root);
    defaultOpencode(root);
    success(detachedScenario(root, scenario, "dispatch", "cancel-buy"));
    const done = await finished(root);
    assert.equal(done.run.state, "failed");
    assert.match(done.run.error, /JSON|会话标识|回复文本/);
  }
});

test("执行器配置错误有清晰报错：未知名称、缺失模型、形状不符、默认段缺失", () => {
  for (const [mutation, message] of [
    [
      (cfg) => {
        cfg.executor = "missing";
      },
      /默认执行器 missing 缺少配置段/,
    ],
    [
      (cfg) => {
        cfg.executors.mystery = { command: ["x"], model: "a/b", permissionArgs: [] };
      },
      /未知执行器：mystery/,
    ],
    [
      (cfg) => {
        cfg.executors.opencode = { command: ["opencode"], permissionArgs: [] };
      },
      /opencode\.model/,
    ],
    [
      (cfg) => {
        cfg.executors.opencode = {
          command: ["opencode"],
          model: "no-slash",
          permissionArgs: [],
        };
      },
      /厂商\/模型/,
    ],
    [
      (cfg) => {
        delete cfg.executors.agy;
      },
      /默认执行器 agy 缺少配置段/,
    ],
  ]) {
    const root = repo();
    configure(root, mutation);
    const result = run(root, "status");
    assert.notEqual(result.status, 0, result.stdout);
    assert.match(result.stderr, message);
  }
});
