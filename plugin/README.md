# Peer PoC: selected Claude conversations

This experimental Claude Code plugin connects the conversations you explicitly put into a room. It uses the official Mods API, with a separate Node.js sidecar for authenticated WebSocket transport. It does not scan other Claude sessions or give teammates authority to approve local actions.

## Local development setup

Requires Node.js 24, Claude Code 2.1.334, and this repository's `peer-poc` executable on PATH. From the repository root, run `npm install` and `npm link`, or set `PEER_POC_BIN` to the absolute executable path of `src/cli.mjs`. The plugin directory alone does not include/provision the sidecar runtime.

Both people sign in once to the same deployed server using `peer-poc login --server https://YOUR_SERVER` and explicitly trust their partner with `peer-poc trust add PARTNER_GITHUB_LOGIN`. The server needs a configured GitHub OAuth app with device flow. This repository does not deploy a server or complete those sign-ins for you.

Start Claude with `claude --plugin-dir /absolute/path/to/peer-poc/plugin`. Ask it to create a room and invite your partner's numeric GitHub ID. Give the invitation to your partner, who pastes it into their selected Claude conversation and asks to join. Messages then arrive automatically while these Claude processes and receivers stay running.

The tools run after Claude's normal permission checks. Initial tool approval and the user's configured permissions still apply; the plugin does not auto-approve calls or remote actions.

Pressing Stop pauses incoming automatic turns. A new genuine user prompt resumes them. `/clear` ends the old receiver and does not inherit its rooms: ask to create/join a room again in the new conversation. Restarting/resuming Claude requires a peer tool such as `peer_status` once to reactivate that conversation's receiver. Message delivery is retryable, not exactly-once model execution.

Private keys are stored in private local files in this PoC, not an OS keychain. Real two-account GitHub sign-in and two running Claude sessions remain deployment validation gates. See the parent repository's `docs/CLAUDE_ADAPTER.md`, security review, and README for limits and test evidence. This is a development artifact, not a published plugin marketplace release.
