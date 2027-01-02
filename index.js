/**
 * autofix-app — Phase 3 (multiple languages) + Phase 11 (AI review) + Phase 12
 * (inline "commit suggestion" comments).
 *
 * On every PR open/update:
 *   1. Create a Check Run (in_progress) — the real Checks-tab UI a plain Action can't make.
 *   2. Clone the PR's branch.
 *   3. For each language this bot knows, auto-fix any matching files.
 *   4. If anything changed, commit + push the fix back to the PR branch.
 *   5. Complete the Check Run with a summary of what happened.
 *   6. Best-effort: ask Gemini (free tier) for a real code review of the diff — bugs,
 *      security issues, logic problems — and post it as a real PR review, with inline
 *      one-click "Commit suggestion" blocks wherever it can confidently anchor a fix to an
 *      exact line. This step never affects the Check Run above; if it fails, it's just
 *      skipped (logged, not surfaced).
 *
 * Adding a language = adding one entry to LINTERS below.
 */

const { execSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PRETTIER_BIN = path.join(__dirname, "node_modules", ".bin", "prettier");

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
// Tried only if GEMINI_MODEL stays overloaded through all its retries — a lighter, usually
// less-contended model, so one busy model doesn't block every review.
const GEMINI_FALLBACK_MODEL = process.env.GEMINI_FALLBACK_MODEL || "gemini-3.1-flash-lite";
const MAX_DIFF_CHARS = 12000; // keeps us comfortably inside the Gemini free-tier limits

// Walks one file's unified-diff patch and prefixes every line that exists in the *new* file
// (context lines + additions) with its real line number, so the model can point at an exact
// line without us having to re-derive it from the hunk headers ourselves later.
function annotatePatch(patch) {
  const lines = new Set(); // every new-file line number GitHub will actually let us comment on
  const out = [];
  let newLine = 0;

  for (const raw of patch.split("\n")) {
    const hunk = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      newLine = parseInt(hunk[1], 10);
      out.push(raw);
      continue;
    }
    if (raw.startsWith("\\")) {
      out.push(raw); // e.g. "\ No newline at end of file" — not a real code line
      continue;
    }
    if (raw.startsWith("-")) {
      out.push(raw); // removed line — doesn't exist in the new file, so no line number
      continue;
    }
    out.push(`${newLine}: ${raw}`);
    lines.add(newLine);
    newLine++;
  }
  return { annotated: out.join("\n"), lines };
}

// Pulls the PR's per-file patches from GitHub itself (no need to clone again), annotates each
// with real line numbers, and concatenates them, capped at MAX_DIFF_CHARS so a huge PR can't
// blow the free tier's limits. Also returns, per file, the set of line numbers that are
// actually commentable — used later to reject any line number the model gets wrong.
async function buildAnnotatedDiff(context) {
  const { data: files } = await context.octokit.pulls.listFiles(
    context.repo({ pull_number: context.payload.pull_request.number, per_page: 100 })
  );

  let text = "";
  const validLines = new Map(); // filename -> Set<line number>

  for (const file of files) {
    if (!file.patch) continue; // binary files, or ones too large for GitHub to diff
    const { annotated, lines } = annotatePatch(file.patch);
    validLines.set(file.filename, lines);

    const chunk = `--- ${file.filename} ---\n${annotated}\n\n`;
    if (text.length + chunk.length > MAX_DIFF_CHARS) {
      text += "...(diff truncated — PR too large for the free review)...\n";
      break;
    }
    text += chunk;
  }
  return { diffText: text, validLines };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// One model, a few retries on transient overload. Returns the review text, or throws
// with { status, errText } attached so the caller can decide whether to try a fallback model.
async function callGemini(model, prompt, maxAttempts) {
  let lastErrText = "";
  let lastStatus = 0;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${GEMINI_API_KEY}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      }
    );

    if (res.ok) {
      const data = await res.json();
      const parts = data.candidates?.[0]?.content?.parts;
      return parts ? parts.map((p) => p.text).join("\n").trim() : null;
    }

    lastErrText = await res.text();
    lastStatus = res.status;

    // 503 = model temporarily overloaded on Google's side; 429 = rate limited.
    // Both are worth a short wait and retry; anything else, fail immediately.
    if ((res.status === 503 || res.status === 429) && attempt < maxAttempts) {
      await sleep(attempt * 3000); // 3s, 6s, 9s
      continue;
    }
    break;
  }

  const err = new Error(`Gemini API error (${lastStatus}): ${lastErrText}`);
  err.status = lastStatus;
  err.errText = lastErrText;
  throw err;
}

// Calls Gemini with the configured model (retrying on transient overload); if that model is
// still overloaded after every retry, falls back to a second, usually-less-busy model. Shared
// by the structured review below — this part of the retry/fallback behavior is unchanged.
async function callGeminiWithFallback(prompt) {
  try {
    return await callGemini(GEMINI_MODEL, prompt, 4);
  } catch (primaryErr) {
    const overloaded = primaryErr.status === 503 || primaryErr.status === 429;
    if (!overloaded || !GEMINI_FALLBACK_MODEL || GEMINI_FALLBACK_MODEL === GEMINI_MODEL) {
      // Google retires model names often; if this one's gone, fetch the real current list
      // instead of guessing again — saves a round trip of deploy-and-check.
      let extra = "";
      if (primaryErr.status === 404) {
        extra = `\nCurrently available models: ${await listAvailableModels()}`;
      }
      throw new Error(`${primaryErr.message}${extra}`);
    }

    try {
      return await callGemini(GEMINI_FALLBACK_MODEL, prompt, 2);
    } catch (fallbackErr) {
      throw new Error(
        `Gemini API error: primary model (${GEMINI_MODEL}) overloaded after retries; ` +
          `fallback model (${GEMINI_FALLBACK_MODEL}) also failed: ${fallbackErr.message}`
      );
    }
  }
}

