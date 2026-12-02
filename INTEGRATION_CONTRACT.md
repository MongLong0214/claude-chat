# Peer PoC implementation contract

Node.js 24 ESM, `ws` server, SQLite (`node:sqlite`). No external deployment or real accounts are to be created by this task. Output must distinguish verified local protocol from real Claude/GitHub integration not exercised here.

## Baseline exports and wire

`src/protocol.mjs` exports `generateIdentity()` -> `{publicKey, privateKey, id}` (Ed25519 PEM, id SHA-256 SPKI DER hex), `sign(privateKey, data)`, `verify(publicKey,data,signature)`, `identityId(publicKey)`; sign/verify use JSON.stringify(data) UTF-8 and base64url signatures. All arrays below are versioned domain-separated tuples with fixed ordering.

`createServer({dbPath,host='127.0.0.1',port=0,publicOrigin,demoMode=false,demoIdentities=[],githubClientId,now})` exported by server.mjs returns `{start(),close(),address(),store}`. `start` resolves actual bound origin/ws URL. `demoIdentities` holds `{userId,login,publicKey}` and is allowed ONLY with explicit `demoMode:true`, loopback origin/listen, and a nonproduction environment. Bootstrap devices id=identityId(publicKey). Fixture identities are NOT proof of real GitHub login. Database authentication provenance is persisted: a fixture DB cannot later be opened in GitHub mode, or vice versa.

HTTP `/health` is public and minimal. WS `/v1/connect`:
1. server sends `{type:'challenge', connectionId, nonce, expiresAt, origin}`.
2. client sends `{type:'authenticate',deviceId,signature}` over tuple `['peer-auth-v1',origin,connectionId,nonce,deviceId]`.
3. server returns `{type:'authenticated',user:{id,login},deviceId}`.
4. client sends RPC `{type:'request',id,op:'session.register',args:{conversationId,publicKey,signature}}`; signature by conversation private key over `['peer-session-v1',origin,connectionId,nonce,deviceId,conversationId,publicKey]`. Server binds this session to authenticated device/account; sessionId=identityId(conversation public key). A duplicate valid connection replaces old only after authentication; stale close must not remove replacement. Registration response includes sessionId and user.
5. Subsequent `{type:'request',id,op,args}`; response `{type:'response',id,ok:true,result}` or `{type:'response',id,ok:false,error:{code,message}}`. Authoritative sender comes from connection, never args.

The PoC trusts its central server, uses TLS in deployed configuration, and does NOT claim E2EE or resistance to server/device/account compromise. No ad hoc WebSocket implementation. Never log tokens, private keys or message bodies.

## Operations

- `profile` -> authenticated profile + session.
- `trust.add {userId}` / `trust.remove {userId}` / `trust.list {}`: explicit CLI setup only; NEVER expose as Claude model tools. PoC resolves demo user IDs; real adapter resolves GitHub durable user IDs. Both users must trust the other for unattended join. Initial sender/receiver trust is a human setup step.
- `room.create {maxSessions=2}` -> `{roomId,maxSessions,ownerSessionId}`. Limits 2..8, owner included. Open 7 days by default.
- `invite.create {roomId,toUserId}` -> `{inviteUrl,expiresAt}`. Owner only, sender must trust recipient. URL `${publicOrigin}/i/<32-byte random base64url token>`; store hash. 15 min, one account + one conversation redemption. Failed auth/recipient/trust/cap checks do not consume it.
- `room.join {inviteToken}` -> membership. Recipient must match authenticated GitHub numeric ID and trust recorded inviter. Cap check, member insert and invite redemption in one transaction. Same invitation + same session retry is idempotent; different session same account -> INVITE_USED.
- `room.members {roomId}` -> members, connected state, IDs and login.
- `room.send {roomId,clientMessageId,toSessionId?,kind='question',replyTo?,body}` -> message record. Text <=8192 UTF-8 bytes, clientMessageId <=128 chars, kinds question/answer/update/complete. Default fans out to other current members; targeted send requires current recipient membership. Persist dedupe scoped to sending session + clientMessageId; same key/different payload -> IDEMPOTENCY_CONFLICT. No model polling.
- `inbox.pull {roomId?,limit=50}` -> `{messages:[...]}` for this exact session only, does NOT consume. Pending messages push on reconnect after registration.
- `message.ack {messageId}` -> `{stage:'handed_to_host'}` only for current authorized recipient. Adapter sends only AFTER official Mod `prompt.submit` returns a non-drop acceptance, never on transport receipt. The input may still be queued by the host; this is not proof that a model turn started, read the input, or completed work. Cannot ACK someone else's mailbox.
- `room.limit {roomId,maxSessions}` owner only, reject below current member count.
- `room.kick {roomId,sessionId}` owner only, cannot kick owner. revoke membership, cancel queued delivery for removed member, no reconnect admission.
- `room.leave {roomId}` guest only (owner uses close).
- `room.close {roomId}` owner only; invalidate invites, revoke deliveries/room operations.

Events: `{type:'event',event:'message',message:{id,roomId,fromSessionId,fromUserId,fromLogin,toSessionId,kind,replyTo,body,createdAt}}`; membership/closed notices may use separate events. Maintain bounded ingress, handshake deadlines, body size and rate limits. Implement compact room message burst budget as a transport control, not an LLM/token guarantee.

## Real GitHub enrollment

Prefer backend-mediated OAuth device flow with public `githubClientId`. POST `/v1/enroll/start {publicKey}` creates GitHub device flow (no repo scopes) and pending request with server-generated nonce; return `{enrollmentId,nonce,verificationUri,userCode,expiresAt,interval}`. Never expose GitHub device_code/access_token to model or logs. POST `/v1/enroll/poll {enrollmentId,signature}` signs `['peer-enroll-v1',publicOrigin,enrollmentId,nonce]` with device key. Respect provider poll interval. Backend exchanges its OWN pending device_code, GET /user verifies account, saves device public key bound to returned numeric id and discards upstream access token. Return pending/slow_down/success states, expires and rate limits. CLI supports this flow; actual external OAuth is NOT verified without configured app and human sign-in.

## Claude adapter

Official Mods API only for automatic input. Use one receiver per real Claude conversation, Mod tools send via that same local adapter. Mod runtime lacks general Node/WebSocket/stream stdin APIs: read documented process APIs before implementing bridge; expose CLI RPC to a session-scoped local sidecar if necessary. No fallback to undocumented inbox socket, no TTY injection, no `asUser:true`, no implicit permission bypass. `/clear` must bind a fresh real conversation and not replay old inbox. Drop/refused input remains pending, user Stop pauses new turns. Minimum Claude version documented, actual CLI validation and live two-session test remain release gates.

All six model tools are served at `tool.run`, after the host permits a call, not at `tool.call` ahead of its permission check. Existing user/organization permission rules remain applicable. The current model tools do not yet expose the server's room-control operations; complete the explicit human controls before real use.

## Required test categories

Recipient mismatch (unconsumed invite), issuer trust, modified/expired/revoked/reused invite, cap race, wrong-key challenge, auth replay, duplicate send, ACK wrong actor, reconnect same slot, stale close, /clear identities, kick/close revocation, oversized frames, identity-fixture production refusal, DB restart persistence. No claim exactly-once model execution.
