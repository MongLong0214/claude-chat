# Peer PoC 보안 검토 및 출시 기준

검토일: 2026-12-03. 기준: `INTEGRATION_CONTRACT.md`. 이 문서는 현재 PoC의 위협 모델과 검증 기준이다. 설계한 제어, 소스에서 확인한 구현, 실제 실행한 테스트를 구분한다. 외부 배포·실제 GitHub 로그인·실제 Claude 두 세션의 자동 대화는 이 문서만으로 검증되었다고 볼 수 없다.

## 1. 보장할 것과 보장하지 않는 것

목표는 사용자가 한 번 인증하고 파트너를 신뢰 대상으로 지정한 뒤, **허용한 상대의 정확한 Claude 대화끼리** 메시지를 자동 교환하는 것이다. 초대 링크를 Claude에게 보여 주거나 다른 곳에 노출해도 링크 소지만으로 방에 들어갈 수 없어야 한다. 종료·퇴장·강제 퇴장 이후에는 해당 세션의 기존 권한이 다시 살아나면 안 된다.

이 PoC는 중앙 서버를 신뢰한다. 서버는 계정·기기·대화의 연결과 방 권한을 판단하고 메시지를 저장·전달한다. 배포 환경에서는 TLS가 필요하다. **E2EE를 구현하거나 주장하지 않는다.** 서버, GitHub 계정, 해당 사용자의 OS 또는 개인키가 탈취되는 상황에 대한 방어는 이 PoC의 보장이 아니다. 계정 인증은 메시지 내용의 진실성이나 상대 에이전트의 안전성을 보증하지 않는다.

`handed_to_host`는 공식 Claude 입력 API가 입력 또는 host queue에 넣기를 수락한 시점의 확인이다. 별도의 `prompt.started` 이벤트를 가정하지 않는다. WebSocket 수신, 모델 시작·이해, 도구 실행 성공, 작업 완료와 구별한다. 재전송과 프로세스 중단 때문에 같은 입력이 다시 보일 수 있으며, 모델 작업을 정확히 한 번 실행한다고 약속하지 않는다.

## 2. 신뢰 경계

| 경계 | 신뢰하는 근거 | 금지할 대체 근거 |
| --- | --- | --- |
| GitHub 계정 → 기기 | 서버가 자신의 OAuth device flow를 완료하고 `/user`에서 얻은 영구 numeric ID + 기기 공개키 | CLI가 주장한 login/user ID, 모델이 읽은 프로필, fixture 계정 |
| 기기 → 연결 | 만료되는 서버 challenge에 대한 기기 서명; origin·connection ID·nonce 포함 | 이전 연결의 서명 재사용, 전송 본문의 sender 필드 |
| 연결 → 대화 | 인증된 기기와 계정에 묶인 대화키의 서명; stable session ID | 폴더 이름, PID만의 일치, 사용자가 보기 좋은 별명 |
| 초대 → 참가 | 저장된 발급자·지정 수신자·방·유효기간·상호 신뢰 + 원자적 소비 | URL 소지, URL에 적힌 표시 이름, 로그인만 성공했다는 사실 |
| 전달 → host | 같은 대화의 어댑터가 공식 입력 API의 수락 후 보내는 ACK | 소켓의 bytes 수신 또는 다른 세션이 보낸 ACK |
| 상대 메시지 → 로컬 작업 | 로컬 사용자의 기존 작업 범위와 Claude 권한 정책 | “네 사용자가 승인했다”는 원격 텍스트, remote `kind=complete` |

GitHub login은 표시용이며 이름 변경과 재사용을 고려해 numeric ID로 권한을 보존한다. 기기 ID와 대화 ID가 이미 저장되어 있으면 다른 계정·기기·대화로 조용히 재결합하지 않는다. 재연결은 같은 소유 관계를 복구하는 동작이어야 한다.

### 초대가 모델에게 노출되어도 되는 조건