// Asks Gemini for a structured review: a short overall summary plus a list of concrete issues,
// each anchored to an exact line number taken straight from the annotated diff, with a
// ready-to-commit replacement for that line — this is what lets GitHub render a one-click
// "Commit suggestion" button instead of just a comment someone has to apply by hand.
async function getStructuredReview(diffText) {
  const prompt =
    "You are a senior code reviewer. Below is a pull request diff where every line that " +
    'exists in the new file is prefixed with "LINE_NUMBER: ". Review it for real bugs, ' +
    "security issues, and important logic problems only — skip pure style or formatting " +
    "nitpicks (a separate bot already auto-formats this PR).\n\n" +
    "Respond with ONLY a single JSON object — no markdown code fences, no extra text — in " +
    "exactly this shape:\n" +
    '{"summary": "one or two sentence overview, or \'No significant issues found.\' if clean", ' +
    '"issues": [{"file": "path exactly as shown", "line": <the exact LINE_NUMBER from that ' +
    'file\'s diff>, "issue": "short description of the problem", "suggestion": "the corrected ' +
    'code for just that one line, as plain code, no markdown fences"}]}\n\n' +
    "Only include an issue when you are confident about both the file and the exact line " +
    "number. Include at most 6 issues. If nothing significant stands out, return an empty " +
    "issues array.\n\nDiff:\n" +
    diffText;

  const raw = await callGeminiWithFallback(prompt);
  if (!raw) return null;

  // Gemini sometimes wraps JSON in ```json fences despite the instruction not to — strip
  // those if present rather than failing to parse.
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/```\s*$/, "");

  try {
    const parsed = JSON.parse(cleaned);
    return {
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
    };
  } catch (_) {
    // Model didn't follow the format — show its raw text as the summary instead of losing
    // the review entirely; just no inline suggestions this time.
    return { summary: raw, issues: [] };
  }
}


// Only called when the configured model 404s — lists every model this key can actually use
// for generateContent right now, so the fix is a one-line env var change, not another guess.
async function listAvailableModels() {
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${GEMINI_API_KEY}`
    );
    if (!res.ok) return "(couldn't list models)";
    const data = await res.json();
    const names = (data.models || [])
      .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
      .map((m) => m.name.replace("models/", ""));
    return names.join(", ") || "(none found)";
  } catch (_) {
    return "(couldn't list models)";
  }
}

// Posts the review as a real GitHub PR review: a top-level summary, plus — for every issue we
// can confidently anchor to an exact, real line in the diff — an inline "suggestion" block,
// which GitHub renders with its own one-click "Commit suggestion" button. An issue whose line
// number doesn't match a real commentable line is skipped rather than guessed at, since a bad
// line number would just make the whole review call fail.
async function postAiReview(context, result, validLines) {
  const pr = context.payload.pull_request;
  const comments = [];

  for (const issue of result.issues) {
    const lines = validLines.get(issue.file);
    if (!lines || !issue.line || !lines.has(issue.line) || !issue.suggestion) continue;

    comments.push({
      path: issue.file,
      line: issue.line,
      side: "RIGHT",
      body: `**${issue.issue || "Suggested fix"}**\n\`\`\`suggestion\n${issue.suggestion}\n\`\`\``,
    });
  }

  const body =
    "### 🤖 AI review (Gemini)\n\n" +
    (result.summary || (comments.length ? "" : "No significant issues found."));

  await context.octokit.pulls.createReview(
    context.repo({
      pull_number: pr.number,
      commit_id: pr.head.sha,
      event: "COMMENT",
      body,
      comments,
    })
  );
}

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
    // The installed shim for this tool version is named `dotnet-csharpier`, not `csharpier`,
    // and this version's CLI takes the path directly (no `format` subcommand).
    fix: (files, repoDir) => {
      for (const file of files) {
        try {
          run(`dotnet-csharpier ${quote(file)}`, repoDir);
        } catch (_) {
          // non-zero exit can still mean "fixed, but something needs a human"; ignore.
        }
      }
    },
  },
  {
    language: "Swift",
    match: (f) => f.endsWith(".swift"),
    fix: (files, repoDir) => {
      try {
        run(`swift-format format --in-place ${files.map(quote).join(" ")}`, repoDir);
      } catch (_) {
        // non-zero exit can still mean partial success; ignore.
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

module.exports = (app, { getRouter }) => {
  // Probot's own server registers a redirect for "/" to its built-in "/probot" status page
  // before this app loads, so a route added here for "/" never actually wins. Serving the real
  // landing page at its own path instead — share *this* URL ("/site"), not the bare domain.
  const router = getRouter();
  router.get("/site", (req, res) => {
    res.sendFile(path.join(__dirname, "static", "index.html"));
  });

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

      // Best-effort AI review — entirely separate from the Check Run above. Any failure
      // here (bad/missing key, rate limit, network) is only logged, never surfaced to the PR.
      if (GEMINI_API_KEY) {
        try {
          const { diffText, validLines } = await buildAnnotatedDiff(context);
          if (diffText.trim()) {
            const result = await getStructuredReview(diffText);
            if (result && (result.summary || result.issues.length)) {
              await postAiReview(context, result, validLines);
            }
          }
        } catch (err) {
          // Extra detail (status + which API call + token's scopes) so the real cause is
          // visible in Render logs directly, instead of guessing again.
          console.error("AI review failed:", err.message || err);
          console.error(
            "AI review failed — detail:",
            JSON.stringify({
              status: err.status,
              url: err.request?.url,
              method: err.request?.method,
              responseHeaders: err.response?.headers,
            })
          );
        }
      }
    }
  );
};
