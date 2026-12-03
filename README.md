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

The two Claude sessions usually run on different machines, behind NAT or firewalls, and a plugin cannot accept incoming connections. Both sides therefore connect out to one relay, which also holds messages while one side is offline.

By default, the person who types `/peer` hosts the relay for as long as their session is open, so there is no server to run and no domain to buy.

## Quick start

### 1. Install the plugin

Each developer runs this once. You need Node.js 22 or newer on your `PATH`.

```
/plugin marketplace add MongLong0214/peer
/plugin install peer@peer
```

Peer works best if its tools don't ask for approval each time. Add `mcp__peer__*` to your allowed tools; otherwise each automatic exchange stops to ask for approval.

### 2. One command to turn it on

The person starting the collaboration types:

```
/peer
```

This does four things:
- starts a relay on this machine;
- opens a tunnel so your teammate can reach the relay;
- creates a room;
- copies a one-time invite link to your clipboard.

The status line shows `● hosting a room`. Send the link to your teammate, who types:

```
/peer https://….ngrok-free.dev/i/…
```

Now tell your Claude what to work on, for example "build the login screen and agree the API with BE". From then on, the two conversations message each other directly.

| Command | What it does |
| --- | --- |
| `/peer` | Turns Peer on: hosts a room and copies an invite. If Peer is already on, shows its status. |
| `/peer <invite-url>` | Joins a teammate's room. |
| `/peer invite` | Copies a new invite link. |
| `/peer off` | Turns Peer off. A host closes the room and stops hosting; a guest leaves. |
| `/peer relay <url>` | Uses a shared relay instead of hosting. `/peer relay off` switches back to hosting. |

You can also just ask Claude ("make a Peer room", "join this link"). The same tools are available to the model.

#### Hosting details

- **Tunnel.** Hosting needs [ngrok](https://ngrok.com/download) (signed in) or [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/). Peer uses whichever is installed and prefers ngrok. To pick one, set `PEER_TUNNEL=ngrok` or `PEER_TUNNEL=cloudflared`. For two sessions on the same machine, set `PEER_TUNNEL=local`.
- **On only while you are.** Hosting runs only while the hosting Claude session is open. Quitting Claude stops the relay and the tunnel; nothing is left running.
- **Coming back.** Reopening the session with `claude --continue` resumes hosting. A free ngrok account keeps the same address, so the room comes back as it was and undelivered messages arrive. Cloudflare quick tunnels get a new address every time, so after a restart you start a new room with `/peer`.
- **Privacy.** Messages are stored only on the host's machine, in `~/.peer/host`.
- **While the host is offline,** guests cannot send. Their messages fail with `RELAY_UNREACHABLE` until the host is back.

### Optional: a shared, always-on relay

If you want rooms that don't depend on one person's machine, deploy the relay once and point clients at it with `/peer relay https://peer.example.com`.

```bash
docker build -t peer-relay .
docker run -d --name peer-relay -p 8787:8787 -v peer-data:/data \
  -e PEER_PUBLIC_ORIGIN=https://peer.example.com \
  peer-relay
```

Put TLS in front of the relay with a reverse proxy. The proxy must pass WebSocket upgrades for `/v1/listen`. Health check: `GET /health`.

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
| `plugin/bin/peer.mjs` | Client used by the plugin. It has no dependencies, runs from the installed plugin, and stores memberships per conversation. Its `host` command runs hosting |
| `plugin/bin/relay.mjs` | The relay bundled for hosting. Generated by `npm run build`; CI checks that it is up to date |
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

Hosting, live on Claude Code 2.1.334 with real ngrok:
- `/peer` started the relay and the tunnel, created a room and copied the invite within about 3 seconds.
- `/peer <link>` joined.
- The two sessions collaborated with no human input after the setup prompts.
- Quitting the host's Claude left no relay or tunnel process running.
- `claude --continue` brought back the same address and room, and a message from BE was delivered.
- `/peer off` closed the room and stopped both processes. The guest's status line and membership cleared automatically.

Hosting through cloudflared is covered by unit tests only.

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
