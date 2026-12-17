# StaleSignal

Find stale Jira work and explain why each item stalled — with Teamwork Graph
context about the people and goals around it.

StaleSignal is a Forge app built for Codegeist 2026. It works as a Rovo agent
and as an MCP server, so any AI agent that speaks MCP can use the same tools.

## The problem

Every software team has work that goes quiet: an issue nobody touches for
weeks, a ticket blocked by something nobody owns, a task whose assignee is
spread across five teams. Teams discover these items by accident — in a
retro, or when a deadline slips. Existing stale-work bots only report age:
"this is 30 days old". Age alone never says *why* it stalled, so nobody knows
what to do next.

StaleSignal answers the why. It combines Jira data (age, blockers, assignee)
with Teamwork Graph context (the assignee's teams, recent commenters, linked
goals) and explains each stall in plain language.

## What it does

Three read-only tools, available in Rovo chat and over MCP:

| Tool | What it answers |
| --- | --- |
| `find-stale-issues` | Which work items have not been updated in N days (default 14), optionally in one project |
| `explain-stall` | Why one item stalled: blockers, missing or overloaded assignee, silence, missing goals |
| `stale-team-digest` | Each member's stale items for a team, so a lead sees where the stall sits |

Example questions in Rovo chat:

- "What work has gone stale in my project?"
- "Why has PROJ-12 stalled?"
- "Give me a stale-work digest for my team"

## How it works

- **Find candidates with JQL** — `updated <= -14d AND statusCategory != Done`,
  ordered stalest first. JQL is the right tool for "not updated in N days".
- **Explain with Teamwork Graph** — curated GraphQL queries for the assignee's
  teams (`atlassianUserInTeams`), team members (`atlassianTeamMembers`),
  recent comments (`jiraWorkItemComments`), and linked goals
  (`jiraWorkItemGoals`). All calls run as the chatting user, so people only
  ever see work they can already see.
- **Honest about partial data** — a rate-limited graph call can return zero
  rows, and a missing scope drops rows silently. Every tool reports `notes`
  when a source could not be read, and the agent says "this may be
  incomplete" instead of presenting a partial list as complete.

## Structure

```text
manifest.yml            Forge manifest: rovo:agent, rovo:mcp, 3 actions, scopes
prompts/agent-prompt.md Rovo agent instructions
src/index.js            The three action handlers (Jira REST + Teamwork Graph)
src/twg.js              Teamwork Graph client: operation naming, paging, retries
skill.md                MCP skill file for third-party agents
```

## Installation

Install StaleSignal on a Jira Cloud site you administer:

