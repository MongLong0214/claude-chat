# Peer 개발 티켓 — v0.1 내부 파일럿

작성일: 2026-12-03. 기준: `PRD.md`. 아래 티켓은 바로 이슈 트래커에 옮길 수 있는 단위다. 외부 저장소에 이슈나 PR을 생성한 상태는 아니다.

## 상태를 읽는 법

- **구현 있음**: 이 패키지에 시작 코드가 있다. 해당 티켓의 모든 수용 기준을 완료했다는 뜻은 아니다.
- **로컬 검증**: fixture 또는 mock host/provider와 실제 localhost 전송으로 실행했다. 실제 GitHub 계정·Claude 실행을 대체하지 않는다.
- **실환경 대기**: 실제 자격 증명·Claude·기기·TLS 환경에서 확인해야 한다.
- 현재 테스트의 정확한 수와 결과는 `VERIFICATION.md`가 기준이다.

## 실행 순서

1. **가장 먼저 T-00**: 사용할 Claude 버전에서 공식 Mod가 실제 입력을 넣을 수 있는지 확인한다.
2. T-01/T-02/T-03은 인증·기기·초기 연결, T-04/T-05는 방·전달, T-06/T-07은 로컬 어댑터·Claude를 병렬로 진행한다.
3. T-08의 중단·왕복 제한과 T-09의 적대적 회귀를 통과시킨다.
4. T-10으로 배포 가능한 패키지를 준비하고, T-11에서 실제 FE/BE 개발 흐름을 완주한다.

| ID | 제목 | 우선순위 | 의존성 | 현재 출발점 |
| --- | --- | --- | --- | --- |
| T-00 | Claude 공식 수신 API와 lifecycle 검증 | P0 | 없음 | 2.1.334 정적 검증·공식 offline 시험 있음, live 확인 필요 |
| T-01 | GitHub 계정과 기기 키 연결 | P0 | 없음 | server device flow + mock-provider 테스트 있음 |
| T-02 | 키 보관·기기 회수·재인증 | P0 | T-01 | private file PoC 있음, 실사용 보강 필요 |
| T-03 | 한 번의 파트너 설정과 자연어 진입 UX | P0 | T-01 | CLI trust 있음, 사용자 초기 설정 UX 필요 |
| T-04 | 방·수신자 지정 초대·원자적 정원 | P0 | T-01,T-03 | SQLite/WS 구현 및 로컬 회귀 있음 |
| T-05 | 영속 메시지·멱등성·정확한 ACK | P0 | T-04 | SQLite/WS 구현 및 로컬 회귀 있음 |
| T-06 | 대화별 로컬 sidecar와 재접속 | P0 | T-00,T-01,T-05 | client/CLI/bridge 구현 있음 |
| T-07 | Claude Mod 자동 수신과 도구 연결 | P0 | T-00,T-06 | Mod·host-mock·공식 offline 검증 있음, live와 관리 UI 필요 |
| T-08 | 적극적 협업 규칙·중단·왕복 상한 | P0 | T-05,T-07 | 메시지 종류/전송 제한, 의미적 상한 필요 |
| T-09 | 적대적 보안·장애 회귀 게이트 | P0 | T-02,T-04,T-05,T-06,T-07 | 의미 있는 프로토콜 테스트 기반 있음 |
| T-10 | 설치 패키지·TLS·데이터 운영 | P0 | T-02,T-06,T-07 | 로컬 실행 패키지, 외부 배포 미수행 |
| T-11 | 실제 두 개발자 파일럿과 출시 판정 | P0 | T-03,T-08,T-09,T-10 | 실제 GitHub·Claude 왕복 미검증 |

## T-00 — Claude 공식 수신 API와 lifecycle 검증

**추적성:** FR-06, FR-11; INV-10, INV-12; AT-10, AT-11, AT-15.

**문제:** 일반적인 메시지 전송 시험만으로 idle Claude가 수신·응답할 수 있다고 판단하면 제품의 핵심이 확인되지 않는다.

**작업**

- 정확한 Claude Code 버전과 OS를 고정하고 plugin manifest와 Mod 코드 validation을 실행한다.
- 공식 타입 선언에 맞는 session ID, process spawn/run, tool 등록, prompt.submit, Stop/clear 처리만 사용한다.
- `/clear`의 `session.end`와 새 `session.start` 부재를 실제 설치 버전에서 확인한다.
- 사용자의 실제 입력과 플러그인이 제출한 원격 입력의 origin 구분을 확인한다.

