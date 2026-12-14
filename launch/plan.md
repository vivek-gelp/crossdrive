# Crossdrive launch plan (December 2026)

Written 14 December 2026. Nothing here has been posted, submitted or changed outside this repository. Every public
step waits for the owner's yes to that specific post.

## Who it is for

Founders, consultants and agencies who use an AI assistant (Claude today) across several work and personal accounts,
and who want the rules for each account enforced on a server they control. Secondary: developers building remote MCP
servers, who are interested in how the rules are enforced.

## One message

The server, not the prompt, decides what your AI may do in each account. Everything else (labels, outbox, audit log,
cross-account copy) supports that one idea.

## Where things stand (checked 14 December 2026)

- Repository: public, 2 stars, no forks. GitHub releases stop at v1.0.1 although the code is at 1.11.0.
- Repository description, topics and website still describe the November version (Drive, Gmail, OneDrive, Dropbox;
  GitHub Pages site).
- Licence: main is fair-code (Megagrid Sustainable Use License) from the next release; up to 1.11.0 was MIT.
- Listed: Glama (its page still shows MIT and no score), mcpservers.org (badge in the README).
- awesome-mcp-servers pull request #19322: open since 12 November 2026, description out of date.
- Never posted to Hacker News.
- Product page: https://megagrid.ai/projects/crossdrive/ (could not be opened from the drafting environment).

## Ranked plan

Ranked by expected reach for the effort, with the groundwork first because every channel links to the repository.

### 0. Groundwork (before any post)

1. Merge this pull request (launch drafts, `server.json` for the official MCP registry).
2. Update the repository description, website and topics (`launch/github-repo-settings.md`).
3. Publish release 1.12.0, the first fair-code release (`launch/release-notes-1.12.0.md`).
4. Record the 20-second demo GIF with the Claude desktop app (the only verified client) and add it to the README.
5. Merge the traffic tools (pull request #36) so views and referrers can be measured per channel.

### 1. Directories (durable, low risk, can start right after the release)

| Rank | Where | Action | Needs |
|---|---|---|---|
| 1 | Official MCP Registry | Publish `server.json` with `mcp-publisher` (URL template for your own host) | Your GitHub sign-in in mcp-publisher |
| 2 | awesome-mcp-servers #19322 | Update the line and title (`launch/awesome-mcp-servers-update.md`) | Your yes |
| 3 | Glama | Claim the listing (glama.json is in the repo) and refresh licence and description | Your GitHub sign-in |
| 4 | mcp.so | Submit the repository (free tier is review-queued; the paid skip is not needed) | Your account |
| 5 | MCP Market | Submit the repository on the free queue | Your account |

The official registry feeds other directories, and requirements were checked against
https://modelcontextprotocol.io/registry/remote-servers on 14 December 2026: remote URLs may use template variables,
which suits a self-hosted server. Run `mcp-publisher validate` before publishing; the template on the whole host has
not been tried yet.

### 2. Show HN (the biggest single chance; one try)

`launch/show-hn.md`. Post on a weekday morning in US Eastern time (evening in India), after steps 0.3 and 0.4. Late
December is a quiet period; the first full week of January is a safer choice if the GIF is not ready this week. Stay
on the thread for the first few hours.

### 3. Reddit

- r/mcp (`launch/reddit-mcp.md`): technical post, a day after Show HN.
- r/ClaudeAI (`launch/reddit-claudeai.md`): user post, a few days later, with the right flair.
- r/selfhosted (`launch/reddit-selfhosted.md`): only as a comment in the New Project Megathread until about
  10 February 2027 (the subreddit's rule for projects younger than 3 months).

### 4. Your own channels

- LinkedIn (`launch/linkedin.md`): best fit for the founder audience; post the same day as Show HN or the day after.
- X (`launch/x-thread.md`): same day as LinkedIn.

### 5. Later

- dev.to and Hashnode article (`launch/article/`): these drafts date from November (version 1.0.1, MIT) and must be
  rewritten before use.
- Product Hunt: only after the GIF exists and a few outside users have deployed it.
- Not now: Smithery, PulseMCP direct, Anthropic Connectors Directory (each needs a public shared server URL, which a
  self-hosted server does not have), Docker MCP Catalog (no Docker image).

## How to measure

- GitHub traffic (views, unique visitors, referrers) once the traffic tools are merged; note the numbers before each
  post and two days after.
- Stars, issues and setup questions per channel.
- First outside deployment reported in an issue is the real milestone.

## Claims table (social-posts skill gate)

Every factual statement used in the drafts, with its evidence.

| Claim | Evidence | Tag | Decision |
|---|---|---|---|
| Five Google accounts across several companies | Owner's own November drafts; five mail accounts connected to the owner's instance | V | Keep (owner's statement) |
| "I use it every day" (LinkedIn) | Owner's instance is connected to his assistant; frequency not checked | U | Owner confirms or cuts |
| Remote MCP server, deploy to your own Vercel with your own Google OAuth client | README Deploy and Quickstart | V | Keep |
| Tokens encrypted with AES-256-GCM in your own Supabase or Vercel Blob | README "What you should know" table | V | Keep |
| Trash is the only delete; no tool can be added that deletes | README "What makes it safe" | V | Keep |
| Read-only accounts refuse writes, including as copy source | README; tested live (1.0.1) | V | Keep |
| Mail off, draft or send; new accounts start at draft | README | V | Keep |
| "Ask me first" outbox; no tool can approve; "may have been sent" second confirmation | README "What makes it safe" | V | Keep (code behaviour; not in the live-tested list) |
| Dry runs, undo, audit log including failed calls | README; CHANGELOG 1.10.0 | V | Keep |
| Drive and Gmail tested live on two consumer and one Workspace account | README "What has been tested" (1.0.1, 12 November 2026) | V | Keep |
| Sheets, Docs, Calendar and Contacts also tested live | Owner confirmed 14 December 2026; README updated in this PR; matches megagrid.ai page | V | Keep |
| Other services beta, tested only against API fakes | README; docs/services/README.md | V | Keep |
| Only the Claude desktop app verified as a client | README | V | Keep |
| Fair-code, free incl. commercial internal use; no hosted resale; up to 1.11.0 MIT | LICENSE.md; CHANGELOG Unreleased | V | Keep; never say open source |
| Option-gated tools refused while off, checked by a conformance test | CHANGELOG Unreleased | V | Keep |
| Strict arguments with "did you mean" hint | November launch notes, from the live tests | S | Keep in r/mcp only |
| No Docker image yet | Repository has no Dockerfile for Crossdrive itself | V | Keep |
| r/selfhosted megathread rule | Secondary source checked 9 December 2026 | S | Advice; confirm in sidebar |

Lint cross-check (claims_lint, 14 December 2026): three hits, all resolved. "Sustainable" is the licence's name, not
an environmental claim. "Up to 1.11.0" is a version range, not a savings figure. "Permanently deleted" is backed by
the trash-only rule above. post_lint: LinkedIn and all five X posts pass.
