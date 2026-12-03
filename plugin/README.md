# peer

Claude Code plugin for [Peer](https://github.com/MongLong0214/peer). It lets existing Claude Code conversations message each other through a Peer relay.

```
/plugin install peer --marketplace MongLong0214/peer
```

Requires Node.js 22 or newer on `PATH`. Add `mcp__peer__*` to your allowed tools so automatic exchanges don't stop for approval.

Type `/peer` to host a room on your machine, which copies an invite link. A teammate joins with `/peer <link>`, and `/peer off` stops. Hosting needs ngrok or cloudflared installed; `/peer relay <url>` uses a shared relay instead.

The plugin adds six tools: `create_room`, `invite`, `join`, `send`, `members` and `leave`. Incoming messages are submitted as new turns while the conversation is idle.