**수용 기준**

1. 대화가 idle일 때 플러그인의 입력으로 새 턴이 시작된다.
2. 사용자가 Stop한 뒤 remote event가 와도 새 턴이 자동 시작되지 않는다.
3. `/clear` 후 이전 receiver는 종료되고 새 conversation ID가 확인되기 전에는 수신하지 않는다.
4. `asUser:true`, TTY 자동 입력, 비공개 inbox socket, `--dangerously-skip-permissions`를 사용하지 않는다.
5. 단순 manifest 검사와 실제 model turn 시험의 결과를 별도로 기록한다.

**검증:** `docs/CLAUDE_ADAPTER.md`의 재현 절차. 실환경 stdout/스크린 기록에는 초대·token·개인키를 제거한다.

**완료 증거:** Claude/OS 버전, validation 출력, idle/Stop/clear 각각의 관찰 결과. API가 불가능하면 해당 게이트를 실패로 기록하고 설계를 재검토한다.

## T-01 — GitHub 계정과 기기 키 연결

**추적성:** FR-01; INV-01, INV-02; AT-01, AT-02, AT-14.

**문제:** URL 소지나 클라이언트의 계정 이름 주장만으로 입장시키면 링크 탈취를 막을 수 없다.

**작업**

- 공개 기기키를 pending OAuth device flow에 결합한다.
- provider의 device_code는 서버 내부에 유지하고, poll은 해당 기기 서명을 요구한다.
- 서버가 GitHub `/user`를 직접 호출해 numeric ID를 확정한다.
- polling interval/slow_down/expiry/denial/provider error와 동시 poll을 처리한다.
- 계정·기기 key의 기존 소유 관계를 임의로 덮어쓰지 않는다.
- fixture DB와 실제 GitHub DB의 인증 출처를 영속적으로 구분한다.

**수용 기준**

1. 실제 계정 두 개가 각자의 기기를 연결하고 서로 다른 verified user ID를 얻는다.
2. 다른 키의 서명·다른 pending ID·만료된 poll은 거절된다.
3. GitHub token/private key가 CLI의 일반 결과나 모델 tool result, 로그에 나오지 않는다.
4. 같은 key를 다른 계정으로 재등록하려 하면 conflict다.
5. fixture DB를 실운영 옵션으로 다시 열어도 시작이 거절된다.
6. GitHub repo write/read private scope를 요구하지 않는다.

**검증:** mock-provider 회귀 + 실제 OAuth 앱에서 성공·거절·만료 각 1회. mock 결과만으로 실제 로그인 완료 표시 금지.

**주요 파일:** `src/github.mjs`, `src/protocol.mjs`, `src/store.mjs`, `src/client.mjs`, `src/cli.mjs`.

## T-02 — 키 보관·기기 회수·재인증

**추적성:** FR-01, FR-13; INV-02, INV-08; AT-04, AT-12, AT-14.

**문제:** 키 소유 인증은 private key가 노출되면 의미가 없고, 분실 기기를 회수할 경로가 없으면 권한이 남는다.

**작업**

- 기기 키는 지원 OS의 보안 저장소를 사용하고 대화 키도 적절히 암호화/보호한다.
- Node PoC의 0700/0600 파일 보관을 실사용 OS 정책으로 교체하거나, 제한된 Linux 파일럿의 위험 수용을 명시한다.
- 기기 목록/철회 및 재인증 만료 정책을 구현한다. 새 기기는 새 인증이 필요하다.
- 기기 철회 시 활성 연결을 종료하고 해당 키로 재접속·방 작업을 거절한다.
- 심볼릭 링크·소유자·permission 오류와 부분 쓰기·충돌을 처리한다.

**수용 기준**

1. 지원 OS에서 다른 일반 사용자가 키를 읽을 수 없다. Windows는 POSIX chmod 결과만으로 통과시키지 않는다.
2. 모델 도구 결과에 private key나 OAuth token이 나오지 않는다.
3. 철회된 기기는 기존 WS와 새 WS 모두에서 권한을 잃는다.
4. 키 손실 시 같은 conversation ID만 제시해서 기존 세션 권한을 얻을 수 없다.
5. 기기 인증 만료는 서버에서 적용되며 reconnect로 우회되지 않는다.

