/**
 * autofix-app — Phase 3 (multiple languages).
 *
 * On every PR open/update:
 *   1. Create a Check Run (in_progress) — the real Checks-tab UI a plain Action can't make.
 *   2. Clone the PR's branch.
 *   3. For each language this bot knows, auto-fix any matching files.
 *   4. If anything changed, commit + push the fix back to the PR branch.
 *   5. Complete the Check Run with a summary of what happened.
 *
 * Adding a language = adding one entry to LINTERS below.
 */

const { execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PRETTIER_BIN = path.join(__dirname, "node_modules", ".bin", "prettier");

function run(cmd, cwd) {
  return execSync(cmd, { cwd, stdio: ["ignore", "pipe", "pipe"] }).toString();
}

function quote(file) {
  return `"${file}"`;
}

// One entry per language. `match` decides which files belong to it; `fix` is the command
// that auto-formats those files in place.
const LINTERS = [
  {
    language: "Python",
    match: (f) => f.endsWith(".py"),
    fix: (files, repoDir) => run(`black ${files.map(quote).join(" ")}`, repoDir),
  },
  {
    language: "JavaScript/TypeScript",
    match: (f) => /\.(js|jsx|ts|tsx)$/.test(f),
    fix: (files, repoDir) => run(`"${PRETTIER_BIN}" --write ${files.map(quote).join(" ")}`, repoDir),
  },
  {
    language: "JSON/CSS",
    match: (f) => /\.(json|css|scss)$/.test(f),
    fix: (files, repoDir) => run(`"${PRETTIER_BIN}" --write ${files.map(quote).join(" ")}`, repoDir),
  },
  {
    language: "Go",
    match: (f) => f.endsWith(".go"),
    fix: (files, repoDir) => run(`gofmt -w ${files.map(quote).join(" ")}`, repoDir),
  },
  {
    language: "PHP",
    match: (f) => f.endsWith(".php"),
    // php-cs-fixer demands a config file when given multiple paths at once, so we run it
    // once per file instead (each call fixes exactly one path, no config needed).
    fix: (files, repoDir) => {
      for (const file of files) {
        try {
          run(`php-cs-fixer fix --rules=@PSR12 ${quote(file)}`, repoDir);
        } catch (_) {
          // non-zero exit can still mean "fixed, but a couple of things need a human"; ignore.
        }
      }
    },
  },
  {
    language: "C/C++",
    match: (f) => /\.(c|h|cpp|cc|cxx|hpp)$/.test(f),
    fix: (files, repoDir) => run(`clang-format -i ${files.map(quote).join(" ")}`, repoDir),
  },
  {
    language: "C#",
    match: (f) => f.endsWith(".cs"),
    // The installed shim for this tool version is named `dotnet-csharpier`, not `csharpier`
    // (confirmed from the Docker build log's own "You can invoke the tool using the
    // following command: dotnet-csharpier" line) — that mismatch, not a PATH problem, is why
    // runtime calls were failing with "csharpier: not found".
    // This version's CLI also has no `format` subcommand — it takes the path directly
    // (confirmed by the real error: "There was no file or directory found at format",
    // i.e. it tried to treat the literal word "format" as the path).
    fix: (files, repoDir) => {
      for (const file of files) {
        try {
          run(`dotnet-csharpier ${quote(file)}`, repoDir);
        } catch (err) {
          // TEMPORARY (debugging): surface the real error instead of swallowing it.
          const details = (err.stderr || err.stdout || err.message || "").toString();
          throw new Error(`csharpier failed:\n${details}`);
        }
      }
    },
  },
  {
    language: "Java",
    match: (f) => f.endsWith(".java"),
    fix: (files, repoDir) => {
      for (const file of files) {
        try {
          run(`java -jar /usr/local/bin/google-java-format.jar --replace ${quote(file)}`, repoDir);
        } catch (_) {
          // non-zero exit can still mean partial success; ignore.
        }
      }
    },
  },
  {
    language: "Kotlin",
    match: (f) => f.endsWith(".kt"),
    fix: (files, repoDir) => {
      for (const file of files) {
        try {
          run(`ktlint -F ${quote(file)}`, repoDir);
        } catch (_) {
          // ktlint exits non-zero when some issues can't be auto-fixed; ignore.
        }
      }
    },
  },
  {
    language: "Ruby",
    match: (f) => f.endsWith(".rb"),
    // `-a` auto-corrects what it safely can; rubocop exits non-zero when issues remain
    // (even after fixing some), so we don't treat that as a hard failure here.
    fix: (files, repoDir) => {
      try {
        run(`rubocop -a ${files.map(quote).join(" ")}`, repoDir);
      } catch (_) {
        // non-zero exit just means some issues couldn't be auto-fixed; that's fine.
      }
    },
  },
];

const SKIP_DIRS = new Set([".git", "node_modules", "venv", "__pycache__", "dist", "build"]);

function listAllFiles(dir) {
  const results = [];
  (function walk(current) {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else results.push(full);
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
            summary: "Looking for files to auto-fix...",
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

        const allFiles = listAllFiles(repoDir);
        const linesForSummary = [];
        let touchedAnything = false;

        for (const linter of LINTERS) {
          const matching = allFiles.filter(linter.match);
          if (matching.length === 0) continue;

          linter.fix(matching, repoDir);
          linesForSummary.push(`- **${linter.language}**: checked ${matching.length} file(s)`);
        }

        const status = run("git status --porcelain", repoDir).trim();

        if (linesForSummary.length === 0) {
          summary = "No files found in this PR that autofix-bot currently knows how to lint. (More languages are on the way.)";
        } else if (status === "") {
          summary = `Checked the following — already clean, nothing to fix:\n\n${linesForSummary.join("\n")}`;
        } else {
          touchedAnything = true;
          run('git config user.name "autofix-bot"', repoDir);
          run('git config user.email "autofix-bot@users.noreply.github.com"', repoDir);
          run("git add -A", repoDir);
          run('git commit -m "autofix-bot: auto-format files"', repoDir);
          run(`git push origin HEAD:"${branch}"`, repoDir);

          const changedFiles = status
            .split("\n")
            .map((line) => line.slice(3))
            .join("\n- ");
          summary = `Auto-fixed and pushed:\n\n- ${changedFiles}\n\nScanned:\n\n${linesForSummary.join("\n")}`;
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
