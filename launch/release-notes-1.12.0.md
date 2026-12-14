# Crossdrive 1.12.0 (draft release notes)

Draft, 14 December 2026. Before publishing: bump `package.json` and `server.json` to 1.12.0, move the CHANGELOG's
Unreleased section under a 1.12.0 heading, tag `v1.12.0`, and publish this as the GitHub release.

## Licence: Crossdrive is now fair-code

From this release Crossdrive is source-available under the Megagrid Sustainable Use License (adapted from n8n's
Sustainable Use License) instead of MIT. Using, self-hosting and modifying it stays free, including inside a company
for commercial work. Selling it as a hosted service, reselling or white-labelling it is not allowed. Versions up to
and including 1.11.0 were released under MIT, and copies of those versions stay under MIT.

## What's new

- **GitHub, with your say-so.** Per-label extra abilities on `/connect`, all off by default: merge and approve pull
  requests, commit to the default branch, releases and tags, and run GitHub Actions. New tools for updating pull
  requests, reviews, review requests, multi-file commits and labels. Nothing deletes, force-pushes or touches
  repository settings or secrets.
- **Service options.** Services can declare extra abilities that the owner turns on per label; a tool behind an option
  is refused in code while it is off, on every path, including approval of a queued item.
- **Supabase with an access token.** Several Supabase organisations can now be connected with one personal access
  token, each label still bound to one organisation.
- **Reconnect all Google accounts** in one run from `/connect`.
- **Easier account settings on `/connect`** when you have many accounts, with a Manage link on each service tile.
- **Mail attachments from a phone or computer.** The attachment fields now point the AI to the browser upload link.

Google Drive, Gmail, Sheets, Docs, Calendar and Contacts have been tested live; the other services remain beta. See docs/CHANGELOG.md for details.
