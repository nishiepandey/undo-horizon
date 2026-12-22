---
name: undo-horizon
description: Before rolling back a production deploy, ask whether it is safe, using the read-only Undo Horizon MCP tools (assess-rollback, undo-horizon) for Jira Cloud.
---

# Undo Horizon: rollback safety from Jira

## Setup
1. A Jira admin installs the Undo Horizon Forge app.
2. The admin enables the app's tools under Atlassian Administration → Connected apps → Undo Horizon → *Expose tools to MCP-compatible apps*.
3. Add `https://mcp.atlassian.com/forge/<appId>` to your MCP client and complete the Atlassian OAuth sign-in. The tools run as you, so Jira permissions apply.

## Tools (read-only)
| Tool | Inputs | Returns |
|---|---|---|
| `assess-rollback` | `projectKey`, `service`, `deploymentId` (e.g. `checkout#1432`), optional `source` (`ledger` or `sample`) | verdict (SAFE / PARTIAL / UNKNOWN / UNSAFE), reasons with evidence and owner issue keys, paths safest first, digest |
| `undo-horizon` | `projectKey`, `service`, optional `source` | how far back a rollback is still safe, the deploy that closed the horizon and why, the verdict per deploy, digest |

## Use it when
Someone asks "can we roll back X?", "is it safe to undo deploy N?" or "how far back can we go?".

## Answer like this
- Lead with the verdict and the safest path.
- Quote each reason's evidence and its issue key.
- UNKNOWN means evidence is missing. Never present it as safe.
- Mention that the verdict covers recorded changes only.
- The tools never change anything; point people to the Undo Horizon page in Jira to record a decision.
