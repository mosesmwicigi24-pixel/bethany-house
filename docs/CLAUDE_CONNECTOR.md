# Claude connector — the owner's Claude reads the Hub's reports

Owner decision, 2026-12-07: a connector for the owner and the
`bethany-house-board` skill, with access to all reports.

## What it is

`POST /api/v1/mcp` is a small Model Context Protocol server (JSON-RPC over
HTTP). Claude connects to it from Anthropic's servers with a token the owner
makes under **Profile → Security → Claude connector**. Two tools:

| Tool | Does |
|---|---|
| `list_reports` | Names every report the connector can read |
| `get_report` | Reads one report, with its filters (`start_date`, `end_date`, …) |

## The rules it keeps

- **Read-only by construction.** `get_report` asks the Hub's own report route,
  as a GET. No tool creates, edits, deletes or sends anything.
- **The same figures as the screen.** Nothing is computed in the connector; the
  page permission, the money-page rule (`FinancialVisibility`), the snapshot
  and the window are whatever the report route already enforces.
- **Reports only.** The list is read from the route table: every GET under
  `/api/v1/admin/reports/` that names a report page. Files (`pdf/…`, CSV), the
  schedules and the outreach log are not offered.
- **No customer contacts.** Phone numbers and emails are removed from every
  answer, even though the owner may see them on screen: what is read here
  leaves the Hub. Supplier contacts on procurement reports are kept, as on the
  report screens.
- **The token opens one door.** It is the owner's Sanctum token with the single
  ability `connector`. `ConnectorTokensStayAtTheConnector` refuses it on every
  other route.
- **Only the owner can hold one,** and making it needs step-up. It is shown
  once. A new token replaces the old one.

## How it stops

| Event | Effect |
|---|---|
| Profile → "Switch the connector off" | The token is deleted; the next call is refused |
| `CONNECTOR_ENABLED=false` in the Hub's environment | Off for everyone, whatever tokens exist |
| The holder is no longer the owner, or is deactivated | Refused |
| `CONNECTOR_TOKEN_DAYS` (default 90) pass | The token expires; make a new one |

## Setting it up in Claude

1. Hub → Profile → Security → Claude connector → **Set up**. Copy the address
   and the header value.
2. claude.ai → Settings → Connectors → **Add custom connector**. Paste the
   address. Under **Request headers** add `Authorization` with the copied
   value (`Bearer …`).
3. Start a new conversation and ask for a report.

## Audit

Making and revoking the token are written to the activity log
(`connector_token_created`, `connector_token_revoked`). Every report read is
a staff API call and lands in `request_logs` like any other.

## Not built

- Writing anything to the Hub.
- Per-person sign-in (OAuth) for staff. The token is the owner's alone.
- Orders, customers, stock or production outside the report pages.

Tests: `backend/tests/Feature/ClaudeConnectorTest.php`.
