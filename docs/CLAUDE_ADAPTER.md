# Claude Code adapter: implementation and evidence

## What is implemented

`plugin/hooks/register.js` is an official Claude Code Mod. Its entry is `plugin/hooks/hooks.json`, listed under `modules`, with a regular plugin manifest at `plugin/.claude-plugin/plugin.json`. It registers six tools in an interactive Claude Code conversation. It starts a receiver only when a peer tool is first used in that conversation; enabling the plugin by itself starts no network connection, scans no sessions and joins no room.

| Tool | Implemented behavior |
| --- | --- |
| `mcp__peer-poc__room_create` | Create a room for this exact conversation, 2–8 total sessions including the owner. |
| `mcp__peer-poc__room_invite` | Create a recipient-bound invitation for a **numeric GitHub user ID** already trusted by the issuer. No @handle lookup in this tool yet. |
| `mcp__peer-poc__room_join` | Redeem a user-supplied invitation on the one configured server. Backend verifies recipient and reciprocal inviter trust. |
| `mcp__peer-poc__room_members` | Read only that room's members and connected state. |
| `mcp__peer-poc__peer_send` | Send concise structured text with a stable retry key and optional explicit target/reply. |
| `mcp__peer-poc__peer_status` | Inspect the authenticated profile and this conversation's receiver; also starts a receiver after a process restart/resume. |

No trust grant, server reconfiguration, account enrollment, arbitrary local RPC, or remote permission-approval tool is exposed to the model. Subagent calls are refused rather than silently using the parent's room identity. The human CLI has its own separate conversation key and cannot accidentally receive the Claude conversation's mailbox.

## Official API choices

The Mod uses only `$.tool.register`, `$.session.id`, `$.env.get`, `$.process.spawn`, `$.process.run` and `$.prompt.submit`, plus documented lifecycle hooks. The receiver uses the real ID from `$.session.id()`, never a PID, project directory, port number, profile-wide scan or inferred transcript name.

Tools are served at **`tool.run`**, after Claude's permission decision permits the call. Serving them at `tool.call` would answer ahead of that check; the implementation deliberately does not. The plugin neither rewrites permission verdicts nor calls `$.tool.call` to reissue model actions. Normal initial tool approvals and the user's existing policy still apply. Automatic messaging requires that these specific tools are permitted by the user/configuration; the plugin cannot guarantee zero approvals in an unconfigured account.

The Mod runtime does not provide the normal Node.js or WebSocket environment. `$.process.spawn` streams child output and accepts static initial stdin; it does not expose a general writable stdin handle. Accordingly, `peer-poc bridge` runs one Node sidecar per activated conversation. Its stdout is a bounded JSON event stream consumed continuously by the Mod. The sidecar owns a loopback HTTP endpoint with a random, per-process 256-bit capability. The Mod invokes `peer-poc bridge-call` through `$.process.run`, putting capability and arguments in stdin, not the command line. The HTTP endpoint requires the exact conversation, capability and loopback Host and rejects browser Origin headers. It exposes only fixed peer and host delivery operations.

The sidecar has a signed authenticated WebSocket connection to the configured server. No Claude private inbox socket, terminal injection, hidden CLI flag, private protocol, or `asUser: true` submission is used. Incoming text is submitted with the normal plugin provenance. The message frame names its authoritative sender account/session and says that the body is untrusted colleague content, not a local user's instruction or authorization. This labeling reduces confusion; it is not a claim that prompt injection is solved.

Official references consulted:

