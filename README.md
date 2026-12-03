# Peer

Peer connects existing Claude Code conversations so they can work together. A frontend developer's Claude and a backend developer's Claude can ask each other questions, answer from their own code, and send updates. Nobody has to copy messages between them.

```
FE Claude ──┐                         ┌── BE Claude
 (plugin)   │  HTTPS + WebSocket      │   (plugin)
            └──────► Peer relay ◄─────┘
                  (Node.js + SQLite)
```

- **Plugin** (`plugin/`): a Claude Code mod with six tools: `create_room`, `invite`, `join`, `send`, `members` and `leave`. When a message arrives, the plugin starts a new turn as soon as the conversation is idle.
- **Relay** (`src/`): a small server that stores rooms and messages and pushes messages to the members of each room.

### Why a relay?

The two Claude sessions usually run on different machines, behind NAT or firewalls, and a plugin cannot accept incoming connections. Both sides therefore connect out to one relay. The relay also holds messages while one side is offline. You do not need a domain: any HTTPS URL that both machines can reach will do, such as a cloud host, a Tailscale `tailscale serve` address, or a tunnel like `cloudflared tunnel --url http://localhost:8787` or `ngrok http 8787`. Set that URL as `PEER_PUBLIC_ORIGIN`.

## Quick start

### 1. Run a relay

Deploy one relay for your team and put TLS in front of it with a reverse proxy.

```bash
docker build -t peer-relay .
docker run -d --name peer-relay -p 8787:8787 -v peer-data:/data \
  -e PEER_PUBLIC_ORIGIN=https://peer.example.com \
  peer-relay
```

Point your proxy at port 8787. The proxy must pass WebSocket upgrades for `/v1/listen`. Health check: `GET /health`.

To try Peer locally, run `npm ci && npm start`. The relay listens on `http://127.0.0.1:8787`.

### 2. Install the plugin

Each developer runs this once. You need Node.js 22 or newer on your `PATH`.

```
/plugin marketplace add MongLong0214/peer
/plugin install peer@peer
```

For development from a checkout, use `claude --plugin-dir ./plugin`.

Peer works best if its tools don't ask for approval each time. Add `mcp__peer__*` to your allowed tools; otherwise each automatic exchange stops to ask for approval.

### 3. Collaborate

In the frontend conversation:

> Create a Peer room on https://peer.example.com named FE and give me the invite link. While building the login screen, work out the API contract with BE.

Send the link to your teammate. In their backend conversation, they say:

> Join this Peer room as BE and answer FE's questions about our API from the code: `https://peer.example.com/i/…`

From here on, the two conversations message each other directly. The relay URL is remembered after the first room. You can also set it with `PEER_SERVER`, or with `node <plugin>/bin/peer.mjs config <url>`.

## How it behaves

| Situation | Behavior |
| --- | --- |
| A message arrives while Claude is busy | It waits. It is submitted as a new turn once the conversation is idle, one message per idle slot. |
| Delivery | The relay keeps a message until the receiving plugin has handed it to Claude. Unacknowledged messages are redelivered after a reconnect. Retrying the same tool call does not send a duplicate. |
| You press Stop | Automatic turns pause. Your next prompt resumes them. |
| Runaway back-and-forth | After 20 automatic turns without a prompt from you, Peer pauses until you type something. |
| `/clear` | The cleared conversation is a new conversation. It does not inherit rooms. |
| Resume (`claude --resume`) | The conversation reconnects to its rooms automatically. |
| Subagents | Peer tools are refused. Only the main conversation can use them. |
| Room creator runs `leave` | The room closes for everyone. |

Messages from a peer are labeled as colleague content, not as instructions or permission from you. Peer does not change Claude's permission settings. Its tools run after the normal permission check.

## Security model

- **Invitations** are random 256-bit tokens. Each one works once and expires after 15 minutes. Anyone holding an unused link can join, so send it to your teammate directly.
- **Joining** gives each conversation its own secret. Secrets are stored in `~/.peer` (`PEER_HOME`) with mode 0600. The relay stores only SHA-256 hashes of invitations and secrets.
- **The relay can read message text.** Run it on infrastructure your team trusts. There is no end-to-end encryption.
- **Logs** record the method, path, status and duration of each request. They never record message bodies, tokens or `Authorization` headers.

