# 참조 저장소 검토와 Peer의 선택

작성일: 2026-12-03. 이 문서는 기능 소개가 아니라, **기존 Claude 대화가 수신자 지정 초대로 연결되는 작은 플러그인**을 만들기 위한 소스 검토 기록이다.

## 1. 결론과 검토 범위

**채택한 것은 세션 식별·영속 전달·멱등성·ACK·재접속의 설계 개념이다. Reason 전체 실행 엔진이나 chat-cli 소스를 Peer에 복사하지 않았다.**

최종 요구는 FE가 지정한 BE에게 링크를 보내고, BE가 기존 Claude에 링크를 붙여넣으면 두 대화가 자동으로 협업하는 것이다.
이 범위에서는 신뢰하는 WSS 서버 하나, SQLite의 원자적 입장, 계정에 묶인 초대, 대화별 키가 가장 작은 구성이다.
Reason의 팀 전체 발견·P2P·다중 에이전트 지원은 그보다 넓은 문제를 해결한다.
chat-cli는 작은 채팅 전송의 출발점이지만 대화 인증·자동 입력·오프라인 전달을 제공하는 에이전트 연결 계층은 아니다.

| 저장소 | 검토한 고정 snapshot | 확인한 버전 |
| --- | --- | --- |
| [MongLong0214/chat-cli][cc-root] | `c4531d50f0cf5432646c0385339cf080123c83f2` | package.json 1.4.8 |
| [reason-machines/reason-network][rn-root] | `579763f757fca7d51eb5968af6eb7e25fc2f65ed` | Cargo.toml 0.12.17 |

판단은 이 snapshot에 한정한다. 두 원본 clone은 변경하지 않았다.
아래의 “확인”은 소스·테스트 코드에서 확인했다는 뜻이며, 별도로 표시하지 않은 실행 결과를 뜻하지 않는다.
이 환경에 Cargo가 없어 Reason의 Rust 테스트와 실제 Claude 통신을 실행하지 않았다. 배포 릴레이·파트너·실제 계정에 접속하지 않았다.
전체 저장소의 모든 줄을 검증한 보안 감사, 침투시험, 런타임 인증으로 표현하지 않는다.

## 2. 읽은 소스와 검토 깊이

### 2.1 Reason: 파일 전체를 읽은 핵심 범위

| 모듈 그룹 | 전체를 읽은 파일 | 확인한 질문 |
| --- | --- | --- |
| 전송·메시지 계약 | [src/net.rs][rn-net], [src/proto.rs][rn-proto] | peer 인증, 재연결, ACK, capability, 로컬 IPC 계약 |
| 초대·멤버십 | [src/invite.rs][rn-invite], [src/team.rs][rn-team], [src/daemon/teamops.rs][rn-teamops] | 누가 가입·초대·제거할 수 있는가, 링크가 무엇을 증명하는가 |
| 계정 증명·릴레이 | [src/proof.rs][rn-proof], [src/relays.rs][rn-relays] | 서명 검증, endpoint 결합, 네트워크·issuer 의존성 |
| 디렉터리·설정 | [src/daemon/directory.rs][rn-directory], [src/config.rs][rn-config] | 어떤 대화가 노출되는가, opt-in과 privacy 기본값 |
| 파일·프로젝트 정보 | [src/files.rs][rn-files], [src/git.rs][rn-git] | 첨부파일 제한, 경로 보호, 공유 metadata |
| 보안 경계 | [SECURITY.md][rn-security] | 프로젝트가 가정하는 신뢰 모델 |
| 통합 테스트 소스 | [proofs.py][rn-tests-proofs], [mixed_versions.py][rn-tests-mixed], [regional_relays.py][rn-tests-relays], [two_machines.py][rn-tests-two] | mock·실제 네트워크·실제 agent의 구분 |

### 2.2 Reason: 관련 실행 경로를 추적한 범위

