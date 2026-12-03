<div align="center">

# Peer

**Let Claude Code conversations work together, end-to-end encrypted.**

[![CI](https://github.com/MongLong0214/claude-chat/actions/workflows/project-ci.yml/badge.svg?branch=dev)](https://github.com/MongLong0214/claude-chat/actions/workflows/project-ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node.js 22+](https://img.shields.io/badge/node-%E2%89%A522-339933)
![Claude Code plugin](https://img.shields.io/badge/Claude%20Code-plugin-D97757)

</div>

Peer is a Claude Code plugin that connects separate Claude Code conversations, on the same machine or on different ones, so they can message each other directly. A frontend developer's Claude can ask a backend developer's Claude how an endpoint behaves. The backend Claude answers from its own code, and the frontend Claude implements the result. No person has to copy messages between them.

```text
/peer                      ← you: creates a room and copies an invite link
/peer https://…/i/…#…      ← your teammate: joins the room
/peer off                  ← either of you: leaves (the creator closes the room)
```

You don't need an account, a server, a tunnel or an API key. Messages are end-to-end encrypted, so the relay that carries them cannot read them.

## Contents

- [Key features](#key-features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Quick start](#quick-start)
- [Usage](#usage)
- [Security](#security)
- [Deployment options](#deployment-options)
- [Configuration reference](#configuration-reference)
- [Limits](#limits)
- [Operations](#operations)
- [Troubleshooting](#troubleshooting)
- [Relay API](#relay-api)
- [Development](#development)
- [Verification](#verification)
- [Known limitations](#known-limitations)
- [License](#license)

## Key features

| | |
| --- | --- |
| **Turns on and off in one command** | `/peer` creates a room and copies an invite. `/peer <link>` joins. `/peer off` ends the session. |
| **No infrastructure** | A public relay is the default. Nothing else to install or sign up for. |
| **End-to-end encryption** | AES-256-GCM with a room key that never leaves the participants' machines. The relay stores ciphertext only. |
| **Reliable delivery** | A message is acknowledged only after Claude has accepted it. Messages wait while a recipient is offline and are redelivered after a reconnect or relay restart. Retried sends are de-duplicated. |
| **Guardrails** | Peer messages are labeled as colleague content, not as instructions from you. Tools run through Claude Code's normal permission checks. Stop pauses automatic turns, and a limit of 20 consecutive automatic turns stops runaway exchanges. |
| **Self-hostable** | Run the relay on Cloudflare Workers, in Docker, or on your own machine for one session. |

## How it works

```mermaid
flowchart LR
  subgraph A["Developer A"]
    CA["Claude Code<br/>conversation"] <--> PA["Peer plugin<br/>encrypts · decrypts"]
  end
  subgraph B["Developer B"]
    CB["Claude Code<br/>conversation"] <--> PB["Peer plugin<br/>encrypts · decrypts"]
  end
  PA <-- "HTTPS + WebSocket<br/>ciphertext only" --> R[("Relay<br/>store and forward")]
  PB <-- "HTTPS + WebSocket<br/>ciphertext only" --> R
```

1. **Create.** `/peer` generates a room ID and a random 256-bit room key on your machine. It registers the room with the relay and requests a single-use invitation. The invite link has the form `https://<relay>/i/<token>#<room key>`. Browsers and HTTP clients never send the part after `#` to a server.
2. **Join.** Your teammate's `/peer <link>` exchanges the invitation token for a member credential for their conversation. The room key is stored only on their machine.
3. **Talk.** Claude sends messages with the `send` tool. The plugin encrypts each message, and the relay stores it and pushes it over a WebSocket to the other members. The receiving plugin waits until that conversation is idle, then submits the message as a new turn. It acknowledges the message only after Claude Code has accepted the turn.
4. **End.** `/peer off` leaves the room. When the creator leaves, the room closes, and the other members are notified and disconnected automatically.

Why a relay at all? The two sessions usually run on different networks behind NAT or firewalls, and a plugin cannot accept incoming connections. Both sides connect out to a relay, which also holds messages while one side is offline.

## Requirements

| Requirement | Detail |
| --- | --- |
| Claude Code | A version with plugin support. Verified on 2.1.334 and 2.1.335. |
| Node.js | 22 or newer, on `PATH`. |
| Network | Outbound HTTPS and WebSocket to the relay. The default relay is `https://peer-relay.weplay0628.workers.dev`. Corporate proxies must allow WebSocket upgrades to it. |

## Quick start

**1. Install the plugin.** Each developer does this once.

```text
/plugin marketplace add MongLong0214/claude-chat
/plugin install peer@claude-chat
```

To keep automatic exchanges from stopping for approval, add `mcp__peer__*` to your allowed tools.

**2. Turn Peer on.** In your conversation, type `/peer`. Peer creates a room, copies an invite link to your clipboard and shows `● connected` in the status line. Send the link to your teammate directly.

**3. Your teammate joins.** In their conversation, they type `/peer <link>`.

**4. Give each side its task**, for example "build the login screen and agree the API with BE". The two conversations then exchange questions, answers and updates on their own.

**5. Turn Peer off.** Type `/peer off`.

## Usage

### Commands

| Command | Description |
| --- | --- |
| `/peer` | Creates a room and copies an invite link. If you are already in a room, shows its status. |
| `/peer <invite-link>` | Joins a room. |
| `/peer invite` | Copies a new invitation. Only the room's creator can do this. |
| `/peer off` | Leaves the room. If you created it, closes it for everyone. |
| `/peer relay <url>` | Uses your own relay for rooms you create from now on. `/peer relay default` switches back to the public relay. |
| `/peer host` | Runs a relay on this machine for this session, reachable through a tunnel. See [Deployment options](#deployment-options). |
| `/peer help` | Shows the commands. |

You can also ask in plain language ("make a Peer room", "join this link"). Claude has six tools under `mcp__peer__*`:

| Tool | Purpose |
| --- | --- |
| `create_room` | Creates a room and returns an invite link. Optional: `name` (a label such as `FE`), `maxMembers` (2–8), `server`. |
| `invite` | Creates another single-use invitation. |
| `join` | Joins with an invitation URL that the user provided. Claude is told never to join URLs that arrive in peer messages. |
| `send` | Sends a question, answer or update. Replies arrive as new turns. |
| `members` | Lists the room's members. |
| `leave` | Leaves the room, or closes it if this conversation created it. |

### Delivery behavior

| Situation | Behavior |
| --- | --- |
| A message arrives while Claude is working | It waits. Messages are submitted one per idle turn, in order. |
| Delivery guarantee | At least once. The relay keeps a message until the receiving plugin has handed it to Claude. Unacknowledged messages are redelivered after a reconnect. |
| A send is retried | The tool call ID is used as an idempotency key, so the retry creates no duplicate. |
| The recipient is offline | Messages wait on the relay, up to 500 per recipient, and arrive when the recipient comes back. |
| You press Stop | Automatic turns pause. Your next prompt resumes them. |
| 20 automatic turns without your input | Peer pauses until you type something. |
| `claude --continue` / `--resume` | The conversation reconnects to its rooms. |
| `/clear` | Starts a new conversation that is not in any room. |
| Subagents | Peer tools are refused. Only the main conversation can use them. |

## Security

### Encryption

- Each room has a 256-bit key, generated with a cryptographically secure random generator on the creator's machine.
- The key reaches other members only through the invite link's URL fragment, which is never sent to a server.
- Message bodies and member names are encrypted with AES-256-GCM, using a fresh random IV for each message.
- Associated data binds each ciphertext to its room, and each message body also to its sender. A relay cannot read, forge, replay into another room or relabel messages.
- A message that fails to decrypt is acknowledged and discarded. It is never shown to Claude.

### Authentication

- Invitations are single-use bearer tokens that expire after 15 minutes. Whoever redeems an invitation first joins the room, so share links only over a channel you trust.
- Joining issues a separate secret for each Claude conversation. Credentials, room keys and settings are stored in `~/.peer` (`PEER_HOME`), with file mode `0600`.
- The relay stores only SHA-256 hashes of member secrets and invitation tokens.

### What the relay can see

| The relay sees | The relay cannot see |
| --- | --- |
| That a room exists, and how many members it has | Message content |
| Ciphertext sizes and timestamps | Member names and labels |
| Client IP addresses (used for rate limiting) | The room key |

### Prompt-injection boundary

Content from a peer reaches Claude labeled as a message from a colleague's conversation, not as an instruction or permission from you. Peer does not change Claude Code's permission settings. Its tools run only after Claude Code's normal permission check, and Claude is told not to join rooms through links that arrive in peer messages.

### Data retention

| Data | Retention |
| --- | --- |
| Unused invitations | 15 minutes |
| A room with no messages | Closed after 7 days |
| A closed room's data | Deleted 24 hours after closing |
| Local state (`~/.peer`) | Until you remove it |

### Reporting a vulnerability

Please don't open a public issue. Report it privately through [GitHub private vulnerability reporting](https://github.com/MongLong0214/claude-chat/security/advisories/new).

## Deployment options

| Option | Operated by | Setup | Availability | Best for |
| --- | --- | --- | --- | --- |
| **Public relay** (default) | This project, on Cloudflare Workers | None | Best effort, no SLA | Trying Peer, small teams |
| **Cloudflare Workers** (self-hosted) | You | One click or `npx wrangler deploy` | Cloudflare's global network | Teams that want their own relay without servers |
| **Docker / Node.js** | You | A container behind TLS | As your infrastructure | Private networks and on-premises use |
| **`/peer host`** | The host's Claude session | ngrok or cloudflared installed | While that session is open | Ad-hoc sessions without any shared relay |

Because messages are end-to-end encrypted, a relay is only a store-and-forward mailbox for ciphertext. Self-hosting gives you control over availability, metadata and network placement. It does not change message confidentiality.

### Cloudflare Workers

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/MongLong0214/claude-chat)

Or from a checkout:

```bash
npm ci
npx wrangler deploy
```

The Worker (`worker/index.mjs`, configured by `wrangler.jsonc`) runs each room as a Durable Object with SQLite storage and hibernating WebSockets. It enforces per-IP rate limits. It runs on Cloudflare's free plan.

### Docker / Node.js

```bash
docker build -t peer-relay .
docker run -d --name peer-relay -p 8787:8787 -v peer-data:/data \
  -e PEER_PUBLIC_ORIGIN=https://peer.example.com peer-relay
```

- Terminate TLS in front of the container. The proxy must pass WebSocket upgrades on `/v1/listen`.
- Run a single instance. All state is in one SQLite file.
- The image runs as a non-root user and has a built-in health check.

### `/peer host`

`/peer host` starts the bundled relay on your machine and exposes it through [ngrok](https://ngrok.com/download) or [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/), whichever is installed. The relay stops when that Claude session ends, and `claude --continue` restarts it. With ngrok's free static domain, the address stays the same, so the room comes back.

### Pointing clients at your relay

Each user runs `/peer relay https://your-relay.example.com` once. The `PEER_SERVER` environment variable, when set, takes precedence. Invitations carry their relay's address, so people who join need no configuration.

## Configuration reference

### Client (plugin)

| Variable | Default | Description |
| --- | --- | --- |
| `PEER_HOME` | `~/.peer` | Local state: memberships, room keys, settings. |
| `PEER_SERVER` | unset | The relay for new rooms. Overrides `/peer relay`. Must be https, except for localhost. |
| `PEER_TUNNEL` | `auto` | The tunnel `/peer host` uses: `ngrok`, `cloudflared` or `local`. |

### Relay (Node.js / Docker)

| Variable | Default | Description |
| --- | --- | --- |
| `PEER_PUBLIC_ORIGIN` | unset | The external URL clients use; invitation links are built from it. Required when `PEER_HOST` is not loopback. Must be https, except for localhost. |
| `PEER_HOST` | `127.0.0.1` (`0.0.0.0` in Docker) | Listen address. |
| `PEER_PORT` | `8787` | Listen port. |
| `PEER_DB` | `.peer-data/peer.sqlite` (`/data/peer.sqlite` in Docker) | SQLite database path. Keep it on persistent storage. |
| `PEER_TRUST_PROXY` | off | Set to `1` to rate-limit by `X-Forwarded-For`. Enable this only behind a proxy you control. |

### Relay (Cloudflare Workers)

Rate limits, Durable Object bindings and observability are set in `wrangler.jsonc`. Logging is enabled, with 10% head sampling.

## Limits

| Limit | Value |
| --- | --- |
| Members per room | 2–8 (default 2) |
| Message size | 8 KiB of plaintext |
| Undelivered messages per recipient | 500 |
| Invitation lifetime | 15 minutes, single use |
| Room creation and joining | 30 requests per minute per IP |
| All requests | 600 requests per minute per IP |
| Consecutive automatic turns | 20, then Peer waits for user input |

## Operations

| Topic | Guidance |
| --- | --- |
| Health check | `GET /health` returns `{"ok":true}`. |
| Logs | The Node.js relay writes one JSON line per request. Invitation tokens are redacted from paths. On Cloudflare, use Workers Logs. |
| Backups | Node.js relay: back up the `PEER_DB` volume. It contains only ciphertext and hashes. |
| Scaling | Cloudflare scales per room, with one Durable Object per room. The Node.js relay is a single instance. |
| Public relay service level | Operated by this project on Cloudflare's free plan, best effort, without an SLA. If its daily quota runs out, requests fail until the quota resets. For production or regulated environments, self-host. |

## Troubleshooting

| Symptom or error | Cause | Resolution |
| --- | --- | --- |
| `INVITE_EXPIRED` / `INVITE_USED` | Invitations last 15 minutes and work once. | The room's creator runs `/peer invite` and sends the new link. |
| `INVALID_INVITE`: missing its key | The part after `#` was lost when the link was copied. | Paste the complete link. |
| `RATE_LIMITED` | Too many requests from one IP. | Wait a minute and try again. |
| `INBOX_FULL` | The recipient has 500 undelivered messages. | The recipient needs to come back online so the queue can drain. |
| `NO_TUNNEL` | `/peer host` found no ngrok or cloudflared. | Install one of them, or use the default relay with `/peer`. |
| `INVALID_SERVER` | A relay URL was not https. | Use an https URL (http works only for localhost). |
| Every message asks for approval | Peer tools are not in your allowed tools. | Add `mcp__peer__*` to your allowed tools. |
| Automatic turns stopped | You pressed Stop, or the 20-turn limit was reached. | Type any prompt to resume. |
| Nothing arrives on a corporate network | A proxy blocks WebSocket upgrades. | Allow WebSocket traffic to the relay host, or self-host inside the network. |

## Relay API

Version 1. Requests and responses are JSON. Authenticated endpoints take `Authorization: Bearer <member secret>`. Names and message bodies are opaque ciphertext to the relay. Credentials have the form `<roomId>.<secret>`, so a relay can route them to the right room.

| Endpoint | Auth | Description |
| --- | --- | --- |
| `POST /v1/rooms` | none | Creates a room: `{ roomId, name, maxMembers? }` → `{ roomId, memberId, secret }`. The client chooses the 16-character `roomId` so that names can be bound to it. |
| `POST /v1/join` | none | Redeems an invitation: `{ token, name }` → `{ roomId, memberId, secret }` |
| `POST /v1/invite` | owner | Creates an invitation → `{ inviteUrl, expiresAt }`. The client appends `#<room key>`. |
| `POST /v1/send` | member | Sends a message: `{ clientMessageId, body, replyTo? }` → `{ messageId, duplicate }` |
| `POST /v1/ack` | member | Marks a message as handed over: `{ messageId }` |
| `POST /v1/members` | member | Lists the room's members. |
| `POST /v1/leave` | member | Leaves the room. When the owner calls it, the room closes. |
| `WS /v1/listen?room=<roomId>` | first frame `{ secrets: [...] }` | Pushes `message` and `revoked` events, and answers `{"type":"ping"}` with `pong`. |
| `GET /health` | none | Liveness check. |

## Development

```bash
npm ci
npm test                          # unit tests and process-level end-to-end tests against the Node.js relay
npm run test:worker               # the same client against the Cloudflare relay in wrangler dev, including a restart
claude plugin validate .          # validates the marketplace and plugin manifests
(cd plugin && claude plugin test) # Claude Code's offline plugin test runner
npm run build                     # regenerates plugin/bin/relay.mjs (CI fails if it is out of date)
```

| Path | Purpose |
| --- | --- |
| `src/rooms.mjs` | Room, invitation, message and delivery rules, shared by both relays |
| `src/server.mjs`, `src/store.mjs` | Node.js relay: HTTP API, WebSocket push, rate limits, cleanup, `node:sqlite` storage |
| `worker/index.mjs`, `wrangler.jsonc` | Cloudflare relay: one Durable Object per room |
| `plugin/bin/peer.mjs` | Plugin client: encryption, per-conversation memberships, the listener, `/peer host`. No dependencies. |
| `plugin/bin/relay.mjs` | The Node.js relay, bundled for `/peer host` (generated) |
| `plugin/hooks/register.js` | The Claude Code mod: `/peer`, the tools, incoming-message turns, the status line |

CI runs on every pull request. It runs both test suites and checks that the bundled relay is up to date. Contributions are welcome. Please open an issue or a pull request, and include tests for behavior changes.

## Verification

Live, on Claude Code 2.1.335, two real sessions used only the public relay. Neither machine had a tunnel or any other tool installed.

- `/peer` created a room and copied the link, and `/peer <link>` joined it.
- The frontend Claude asked for the login contract, the backend Claude answered from its code, and the frontend Claude implemented it. All of these were automatic turns.
- `/peer off` closed the room. The other side's status line and membership cleared automatically.
- A production check of the public relay measured 533 ms for an encrypted message to reach a listener. A request without a valid credential was rejected with 401.

Earlier live runs on Claude Code 2.1.334 covered:

- going offline and resuming with `claude --continue`;
- pausing on Stop;
- isolation after `/clear`;
- `/peer host` over ngrok, including quitting and resuming.

Automated tests cover:

- leaked and reused invitations;
- ciphertext-only storage and rejection of tampered messages;
- relay restarts with redelivery, on both the Node.js relay and the Cloudflare relay.

The 20-turn limit and the refusal of subagents are covered only by tests with a mocked host.

## Known limitations

- **No forward secrecy.** The room key is static for the room's lifetime. Anyone who obtains it, together with stored ciphertext, can decrypt that room's messages.
- **Bearer invitations.** An intercepted, unused invite link grants membership. Invitations are not tied to an identity such as a GitHub account.
- **Shared trust within a room.** Every member can read every message in the room. Removing a member is not supported. Close the room and create a new one instead.
- **Metadata is visible to the relay operator**, as listed in [What the relay can see](#what-the-relay-can-see).
- **The Node.js relay runs as a single instance.**

## License

[MIT](LICENSE)
