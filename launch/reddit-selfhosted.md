# r/selfhosted

Rule checked 14 December 2026 from a secondary source (willitstay.com, rules last checked 9 December 2026; Reddit
itself could not be read from here): projects younger than 3 months may be posted only in the current "New Project
Megathread", and a standalone promo post is removed. Crossdrive's first public release was 10 November 2026, so until
about 10 February 2027 this goes only as a comment in that megathread. Confirm in the sidebar before posting.

## Megathread comment

**Crossdrive** – self-hosted MCP server that connects an AI assistant to several Gmail, Drive and other accounts,
with the rules for each account enforced on your server.

- Deploy to your own Vercel project with your own Google OAuth client; refresh tokens are encrypted (AES-256-GCM)
  in your own Supabase or Vercel Blob store.
- Per account: read-only or read and write; mail off, draft or send; trash is the only delete; audit log.
- "Ask me first" outbox: the AI's messages and posts wait until you approve them.
- Status: Drive, Gmail, Sheets, Docs, Calendar and Contacts tested live; Outlook, GitHub, Slack and the rest are beta. Only the Claude desktop app is
  verified as a client.
- Licence: source-available (fair-code), free to self-host, including at work. Not OSI open source.
- No Docker image yet; it runs on Vercel.

I'm the author. https://github.com/vivek-gelp/crossdrive
