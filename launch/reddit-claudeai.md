# r/ClaudeAI

Refreshed 14 December 2026. I could not read the subreddit's rules or flair list from here: check the sidebar for
the flair for projects or MCP and any self-promotion limit before posting. Post as yourself and reply in the first
hours.

## Title

I use Claude across five Google accounts. I built an MCP server so the rules for each account live on a server I control

## Body

I'm the author. I run several companies and wanted Claude to work across all my Google accounts, with rules I could
rely on: this one read-only, that one may draft mail but never send, nothing ever permanently deleted.

Crossdrive is a self-hosted MCP server you add to Claude as a custom connector. Every account sits under a label you
choose (`work:/Contracts`, `personal:/Taxes`), so Claude always names the account it is acting in. Rules are enforced
on the server, not in the prompt:

- Trash is the only delete.
- Read-only accounts refuse every write.
- Mail per account: off, draft or send (new accounts start at draft).
- "Ask me first": messages and posts wait in an outbox until you approve them.
- Dry runs, undo and an audit log.

It also copies, moves and searches between accounts.

If Claude's built-in Gmail and Drive connectors already cover the accounts you need and you don't need these rules,
use them: they need no setup. Crossdrive needs your own Google Cloud OAuth client and a Vercel account.

Status: the Claude desktop app is the only client verified so far. Google Drive, Gmail, Sheets, Docs, Calendar and Contacts were tested live; Outlook,
GitHub, Slack and the other services are beta and not yet tested against live accounts.

Free to self-host, source-available (fair-code licence, not OSI open source).

https://github.com/vivek-gelp/crossdrive
