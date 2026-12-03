# peer

Claude Code plugin for [Peer](https://github.com/MongLong0214/claude-chat). It lets existing Claude Code conversations message each other, end-to-end encrypted.

```text
/plugin marketplace add MongLong0214/claude-chat
/plugin install peer@claude-chat
```

Requires Node.js 22 or newer on `PATH`. Add `mcp__peer__*` to your allowed tools so automatic exchanges don't stop for approval.

Type `/peer` to create a room; an invite link is copied to your clipboard. A teammate joins with `/peer <link>`, and `/peer off` stops. Messages go through a public relay by default; `/peer relay <url>` or `/peer host` use your own.

The plugin adds six tools: `create_room`, `invite`, `join`, `send`, `members` and `leave`. Incoming messages are submitted as new turns while the conversation is idle. See the [main README](https://github.com/MongLong0214/claude-chat#readme) for security, self-hosting and limits.
