import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import {
  assertBaseWarning,
  asyncRun,
  cli,
  delivered,
  detachedScenario,
  editTask,
  executorConfig,
  fingerprintDiagnostic,
  finished,
  git,
  ready,
  repo,
  review,
  reworkMessage,
  run,
  success,
  taskPath,
} from "./task-test-helpers.mjs";

test("指纹诊断保留验证材料、两路日志、产物和审计的完整性检查", () => {
  for (const kind of ["receipt", "stdout", "stderr", "output", "audit"]) {
    const root = repo(),
      wt = delivered(root),
      head = git(wt, "rev-parse", "HEAD");
    const verified = success(run(root, "verify", "cancel-buy"));
    const path =
      kind === "receipt"
        ? verified.receipt
        : kind === "output"
          ? join(verified.output, "0/result.txt")
          : kind === "audit"
            ? verified.mainAudits[0].file
            : verified.commands[0][kind];
    writeFileSync(path, readFileSync(path, "utf8") + "\n");
    fingerprintDiagnostic(run(root, "accept", "cancel-buy", "--review", review(root, head)), /指纹变化/);
  }
});

test("待验收拒绝派发和续跑时给出返工登记及续跑步骤，不改任务现场", () => {
  const root = repo(),
    wt = delivered(root),
    before = git(wt, "rev-parse", "HEAD");
  for (const args of [
    ["dispatch", "cancel-buy"],
    ["resume", "cancel-buy"],
    ["resume", "cancel-buy", "--conversation", "fixture-session"],
    ["resume", "cancel-buy", "--conversation", "fixture-session", "--refresh-definition"],
  ]) {
    const rejected = run(args.includes("--refresh-definition") ? wt : root, ...args);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /待验收/);
    assert.match(rejected.stderr, /task rework cancel-buy --message-file/);
    assert.match(rejected.stderr, /task resume cancel-buy/);
    assert.match(rejected.stderr, /defects.*reproduce.*criteria/);
    assert.equal(git(wt, "rev-parse", "HEAD"), before);
  }
});

