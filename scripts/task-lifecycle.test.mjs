import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, existsSync, unlinkSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import {
  cli,
  configure,
  delivered,
  detachedScenario,
  editTask,
  executorConfig,
  finished,
  git,
  ready,
  repo,
  review,
  run,
  success,
  taskPath,
  until,
} from "./task-test-helpers.mjs";

test("new 生成可编辑任务，重复名称不覆盖原件", () => {
  const root = repo();
  const created = success(run(root, "new", "cancel-buy", "--title", "取消购买核验"));
  assert.equal(created.task, "tasks/cancel-buy.md");
  const original = readFileSync(taskPath(root), "utf8");
  assert.match(original, /取消购买核验/);
  assert.match(original, /> 状态：待认领/);
  const sections = [...original.matchAll(/^## (.+)$/gm)].map((m) => m[1]);
  assert.equal(sections[0], "一页摘要");
  assert.ok(sections.indexOf("任务配置") < sections.indexOf("执行记录"));
  assert.equal(sections.at(-1), "交付与验收记录");
  assert.match(original, /## 交付与验收记录[\s\S]*交付摘要/);
  assert.doesNotMatch(original, /协调者填写/);
  const repeat = run(root, "new", "cancel-buy", "--title", "覆盖");
  assert.notEqual(repeat.status, 0);
  assert.match(repeat.stderr, /已存在/);
  assert.equal(readFileSync(taskPath(root), "utf8"), original);
  const traversal = run(root, "new", "../outside", "--title", "越界");
  assert.notEqual(traversal.status, 0);
  assert.equal(existsSync(join(dirname(root), "outside.md")), false);
});

test("start 固定提交建树并认领，重复调用恢复原树，主仓保持干净", () => {
  const root = repo(),
    base = ready(root);
  const started = success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  assert.equal(started.base, base);
  const wt = join(root, ".worktrees/cancel-buy");
  assert.equal(git(wt, "branch", "--show-current"), "task/cancel-buy");
  assert.match(readFileSync(taskPath(wt), "utf8"), /> 状态：执行中/);
  assert.equal(git(root, "status", "--porcelain"), "");
  writeFileSync(join(wt, "artifact.txt"), "half-done");
  const head = git(wt, "rev-parse", "HEAD");
  const resumed = success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  assert.equal(resumed.restored, true);
  assert.equal(git(wt, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(wt, "artifact.txt"), "utf8"), "half-done");
});

test("status 读取真实工作树，并保留旧任务只读支持", () => {
  const root = repo();
  ready(root);
  success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  writeFileSync(join(root, "tasks/旧任务.md"), "# 旧任务\n\n> 状态：待认领\n> 分支：research/old\n> 工作树：.worktrees/old\n");
  const result = success(run(root, "status"));
  assert.equal(result.tasks.find((t) => t.id === "cancel-buy").status, "执行中");
  assert.equal(result.tasks.find((t) => t.task === "tasks/旧任务.md").legacy, true);
  assert.notEqual(run(root, "dispatch", "旧任务").status, 0);
});

for (const [stage, wait] of [
  ["完成", (root, attempts) => finished(root, "cancel-buy", attempts)],
  ["阶段", (root, attempts) => until(root, (t) => t.run?.state === "completed", "cancel-buy", attempts)],
]) {
  test(`等待执行器${stage}时容忍任务文件暂时缺失`, async () => {
    const root = repo();
    ready(root);
    executorConfig(root);
    success(run(root, "dispatch", "cancel-buy"));
    const file = taskPath(join(root, ".worktrees/cancel-buy"));
    const held = file + ".held";
    renameSync(file, held);
    const restore = setTimeout(() => renameSync(held, file), 200);
    try {
      assert.equal((await wait(root)).run.state, "completed");
    } finally {
      clearTimeout(restore);
      if (existsSync(held)) renameSync(held, file);
    }
  });

  test(`等待执行器${stage}遇到永久缺文件时保留错误并按上限失败`, async () => {
    const root = repo();
    ready(root);
    executorConfig(root);
    success(run(root, "dispatch", "cancel-buy"));
    unlinkSync(taskPath(join(root, ".worktrees/cancel-buy")));
    await assert.rejects(wait(root, 2), /(?:执行器没有结束|任务未到达预期阶段).*ENOENT/s);
  });

  test(`等待执行器${stage}不重试工作树分支错误`, async () => {
    const root = repo();
    ready(root);
    executorConfig(root);
    success(run(root, "dispatch", "cancel-buy"));
    git(join(root, ".worktrees/cancel-buy"), "switch", "-c", "wrong-branch");
    await assert.rejects(wait(root), /工作树分支不符/);
  });
}

test("dispatch 预览无副作用；未提交任务与指纹错误拒绝启动", () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.match(preview.prompt, /task start/);
  assert.equal(existsSync(join(root, "research/local/task-control")), false);
  writeFileSync(taskPath(root), readFileSync(taskPath(root), "utf8") + "\n未提交\n");
  const dirty = run(root, "dispatch", "cancel-buy");
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /未提交/);
  git(root, "checkout", "--", "tasks/cancel-buy.md");
  writeFileSync(join(root, "source.txt"), "actual");
  editTask(root, (s) => {
    s.inputs = [{ path: "source.txt", sha256: "0".repeat(64) }];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "wrong input");
  const bad = run(root, "dispatch", "cancel-buy");
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /指纹不符/);
  assert.ok(bad.stderr.includes("期望 SHA-256 " + "0".repeat(64)), bad.stderr);
  assert.ok(bad.stderr.includes("实际 SHA-256 e5c6fde86910ded72db5cc7afc32f850440d4ef7caa5dbb69f5bdc0d3e39cb3b"), bad.stderr);
});

test("协调者 shell 里的删除放行变量不会传给执行者", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const envFile = join(root, "research/local/executor-env.json");
  const result = spawnSync(process.execPath, [cli, "task", "dispatch", "cancel-buy", "--detach"], {
    cwd: root,
    encoding: "utf8",
    timeout: 20_000,
    env: {
      ...process.env,
      TASK_TEST_SCENARIO: "complete",
      TASK_TEST_ENV_FILE: envFile,
      ALLOW_EVIDENCE_DELETE: "1",
    },
  });
  success(result);
  await finished(root);
  assert.deepEqual(JSON.parse(readFileSync(envFile, "utf8")), {
    allowEvidenceDelete: null,
  });
});

