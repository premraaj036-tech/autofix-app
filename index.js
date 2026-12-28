/**
 * autofix-app — Phase 1 skeleton.
 *
 * This is a real GitHub App (not a plain Action), so unlike autofix-bot's GITHUB_TOKEN,
 * it CAN create a Check Run that shows up in the PR's "Checks" tab.
 *
 * Phase 1 goal: prove the whole pipeline works end-to-end —
 *   webhook received -> authenticated as the App -> Check Run created -> Check Run completed.
 * It does not lint anything yet. That comes in Phase 2, once this skeleton is confirmed working.
 */

module.exports = (app) => {
  app.on(
    ["pull_request.opened", "pull_request.synchronize", "pull_request.reopened"],
    async (context) => {
      const pr = context.payload.pull_request;
      const headSha = pr.head.sha;

      // Step 1: tell GitHub we're working on it. This is what makes the yellow
      // "in progress" dot appear next to the PR's commit / in the Checks tab.
      const { data: checkRun } = await context.octokit.checks.create(
        context.repo({
          name: "autofix-bot",
          head_sha: headSha,
          status: "in_progress",
          output: {
            title: "autofix-bot is scanning this PR",
            summary: "Hang tight — this is the GitHub App skeleton (Phase 1), so it doesn't lint anything yet.",
          },
        })
      );

      // Step 2: (Phase 2 will actually lint/fix files here.) For now, just mark it done
      // so we can confirm the full Check Run lifecycle works.
      await context.octokit.checks.update(
        context.repo({
          check_run_id: checkRun.id,
          status: "completed",
          conclusion: "success",
          output: {
            title: "Skeleton check passed",
            summary:
              "✅ The GitHub App successfully created and completed a real Check Run.\n\n" +
              "This proves authentication, webhooks, and the Checks API all work end-to-end. " +
              "Actual linting/auto-fix logic comes in the next phase.",
          },
        })
      );
    }
  );
};