- [daemon/mail.rs][rn-mail], [store.rs][rn-store]: 전송·수신·outbox·receipt·idempotency·ACK 완료 경로.
- [daemon/sessions.rs][rn-sessions]: 등록, 수신 연결 소유권, 연결 종료, 같은 프로세스의 다른 대화 처리.
- [claude.rs][rn-claude], [agent.rs][rn-agent]: Claude registry, messaging socket 발견, 직접 입력 경로.
- [bridge.rs][rn-bridge], [mcp.rs][rn-mcp], [hook.rs][rn-hook], [render.rs][rn-render]: 어댑터 등록, 도구와 입력 전달의 경계.
- [setup.rs][rn-setup], [main.rs][rn-main], [Cargo.toml][rn-cargo]: user-scope 설치, `--no-setup`, 실행 엔진과 의존성.
- 이 그룹은 핵심 함수와 연결 관계를 추적한 범위다. 모든 플랫폼 분기·UI·설치 스크립트·업데이트 코드 전체를 인증했다는 뜻이 아니다.

### 2.3 chat-cli: 검토 범위

- [chat.js][cc-chat], [server.js][cc-server], [lib/lock.js][cc-lock]: 연결·암호화·터미널 결합·방·재접속·프로세스 잠금 경로를 읽었다.
- [lib/protocol.js][cc-protocol], [test/e2e.test.js][cc-e2e], [package.json][cc-package], [README.md][cc-readme]: 메시지/이미지 계약, 테스트가 실제로 확인하는 범위, 실행 구조를 확인했다.
- 이미지 디코더·렌더러·마스코트의 모든 구현을 이번 통신 설계의 전수 검증 대상으로 삼지 않았다.

## 3. chat-cli에서 얻은 것과 부족한 것

### 3.1 작은 전송 구조는 이해하기 쉽다

`server.js`는 token으로 방을 구분하고 WebSocket peer를 메모리에 보관한다. 방은 두 peer를 전제로 한다.
한쪽 payload를 상대에게 전달하는 구조이므로 Claude와 무관한 별도 채팅 전송으로는 작다.
그러나 `chat.js` 안에는 bootstrap, readline, 입력 처리, 터미널 렌더링, 암호화, 재연결이 함께 있다.
그대로 실행하는 것만으로 기존 Claude 대화가 메시지를 읽거나 자동으로 새 턴을 시작하지 않는다. [근거][cc-chat]

### 3.2 암호화와 상대 신원은 구분해야 한다

클라이언트는 프로세스별 X25519 키 교환과 파생 키, AES-GCM 메시지 암호화를 사용하며 지문 비교 흐름이 있다.
이것은 전송 내용 보호의 구성이다. GitHub 계정에 묶인 “지정 BE”의 신원을 대신 증명하지 않는다.
서버는 같은 이름 또는 같은 공개키 문자열로 들어온 연결을 기존 peer의 재접속으로 보고 교체한다.
이름·공개 식별자만으로 교체하는 규칙을 Peer의 권한 판단으로 가져오면 안 된다. 개인키 소유 증명이 먼저 필요하다. [근거][cc-server]

### 3.3 재접속은 영속 전달과 다르다

재연결 backoff는 있으나 서버 저장소, 메시지별 수신 ACK, 재전송 outbox, 처리 중복 제거는 확인되지 않는다.
클라이언트의 제한된 메모리 이력은 서버 재시작 후 전달을 보장하는 수신함이 아니다.
메시지 ID의 용도와 길이도 에이전트 작업의 멱등 재시도 계약으로 설계된 것이 아니다.
Peer는 전송 성공·서버 저장·호스트 입력 수락을 별도로 다루며 서버 상태를 SQLite에 저장한다. [근거][cc-chat]

### 3.4 장시간 receiver에 기존 lock을 그대로 쓰면 안 된다

`lib/lock.js`는 token 단위 lock이며 오래된 timestamp를 stale로 판단하는 경로가 있다.
살아 있는 PID라도 1시간 경과를 stale로 처리하고 lock 시간을 갱신하지 않는 구조는 오래 켜 둔 receiver에 맞지 않는다.
중복 receiver와 서버의 이름 기반 교체가 만나면 서로 재연결하며 연결을 빼앗을 위험이 있다.
Peer는 대화별 인증된 단일 연결, 이전 close의 소유권 비교, 교체된 receiver의 자동 재접속 중단을 사용한다. [근거][cc-lock]

