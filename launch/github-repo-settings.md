# GitHub repository settings

Refreshed 14 December 2026. These are settings, not files, so they are not changed by a pull request. Change them
under Settings, General, or with the commands below.

## Description (350 characters or fewer; the current one still names only Drive, Gmail, OneDrive and Dropbox)

Self-hosted MCP server: your AI across many Gmail, Drive, Outlook, Slack, GitHub and other accounts, with rules per account enforced on your server. Fair-code.

```
gh repo edit vivek-gelp/crossdrive --description "Self-hosted MCP server: your AI across many Gmail, Drive, Outlook, Slack, GitHub and other accounts, with rules per account enforced on your server. Fair-code."
```

## Website

https://megagrid.ai/projects/crossdrive/ (now live; the current setting still points to the older GitHub Pages site).

```
gh repo edit vivek-gelp/crossdrive --homepage "https://megagrid.ai/projects/crossdrive/"
```

## Topics (20 is GitHub's maximum)

Keep: mcp, mcp-server, model-context-protocol, claude, gmail, google-drive, multi-account, self-hosted.
Drop: chatgpt (not verified as a client), dropbox, onedrive, vercel (beta or hosting detail).
Add: google-workspace, google-calendar, outlook, slack, github-integration, ai-agents, ai-safety,
human-in-the-loop, fair-code, oauth2, nextjs, typescript.

```
gh repo edit vivek-gelp/crossdrive \
  --remove-topic chatgpt --remove-topic dropbox --remove-topic onedrive --remove-topic vercel \
  --add-topic google-workspace --add-topic google-calendar --add-topic outlook --add-topic slack \
  --add-topic github-integration --add-topic ai-agents --add-topic ai-safety --add-topic human-in-the-loop \
  --add-topic fair-code --add-topic oauth2 --add-topic nextjs --add-topic typescript
```

## Releases

GitHub shows only v1.0.0 and v1.0.1, while the code is at 1.11.0. Publish the next release (the first under the
fair-code licence) from `launch/release-notes-1.12.0.md`, so visitors see the project is maintained.

## Social preview

Settings, General, Social preview: upload `public/brand/social-card.png` if it is not set yet (1280 x 640).

## Other settings

- Pin the repository on your profile.
- Keep Discussions on (it is on); enable private vulnerability reporting if it is not.
