/**
 * autofix-app — Phase 2 (first real language: Python).
 *
 * On every PR open/update:
 *   1. Create a Check Run (in_progress) — this is the real Checks-tab UI a plain Action can't make.
 *   2. Clone the PR's branch.
 *   3. Run `black` (a Python auto-formatter) on any .py files.
 *   4. If it changed anything, commit + push the fix back to the PR branch.
 *   5. Complete the Check Run with a summary of what happened.
 *
 * More languages get added the same way, one at a time, once this one is proven working.
 */

const { execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

function run(cmd, cwd) {
  return execSync(cmd, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

function listPythonFiles(dir) {
  const results = [];
  const skip = new Set([".git", "node_modules", "venv", "__pycache__"]);
  (function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".py")) results.push(full);
    }
  })(dir);
  return results;
}

module.exports = (app) => {
  app.on(
    ["pull_request.opened", "pull_request.synchronize", "pull_request.reopened"],
    async (context) => {
      const pr = context.payload.pull_request;
      const owner = context.payload.repository.owner.login;
      const repo = context.payload.repository.name;
      const branch = pr.head.ref;
      const headSha = pr.head.sha;

      const { data: checkRun } = await context.octokit.checks.create(
        context.repo({
          name: "autofix-bot",
          head_sha: headSha,
          status: "in_progress",
          output: {
            title: "autofix-bot is scanning this PR",
            summary: "Looking for Python files to auto-format...",
          },
        })
      );

      let summary;
      let conclusion = "success";
      let tmpDir;

      try {
        const { token } = await context.octokit.auth({ type: "installation" });
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "autofix-"));
        const remote = `https://x-access-token:${token}@github.com/${owner}/${repo}.git`;

        run(`git clone --branch "${branch}" --single-branch --depth 1 "${remote}" repo`, tmpDir);
        const repoDir = path.join(tmpDir, "repo");

        const pyFiles = listPythonFiles(repoDir);

        if (pyFiles.length === 0) {
          summary = "No Python files found in this PR. (More languages are on the way.)";
        } else {
          run(`black ${pyFiles.map((f) => `"${f}"`).join(" ")}`, repoDir);
          const status = run("git status --porcelain", repoDir).trim();

          if (status === "") {
            summary = `Checked ${pyFiles.length} Python file(s) — already clean, nothing to fix.`;
          } else {
            run('git config user.name "autofix-bot"', repoDir);
            run('git config user.email "autofix-bot@users.noreply.github.com"', repoDir);
            run("git add -A", repoDir);
            run('git commit -m "autofix-bot: auto-format Python with black"', repoDir);
            run(`git push origin HEAD:"${branch}"`, repoDir);

            const changedFiles = status
              .split("\n")
              .map((line) => line.slice(3))
              .join("\n- ");
            summary = `Auto-formatted and pushed fixes for:\n\n- ${changedFiles}`;
          }
        }
      } catch (err) {
        conclusion = "failure";
        summary = `Something went wrong while scanning this PR:\n\n\`\`\`\n${err.message}\n\`\`\``;
      } finally {
        if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      await context.octokit.checks.update(
        context.repo({
          check_run_id: checkRun.id,
          status: "completed",
          conclusion,
          output: {
            title: conclusion === "success" ? "Scan complete" : "Scan failed",
            summary,
          },
        })
      );
    }
  );
};