test("主仓在交付后 amend，verify 与 accept 告警但保留有效交付和固定起点", () => {
  const root = repo(),
    wt = delivered(root),
    taskHead = git(wt, "rev-parse", "HEAD"),
    base = git(root, "rev-parse", "HEAD");
  git(root, "commit", "--amend", "-m", "rewritten main");
  const mainHead = git(root, "rev-parse", "HEAD");
  const verified = assertBaseWarning(run(root, "verify", "cancel-buy"), base, mainHead);
  assert.equal(verified.passed, true);
  assert.equal(git(wt, "rev-parse", "HEAD"), taskHead);
  const accepted = assertBaseWarning(run(root, "accept", "cancel-buy", "--review", review(root, taskHead)), base, mainHead);
  assert.equal(accepted.status, "通过");
  assert.equal(success(run(root, "status", "cancel-buy")).tasks[0].acceptance.passed, true);
  assert.equal(git(root, "rev-parse", "HEAD"), mainHead);
  assert.equal(JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8")).base, base);
});

test("派发预览、分离派发和原会话续跑都提示已改写的主仓起点", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const started = success(run(root, "start", "cancel-buy", "--owner", "executor")),
    base = started.base;
  git(root, "commit", "--amend", "-m", "rewritten before dispatch");
  const mainHead = git(root, "rev-parse", "HEAD");
  assertBaseWarning(run(root, "dispatch", "cancel-buy", "--dry-run"), base, mainHead);
  const first = assertBaseWarning(detachedScenario(root, "complete", "dispatch", "cancel-buy"), base, mainHead);
  const done = await finished(root);
  assert.equal(done.run.state, "completed");
  assert.equal(done.run.baseWarning, first.baseWarning);
  success(run(root, "rework", "cancel-buy", "--message-file", reworkMessage(root)));
  const resumed = assertBaseWarning(await asyncRun(root, "complete", "resume", "cancel-buy").result, base, mainHead);
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.conversationId, done.run.conversationId);
  assert.equal(JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8")).base, base);
  success(run(root, "rework", "cancel-buy", "--message-file", reworkMessage(root)));
  git(started.worktree, "rebase", "--onto", "main", base);
  const refreshed = success(await asyncRun(started.worktree, "complete", "resume", "cancel-buy", "--refresh-definition").result);
  assert.equal(refreshed.baseWarning, undefined);
  assert.equal(JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8")).base, mainHead);
});

test("命令替换的分离派发不持有调用方管道，默认派发仍等待最终交付", async () => {
  const quote = (value) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
  for (const detach of [true, false]) {
    const root = repo();
    ready(root);
    executorConfig(root);
    const result = spawnSync(
      "/bin/sh",
      [
        "-c",
        `result=$(${quote(process.execPath)} ${quote(cli)} task dispatch cancel-buy ${detach ? "--detach" : ""}); printf '%s\\n' "$result"`,
      ],
      {
        cwd: root,
        encoding: "utf8",
        timeout: 10000,
        env: { ...process.env, TASK_TEST_SCENARIO: "slow-delivery" },
      },
    );
    const info = success(result);
    if (detach) {
      assert.equal(info.state, "starting");
      assert.ok(["starting", "running"].includes(success(run(root, "status", "cancel-buy")).tasks[0].run.state));
      assert.equal((await finished(root)).run.state, "completed");
    } else assert.equal(info.state, "completed");
  }
});

test("起点对应 Git 对象缺失时拒绝派发预览，不把检查失败当作没有告警", () => {
  const root = repo();
  ready(root);
  success(run(root, "start", "cancel-buy", "--owner", "executor"));
  const path = join(root, "research/local/task-control/cancel-buy/definition.json"),
    snapshot = JSON.parse(readFileSync(path, "utf8"));
  snapshot.base = "0".repeat(40);
  writeFileSync(path, JSON.stringify(snapshot));
  const failed = run(root, "dispatch", "cancel-buy", "--dry-run");
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /无法核对任务固定起点/);
});

test("任务定义返工并重新确认后，旧验证材料报出新旧定义指纹", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(await asyncRun(root, "complete", "dispatch", "cancel-buy").result);
  const wt = join(root, ".worktrees/cancel-buy"),
    verified = success(run(root, "verify", "cancel-buy"));
  success(run(root, "rework", "cancel-buy", "--message-file", reworkMessage(root)));
  editTask(wt, (spec) => {
    spec.goal = "取消后余额和库存都保持不变";
  });
  git(wt, "add", "tasks/cancel-buy.md");
  git(wt, "commit", "-m", "clarify definition");
  success(await asyncRun(wt, "complete", "resume", "cancel-buy", "--refresh-definition").result);
  const snapshot = JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8"));
  const rejected = run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD")));
  fingerprintDiagnostic(rejected, /定义不匹配/);
  assert.ok(rejected.stderr.includes("期望 SHA-256 " + snapshot.definition), rejected.stderr);
  assert.ok(rejected.stderr.includes("实际 SHA-256 " + verified.definition), rejected.stderr);
});

test("本地实践：计划停等有分类与流水，原会话续跑后交付", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const watching = asyncRun(root, "none", "watch", "cancel-buy", "--poll-ms", "10", "--timeout-minutes", "0.2");
  const stopped = await asyncRun(root, "plan-stop", "dispatch", "cancel-buy").result;
  const observed = await watching.result;
  assert.equal(observed.status, 0, observed.stderr);
  assert.match(observed.stdout, /needs_approval/);
  assert.equal(stopped.status, 1, stopped.stderr);
  const info = JSON.parse(stopped.stdout);
  assert.equal(info.state, "failed");
  assert.equal(info.exitCode, 0);
  assert.equal(info.endReason, "needs_approval");
  assert.equal(success(run(root, "status", "cancel-buy")).tasks[0].run.endReason, "needs_approval");
  const log = join(root, "research/local/task-control/cancel-buy/notify.log");
  assert.match(readFileSync(log, "utf8"), /needs_approval/);
  const tree = join(root, ".worktrees/cancel-buy");
  const before = git(tree, "rev-parse", "HEAD");
  const resumed = success(await asyncRun(root, "complete", "resume", "cancel-buy").result);
  assert.equal(resumed.conversationId, "fixture-session");
  assert.equal(resumed.state, "completed");
  assert.notEqual(git(tree, "rev-parse", "HEAD"), before);
  assert.match(readFileSync(log, "utf8"), /delivered/);
});