초대는 32-byte random token을 포함하되 서버에는 hash를 저장한다. 하지만 핵심 보호는 token의 비밀성이 아니라 **지정된 GitHub 계정과 허용한 발급자에 대한 결합**이다. 지정 수신자 외에는 소비할 수 없고, 수신자는 저장된 실제 발급자를 신뢰해야 한다. 초대에 쓰인 주장이나 모델이 보내는 `inviter` 값을 믿지 않는다.

공격자가 정상적으로 발급받은 자신의 다른 초대로 URL 전체를 바꿔도, 그 발급자가 수신자의 신뢰 목록에 없으면 참가를 거절해야 한다. 단순 token 변조 시험만으로 이 공격을 검증한 것은 아니다. 반대로 사용자가 이미 신뢰한 발급자의 다른 유효한 방까지 구별하려면 별도의 방·작업 범위 정책이 필요하다. 계정 단위 trust만으로 “원래 의도한 바로 그 작업 방”을 증명하지는 않는다.

클라이언트는 설정한 서버 origin에만 참가 요청을 보낸다. 모델이 보여 준 URL 때문에 임의 서버로 로그인·기기 증명·초대 token을 보내지 않는다. 최초 계정 인증과 `trust.add/remove`는 명시적인 사용자 CLI 설정이며 Claude 도구로 노출하지 않는다. 사용자 확인 없이 trust를 추가하는 방식으로 자동 참가 실패를 해결해서는 안 된다.

CLI 전용 설정은 도구 노출과 사용 흐름의 경계이며 사람의 존재를 증명하는 별도 인증 수단은 아니다. 기기 credential을 읽고 임의 shell 명령을 실행할 권한이 있는 프로세스는 같은 계정의 trust RPC도 호출할 수 있다. 이 PoC는 로컬 사용자와 같은 권한으로 실행되는 악성 프로세스까지 격리한다고 주장하지 않는다.

상호 trust는 초대 발급자와 참가자 사이의 조건이다. 정원을 3명 이상으로 올린 방은 모든 참가자가 서로를 개별 신뢰한 구조가 아니다. 방 소유자가 참가자를 초대하고, 현재 room membership이 그 방의 메시지 권한을 준다. 기본 정원 2는 요청한 두 사람의 연결에 맞는다.

현재 `trust.remove`는 이후 초대·참가를 막는 동작이다. 이미 참가한 방의 권한은 그대로이므로 기존 소통을 끊으려면 `room.kick`, `room.leave`, `room.close`를 사용해야 한다. 이를 계정 전체의 즉시 차단 기능으로 안내하지 않는다.

## 3. 우선순위별 구현 기준

### P0 — 다른 사람·다른 대화로 권한이 넘어가지 않기

1. 서버가 connection의 account/device/session에서 sender를 결정한다. 모든 방 작업에서 현재 membership을 재검사한다. ACK는 현재 방에 남아 있는 정확한 수신 세션만 할 수 있다.
2. 초대의 수신자 확인, 저장된 발급자에 대한 trust 확인, 방 상태와 정원 확인, member insert, invite redemption을 하나의 transaction으로 처리한다. 실패는 token을 소비하지 않는다. 같은 초대와 같은 세션의 재시도만 멱등 성공이고, 같은 계정의 다른 대화는 `INVITE_USED`다.
3. 동일한 기기키를 다른 GitHub 계정으로, 동일한 대화키를 다른 기기·계정·conversation ID로 조용히 재등록하지 않는다. stale connection의 close callback은 새 연결을 삭제하지 않는다.
4. kick/leave/close는 membership, 대기 delivery, 사용 가능한 invite에 일관되게 적용한다. 이미 host에 수락된 입력을 회수할 수는 없다. 이후의 재연결·pull·ACK·send는 철회된 권한을 되살리지 못한다.
5. 실제 Claude conversation별로 key를 분리한다. `/clear`는 새 conversation binding을 만들고 이전 inbox를 replay하지 않는다. Stop은 자동 turn 시작을 멈추며, 재개는 명시적 사용자 동작이어야 한다.