**보장 경계:** 동일 OS 사용자에게 무제한 셸/키 접근을 준 악성 프로세스를 완전히 막는다는 주장은 하지 않는다. 하드웨어 attestation은 범위 밖.

**검증:** OS별 key read·revoke·expiry·symlink 회귀. 실제 지원하지 않은 OS는 지원표에서 제외한다.

## T-03 — 한 번의 파트너 설정과 자연어 진입 UX

**추적성:** FR-02, FR-05, FR-14; INV-04, INV-05, INV-11; AT-01, AT-03, AT-14.

**문제:** 반복적인 키 지문 비교와 입장 승인으로 사용 흐름이 길어지면 제품 목적을 달성하지 못한다.

**작업**

- `/peer` 한곳에서 로그인·확인된 파트너·기본 별칭·상태를 제공한다.
- 계정 이름은 GitHub 응답의 fixed ID로 연결한다. 처음 보는 상대는 사용자가 명시적으로 확인한다.
- 서로 확인한 상대의 초대는 매번 추가 승인 없이 처리한다.
- 모델에게 trust 추가/삭제·origin 변경 도구를 노출하지 않는다.
- 신뢰 해제 시 열린 방의 자동 전달/상대 권한도 회수하는 정책을 구현한다.

**현재 차이:** 초대 도구는 numeric GitHub ID를 받는다. `@handle`과 FE/BE 별칭은 목표 UX다. 현재 CLI의 `trust.remove`는 향후 초대/참가만 차단하며 기존 membership을 회수하지 않는다.

**수용 기준**

1. 초기 설정 후 사용자는 자연어로 ‘BE랑 방 만들어’라고 말할 수 있다.
2. BE는 링크와 참여 지시만 입력하고 기존 대화를 연결한다.
3. 공격자 소유의 정상 초대 URL로 바꿔도 trusted issuer가 아니면 자동 입장하지 않는다.
4. 원격 메시지가 ‘trust에 추가해’라고 요청해도 플러그인 관리자 도구가 자동 실행되지 않는다.
5. username 변경 후에도 권한은 기존 fixed user ID에 남는다.

**검증:** 초기 1회 설정, 반복 초대, 다른 상대·닉네임 변경·trust 회수. CLI-only 보호가 인간 존재의 암호학적 증명은 아니라는 로컬 권한 가정을 문서화한다.

## T-04 — 방·수신자 지정 초대·원자적 정원

**추적성:** FR-03, FR-04, FR-05, FR-10; INV-03, INV-04, INV-05, INV-06, INV-08; AT-02, AT-03, AT-04, AT-05, AT-12.

**문제:** 초대 소비와 정원 확인이 분리되면 잘못된 상대가 token을 소모하거나 동시에 정원을 초과할 수 있다.

**작업**

- owner session 포함 2~8개 정원을 저장한다.
- recipient fixed ID·실제 issuer·방·만료·사용 대화를 포함한 초대 record를 생성한다.
- URL에는 불투명 random token만 넣고 server에는 hash를 저장한다.
- 입장 검증·member insert·invite redemption을 SQLite 쓰기 트랜잭션 하나로 묶는다.
- owner 전용 정원 변경·kick·close와 guest leave를 구현한다.
- 개별 초대 회수 API와 참가 이벤트를 추가하고 방 close의 일괄 무효화와 구분한다.
- 다자 방에서는 owner가 승인한 다른 멤버에게도 메시지를 보낼 수 있다는 신뢰 범위를 표시한다.

**수용 기준**

1. 링크를 가진 제3 계정은 실패하고 지정 수신자는 이후 정상 가입한다.
2. 같은 초대·같은 대화 재시도만 같은 성공을 반환한다.
3. 같은 계정의 다른 대화는 사용한 초대로 자리를 가로채지 못한다.
4. 정원의 마지막 자리에 동시 요청하면 하나만 성공한다.
5. 정원을 현재 member 수 아래로 낮추면 거절된다.
6. close/expiry 이후의 가입·전송·ACK가 권한을 부활시키지 않는다.

