# peer

Claude Code plugin for [Peer](https://github.com/MongLong0214/peer). It lets existing Claude Code conversations message each other through a Peer relay.

```
/plugin install peer --marketplace MongLong0214/peer
```

Requires Node.js 22 or newer on `PATH`, and a Peer relay. Add `mcp__peer__*` to your allowed tools so automatic exchanges don't stop for approval.

The plugin adds six tools: `create_room`, `invite`, `join`, `send`, `members` and `leave`. Incoming messages are submitted as new turns while the conversation is idle.
