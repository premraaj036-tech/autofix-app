# autofix-app

The GitHub App version of [autofix-bot](https://github.com/premraaj036-tech/autofix-bot).

autofix-bot (the Action) can only post its results as a PR **comment**, because GitHub
refuses to let a plain Action's `GITHUB_TOKEN` create a Check Run (the richer "Checks tab"
UI). A real GitHub App *can* create Check Runs. This project is that App.

**Phase 1 (this code):** a minimal skeleton that proves the whole pipeline — webhook →
authenticate as the App → create a Check Run → complete it — works end-to-end. It doesn't
lint anything yet.

**Phase 2 (next):** reuse autofix-bot's actual linting/auto-fix logic so the Check Run shows
real results, plus a simple web dashboard.

## Setup (first time only)

1. Deploy this repo to Render as a Web Service (Build Command: `npm install`, Start
   Command: `npm start`) — same as the DevMate project. Don't add any environment
   variables yet.
2. Once it's deployed, open the Render URL in your browser. Probot will show a
   "Register a GitHub App" setup page.
3. Follow the on-screen steps to register the App on your GitHub account. GitHub will
   generate credentials and Probot will show them to you.
4. Copy those credentials (`APP_ID`, `PRIVATE_KEY`, `WEBHOOK_SECRET`) into this Render
   service's Environment tab, then redeploy.
5. From the App's settings page on GitHub, install it on whichever repo(s) you want
   (e.g. `autofix-bot-demo`).
6. Open or update a PR on that repo and check the PR's **Checks** tab.
