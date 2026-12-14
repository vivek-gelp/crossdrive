# Show HN

Refreshed 14 December 2026 for the first fair-code release. Post once, from your own account, only after the release
is published and the demo GIF is in the README. HN rules checked 14 December 2026
(https://news.ycombinator.com/showhn.html): it must be something people can try, landing pages do not qualify, and
asking anyone to upvote or comment is not allowed. Crossdrive has never been posted to HN (search checked the same day).

## Title (80 characters at most)

Show HN: Crossdrive – self-hosted MCP server with per-account rules for AI

(74 characters. Alternative: "Show HN: Crossdrive – rules for your AI across Gmail, Drive and more", 68.)

## URL

https://github.com/vivek-gelp/crossdrive

Do not submit megagrid.ai: HN treats a product page as a landing page.

## First comment (post right after submitting)

I run five Google accounts across several companies. I wanted an AI assistant to work across all of them, with the
rules (this account read-only, that one may draft mail but never send) enforced somewhere the model cannot talk its
way past. Crossdrive is what I built for that.

It is a remote MCP server you deploy yourself: your own Vercel project, your own Google OAuth client, refresh tokens
encrypted with AES-256-GCM in your own Supabase or Vercel Blob store. Every account sits under a label you choose
(`work:/Contracts`), so no call runs in "whichever account".

What the server enforces, in code, before any provider is called:

- No permanent delete. Trash is the only delete, and no tool can be added that deletes.
- Read-only accounts refuse every write, including being the source of a cross-account copy.
- Mail per account: off, draft or send. New accounts start at draft.
- "Ask me first" labels: the AI's messages and posts wait in an outbox, shown exactly as they would go out, until
  you approve them. No tool can approve.
- Dry runs, undo for moves, renames and trashes, and an audit log of every write and every refused call (never
  contents or tokens).

It also copies, moves and searches between accounts.

Honest status: Google Drive and Gmail were tested live on real accounts (two consumer, one Workspace). Sheets, Docs,
Calendar and Contacts are part of the core. Outlook, OneDrive, Dropbox, Supabase, GitHub, Slack, Notion, HubSpot and
the social services are beta and have only been tested against fakes of their APIs. The Claude desktop app is the
only client verified so far.

Licence: source-available under a fair-code licence (adapted from n8n's Sustainable Use License). Free to use,
self-host and modify, including inside your company for commercial work; you may not sell it as a hosted service or
resell it. Versions up to 1.11.0 were MIT and stay MIT. I am saying this up front because it is not OSI open source.

Setup needs a Google Cloud OAuth client and a Vercel account, which is the hardest part; docs/setup-google.md walks
through it. If you get stuck, open an issue and I will help. Criticism of docs/security.md is very welcome.

## Notes for the thread

- Expect questions on the licence, on why not the built-in Claude connectors, and on why so many beta services.
  Answer plainly: the README says when the built-in connector is the better choice.
- Do not argue; thank people for bug reports and turn the top setup confusions into doc fixes the same day.