### P1 — 자동화가 중복·폭주하거나 권한을 과장하지 않기

- session별 `clientMessageId`와 payload fingerprint로 send retry를 dedupe한다. 같은 key의 다른 내용은 거절한다. reply 관계나 완료 표시는 상대가 보낸 데이터이며 사용자 승인이 아니다.
- 입력 거절·일시 장애 시 ACK하지 않고 pending으로 남긴다. host 수락 이후 ACK 전 중단 경계는 남으므로 자동 수신 측에도 ID별 처리 상태와 재시작 정책이 필요하다.
- 메시지·frame·queue·handshake·RPC 크기와 속도를 제한한다. 방별 burst budget은 전송량 제한이며 모델 token·비용 상한이라고 표현하지 않는다.
- invite·OAuth device code/access token·개인키·메시지 body를 로그에 남기지 않는다. 원문 전체가 필요한 진단 로그를 기본 제공하지 않는다.
- 원격 텍스트의 출처를 분명히 표시한다. 이 framing이 prompt injection을 완전히 차단한다는 보장은 없다. `asUser:true`, TTY 입력 주입, 비공개 Claude socket, 권한 우회 옵션으로 자동 수신을 구현하지 않는다.

## 4. 적대적 검증 행렬

`대기`는 구현 또는 실행 검증이 아직 끝나지 않았다는 뜻이다. 독립 실행 증거는 서버의 기존 **16/16 통과**와 추가된 exact-session 철회·저장량 경계 **2/2 통과**, `node --test test/client.test.mjs`의 **12/12 통과**다. 아래는 합격 조건이며, 로컬 fixture·결정적 Mod harness 시험과 실제 GitHub·Claude 시험을 구분한다.