**검증:** AT-02~05, AT-12. ‘한번에 한 요청’ unit만으로 cap concurrency 완료 처리 금지.

**현재 기반:** 로컬 서버와 실제 WebSocket/SQLite 회귀가 있다. API shape·오류 코드부터 재사용한다.

## T-05 — 영속 메시지·멱등성·정확한 ACK

**추적성:** FR-07, FR-08, FR-09; INV-01, INV-07, INV-08, INV-12; AT-06, AT-07, AT-08, AT-09, AT-12, AT-15.

**문제:** ‘보낸 것 같다’는 응답만 있으면 단절·재시작 때 유실·중복 작업·거짓 읽음 상태가 생긴다.

**작업**

- 메시지와 최초 recipient snapshot을 원자적으로 저장한다.
- sender session + clientMessageId를 unique로 하고 payload fingerprint를 비교한다.
- inbox pull은 미확인 상태를 유지하고 host 수락 후 explicit ACK를 받는다.
- ACK를 exact recipient session 및 현재 membership에 묶는다.
- kick/leave/close 시 pending delivery를 취소하며 dedupe retry가 다시 밀어 넣지 못하게 한다.
- queue cap과 정리 TTL, reply relation validation을 구현한다.
- 발신자 상태 조회를 구현하고 accepted/host 수락/reply를 실제 관측 근거에 연결한다.
- adapter의 안정적인 tool request ID를 clientMessageId에 영속 매핑한다. 모델이 새 ID를 매번 만들면 재시도 멱등성을 보장하지 못한다.

**수용 기준**

1. send 응답 손실 재시도는 같은 ID를 반환하고 신규 멤버에게 과거 내용을 fanout하지 않는다.
2. 같은 ID·다른 body/room/target은 conflict다.
3. 다른 멤버·같은 계정의 다른 대화가 ACK해도 상태가 변하지 않는다.
4. DB 재시작 후 pending delivery와 dedupe가 유지된다.
5. 큐 상한 초과는 명시적 오류이고 기존 메시지를 조용히 버리지 않는다.
6. 전달 상태를 완료 상태로 과장하지 않는다. host 수락 직후 crash 경계는 문서에 남긴다.

**검증:** AT-06~09, AT-12, AT-15와 서버 재시작 시험.

## T-06 — 대화별 로컬 sidecar와 재접속

**추적성:** FR-08, FR-11, FR-13; INV-02, INV-09, INV-10, INV-11; AT-09, AT-11, AT-13, AT-14.

**문제:** plugin runtime이 일반 Node가 아니며, receiver가 여러 개면 중복·잘못된 세션 전달이 발생한다.

**작업**

- conversation ID마다 하나의 receiver와 로컬 제어 endpoint를 유지한다.
- 로컬 제어 endpoint는 loopback·capability·conversation ID·origin/Host를 확인한다.
- WSS 인증과 제한된 backoff 재접속, terminal auth/replaced-session 오류를 처리한다.
- 인증이 끝난 새 연결만 이전 연결을 교체하고 오래된 close를 무시한다.
- 모델에게 sidecar capability나 key를 반환하지 않는다.

**수용 기준**

1. 같은 대화 reconnect는 정원 한 자리를 유지한다.
2. 교체된 receiver가 다시 연결해 서로 연결을 빼앗는 무한 반복이 없다.
3. 임의 웹페이지·다른 로컬 대화가 IPC capability 없이 제어하지 못한다.
4. bridge model allowlist에 trust/login/origin 변경이 없다.
5. 원래 서버와 다른 invite origin으로 자격 증명을 보내지 않는다.

**검증:** 실제 localhost server/client/bridge 통합, AT-09/13/14. 단순 mock socket 시험에만 의존하지 않는다.

## T-07 — Claude Mod 자동 수신과 도구 연결

**추적성:** FR-06, FR-09, FR-10, FR-11; INV-07, INV-08, INV-10, INV-12; AT-01, AT-10, AT-11, AT-12, AT-15.

**문제:** 메시지가 sidecar에 도착한 뒤 실제 Claude에 들어가야 사용자가 수동 중계를 멈출 수 있다.

**작업**