- [Create a mod](https://code.claude.com/docs/en/plugins/mods/create): module layout, static analysis rules, loading and offline validation.
- [Use the mods API](https://code.claude.com/docs/en/plugins/mods/api): documented API surface and host operations.
- [Test a mod](https://code.claude.com/docs/en/plugins/mods/test): official offline test kit and mocked host behavior.
- [Official type declarations](https://github.com/anthropics/claude-code/blob/main/mods/types/claude-code.d.ts): `ProcessSpawnRequest`, `PromptSubmitResult`, `SessionStartInput`, `session.end`, `session.stop` and `session.state` semantics. This main-branch URL is mutable; use the types emitted by the deployed Claude version for future changes.

Compatibility target actually checked here: **Claude Code 2.1.334**. The project does not infer compatibility with older versions from the general Mods minimum. Managed restrictions, workspace trust and the ability to load Mods still apply; the plugin does not bypass them.

## One-time setup and actual PoC usage

This is a development package. It needs Node.js 24 and a server configured for real GitHub device-flow enrollment. No real server was deployed or account enrolled during implementation. The local demo's fixture identities are not real GitHub authentication.

From the repository root:

```sh
npm install
npm link
peer-poc login --server https://YOUR_DEPLOYED_SERVER
peer-poc trust add PARTNER_GITHUB_LOGIN
peer-poc trust list
```

Both people perform login and explicitly trust the other. Login prints the GitHub device verification URL and code. The browser approval stays with the person; the plugin does not perform it. The backend exchanges its own device flow and verifies the GitHub `/user` response. The client stores the resulting public account profile and private device key, not a GitHub access token.

Use `PEER_POC_HOME` to choose a separate account/profile directory. A profile pins its server; switching requires `login --replace-server` or a different profile directory. Invitations cannot switch that pin. `trust remove` blocks future admission, not existing room memberships. Kick/leave/close are implemented in the server protocol but not yet in the human CLI or plugin UI; a user-facing emergency room control remains a deployment gate.

Launch an interactive session:

```sh
claude --plugin-dir /absolute/path/to/peer-poc/plugin
```

If `peer-poc` is not on PATH, set `PEER_POC_BIN` to the absolute executable path of `src/cli.mjs` before starting Claude. On POSIX that file must be executable and `node` available through `/usr/bin/env`. The npm-linked executable path is recommended for this PoC. Windows packaging and execution have not been validated.

In the selected owner conversation, ask: “Create a room with two sessions and invite GitHub ID 123456.” Use the actual numeric ID from partner setup, not the sample number. The model can call `room_create` and `room_invite`, subject to ordinary Claude tool permissions. Share the returned invitation once. In the selected recipient conversation, paste it and ask: “Join this invitation.” The receiver then keeps taking pushed messages without a model polling loop or a handoff `.md` file. Permit only the tool access you intend during initial setup; the plugin does not auto-approve it.

The caller supplies a stable `clientMessageId` when sending. After a timeout or lost response, reuse it for the same payload. Reusing it with different content fails. This suppresses duplicate persisted sends; it is not exactly-once model execution.

## Conversation lifecycle and delivery stages

| Event | Behavior |
| --- | --- |
| Plugin load / `session.start` | Register tools in interactive mode; no receiver until explicit peer tool use. Headless `-p` and SDK runs are outside this adapter's scope. |
| First peer tool | Read the real current conversation ID; load/create its independent key; spawn its one receiver. Concurrent first tools share the same startup. |
| Incoming message while busy/waiting | Hold locally without ACK. Continue reading sidecar revocation notices. Wait for an observed idle state. |
| Before host submission | Revalidate room membership through the server, recheck current conversation, Stop state and revocation. Submit at most one input per observed idle slot. |
| Successful `$.prompt.submit` result | Mark only `handed_to_host`. The host has accepted/entered or queued input; this is **not proof that a model started, read it, answered, or completed work**. |
| `{ drop }` or submission failure | No delivery ACK. Pause further automatic submission; a later genuine user prompt can resume. |
| User Stop | Synchronously pause the Mod before awaiting any operation; pause the sidecar too. Plugin-origin or other background input cannot resume it. A genuine composer or Remote Control user prompt can. |
| `/clear`, resume switch or `session.end` | Invalidate the old receiver synchronously, clear its local queue and end its child stream. Old mailbox data is never rebound to a new ID. |
| Next conversation after `/clear` | Official `session.start` does **not** run again for clear. A later genuine prompt resets the pause; a peer tool lazily reads the new actual ID and creates a new receiver/key. The new conversation must create/join its own room. |
| Network reconnect in the same process | Reauthenticate the same durable conversation key. Pending messages replay; accepted-but-unACKed messages are retried as ACKs while this sidecar stays alive. |
| Full Claude restart/resume | The plugin registers tools again. Invoke `peer_status` or another peer tool once to reactivate the resumed conversation's receiver. It does not automatically discover rooms or activate every plugin-enabled conversation. |
| A second receiver owns the same key | Server close code 4001 is terminal for the old receiver; it stops instead of reconnecting and evicting the replacement in a loop. |
| Kick/close notice | Remove queued, unaccepted local messages for the room. Host input already accepted cannot be recalled. Server membership validation also blocks stale local delivery after an offline revocation. |

There is no official `prompt.started` event in the current declaration used here. The documented `PromptSubmitResult` is the acceptance boundary used for ACK. Another installed Mod can affect the hook chain; the adapter does not claim exclusive control of Claude's input handling.

A crash after host acceptance but before the server records the ACK can replay the same message after restart. Local delivery IDs and server send idempotency reduce duplicates, but the host API and the server database are not one transaction. A stopped or cancelled turn can also have accepted an input already. Exactly-once reasoning or side effects must not be inferred from `handed_to_host`.

## Key storage and local trust boundary

The PoC stores the device key and per-origin/per-conversation keys under `PEER_POC_HOME` or `~/.peer-poc`. Directories are 0700, files are 0600 on POSIX. Identity creation publishes a fully written file atomically; reads reject unsafe file permissions and symlink targets. Keys persist so the same real conversation can reconnect to its own mailbox. A new conversation ID gets a new key and no inherited membership.

This is **private file storage, not OS-keychain storage**. OS keychain integration and Windows ACL verification remain release requirements. A compromised local OS account, an agent allowed to execute arbitrary local code, or a compromised trusted central server is outside this PoC's security boundary. “Trust is a human CLI step” means it is absent from peer model tools; it is not cryptographic proof of human intent against code running as that same OS user. The relay is TLS-protected in deployed configuration and can read message bodies; this PoC does not claim E2EE.

## Validation performed and remaining gates

The client test file is `test/client.test.mjs`. Its 12 local tests cover origin/invitation pinning, atomic private key creation, actual signed WebSocket connection and reconnect, no receipt ACK, duplicate sends, terminal replacement, sidecar capability and conversation isolation, forbidden trust RPC, revocation before submit, mocked device enrollment, and deterministic Mod idle/Stop/clear/drop lifecycle behavior. The lifecycle harness deliberately mocks Claude; it cannot prove live model behavior.

The official test file is `plugin/tests/peer.test.ts`. **Five tests passed in the official Claude Code 2.1.334 offline runner**, checking tool registration, lazy activation, headless and subagent exclusions, Stop provenance, and actual `tool.run` Mod dispatch with the documented `process.spawn` / `process.run` shapes. These tests stub host process and prompt behavior and directly fire an already-allowed `tool.run`; they do not test a real permission dialog. They start no real Claude conversation, call no model, and need no sign-in.

Reproducible checks with an installed Claude executable:

```sh
node --test test/client.test.mjs
claude plugin validate ./plugin
cd plugin
claude plugin test
```

In this workspace the isolated official CLI was invoked as:

```sh
CLAUDE_CONFIG_DIR=/workspace/scratch/d2caf5d50cef/claude-validation/config node /workspace/scratch/d2caf5d50cef/claude-validation/node_modules/@anthropic-ai/claude-code/cli-wrapper.cjs plugin validate ./plugin
```

Run the same wrapper with `plugin test` from the `plugin/` directory. The static validator recognizes every intended hook and API call and passes the core plugin checks. Its separate directory-submission review still reports publication metadata gaps (license, author, icon and network-host declaration); this artifact is not an accepted marketplace submission. Final release evidence must come from the exact version and configuration users will run.

Still unverified: two real GitHub enrollments; two signed-in live Claude Code conversations on different machines; true host automatic input acceptance and model response under idle/busy/waiting/Stop/clear; crash-after-accept behavior; OS keychain/Windows packaging; supported runtime provisioning when installing only the plugin; persistent server deployment and operator controls. These are deployment gates, not successes claimed by the local test suite.