[Install StaleSignal for Jira](https://developer.atlassian.com/console/install/31c8f8ae-03d1-4af1-88c7-df4c389c2451?signature=AYABeEewkCny1jlDW335P%2FtbApEAAAADAAdhd3Mta21zAEthcm46YXdzOmttczp1cy13ZXN0LTI6NzA5NTg3ODM1MjQzOmtleS83MDVlZDY3MC1mNTdjLTQxYjUtOWY5Yi1lM2YyZGNjMTQ2ZTcAuAECAQB4CxqLTo9l4lqXuFjNim1xJM%2Bp%2F3TVP9xHS2BrU5DRRucBuSaDCo7msreL7NAD3aPVEQAAAH4wfAYJKoZIhvcNAQcGoG8wbQIBADBoBgkqhkiG9w0BBwEwHgYJYIZIAWUDBAEuMBEEDAAgcHEijxWFyUf1GgIBEIA7oPnSeDKuxlfJzrhKmKNNCU1pxHkIzw%2FFl7UmoeJgpgT8aBVZrg7RUS68lCI02In%2FYdDQJCGVRonqdrQAB2F3cy1rbXMAS2Fybjphd3M6a21zOmV1LXdlc3QtMTo3MDk1ODc4MzUyNDM6a2V5LzQ2MzBjZTZiLTAwYzMtNGRlMi04NzdiLTYyN2UyMDYwZTVjYwC4AQICAHi9bVMAkme4qVQX1fQHo6ePw3H40A7cGfz7yrmSfBWMXgHH4EGTAWC6bKgwcC7rR8nJAAAAfjB8BgkqhkiG9w0BBwagbzBtAgEAMGgGCSqGSIb3DQEHATAeBglghkgBZQMEAS4wEQQMaobHA4B7SY9KfzE4AgEQgDuZ4oibG8PQlVqlojKmpxiuHb9puMW9CVD6SCLrhA1dmHW3kx3evzskgL7RbmqvVXGg4bCwux67peNw8wAHYXdzLWttcwBLYXJuOmF3czprbXM6dXMtZWFzdC0xOjcwOTU4NzgzNTI0MzprZXkvNmMxMjBiYTAtNGNkNS00OTg1LWI4MmUtNDBhMDQ5NTJjYzU3ALgBAgIAeDYASx0XCjkny4iLV6vz%2BKtEGSGT6kdt0QRpkn6D%2FlVEAZsoMqfOIckrWkBloTK33zIAAAB%2BMHwGCSqGSIb3DQEHBqBvMG0CAQAwaAYJKoZIhvcNAQcBMB4GCWCGSAFlAwQBLjARBAwQgQWl03Tk6oy%2BwQMCARCAOwlIVD3S9IplIHeFBaIvhW7q6QMU1W9%2B1Qkld08qEjCi8TyBzMB%2FcmJBnHjl0pdZraCiWLiEF8iPbK9gAgAAAAAMAAAQAAAAAAAAAAAAAAAAADUBw46NgcLq9tINGTX6WLL%2F%2F%2F%2F%2FAAAAAQAAAAAAAAAAAAAAAQAAADKNP9y%2BnH59vFeNHzldmdZAoKbD2wayzwA%2Bc9KflRDFGFr%2BUmh1itQdPtPZlvk1RoCYiSHR9heLYLFC4%2BOJVgnBrYQ%3D&product=jira)

Requires a Jira Cloud site with Rovo active (paid seat) and an org admin to
approve the Teamwork Graph and write:jira-work scopes at install time. Rovo does not
appear on Jira trial seats.

For local development:

```bash
npm install
npm test            # offline smoke tests (mocked Forge APIs) — 20 checks
forge deploy -e development
forge install -e development --site <your-site>.atlassian.net --product jira
```

Then open a work item in Jira, click **Open Rovo Chat**, choose **Browse
agents**, and search for **StaleSignal**.

To use it over MCP, connect any MCP client to the app's MCP endpoint (the
`rovo:mcp` module) and read `skill.md` for tool descriptions.

Production v3.1.0 deployed 17 Dec 2026; the installation link above installs the latest production version.

## Live Rovo evidence (17 Dec 2026)

StaleSignal was tested live in Rovo Chat on a Jira Service Desk project
(Commercial Legal Service Desk, CLSD). Asked "What work has gone stale in my
project?", it listed the stale tickets, separated assigned from unassigned
work, and suggested next steps. Asked "Why has CLSD-4 stalled?", Teamwork
Graph signals showed the assignee spread across 8 teams, no comments in 90
days, no linked goal, and 1,373 days without an update.

## Live Project Page + Nudge evidence (17 Dec 2026)

On one-atlas-rlej.atlassian.net (CLSD project), the StaleSignal Project Page
rendered cleanly: threshold filter 1/7/14/30 days, 5 stale tickets at 1,373
days idle, stall reasons, Nudge buttons, and a "Stale work by member"
summary. Clicking Nudge on CLSD-4 opened a confirmation modal ("Nothing is
sent until you confirm."). After confirming "Post reminder comment", a
success banner appeared and the comment landed on CLSD-4 with the assignee
rendered as a real Jira mention.

## Prize categories (Codegeist 2026)

- **Main category:** Apps for Software Teams
- **Bonus — Best Agents (Rovo):** the `rovo:agent` module with three actions
The same build also exposes the three tools through Atlassian MCP (`rovo:mcp`
plus `skill.md`) and consumes the Teamwork Graph API (teams, members,
comments, goals) for every explanation. It is not currently listed on the
Atlassian Marketplace; judges install it through the sharing link above.

## Limitations

- Teamwork Graph is a Preview API: curated queries only, at most 25 rows per
  page, and rate limits can return empty results (handled with retries and
  honest `notes`).
- Teams are found through the asker — the curated API starts from a user id
  or a team id, not a team name.
- The "Done" check matches the status names Done, Closed, and Resolved; a
  site using other status names needs the JQL `statusCategory` filter, which
  is already used for the search actions.

## License

MIT