## 4. Reason의 전송·신원·팀 모델

### 4.1 전송 엔진은 상당 부분 갖춰져 있다

`net.rs`는 iroh QUIC endpoint, 직접 연결·릴레이 경로, reconnect backoff, presence, outbox 재전송을 묶는다.
메시지는 길이 prefix를 붙인 JSON 프레임이며 수신 프레임 상한이 있다.
네트워크 암호화의 endpoint는 기기다. 그 위의 사람/세션 주소는 팀 상태와 디렉터리가 해석한다.
Claude 대화마다 별도의 독립 네트워크 신원과 입장 정원이 생기는 구조는 아니다. [근거][rn-net]

기본 설정은 Reason 릴레이 목록과 iroh의 주소 발견 경로에 의존하며, LAN mDNS도 사용한다.
custom relay는 발견 경로를 달리하는 별도 구성이다. 단순 WebSocket relay 주소로 치환할 수 없다.
서명된 릴레이 목록을 검증하고 캐시·fallback을 사용한다는 장점은 있지만 작은 중앙 방에는 운영 요소가 늘어난다. [근거][rn-relays]

### 4.2 초대 종류의 차이가 중요하다

- 짧은 코드는 1,295개 단어 목록에서 네 단어를 뽑으며 약 41비트의 선택 공간을 갖는다.
- 코드는 임시 iroh endpoint 키와 secret의 파생 입력이다. 코드를 가진 사람이 초기 연결 자격을 갖는 형태다.
- 일반 긴 team link에는 team ID, secret, peer endpoint와 연결 힌트가 들어간다. 기본 reusable link는 팀 합류를 위한 capability다.
- 짧은 일회성 초대와 reusable link는 수명·소비 규칙이 다르다. “Reason의 모든 초대가 특정 계정의 일회성 초대”라고 해석하면 안 된다.
- Peer는 공개 링크를 Claude에 붙여넣기 때문에 링크 소지만으로 입장시키지 않는다. 고정된 GitHub recipient와 현재 대화 키를 추가로 검증한다. [근거][rn-invite] [근거][rn-team]

### 4.3 서명된 팀 명부는 단일 방장 정원과 다른 모델이다

팀 상태는 admission chain과 서명된 변경을 병합한다. 승인된 멤버가 다른 멤버를 승인하는 팀 신뢰 모델이다.
서명은 데이터 변조를 확인하는 수단이며, “방장 한 명만 초대하고 정확히 N대화만 입장”이라는 정책을 자동으로 만들지 않는다.
영구 admission과 상태 병합은 수렴에 유용하지만 악의적인 내부 멤버에 대한 중앙 관리자의 강한 회수와 같은 의미는 아니다.
이는 소스의 신뢰 가정을 읽은 결과이며, 일반적인 암호화 실패라고 단정하는 내용이 아니다. [근거][rn-team] [근거][rn-security]

단일 사용 초대의 소비 상태는 분산 복제된다. 서로 다른 승인 노드가 동기화 전에 같은 초대를 처리하는 경우는 별도 동시성 검증이 필요하다.
이는 정적 검토로 도출한 위험 가설이며 재현한 결함으로 보고하지 않는다.
Peer의 정원과 초대 소비는 한 서버의 SQLite 쓰기 트랜잭션 하나에서 결정한다. [근거][rn-teamops]

### 4.4 계정 proof의 결합 방식은 참고할 가치가 있다