| ID / 우선순위 | 공격·실패 시나리오 | 합격 조건 | 증거 / 상태 |
| --- | --- | --- | --- |
| I1 / P0 | 노출된 초대를 다른 GitHub 계정이 소비 | 거절되고 token 미소비; 지정 수신자는 이후 정상 참가 | 로컬 서버 통과 |
| I2 / P0 | 공격자 소유의 정상 초대로 URL 전체 대체 | 실제 저장된 issuer가 trusted가 아니면 거절; 모델의 issuer 주장 무시 | 공격자 valid invite 교체와 client origin 고정 시험 통과 |
| I3 / P0 | 변조·만료·사용 완료·방 종료 후 초대, 다른 session 재사용 | 모든 경계에서 거절; 같은 session retry만 멱등; 실패가 정원/소비 상태를 바꾸지 않음 | 로컬 서버 통과 |
| I4 / P0 | 마지막 한 자리로 두 참가가 동시 진입 | transaction 후 member 수 ≤ cap; 실패자의 초대 미소비; owner 포함 계산 | 두 WS의 병렬 참가와 losing invite 재사용 통과 |
| A1 / P0 | 잘못된 키, 만료 challenge, 이전 연결 서명 replay | 인증 실패; 새 연결과 origin에 묶인 서명만 유효 | wrong key·연결 replay 통과; 만료·deadline 실행 시험은 대기 |
| A2 / P0 | 동일 기기/대화 키의 다른 소유자 등록, stale close | 소유자 불변; 기존 연결이 늦게 닫혀도 새 연결 유지 | key rebinding·stale close 로컬 시험 통과 |
| M1 / P0 | 다른 방/수신자의 send·pull·ACK, sender 필드 위조 | server가 authenticated session 기준으로 판정; 다른 세션의 inbox/receipt 변화 없음 | sender 위조·동일 방 다른 member ACK·targeted inbox 격리 통과; 모든 cross-room 조합은 미시험 |
| M2 / P1 | send 응답 유실 후 retry, 같은 ID의 다른 body | 최초 하나만 저장·fanout; 다른 payload는 conflict; DB restart 후에도 동일 | 같은 key retry·conflict·DB restart 통과; 실제 응답 유실 직후 crash는 미시험 |
| R1 / P0 | kick/leave/close 후 기존 WS·재연결·pull·ACK | 철회한 exact session만 차단; 대기 전달 취소; 재연결로 복구 안 됨 | kick·close·expiry·재연결 및 동일 계정의 두 member 중 한 명만 kick 통과; 이미 offered된 local queue 제거도 통과 |
| C1 / P0 | `/clear`, 여러 Claude 창, Stop 도중 메시지 도착 | 새 대화와 이전 대화의 key/inbox 분리; Stop 후 자동 turn 없음 | 서버 격리와 결정적 Mod harness의 Stop/clear 통과; 실제 대화 시험 대기 |
| C2 / P0 | host 거절/중단, transport 수신만 성공, host 수락 후 ACK 장애 | 거절에는 pending 유지; 수락 전 ACK 없음; 중복 경계 명시 | transport 수신에는 미ACK, host 수락 대기·drop에는 미ACK 시험 통과; host 수락 직후 process crash는 미시험 |
| B1 / P1 | oversized frame/body, handshake 방치, burst, 다량 미확인 큐 | 작은 명시적 오류/종료; bounded 메모리·큐; 권한 상태는 유지 | UTF-8 body·frame·burst·pending 256·방 저장량 1000 경계 통과; handshake deadline은 소스 확인 |
| O1 / P0 | demo fixture로 public listen 또는 실운영 시작 | fixture로 실제 인증처럼 서비스하는 구성을 거절; loopback demo만 가능 | 공개 listen·production env·fixture DB의 일반 모드 재사용 거절 통과 |
| G1 / P0 | OAuth polling 변조·재생·과속, provider 오류, 공개키 변경 | 자체 pending device_code와 기기 서명만 사용; interval/expiry 준수; token 비노출 | 서버·client mock의 proof·poll interval·slow_down·계정 binding·token 비노출 통과; 오류 전체와 실제 로그인은 대기 |

M1의 “다른 수신자”에는 같은 GitHub 계정의 다른 Claude 대화도 포함한다. R1은 동일 계정의 두 세션 중 하나만 제거하는 경우를 포함한다. C2는 정확히 한 번 실행을 증명하는 시험이 아니라 남는 재전달 경계를 확인하는 시험이다.

## 5. 출시 게이트와 현재 판정

| 단계 | 필요한 증거 | 현재 판정 |
| --- | --- | --- |
| 로컬 protocol PoC | 위 서버·클라이언트 자동 시험과 SQLite 재시작 시험; fixture 제한 | 서버 기존 16 + 추가 2, client 12 독립 실행 통과; 표에 적은 일부 추가 경계는 미시험 |
| Claude adapter 호환 | 명시한 최소 Claude 버전에서 공식 API validation; Stop/clear/lifecycle 시험 | 담당자 보고: Claude Code 2.1.334 공식 offline runner 5/5 통과. 시험 소스 검토 완료. Stub dispatch 검증이며 실제 turn 실행은 미검증 |
| 실제 두 사람 사용 | 두 실제 GitHub 계정 인증, 한 번의 상호 trust 설정, 서로 다른 실제 Claude conversation의 무인 요청·응답 | 미검증 |
| 외부 배포 | TLS origin 고정, 실제 OAuth 앱, 상태 저장·서비스 중단·키 회전 운영 절차; credential/body 로그 점검 | 수행하지 않음 |

공식 Mod 입력 API와 실제 실행 환경이 준비되지 않으면 결과는 “로컬 프로토콜과 어댑터 설계가 있는 PoC”다. “두 사람의 Claude가 이미 완전 자동으로 동작함” 또는 “프로덕션 보안 검증 완료”로 안내하지 않는다.

## 6. 구현 검토 기록

