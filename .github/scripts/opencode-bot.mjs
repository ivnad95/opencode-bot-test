#!/usr/bin/env node
// opencode-bot — GitHub Actions PR fixing agent runner.
// Subcommands: resolve | fix | push | ready
//
// resolve : parse webhook event -> step outputs (action/pr_number/head_ref/...)
// fix     : gather PR context into .opencode-bot/, run `opencode run --auto`
// push    : remove context, commit, push with bot token, comment on PR
// ready   : all checks green + head commit is bot's -> undraft + comment

import { execFileSync, spawnSync } from "node:child_process";
import {
  readFileSync,
  writeFileSync,
  appendFileSync,
  mkdirSync,
  rmSync,
  existsSync,
  openSync,
  closeSync,
} from "node:fs";
import path from "node:path";

const BOT_EMAIL = "opencode-bot@users.noreply.github.com";
const CTX = ".opencode-bot";
const TMP = process.env.RUNNER_TEMP || "/tmp";
const STATE_FILE = path.join(TMP, "opencode-bot-state.json");
const OUTPUT_LOG = path.join(TMP, "opencode-output.log");
const DRY = process.env.DRY_RUN === "1";

// ---------------------------------------------------------------- helpers

function sh(cmd, opts = {}) {
  return execFileSync("sh", ["-c", cmd], {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    ...opts,
  });
}

function gh(args, opts = {}) {
  return execFileSync("gh", args, {
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
    ...opts,
  });
}

function ghJson(args, opts = {}) {
  return JSON.parse(gh(args, opts));
}

function out(key, value) {
  const s = String(value ?? "");
  const file = process.env.GITHUB_OUTPUT;
  if (!file) {
    console.log(`output ${key}=${JSON.stringify(s)}`);
    return;
  }
  const delim = `EOF_${key}_${Date.now()}`;
  appendFileSync(file, `${key}<<${delim}\n${s}\n${delim}\n`);
}

function comment(prNumber, body) {
  if (DRY) {
    console.log(`\n[DRY_RUN] would comment on PR #${prNumber}:\n${body}\n`);
    return;
  }
  const bodyFile = path.join(TMP, "opencode-bot-comment.md");
  writeFileSync(bodyFile, body);
  gh(["pr", "comment", String(prNumber), "--repo", process.env.GITHUB_REPOSITORY, "--body-file", bodyFile]);
  console.log(`commented on PR #${prNumber}`);
}

function writeState(obj) {
  writeFileSync(STATE_FILE, JSON.stringify(obj, null, 2));
}

function readState() {
  return JSON.parse(readFileSync(STATE_FILE, "utf8"));
}

function truncHead(s, n) {
  if (s.length <= n) return s;
  return s.slice(0, n) + `\n\n...[truncated, ${s.length - n} chars omitted]`;
}

function truncTail(s, n) {
  if (s.length <= n) return s;
  return `...[${s.length - n} chars omitted]\n\n` + s.slice(-n);
}

function stripAnsi(s) {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "");
}