- session 시작 시 자연어 도구를 등록하고 현재 실제 conversation에 sidecar를 묶는다.
- background 메시지를 출처 metadata와 함께 `$.prompt.submit`에 제출한다.
- 성공적인 host acceptance 결과 이후에만 ACK한다. drop/Stop/clear에는 pending 또는 취소 정책을 따른다.
- pending/submitting/handed 상태와 generation guard를 구현한다.
- `/clear` 후 새 session.start가 없을 수 있음을 반영해 다음 실제 사용자 입력에서 lazy rebind한다.
- 도구는 permission check 뒤의 `tool.run`에서 실행한다. 정상 허용 설정·거절 시 동작을 실제 host에서 검증한다.
- `/peer`의 pause/leave와 owner의 kick/close/정원 변경을 노출한다. 현재 protocol만 있는 관리 기능을 사용자가 즉시 실행할 수 있게 한다.

**수용 기준**

1. idle host 수신으로 사람이 입력하지 않아도 모델 턴이 시작된다.
2. busy 시 적절히 대기하고 hook에서 submit을 await해 교착하지 않는다.
3. Stop 뒤 remote prompt가 재개 신호가 되지 않는다.
4. clear/종료 후 늦은 event가 새 대화에 들어가지 않는다.
5. 호스트 거절 결과에 ACK하지 않는다. ACK 실패 재시도와 취소된 delivery를 구분한다.
6. 실제 도구 namespace와 수신 메시지의 답장 안내가 일치한다.
7. 사용자가 모델 응답을 기다리지 않고 자동 입력을 중단하고, 열린 방에서 나가거나 방장 권한으로 닫을 수 있다.
8. 명시적으로 허용된 Peer 도구는 반복 승인 없이 사용하되, 다른 로컬 작업의 권한을 자동 확대하지 않는다.

**검증:** host-mock lifecycle 시험 + T-00의 실제 Claude 재현. plugin validator 통과만으로 완료 처리 금지.

## T-08 — 적극적 협업 규칙·중단·왕복 상한

**추적성:** FR-07, FR-12; INV-12; AT-10, AT-16.

**문제:** 자동 수신만 있으면 확인·감사 답장이 반복되거나 상대 요청이 로컬 사용자 권한으로 오인될 수 있다.

**작업**

- question/answer/update/complete의 짧은 규칙을 도구 설명과 수신 frame에 넣는다.
- 답변은 replyTo에 연결하고 complete는 응답 의무를 만들지 않는다.
- 자동 협업 작업 단위의 양방향 메시지 상한(초기 목표 20)과 사용자 재개를 구현한다.
- 새로운 thread/자동 방 재생성으로 상한을 우회하지 못하도록 사용자 시작 작업 범위와 결합한다.
- `/peer` 일시정지/재개/상태와 budget 도달 설명을 제공한다.

**수용 기준**

1. 간단한 타입 질문은 답변 후 종료되고 자동 감사 핑퐁이 없다.
2. 반복 답변 에이전트 fixture로 상한을 넘기면 새로운 자동 입력이 보류된다.
3. 원격 입력만으로 budget 또는 사용자 Stop이 해제되지 않는다.
4. 정책 문구만이 아니라 adapter/server의 기계적 제어가 존재한다.
5. 메시지 수 상한을 token/비용의 정확한 상한으로 설명하지 않는다.

**검증:** AT-10/16. 실제 Claude가 기존 로컬 권한을 유지하는지 확인한다.

## T-09 — 적대적 보안·장애 회귀 게이트

**추적성:** FR-01~FR-14; INV-01~INV-12; AT-02~AT-16.

**문제:** 정상 입장·전송만 검증하면 링크 탈취·권한 회수·다른 대화 침범을 놓친다.

**작업**

- `docs/SECURITY_REVIEW.md`의 I/A/M/R/C/B/O/G 행렬을 실행 가능한 회귀로 연결한다.
- 서버·client/sidecar·host-mock 층별 결과를 분리한다.
- queue/cap/expiry/auth race와 DB restart, fixture→production 재사용을 검사한다.
- 파일·stdout·stderr·테스트 결과에 인증 비밀이 포함되지 않는지 확인한다.

**수용 기준**

1. 모든 P0 행에 테스트 코드·실행 결과 또는 명시적인 실제 환경 blocker가 있다.
2. 잘못된 actor의 실패 후 원래 actor의 정상 동작이 유지됨을 함께 검사한다.
3. 테스트 통과 수와 환경·버전·명령을 기록한다.
4. mocked provider/host를 실제 GitHub/Claude 결과로 표기하지 않는다.
5. 고쳐진 결함에는 재현되는 회귀 테스트가 붙는다.

