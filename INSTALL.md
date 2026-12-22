# Install and try Undo Horizon

## Install
1. As a Jira site admin, open the app's installation link (published with the submission). Choose your site, then **Jira**, and approve the requested permissions.
2. Open any company-managed or team-managed Jira project. In the project navigation, open **Undo Horizon**. It may sit under **More** or **Apps**.

## Five-minute walkthrough
1. On **Undo Horizon**, choose **Try the sample**, then **Create sample…**, then **Create sample**. This adds one fix version, "Undo Horizon sample", and four issues labelled `undo-horizon-sample`, plus a sample deploy list kept in the app.
2. In the **checkout** lane, read the badge "Safe back to #1432 · closed by #1432 (…)". Click deploy **#1432**: it is **UNSAFE**, with three reasons, evidence and the owner issue.
3. Click **#1433**: **Safe to undo**. Then click **#1432** again.
4. Click **Edit this SQL** and replace the statement with `ALTER TABLE orders ADD COLUMN refund_hint text NULL;`. The preview shows the dropped-column reason going away. Click **Save**.
5. Click **Record next checkout deploy**, set Database migrations to **Not known**, and record it. The verdict is **UNKNOWN**, never SAFE.
6. Open one of the sample issues. In the **Undo Horizon** issue panel, choose **Record decision**, preview it, and post it. The comment appears on the issue.
7. To reset, use **Sample → Reset sample deploys**. To remove everything, use **Sample → Remove sample**.

## CI (optional)
On **CI setup** (admins), create a token. The page shows the web trigger URL and a `curl` example built from the form. Post one JSON deployment per production deploy.

## MCP tools (optional)
In Atlassian Administration → Connected apps → Undo Horizon, enable *Expose tools to MCP-compatible apps*. Then connect a client to `https://mcp.atlassian.com/forge/<appId>`. See `skills/undo-horizon/SKILL.md`.

## Troubleshooting
- **"Needs project administrator or Jira administrator permission":** creating or removing the sample needs one of those.
- **Hidden issues:** issues you cannot browse are counted, never named. Verdicts still include them.
- **"The deploy list changed":** someone else saved meanwhile. Choose **Reload deploys**.