// Redact API keys / tokens before anything reaches logs or PR comments.
function sanitize(s) {
  return s
    .replace(/("apiKey"\s*:\s*")[^"]*(")/g, "$1***$2")
    .replace(/\b(sk-|cozy_|gho_|ghu_|ghp_|ghs_|github_pat_|ghr_)[A-Za-z0-9_-]{10,}/g, "***")
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{16,}/g, "$1***");
}

function fmtComment(c) {
  const author = c.user?.login || "unknown";
  return `- **@${author}** (${c.created_at}):\n${(c.body || "").trim()}`;
}

// ---------------------------------------------------------------- resolve

async function resolve() {
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
  const name = process.env.GITHUB_EVENT_NAME;
  const repo = process.env.GITHUB_REPOSITORY;
  const autoFixOff = process.env.OPENCODE_AUTO_FIX === "false";

  let action = "skip";
  let reason = "";
  let instruction = "";
  let prNumber = null;
  let skipReason = "";

  if (name === "issue_comment") {
    const m = (event.comment?.body || "").match(/^\s*\/opencode\b([\s\S]*)$/);
    if (!m) skipReason = "comment is not a /opencode command";
    else if (!event.issue?.pull_request) skipReason = "not a pull request";
    else {
      action = "fix";
      reason = "command";
      instruction = m[1].trim();
      prNumber = event.issue.number;
    }
  } else if (name === "pull_request") {
    if (!["opened", "reopened", "ready_for_review"].includes(event.action)) {
      skipReason = `action ${event.action}`;
    } else if (autoFixOff) {
      skipReason = "auto-fix disabled (OPENCODE_AUTO_FIX=false)";
    } else {
      action = "fix";
      reason = event.action;
      prNumber = event.pull_request.number;
    }
  } else if (name === "check_suite") {
    if (event.action !== "completed") {
      skipReason = "check_suite not completed";
    } else {
      const cs = event.check_suite;
      const owner = repo.split("/")[0];
      let prs = [];
      if (cs.head_branch) {
        try {
          prs = ghJson(["api", `repos/${repo}/pulls?head=${owner}:${cs.head_branch}&state=open`]);
        } catch {
          prs = [];
        }
      }
      console.log(
        `check_suite sha=${cs.head_sha} conclusion=${cs.conclusion} branch=${cs.head_branch} pr=${prs[0]?.number ?? "none"}`,
      );
      const pr = prs[0] || null;
      if (!pr) {
        skipReason = "no open PR for this branch";
      } else if (cs.conclusion === "success") {
        // Several check suites (one per app) complete per commit; only mark ready
        // once every check on the PR is actually green.
        let rollup = [];
        try {
          rollup =
            ghJson(["pr", "view", String(pr.number), "--repo", repo, "--json", "statusCheckRollup"])
              .statusCheckRollup || [];
        } catch {}
        const bad = rollup.filter((c) => {
          const state = c.state || ""; // commit statuses
          const concl = c.conclusion || "";
          const st = c.status || "";
          if (
            ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(
              concl || state,
            )
          )
            return true;
          if (["IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED"].includes(st)) return true;
          if (state && state !== "SUCCESS") return true;
          return false;
        });
        if (bad.length) {
          skipReason = `checks not all green (${bad.length} pending/failing)`;
        } else {
          action = "ready";
          prNumber = pr.number;
        }
      } else if (["failure", "timed_out", "action_required"].includes(cs.conclusion)) {
        if (autoFixOff) {
          skipReason = "auto-fix disabled (OPENCODE_AUTO_FIX=false)";
        } else {
          action = "fix";
          reason = "ci-failure";
          prNumber = pr.number;
        }
      } else {
        skipReason = `conclusion ${cs.conclusion}`;
      }
    }
  } else if (name === "workflow_dispatch") {
    prNumber = parseInt(event.inputs?.pr, 10);
    instruction = (event.inputs?.instruction || "").trim();
    if (!prNumber) skipReason = "missing pr input";
    else {
      action = "fix";
      reason = "manual";
    }
  } else {
    skipReason = `unsupported event ${name}`;
  }

  let headRef = "";
  if (action !== "skip" && prNumber) {
    let pr = null;
    try {
      pr = ghJson([
        "pr",
        "view",
        String(prNumber),
        "--repo",
        repo,
        "--json",
        "headRefName,isDraft,mergedAt,headRepository",
      ]);
    } catch {
      skipReason = "PR not found";
      action = "skip";
    }
    if (pr) {
      headRef = pr.headRefName;
      const headRepo = (pr.headRepository?.nameWithOwner || repo).toLowerCase();
      const fork = headRepo !== repo.toLowerCase();
      if (pr.mergedAt) {
        action = "skip";
        skipReason = "PR already merged";
      } else if (fork) {
        action = "skip";
        skipReason = "fork PR: bot cannot push to forks";
        if (reason === "command") {
          comment(
            prNumber,
            "🤖 **opencode-bot** can't push to fork PRs (no write access to the fork).\n" +
              "Run the fix locally: `opencode run \"fix this PR\"` on the branch, or push the fix from the fork.",
          );
        }
      } else if (pr.isDraft && !["command", "manual"].includes(reason)) {
        action = "skip";
        skipReason = "draft PR";
      }
    }
  }

  out("action", action);
  out("pr_number", prNumber || "");
  out("head_ref", headRef);
  out("reason", reason);
  out("skip_reason", skipReason);
  out("instruction", instruction);
  console.log(JSON.stringify({ action, prNumber, reason, skipReason, headRef }));
}

// ---------------------------------------------------------------- fix

async function fix() {
  const repo = process.env.GITHUB_REPOSITORY;
  const prNum = process.env.PR_NUMBER;
  const reason = process.env.REASON || "manual";
  const headRef = process.env.HEAD_REF || "";
  const instruction = process.env.BOT_INSTRUCTION || "";
  const model = process.env.OPENCODE_MODEL || "";
  const maxAttempts = parseInt(process.env.OPENCODE_MAX_ATTEMPTS || "3", 10);

  const headSha = sh("git rev-parse HEAD").trim();

  // Loop protection: too many consecutive bot commits with still-failing CI.
  if (reason === "ci-failure") {
    const emails = sh("git log --format=%ae -20").trim().split("\n");
    let count = 0;
    for (const e of emails) {
      if (e === BOT_EMAIL) count++;
      else break;
    }
    if (count >= maxAttempts) {
      console.log(`give up: ${count} consecutive bot commits >= max ${maxAttempts}`);
      writeState({ action: "giveup", pr_number: prNum, reason, head_ref: headRef, attempts: count });
      return;
    }
  }

  mkdirSync(CTX, { recursive: true });

  const pr = ghJson([
    "pr",
    "view",
    String(prNum),
    "--repo",
    repo,
    "--json",
    "title,body,headRefName,baseRefName,mergeable,url,isDraft,headRefOid",
  ]);

  // ---- gather context ------------------------------------------------
  let diff = "";
  try {
    diff = gh(["pr", "diff", String(prNum), "--repo", repo]);
  } catch (e) {
    diff = `[failed to fetch diff: ${e.message}]`;
  }

  let issueComments = [];
  let reviews = [];
  let reviewComments = [];
  try {
    issueComments = ghJson(["api", `repos/${repo}/issues/${prNum}/comments`, "--paginate"]);
  } catch {}
  try {
    reviews = ghJson(["api", `repos/${repo}/pulls/${prNum}/reviews`, "--paginate"]);
  } catch {}
  try {
    reviewComments = ghJson(["api", `repos/${repo}/pulls/${prNum}/comments`, "--paginate"]);
  } catch {}

  const isBotComment = (c) =>
    (c.user?.login || "").endsWith("[bot]") || (c.body || "").includes("<!-- opencode-bot");
  const isCommand = (c) => /^\s*\/opencode\b/.test(c.body || "");

  const humanIssueComments = issueComments.filter((c) => !isBotComment(c) && !isCommand(c));
  const latestCommand = [...issueComments].reverse().find((c) => isCommand(c));

  const reviewLines = [];
  for (const r of reviews) {
    if (!r.body && r.state === "APPROVED") continue;
    reviewLines.push(`- **${r.state}** by @${r.user?.login} (${r.created_at}):\n${(r.body || "").trim() || "(no body)"}`);
  }
  for (const c of reviewComments) {
    reviewLines.push(
      `- inline on \`${c.path}\` line ${c.line ?? c.original_line ?? "?"} by @${c.user?.login}:\n${(c.body || "").trim()}`,
    );
  }

  // CI failure logs (only meaningful for ci-failure reason)
  let ciSection = "";
  if (reason === "ci-failure") {
    let runsQueryOk = false;
    let failedRuns = [];
    try {
      const runs = ghJson(["api", `repos/${repo}/actions/runs?head_sha=${pr.headRefOid}`]);
      runsQueryOk = true;
      failedRuns = (runs.workflow_runs || []).filter((r) =>
        ["failure", "timed_out", "action_required"].includes(r.conclusion),
      );
    } catch (e) {
      console.log(`warn: could not query workflow runs: ${e.message}`);
    }
    if (runsQueryOk && failedRuns.length === 0) {
      // CI for the current head has no failures (a newer push already superseded
      // the failing commit). Nothing to fix — skip silently.
      console.log("no failed runs for current head SHA; skipping");
      writeState({ action: "skip", pr_number: prNum, reason, head_ref: headRef, skip: "no failed runs for head" });
      return;
    }
    const logParts = [];
    for (const run of failedRuns.slice(0, 4)) {
      let log = "";
      try {
        log = gh(["run", "view", String(run.id), "--repo", repo, "--log-failed"]);
      } catch (e) {
        log = `[failed to fetch logs for run ${run.id}: ${e.message}]`;
      }
      logParts.push(`## Workflow run: ${run.name} (${run.html_url})\n\n${truncTail(log, 25000)}`);
      if (logParts.join("\n").length > 90000) break;
    }
    ciSection = logParts.join("\n\n---\n\n");
  }

  // ---- write context files -------------------------------------------
  const instructions = [
    `# opencode-bot task`,
    ``,
    `You are an automated agent fixing pull request #${prNum} in \`${repo}\`.`,
    `- Branch: \`${pr.headRefName}\` -> \`${pr.baseRefName}\``,
    `- Title: ${pr.title}`,
    `- URL: ${pr.url}`,
    `- Trigger: ${reason}`,
    instruction ? `- User instruction: ${instruction}` : null,
    pr.mergeable === "CONFLICTING"
      ? `- This PR has MERGE CONFLICTS with \`${pr.baseRefName}\`: first run \`git fetch origin\` then merge \`origin/${pr.baseRefName}\` into your branch and resolve the conflicts.`
      : null,
    ``,
    `## Context files (read the ones that apply before acting)`,
    `- \`INSTRUCTIONS.md\` — this file`,
    reason === "ci-failure" ? `- \`CI_FAILURES.md\` — failing CI logs (root cause lives here)` : null,
    `- \`REVIEW.md\` — PR description, review comments and feedback`,
    `- \`DIFF.patch\` — current PR diff (may be truncated)`,
    ``,
    `## Goal`,
    `Make this PR mergeable: CI checks pass, review feedback is addressed, no merge conflicts.`,
    ``,
    `## Rules`,
    `- Only modify files inside this checkout. Do not touch git remotes, do NOT push, do NOT create or rewrite commits or branches — leave all changes in the working tree.`,
    `- Do NOT merge the pull request. A human merges it after checks are green.`,
    `- Fix root causes, not symptoms. Keep changes minimal and idiomatic for this codebase.`,
    `- Verify your fix by running the project's test/lint/build commands when they exist (look for package.json scripts, Makefile, CI config in .github/workflows).`,
    `- Do not weaken or delete tests/CI just to make checks pass, unless the test itself is clearly wrong.`,
    `- When finished, delete the \`.opencode-bot/\` directory entirely.`,
  ]
    .filter((x) => x !== null)
    .join("\n");
  writeFileSync(path.join(CTX, "INSTRUCTIONS.md"), instructions);

  const reviewDoc = [
    `# PR #${prNum}: ${pr.title}`,
    ``,
    `## Description`,
    pr.body?.trim() || "(no description)",
    ``,
    `## Reviews and review comments`,
    reviewLines.length ? reviewLines.join("\n\n") : "(none)",
    ``,
    `## Conversation comments`,
    humanIssueComments.length
      ? humanIssueComments.map(fmtComment).join("\n\n")
      : "(none)",
    latestCommand
      ? `\n## Latest /opencode command\n${fmtComment(latestCommand)}`
      : "",
  ].join("\n");
  writeFileSync(path.join(CTX, "REVIEW.md"), truncHead(reviewDoc, 60000));

  if (reason === "ci-failure") {
    writeFileSync(path.join(CTX, "CI_FAILURES.md"), truncHead(ciSection, 95000));
  }

  writeFileSync(path.join(CTX, "DIFF.patch"), truncHead(diff, 120000));

  // ---- run opencode ---------------------------------------------------
  const prompt =
    "Act as the automated PR-fixing agent. First read .opencode-bot/INSTRUCTIONS.md, " +
    "then the other files under .opencode-bot/ that apply to the trigger reason. " +
    "Fix the pull request so it becomes mergeable, following every rule in INSTRUCTIONS.md. " +
    "When done, delete the .opencode-bot/ directory.";

  const args = ["run", "--auto", "--title", `opencode-bot fix PR #${prNum}`];
  if (model) args.push("-m", model);
  args.push(prompt);

  console.log(`running: opencode ${args.slice(0, -1).join(" ")} "<prompt>"`);
  const fd = openSync(OUTPUT_LOG, "w");
  let res;
  try {
    res = spawnSync("opencode", args, {
      stdio: ["ignore", fd, fd],
      timeout: 35 * 60 * 1000,
      env: process.env,
    });
  } finally {
    closeSync(fd);
  }

  const output = existsSync(OUTPUT_LOG) ? readFileSync(OUTPUT_LOG, "utf8") : "";
  const tailLines = sanitize(output).split("\n").slice(-80).join("\n");
  console.log(`opencode exit: ${res.status ?? "killed"} ${res.error?.message ?? ""}\n--- tail ---\n${tailLines}`);

  writeState({
    action: "report",
    pr_number: prNum,
    reason,
    head_ref: headRef,
    head_sha: headSha,
    instruction,
    output_log: OUTPUT_LOG,
    exit_code: res.status ?? -1,
    spawn_error: res.error?.message ?? "",
  });
}

// ---------------------------------------------------------------- push

async function push() {
  const repo = process.env.GITHUB_REPOSITORY;
  const state = readState();

  if (state.action === "skip") {
    console.log(`skip: ${state.skip}`);
    return;
  }

  if (state.action === "giveup") {
    comment(
      state.pr_number,
      `### 🤖 opencode-bot — giving up after ${state.attempts} attempts\n\n` +
        `CI is still failing on \`${state.head_ref}\` after ${state.attempts} automated fix attempts. ` +
        `This one needs human eyes. Comment \`/opencode <instructions>\` to retry manually.\n\n` +
        `<!-- opencode-bot:giveup -->`,
    );
    return;
  }

  // Clean context out of the tree before committing.
  sh(`rm -rf ${CTX}`);

  sh("git add -A");
  const staged = sh("git diff --cached --name-only").trim();
  const nowSha = sh("git rev-parse HEAD").trim();
  const noChanges = !staged && nowSha === state.head_sha;

  let resultText;
  let diffStat = "";

  if (noChanges) {
    resultText =
      "opencode finished but produced **no file changes** — the agent reported nothing to fix. " +
      "See the output tail below.";
  } else {
    if (staged) {
      sh(
        `git -c user.name=opencode-bot -c user.email=${BOT_EMAIL} ` +
          `commit -m "fix: automated PR fix by opencode-bot"`,
      );
    }
    diffStat = sh(`git diff --stat ${state.head_sha}`).trim();

    const token = process.env.OPENCODE_BOT_TOKEN || process.env.GITHUB_TOKEN;
    if (!process.env.OPENCODE_BOT_TOKEN) {
      console.log(
        "warn: OPENCODE_BOT_TOKEN not set — pushing with GITHUB_TOKEN. " +
          "CI will NOT re-trigger on this push; set a PAT for the full loop.",
      );
    }
    if (DRY) {
      console.log(`[DRY_RUN] would push to ${state.head_ref}:\n${diffStat}`);
    } else {
      sh(
        `git remote set-url origin https://x-access-token:${token}@github.com/${repo}.git`,
      );
      sh(`git push origin HEAD:${JSON.stringify("refs/heads/" + state.head_ref)}`);
      console.log(`pushed to ${state.head_ref}`);
    }
    resultText = `Pushed automated fixes to \`${state.head_ref}\`.`;
  }

  let outputTail = "";
  if (state.output_log && existsSync(state.output_log)) {
    outputTail = stripAnsi(truncTail(readFileSync(state.output_log, "utf8"), 12000));
    outputTail = sanitize(outputTail);
  }

  const reasonLabels = {
    "ci-failure": "CI failure",
    command: "manual /opencode command",
    opened: "PR opened",
    reopened: "PR reopened",
    ready_for_review: "PR marked ready for review",
    manual: "manual workflow_dispatch",
  };

  const body = [
    `### 🤖 opencode-bot — automated fix (${reasonLabels[state.reason] || state.reason})`,
    ``,
    resultText,
    diffStat ? `` : null,
    diffStat ? `\n\`\`\`text\n${diffStat}\n\`\`\`` : null,
    outputTail
      ? `\n<details><summary>Agent output (tail)</summary>\n\n\`\`\`text\n${outputTail}\n\`\`\`\n\n</details>`
      : `\n_No agent output captured._`,
    ``,
    `CI re-runs automatically. **The bot never merges** — merge once checks are green.`,
    ``,
    `<!-- opencode-bot:report -->`,
  ]
    .filter((x) => x !== null)
    .join("\n");

  comment(state.pr_number, body);
}

// ---------------------------------------------------------------- ready

async function ready() {
  const repo = process.env.GITHUB_REPOSITORY;
  const prNum = process.env.PR_NUMBER;
  if (!prNum) {
    console.log("no PR number");
    return;
  }

  let pr;
  try {
    pr = ghJson([
      "pr",
      "view",
      String(prNum),
      "--repo",
      repo,
      "--json",
      "isDraft,headRefOid,headRefName",
    ]);
  } catch (e) {
    console.log(`PR not found: ${e.message}`);
    return;
  }

  // Only react when the head commit is ours (bot produced the final state).
  let authorEmail = "";
  try {
    const commit = ghJson(["api", `repos/${repo}/commits/${pr.headRefOid}`]);
    authorEmail = commit.commit?.author?.email || commit.commit?.committer?.email || "";
  } catch {}
  if (authorEmail !== BOT_EMAIL) {
    console.log(`head commit author ${authorEmail || "?"} is not the bot; skipping ready mark`);
    return;
  }

  // Dedupe: don't post the ready comment twice.
  try {
    const comments = ghJson(["api", `repos/${repo}/issues/${prNum}/comments`, "--paginate"]);
    if (comments.some((c) => (c.body || "").includes("<!-- opencode-bot:ready -->"))) {
      console.log("ready comment already posted");
      return;
    }
  } catch {}

  if (pr.isDraft && !DRY) {
    try {
      gh(["pr", "ready", String(prNum), "--repo", repo]);
      console.log("marked PR ready for review");
    } catch (e) {
      console.log(`warn: gh pr ready failed: ${e.message}`);
    }
  }

  comment(
    prNum,
    `### ✅ opencode-bot — all checks green\n\n` +
      `PR #${prNum} (\`${pr.headRefName}\`) passed all checks after automated fixes${pr.isDraft ? " and was marked **ready for review**" : ""}. ` +
      `Ready for a human to review and merge — **the bot does not merge**.\n\n` +
      `<!-- opencode-bot:ready -->`,
  );
}

// ---------------------------------------------------------------- main

const sub = process.argv[2];
const handlers = { resolve, fix, push, ready };
if (!handlers[sub]) {
  console.error(`usage: opencode-bot.mjs <resolve|fix|push|ready>`);
  process.exit(2);
}
handlers[sub]().catch((e) => {
  console.error(e);
  process.exit(1);
});