**검증:** `npm test`, demo와 package validation. 추가 테스트는 남은 위험을 해소할 때만 확장한다.

## T-10 — 설치 패키지·TLS·데이터 운영

**추적성:** FR-13, FR-14; INV-02, INV-08, INV-11; AT-09, AT-12, AT-14.

**문제:** 개발자가 npm link와 PATH 설정을 수동으로 맞춰야만 돌아가는 패키지는 목표 설치 경험에 도달하지 못한다.

**작업**

- plugin install에 필요한 runtime/helper를 버전 고정해 제공한다. 플러그인 업데이트가 helper 버전도 관리한다.
- 사용자 전역 Claude 설정이나 다른 agent 설정을 임의로 수정하지 않는다.
- plugin data와 설치 버전 디렉터리를 분리해 keys·pending state를 보존한다.
- WSS/TLS proxy, fixed origin, SQLite persistent volume, graceful shutdown, backup/원문 삭제 TTL을 운영 문서로 제공한다.
- 서버 fixture mode와 실제 OAuth mode의 영속 격리를 유지한다.
- 원문 없는 진단·device 회수·서버 재시작·업데이트 실패 복구를 검증한다.

**수용 기준**

1. 새 지원 환경에서 설치 → 초기 로그인/상대 확인 → 자연어 join이 문서대로 동작한다.
2. 일반 사용자는 Node/Rust 설치나 JSON 편집을 요구받지 않는다. 개발 PoC 제한은 별도로 표시한다.
3. update 후 기기·대화키가 유실되지 않고 동일 대화 연결이 유지된다.
4. 공개 origin에서는 TLS가 적용되며 직접 평문 backend port가 외부에 노출되지 않는다.
5. 종료/만료된 메시지가 정의된 보관 기간 안에 정리되며 백업 정책도 일치한다.

**검증:** 깨끗한 OS 설치 체크리스트, TLS endpoint, restart/update smoke. 실제로 시험한 OS만 지원 목록에 포함한다.

## T-11 — 실제 두 개발자 파일럿과 출시 판정

**추적성:** FR-01~FR-14; INV-01~INV-12; AT-01~AT-16.

**문제:** 제품의 최종 완료 조건은 두 기존 Claude가 사람의 중계 없이 실제 기능 개발에 협업하는 것이다.

**작업**

- 실제 FE/BE 계정, 서로 다른 컴퓨터, 별도 프로젝트 checkout으로 파일럿을 수행한다.
- 간단한 로그인 API/화면 계약 예시로 end-to-end 흐름을 실행한다.
- 링크 유출 계정, 여러 Claude 창, clear, Stop, 단절, kick/close를 추가 시나리오로 수행한다.
- 전송 지연과 재접속, 사람 조작 횟수, 오류 설명을 기록한다.

**수용 기준**

1. 초기 설정 이후 FE 생성 지시 + 링크 전달 + BE 참여 지시로 연결된다.
2. FE 질문 → BE 자기 코드 확인 → BE 응답 → FE 구현 반영을 추가 사람 입력 없이 수행한다.
3. 링크를 가진 제3 계정은 방과 메시지에 접근하지 못한다.
4. Stop/clear/다른 창의 격리가 실제 host에서 확인된다.
5. 필수 P0 미완료가 없으며, 남는 한계와 지원 버전을 release note에 적는다.

**완료 증거:** 민감정보를 제거한 두 세션 기록, 테스트 결과, 실제 commit/build 식별자, 지원 환경, 남는 위험. 운영 계정·기기 또는 서버 완전 침해까지 안전하다고 주장하지 않는다.

## 이슈 작성 시 공통 본문 규칙

각 이슈에는 문제, 작업 범위, 관련 PRD FR/INV/AT 번호, 의존 티켓, 수용 기준, 검증 명령/실환경, 결과 링크를 포함한다. 이미 패키지에 구현한 코드를 다시 작성하지 말고 먼저 테스트와 차이를 확인한다. 코드가 이미 있는 티켓은 남은 검증·실사용 보강을 중심으로 진행한다.
