# Undo Horizon

**Is it safe to roll back this production deploy?** Undo Horizon answers that inside Jira, at the moment it matters, from what actually shipped.

Redeploying an older build does not undo what the newer one already did. Examples: a dropped column, records saved in a newer format, a removed config key, a backfill, or another service that now depends on the change. Undo Horizon keeps a deployment ledger per Jira project and computes, for every deploy:

- **A verdict on undoing it:** ✓ SAFE, ◐ PARTIAL, ? UNKNOWN or ✕ UNSAFE. Every reason has evidence (the SQL file and line, the format, the config key, the dependent deploy, the one-way operation) and links to the Jira issue that owns it.
- **The safest path:** roll back only part of the way, turn a flag off, or fix forward.
- **An undo horizon per service:** how far back a rollback is still safe, and which change closed that door.

**Missing evidence is UNKNOWN, never SAFE.** The verdict covers what was recorded for each deploy; side effects outside the ledger are not visible to it, and every card says so.

## Features
- **Jira project page:** service lanes with an undo-horizon badge, a verdict card, a form to record or edit a deployment with a live "how the verdicts would change" preview, CI setup and a sample.
- **Jira issue panel:** the deploys that shipped this issue, with verdicts. Record the team's rollback decision as a comment (preview, then post; duplicate-safe).
- **CI web trigger** (`ingest-deployment`): your pipeline posts each production deploy with its migrations, formats, config changes, flags, dependencies and one-way operations. Token-protected, with static responses only.
- **MCP tools** (`rovo:mcp` module), both read-only:
  - `assess-rollback` (projectKey, service, deploymentId, optional source);
  - `undo-horizon` (projectKey, service, optional source).

  Admins enable them per site in Atlassian Administration → Connected apps → Undo Horizon → *Expose tools to MCP-compatible apps*. Clients connect to `https://mcp.atlassian.com/forge/<appId>`. See `skills/undo-horizon/SKILL.md`.
- **A deterministic engine** (`src/engine`): pure TypeScript with no I/O, and a sha256 digest per verdict, so any client gets the same result for the same inputs.

## Install
See [INSTALL.md](INSTALL.md).

## Develop
Requires Node.js ≥ 22.23.4 and the Forge CLI.
```sh
npm install && (cd static/ui && npm install && npm run build)
npm test                      # engine + Forge layer
(cd static/ui && npm test)    # UI
forge lint && forge deploy -e development && forge install -e development
```

## Privacy and terms
[PRIVACY.md](PRIVACY.md) · [TERMS.md](TERMS.md)

## License
MIT. See [LICENSE](LICENSE).