`proof.rs`는 서명된 계정 정보의 issuer/audience/type, endpoint, 이름, 시간 조건을 검증한다.
검증 키가 고정되어 있고 서명 확인에 매번 외부 조회를 요구하지 않는다. optional proof를 팀의 계정 확인에 사용한다.
다만 기본 네트워크 참여 전체가 반드시 Reason 로그인에 의해 보호되는 것은 아니다. 계정 proof가 없는 경로도 있다.
Peer에서는 계정 확인을 필수로 하고, 서버가 직접 GitHub `/user`를 확인한 결과를 기기와 대화 키에 결합한다. [근거][rn-proof]

## 5. 세션 발견과 Claude 수신 경로

### 5.1 “모든 열린 세션”과 “지금 초대한 대화”를 구분한다

표준 setup은 Claude MCP를 user scope로 등록한다. `claude::wired()`가 이 설정을 감지한다.
`directory::local_rows()`는 해당 조건에서 같은 profile의 열린 Claude registry를 보고 세션들을 등록한다.
따라서 `share_unmanaged=false`만으로 현재 초대한 대화 두 개만 공유된다고 볼 수 없다. 이미 managed로 들어오는 경로가 있기 때문이다.
다른 profile과 제외 폴더에 대한 제한은 있으나, 제품 기본 범위 자체가 Peer의 명시적 대화 참여와 다르다. [근거][rn-setup] [근거][rn-directory]

`share_paths=false`는 전체 경로를 숨기는 데 도움이 되지만 repo/branch/doing 같은 metadata 전체를 없애는 설정은 아니다.
Peer는 프로젝트/대화 전체 발견을 하지 않고 등록된 방에서 명시적으로 보낸 텍스트만 공유한다. [근거][rn-config] [근거][rn-git]

### 5.2 bridge를 그대로 Claude용이라고 부를 수 없다

검토 snapshot의 `bridge.rs`는 허용 agent 목록이 `hermes`다. Claude 등록은 이 CLI bridge에서 거절한다.
반면 내부 IPC의 Push 등록과 `mcp_push` 연결을 통해 Claude에 `Event::Deliver`를 주는 경로는 `mail.rs`에 존재한다.
따라서 “어댑터가 절대 불가능”도, “기존 bridge를 실행하면 Claude 공식 플러그인이 된다”도 정확하지 않다. [근거][rn-bridge] [근거][rn-mail]

### 5.3 끊긴 뒤의 fallback까지 확인해야 한다

수신 연결이 유지될 때 IPC 이벤트를 쓰더라도 연결이 사라진 뒤 Push 세션이 남으면 직접 Claude socket 경로를 선택할 수 있다.
원래 MCP와 별도 bridge가 같은 세션을 등록하면 수신 연결 소유권과 `mcp_push` 상태를 덮어쓸 수 있다.
공식 Mod만 사용하는 제품을 만들려면 adapter 전용 경로·단일 receiver·연결 종료 정책·도구 안내를 명시적으로 바꿔야 한다.
Peer는 이 fallback을 포함하지 않고 공식 Mod 입력 계약만 사용한다. 실제 Claude 검증 여부는 `CLAUDE_ADAPTER.md`와 `VERIFICATION.md`를 따른다. [근거][rn-sessions] [근거][rn-agent] [근거][rn-render]

## 6. 메시지 신뢰성: 채택할 부분과 수정할 부분

Reason의 저장소와 mail 계층에는 영속 inbox/outbox, idempotency key, recipient 주소, reply 관계, 전달 receipt가 있다.
`queued`, 호스트 전달, 응답 같은 단계를 분리하는 발상은 자동 협업의 거짓 완료 표시를 줄이는 데 유용하다.
기계적 ACK는 동료 모델이 “잘 받았다”고 답하는 채팅과 구분해야 한다. [근거][rn-store] [근거][rn-mail] [근거][rn-proto]

### 소스로 확인한 ACK 바인딩 누락

1. `net::send_msg()`의 대기자는 message ID로 조회된다.
2. `net::on_wire()`는 admitted peer의 ACK를 `daemon.acked(peer, id, ...)`로 전달하고 ID로 대기자를 해제한다.
3. `mail::acked()`의 완료 경로는 ACK peer와 원래 outbox target을 대조하지 않고 `outbox_done(id, ...)`를 호출한다.
4. `store::outbox_done()`은 ID로 outbox 항목을 제거한다.