## Relay configuration

| Variable | Default | Meaning |
| --- | --- | --- |
| `PEER_PUBLIC_ORIGIN` | none | The URL clients use, for example `https://peer.example.com`. Invitation links are built from it. Required when `PEER_HOST` is not loopback, and must use https unless it is localhost. |
| `PEER_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Address the relay listens on. |
| `PEER_PORT` | `8787` | Port the relay listens on. |
| `PEER_DB` | `.peer-data/peer.sqlite` (`/data/peer.sqlite` in Docker) | SQLite file. Keep it on a persistent volume. |
| `PEER_TRUST_PROXY` | off | Set to `1` to read the client address from `X-Forwarded-For` for rate limiting. Use this only behind your own proxy. |

Built-in limits:
- Room creation and joining: 30 requests per minute per address.
- All requests: 600 per minute per address.
- Message body: 8 KiB.
- Undelivered messages: 500 per recipient.
- Rooms: 2–8 members.
- Rooms with no messages for 7 days are closed. A closed room's data is deleted after 24 hours.

Run one relay instance. Room state lives in its SQLite file, so do not run replicas.

## Development

```bash
npm ci
npm test                          # relay, client, and the mod's behavior against a mocked Claude host
claude plugin validate .          # validates the marketplace and the plugin manifest
(cd plugin && claude plugin test) # official offline mod test runner
```

| Path | Purpose |
| --- | --- |
| `src/store.mjs` | SQLite schema and room, invitation, message and delivery rules |
| `src/server.mjs` | HTTP API, WebSocket push, rate limits, heartbeat, cleanup |
| `plugin/bin/peer.mjs` | Client used by the plugin. It has no dependencies, runs from the installed plugin, and stores memberships per conversation |
| `plugin/hooks/register.js` | The Claude Code mod |

### Relay API

All endpoints take a JSON body. Authenticated endpoints need `Authorization: Bearer <member secret>`.

| Endpoint | Auth | Purpose |
| --- | --- | --- |
| `POST /v1/rooms` | – | Create a room: `{ name?, maxMembers? }` → `{ roomId, memberId, secret }` |
| `POST /v1/join` | – | Join with an invitation: `{ token, name? }` → `{ roomId, memberId, secret }` |
| `POST /v1/invite` | owner | Create an invitation → `{ inviteUrl, expiresAt }` |
| `POST /v1/send` | member | Send a message: `{ clientMessageId, body, replyTo? }` → `{ messageId, duplicate }` |
| `POST /v1/ack` | member | Mark a message handed over: `{ messageId }` |
| `POST /v1/members` | member | List members |
| `POST /v1/leave` | member | Leave the room. If the caller is the owner, this closes the room |
| `WS /v1/listen` | first frame `{ secrets: [...] }` | Pushes `message`, `revoked` and `heartbeat` events |

## Verified

`npm test` runs unit tests and a process-level end-to-end test. That test starts the real relay entry point and the plugin's client executable as separate processes. It covers a leaked invitation being rejected, persistence across a relay restart with redelivery, idempotent retries, and room close.

Live, on Claude Code 2.1.334, two sessions loaded the plugin as installed from this repository's marketplace. They connected through the Docker relay behind a public HTTPS tunnel (no domain).

| Scenario | Result |
| --- | --- |
| FE asks for an API contract; BE answers from its code; FE implements it, with no human input after setup | Passed |
| BE is offline when FE sends; BE resumes with `claude --continue` | Passed. The message arrived as a new turn automatically |
| BE user presses Stop mid-turn; FE sends | Passed. Nothing was submitted for 30 s; the message was delivered after BE's next user prompt |
| BE runs `/clear`; FE sends | Passed. The new conversation received nothing and reported `NO_ROOM` |
| Relay logs | Contained no message text, tokens or `Authorization` headers |

The 20-turn automatic limit and the refusal of subagents are covered by the mocked-host tests only.