test("本地实践：派发写清已批准范围，续跑不再停在同一计划确认，短状态指出停等", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.match(preview.prompt, /已批准.*范围/);
  assert.match(preview.prompt, /不要结束回合等待.*批准/);
  assert.match(preview.prompt, /扩.*范围/);
  assert.match(preview.prompt, /自验.*task deliver.*追加交付摘要并标待验收/);
  assert.match(preview.prompt, /最终回复.*交付 SHA.*交付摘要/);
  assert.doesNotMatch(preview.prompt, /仅取消路径/);
  const rules = readFileSync(fileURLToPath(new URL("../packages/devflow/templates/任务协作规则.md", import.meta.url)), "utf8");
  assert.match(rules, /交付摘要[\s\S]*改了什么[\s\S]*验证如何[\s\S]*还有什么/);
  assert.doesNotMatch(rules, /协调者独立复跑/);
  const stopped = await asyncRun(root, "plan-stop", "dispatch", "cancel-buy").result;
  assert.equal(stopped.status, 1);
  assert.match(run(root, "status", "cancel-buy", "--short").stdout, /needs_approval/);
  const resumed = success(await asyncRun(root, "complete", "resume", "cancel-buy").result);
  assert.match(readFileSync(join(resumed.runDir, "prompt.txt"), "utf8"), /上次.*计划确认/);
});

test("本地实践：结束分类覆盖英文、真失败、受阻和成功回复中的计划字样", async () => {
  for (const [scenario, reason, exit] of [
    ["plan-english", "needs_approval", 1],
    ["plan-nonzero", "failed", 1],
    ["ordinary-no-delivery", "failed", 1],
    ["blocked", "blocked", 3],
    ["complete-mentions-plan", "delivered", 0],
    ["fail", "failed", 1],
  ]) {
    const root = repo();
    ready(root);
    executorConfig(root);
    const r = await asyncRun(root, scenario, "dispatch", "cancel-buy").result;
    assert.equal(r.status, exit, r.stderr);
    const info = JSON.parse(r.stdout);
    assert.equal(info.endReason, reason, scenario);
    const rows = readFileSync(join(root, "research/local/task-control/cancel-buy/notify.log"), "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].reason, reason);
  }
});

test("本地实践：流水不可写或是软链会留诊断，不能伪造交付失败或改写目标", async () => {
  for (const scenario of ["log-directory", "log-symlink", "log-fifo"]) {
    const root = repo();
    ready(root);
    executorConfig(root);
    const r = await asyncRun(root, scenario, "dispatch", "cancel-buy").result;
    const info = success(r);
    assert.equal(info.state, "completed");
    assert.equal(info.endReason, "delivered");
    assert.ok(info.notificationError);
    assert.match(r.stderr, /流水写入失败/);
    if (scenario === "log-symlink") assert.equal(readFileSync(join(root, "research/local/protected.log"), "utf8"), "protected");
  }
});

test("本地实践：任务模板给接手模型列出背景、授权、步骤和逐项证据要求", () => {
  const root = repo();
  success(run(root, "new", "cancel-buy", "--title", "取消购买核验"));
  const body = readFileSync(taskPath(root), "utf8");
  for (const section of ["背景与证据", "设计与授权", "输入与操作步骤", "验收清单", "交付物与失败处理"])
    assert.ok(body.includes("## " + section), section);
  assert.match(body, /预期结果/);
  assert.match(body, /负例/);
  assert.match(body, /不得.*猜测.*事实/);
});