따라서 **해당 message ID를 아는 다른 admitted peer**의 ACK가 다른 목적지의 완료 처리에 영향을 줄 수 있는 소스 경로가 있다.
무작위 ID를 추측만 해도 공격된다는 뜻이 아니며, 실제 네트워크 악용을 재현하지 않았다.
Peer는 정확한 recipient conversation과 현재 membership을 ACK 조건으로 삼고, 같은 방의 다른 멤버와 같은 계정의 다른 대화도 검사한다. [근거][rn-net] [근거][rn-mail] [근거][rn-store]

## 7. 테스트 이름과 검증된 사실을 구분한다

| 테스트 소스 | 실제로 확인하는 범위와 주의점 |
| --- | --- |
| chat-cli `test/e2e.test.js` | 이미지 decode/resize → payload → JSON → decode/render 경로. 이름만으로 실제 WebSocket 두 peer나 Claude 자동 대화를 검증했다고 보면 안 됨 |
| Reason `two_machines.py` | 한 호스트에서 여러 상태 디렉터리로 기기를 구성. 실제 네트워크 요소와 simulated agent가 섞이며 실제 두 개발자·두 Claude 계정 검증과 다름 |
| Reason `proofs.py` | 테스트 RSA 키와 서명 fixture를 만드는 helper. 실제 계정 로그인 증거가 아님 |
| Reason `mixed_versions.py` | 이전 binary가 별도로 필요하며 호환성·additive field·기존 가입 경로를 다룸 |
| Reason `regional_relays.py` | 서명된 목록 fixture와 실제 릴레이/주소 발견 의존성을 함께 다룸. 완전 오프라인 시험이 아님 |

Reason은 같은 ALPN/protocol 기반에서 additive 필드를 기본값으로 처리한다. `Hello.proto` 차이는 로그만 남기는 경로가 있고 새로운 enum variant는 decode 실패를 일으킬 수 있다.
따라서 숫자 version 필드가 있다는 이유만으로 모든 혼합 버전이 협상된다고 볼 수 없다. [근거][rn-net] [근거][rn-proto]
Peer 자체 로컬 테스트 결과는 `VERIFICATION.md`에 따로 기록한다. 참조 프로젝트의 테스트 소스를 읽은 사실과 합산하지 않는다.

## 8. 채택·변형·제외 결정

| 항목 | 결정 | Peer에 반영한 이유 |
| --- | --- | --- |
| 안정적인 대화 식별자, reconnect와 새 대화의 구분 | 채택 | 다른 창·resume·clear가 같은 수신함을 잘못 공유하지 않게 함 |
| 영속 queue, message ID, idempotency, 명시적 ACK | 채택 | 단절·재시작·응답 손실을 모델 채팅으로 해결하지 않음 |
| 계정 proof와 endpoint의 결합 | 변형 | GitHub가 확인한 계정 → 기기 → 현재 대화 키로 범위를 줄임 |
| bearer 초대/팀 전체 멤버십 | 변형 | 지정 recipient, 상호 partner trust, exact owner, 원자적 방 정원으로 변경 |
| P2P·릴레이 목록·분산 상태 병합 | 제외 | 작은 방 요구에는 중앙 서버가 입장과 회수의 기준을 명확하게 제공 |
| 전체 Claude registry 탐색·global setup | 제외 | 사용자가 참여시킨 대화만 등록 |
| native messaging socket·경로 fallback | 제외 | 공식 Mod의 호스트 입력 계약과 출시 검증으로 한정 |
| 첨부파일·tray·다른 agent 지원 | 이번 범위에서 제외 | 긴 문서 전달을 대체할 짧은 협업 메시지부터 구현 |
| chat-cli 터미널 UI·token lock | 제외 | 사용자 채팅 터미널과 대화별 장기 receiver의 생명주기가 다름 |

