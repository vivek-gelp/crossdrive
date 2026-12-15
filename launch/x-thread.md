# X thread (5 posts)

Refreshed 14 December 2026. Each post is 280 characters or fewer. At most 2 hashtags in the thread (none used).

1/ My AI assistant works across five Google accounts. I wanted rules for each one that the model can't talk its way past: this account read-only, that one drafts mail but never sends. So I built Crossdrive, a self-hosted MCP server. https://github.com/vivek-gelp/crossdrive

2/ Every account sits under a label (work:/Contracts), so nothing happens in "whichever account". The server enforces the rules before any API call: read-only, mail off/draft/send, trash as the only delete, dry runs, undo, an audit log.

3/ "Ask me first" labels put the AI's messages and posts in an outbox, shown exactly as they would go out. Only you can approve them; no tool can. It also copies, moves and searches between accounts.

4/ Status, plainly: Drive, Gmail, Sheets, Docs, Calendar and Contacts tested on real accounts. Outlook, GitHub, Slack, HubSpot and the social services are beta, tested only against fakes. The Claude desktop app is the only client verified so far.

5/ You host it on your own Vercel with your own Google OAuth client; tokens stay in your storage. Free to self-host, including at work, under a source-available (fair-code) licence. If setup loses you, open an issue and I'll help.
