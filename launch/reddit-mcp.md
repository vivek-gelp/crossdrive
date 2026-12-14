# r/mcp

Technical angle. Refreshed 14 December 2026. I could not read r/mcp's rules page from here, so read the sidebar
before posting; disclose that you are the author (the body does). Post a few hours apart from any other subreddit.

## Title

I built a self-hosted MCP server where the server, not the prompt, decides what the AI may do in each account

## Body

I'm the author. Crossdrive is a remote MCP server (Next.js on Vercel, stateless OAuth 2.1 with dynamic client
registration and PKCE) that puts several accounts behind one connector, each under a label, with rules enforced in
code before any provider call.

A few design choices that may be useful to anyone building a remote server:

- **Explicit accounts.** Every tool takes `label:/path`, so nothing runs in an implied account. `find` searches all
  accounts in parallel and names any that failed instead of quietly returning less.
- **Gating per account, read fresh on every write.** Read-only accounts refuse writes, including as a copy source.
  Mail has off, draft and send modes. There is no permanent-delete tool.
- **An outbox for side effects.** Labels set to "Ask me first" queue the AI's messages and posts, shown exactly as
  they would be sent; only the owner approves, on a page, never through a tool. A send whose outcome is unclear is
  marked "may have been sent" and needs a second confirmation.
- **Options gated in code.** Risky abilities (for example merging pull requests on GitHub) are off per label until the
  owner turns them on, and a conformance test checks every gated tool is refused while its option is off.
- **Strict arguments.** Unknown keys are refused with a "did you mean" hint, after a live test where a misnamed
  argument was silently dropped.
- **Failed calls are audited** with ids and counts only, so you can see why something did not happen.

Status: Google Drive and Gmail were tested live; Sheets, Docs, Calendar and Contacts are core; Outlook, OneDrive,
Dropbox, Supabase, GitHub, Slack, Notion, HubSpot and the social services are beta, tested only against API fakes.
Only the Claude desktop app is verified as a client.

Licence: source-available (fair-code), free to self-host including inside a company; not OSI open source.

https://github.com/vivek-gelp/crossdrive

Critique of docs/security.md is the most useful thing you could give me.
