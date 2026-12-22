# Undo Horizon: Privacy Policy
_Last updated: 22 December 2026. Applies to the Undo Horizon Forge app for Jira Cloud._

Undo Horizon runs entirely on Atlassian Forge. It sends no data to servers operated by the developer or by third parties, and it has no analytics, tracking or advertising.

## What the app reads
- **Jira data, read as the signed-in user** so Jira permissions apply: the summary, status and assignee of issues linked to deploys, and the project's issues and versions when the sample is created or removed.
- **Deployment records** that your CI posts to the app's web trigger, or that users type into the app.

## What the app stores (Atlassian-hosted Forge storage, per installation)
- The deployment ledger: for each deploy, the service, sequence, time, environment, Jira issue keys, migration file paths and SQL text, saved-record formats, config changes, feature flags, dependencies and declared one-way operations.
- An audit trail of ledger changes, with the Atlassian account ID of the person (or "ci") who made each change, and timestamps.
- Rollback decision records, used to post a decision comment once: issue key, request key, verdict digest, comment id.
- A hashed CI token. The token itself is shown once and never stored. The outcome of the last CI delivery is also stored.
- A record of the sample, if created: the version and issue keys it created.

## What the app writes to Jira
- Decision comments, which a user previews and then posts.
- The sample version and its labelled issues, created and removed only on explicit confirmation by a project or Jira admin. Removal is performed by the app itself, and only for issues that still carry the `undo-horizon-sample` label.

## Retention and deletion
Data stays in your site's Forge storage until it is deleted. "Remove sample" deletes exactly the sample items. Uninstalling the app removes its storage for that site, as provided by the Forge platform.

## Contact
nishiepandey@gmail.com