test("dispatch 完整交付，status 显示会话；无前置不能启动", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "complete", "dispatch", "cancel-buy"));
  const done = await finished(root);
  assert.equal(done.status, "待验收");
  assert.equal(done.run.state, "completed");
  assert.equal(done.run.conversationId, "fixture-session");
  assert.equal(git(root, "status", "--porcelain"), "");
  const blocked = repo();
  ready(blocked);
  editTask(blocked, (s) => {
    s.dependencies = [{ id: "missing" }];
  });
  git(blocked, "add", ".");
  git(blocked, "commit", "-m", "dependency");
  const r = run(blocked, "dispatch", "cancel-buy");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /前置任务未通过/);
});

test("失败留下退出码和日志，中断后通过原会话续跑，现场不重建", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "fail", "dispatch", "cancel-buy"));
  const failed = await finished(root);
  assert.equal(failed.run.exitCode, 7);
  assert.equal(failed.status, "中断");
  assert.match(readFileSync(failed.run.stderr, "utf8"), /deliberate failure/);
  // A failed turn may not emit a final JSON; explicitly supply its known conversation.
  const resumed = success(detachedScenario(root, "complete", "resume", "cancel-buy", "--conversation", "fixture-session"));
  assert.equal(resumed.conversationId, "fixture-session");
  const done = await finished(root);
  assert.equal(done.run.state, "completed");
  assert.equal(done.run.resume, true);
  assert.match(readFileSync(done.run.stdout, "utf8"), /resumed/);
});