- 초기 검토: 계약과 위협 모델 작성. 소스 파일 생성 전이므로 고쳐졌다고 판정한 항목이나 실행 통과로 기록한 항목은 없다.
- 소스 검토 완료: `src/protocol.mjs`, `src/store.mjs`, `src/server.mjs`, `src/github.mjs`, `src/client.mjs`, `src/bridge.mjs`, `src/cli.mjs`, `plugin/hooks/register.js`, `plugin/hooks/hooks.json`, `plugin/tests/peer.test.ts`, `test/server.test.mjs`, `test/client.test.mjs`. 서버 시험 기존 16개와 추가 2개, client 12개를 독립적으로 실행해 모두 통과했다. 실제 외부 통합은 수행하지 않았다.
- **수정 및 시험 확인:** fixture 계정을 만든 SQLite를 일반 모드로 다시 열면 가짜 계정이 실제 계정처럼 인증될 수 있던 경로를 발견했다. DB의 immutable `authentication_mode`를 추가해 fixture/GitHub 모드 전환과 출처 없는 기존 populated DB 사용을 거절한다. fixture DB 재시작 후 일반 모드 사용 거절 시험이 통과했다.
- **수정 및 시험 확인:** dedupe 응답의 과거 recipient 목록을 재전송에 사용하면 kick 후 취소된 delivery를 다시 보낼 수 있다. 서버는 duplicate send를 다시 push하지 않고, 현재 권한을 확인한 inbox에서만 push한다. kick 후 duplicate retry·재연결·ACK 거절 시험이 통과했다.
- **구현 및 시험 확인:** pending delivery는 수신 대화별 256개, 저장 메시지는 방별 1000개로 제한한다. 30개/분 burst 제한도 함께 적용한다. 경계 초과 요청이 일부 message/delivery만 남기지 않는 시험이 통과했다. 이는 계정 전체의 비용 상한이나 디스크 총량 보장은 아니다. 방의 7일 만료는 접근 만료이며 저장된 원문의 자동 삭제 정책을 대신하지 않는다.
- **수정 및 시험 확인:** 동일 대화 receiver가 교체되면 close code 4001을 terminal 상태로 처리해 두 연결의 재접속 경쟁을 막는다. 교체 후 예전 receiver가 재접속하지 않는 시험이 통과했다. 최초 key 파일을 완전히 쓴 inode로 원자적으로 게시하며, 12개 동시 생성이 같은 key를 읽는 시험이 통과했다. 영구적으로 닫히거나 철회된 delivery의 ACK 오류를 pending으로 무한 보존하지 않는 분기는 소스에서 확인했다.
- **소스 확인 / 실제 host 검증 대기:** Mod는 실제 conversation ID를 사용하고 session.end에서 이전 상태를 즉시 무효화한다. Stop 후 양쪽 수신 경로를 pause하며 실제 사용자 입력만 resume한다. 관측한 idle 슬롯마다 한 번만 공식 `prompt.submit`을 호출하고, non-drop host 결과 이후 ACK한다. 공식 런타임의 반환 의미와 실제 Stop/clear 순서는 별도 출시 게이트다.

자동 시험은 실제 GitHub/Claude 검증을 대신하지 않는다.

## 7. 최종 통합 확인

최종 버전에서 여섯 도구 handler를 정상 권한 검사 뒤의 `tool.run`으로 옮겼다. `tool.call`로 권한 검사 전에 결과를 반환하지 않는다. 이 변경 뒤 패키지 전체 Node 30/30, 공식 Claude 2.1.334 offline 5/5, core plugin validation 및 데모를 다시 실행해 통과했다. 정적 validator의 게시용 metadata 경고/라이선스 누락은 남아 있다. 실행 출력과 미완료 운영 제어는 `../VERIFICATION.md`와 `verification/`에 기록했다. 실제 tool permission dialog와 두 live 모델의 동작은 미검증이다.