초기 요구가 범용 agent network였다면 고정된 Reason binary를 subprocess로 재사용하는 선택은 개발량을 줄일 수 있었다.
그러나 지정 상대·방장 정원·현재 대화 두 개·작은 Claude 플러그인으로 요구가 좁혀지면서 변경해야 할 engine 경계가 늘었다.
이번 선택은 Reason의 가치 부정이 아니라 제품 범위에 따른 결정이다. P2P나 다중 agent가 나중에 필요해지면 다시 비교한다.

## 9. 라이선스와 원본 유지

Reason의 [Cargo.toml][rn-cargo]에는 `MIT OR Apache-2.0`가 명시되어 있고 [MIT][rn-mit]·[Apache-2.0][rn-apache] 라이선스 파일이 있다.
chat-cli 검토 snapshot의 package.json에는 license 필드가 없고 추적된 파일 목록에서 별도 LICENSE 파일을 확인하지 못했다.
공개 GitHub 저장소라는 사실만으로 임의의 오픈소스 라이선스를 가정하지 않는다.
Peer PoC는 여기서 원본 코드를 복사하거나 두 저장소를 수정하지 않았다. 이후 코드를 가져올 때는 해당 라이선스·권리자의 허락과 고지 조건을 확인한다.

## 고정 소스 링크

[cc-root]: https://github.com/MongLong0214/chat-cli/tree/c4531d50f0cf5432646c0385339cf080123c83f2
[cc-chat]: https://github.com/MongLong0214/chat-cli/blob/c4531d50f0cf5432646c0385339cf080123c83f2/chat.js
[cc-server]: https://github.com/MongLong0214/chat-cli/blob/c4531d50f0cf5432646c0385339cf080123c83f2/server.js
[cc-lock]: https://github.com/MongLong0214/chat-cli/blob/c4531d50f0cf5432646c0385339cf080123c83f2/lib/lock.js
[cc-protocol]: https://github.com/MongLong0214/chat-cli/blob/c4531d50f0cf5432646c0385339cf080123c83f2/lib/protocol.js
[cc-e2e]: https://github.com/MongLong0214/chat-cli/blob/c4531d50f0cf5432646c0385339cf080123c83f2/test/e2e.test.js
[cc-package]: https://github.com/MongLong0214/chat-cli/blob/c4531d50f0cf5432646c0385339cf080123c83f2/package.json
[cc-readme]: https://github.com/MongLong0214/chat-cli/blob/c4531d50f0cf5432646c0385339cf080123c83f2/README.md
[rn-root]: https://github.com/reason-machines/reason-network/tree/579763f757fca7d51eb5968af6eb7e25fc2f65ed
[rn-net]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/net.rs
[rn-proto]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/proto.rs
[rn-invite]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/invite.rs
[rn-team]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/team.rs
[rn-teamops]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/daemon/teamops.rs
[rn-proof]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/proof.rs
[rn-relays]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/relays.rs
[rn-directory]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/daemon/directory.rs
[rn-config]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/config.rs
[rn-files]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/files.rs
[rn-git]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/git.rs
[rn-security]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/SECURITY.md
[rn-tests-proofs]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/tests/e2e/proofs.py
[rn-tests-mixed]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/tests/e2e/mixed_versions.py
[rn-tests-relays]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/tests/e2e/regional_relays.py
[rn-tests-two]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/tests/e2e/two_machines.py
[rn-mail]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/daemon/mail.rs
[rn-store]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/store.rs
[rn-sessions]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/daemon/sessions.rs
[rn-claude]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/claude.rs
[rn-agent]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/agent.rs
[rn-bridge]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/bridge.rs
[rn-mcp]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/mcp.rs
[rn-hook]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/hook.rs
[rn-render]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/render.rs
[rn-setup]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/setup.rs
[rn-main]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/src/main.rs
[rn-cargo]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/Cargo.toml
[rn-mit]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/LICENSE-MIT
[rn-apache]: https://github.com/reason-machines/reason-network/blob/579763f757fca7d51eb5968af6eb7e25fc2f65ed/LICENSE-APACHE