test("坏 JSON 与缺会话不能冒充成功", async () => {
  for (const scenario of ["invalid", "missing-session"]) {
    const root = repo();
    ready(root);
    executorConfig(root);
    success(detachedScenario(root, scenario, "dispatch", "cancel-buy"));
    const done = await finished(root);
    assert.equal(done.run.state, "failed");
    assert.match(done.run.error, /JSON|conversation_id/);
    const retry = run(root, "resume", "cancel-buy");
    assert.notEqual(retry.status, 0);
    assert.match(retry.stderr, /会话/);
  }
});

test("重复派发拒绝，首轮预算不终止进程，硬期限另外终止并留证", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  configure(root, (cfg) => {
    cfg.budgetMinutes = 0.001;
    cfg.progressMinutes = 0.001;
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "budget");
  success(detachedScenario(root, "sleep", "dispatch", "cancel-buy"));
  const duplicate = detachedScenario(root, "sleep", "dispatch", "cancel-buy");
  assert.notEqual(duplicate.status, 0);
  assert.match(duplicate.stderr, /正在运行/);
  const done = await finished(root);
  assert.equal(done.run.exitCode, 0);
  assert.equal(done.run.budgetReached, true);
  const timed = repo();
  ready(timed);
  executorConfig(timed);
  configure(timed, (cfg) => {
    cfg.hardTimeoutMinutes = 0.002;
  });
  git(timed, "add", ".");
  git(timed, "commit", "-m", "hard limit");
  success(detachedScenario(timed, "sleep", "dispatch", "cancel-buy"));
  const stopped = await finished(timed);
  assert.equal(stopped.run.state, "interrupted");
  assert.equal(stopped.run.hardTimeout, true);
});

test("verify 新目录独立复跑，accept 绑定提交并登记审查依据", () => {
  const root = repo(),
    wt = delivered(root),
    head = git(wt, "rev-parse", "HEAD");
  const verified = success(run(root, "verify", "cancel-buy"));
  assert.equal(verified.passed, true);
  assert.equal(verified.baseWarning, undefined);
  assert.equal(verified.commit, head);
  assert.equal(readFileSync(join(verified.output, "0/result.txt"), "utf8"), "verified");
  const verifiedAgain = success(run(root, "verify", "cancel-buy"));
  assert.notEqual(verified.output, verifiedAgain.output);
  const r = review(root, head);
  const accepted = success(run(root, "accept", "cancel-buy", "--review", r));
  assert.equal(accepted.verifiedCommit, head);
  assert.equal(accepted.status, "通过");
  assert.match(readFileSync(taskPath(wt), "utf8"), /> 状态：通过/);
  assert.equal(success(run(root, "status", "cancel-buy")).tasks[0].status, "通过");
});

test("验证命令失败保留日志和 passed=false，不能验收", () => {
  const root = repo(),
    wt = delivered(root);
  writeFileSync(join(wt, "artifact.txt"), "wrong");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "bad result");
  const failed = run(root, "verify", "cancel-buy");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /验证命令失败/);
  const pointer = JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/latest-verify.json"), "utf8"));
  const evidence = JSON.parse(readFileSync(pointer.file, "utf8"));
  assert.equal(evidence.passed, false);
  assert.equal(evidence.commands[0].exitCode, 3);
  assert.notEqual(run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD"))).status, 0);
});

test("未提交内容、变更后的代码和缺审查阻止通过；新增文件可复跑", () => {
  const root = repo(),
    wt = delivered(root);
  writeFileSync(join(wt, "artifact.txt"), "dirty");
  assert.match(run(root, "verify", "cancel-buy").stderr, /未提交/);
  git(wt, "checkout", "--", "artifact.txt");
  writeFileSync(join(wt, "outside.txt"), "forbidden");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "outside");
  assert.ok(success(run(root, "verify", "cancel-buy")).changed.includes("outside.txt"));
  git(wt, "revert", "--no-edit", "HEAD");
  success(run(root, "verify", "cancel-buy"));
  const verifiedHead = git(wt, "rev-parse", "HEAD");
  assert.notEqual(run(root, "accept", "cancel-buy").status, 0);
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok\n");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "changed after verify");
  const stale = run(root, "accept", "cancel-buy", "--review", review(root, verifiedHead));
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /提交已变化/);
});
