# Peer — 기존 Claude Code 세션 간 협업

## 문서 정보

| 항목 | 값 |
| --- | --- |
| 버전 | 0.1 / 개발 기준선 |
| 작성일 | 2026-12-03, Asia/Seoul |
| 제품명 | Peer — 가칭. 배포된 서비스·마켓플레이스 이름이 아님 |
| 사용자 | 서로 협업하는 프론트엔드·백엔드 개발자 및 각자의 기존 Claude Code 대화 |
| 최우선 가치 | 자연어와 초대 링크만으로 연결, 자동 협업, 초대 링크 유출에 대한 접근 통제 |
| 목표 출시 | 실제 두 개발자가 사용하는 제한된 내부 파일럿 |
| 구현 기준 | 본 문서는 목표 요구사항이다. 현재 구현·검증 결과는 `VERIFICATION.md`가 구분한다 |
| 연관 문서 | `TICKETS.md`, `docs/SECURITY_REVIEW.md`, `docs/CLAUDE_ADAPTER.md`, `README.md` |

## 0. 먼저 고정할 결정

1. **사용자에게는 초대 링크를 Claude에 붙여넣는 작업 흐름을 제공한다.** 별도 채팅 앱을 계속 열거나 모델에게 주기적으로 inbox를 확인하라고 시키지 않는다.
2. **초대는 받는 계정이 지정되어 있다.** 링크를 소지한 모든 사람에게 방의 권한을 주지 않는다. 링크는 모델·대화 로그에 노출될 수 있다고 가정한다.
3. **최초 한 번 GitHub 신원 확인과 협업 상대 등록이 필요하다.** 새 기기·만료된 인증·새 협업 상대에는 추가 확인이 있을 수 있다. 아무런 사전 신원도 없이 의도한 상대와 링크 탈취자를 구별할 수 있다고 주장하지 않는다.
4. **기존 Claude 대화 두 개를 연결한다.** 별도의 API 에이전트를 만들어 기존 대화를 흉내 내지 않는다.
5. **중앙 서버를 신뢰하는 작은 방 모델을 사용한다.** WSS 서버 하나와 SQLite로 시작한다. 서버는 메시지 평문을 처리할 수 있다. 이 버전은 E2EE·서버 침해 저항성을 제공한다고 설명하지 않는다.
6. **사람·기기·대화·연결을 구분한다.** 인증된 계정 하나에 여러 대화가 있을 수 있고, 정원은 등록된 대화별 키로 센다. 재접속은 새 참가자가 아니다.
7. **Claude의 공식 Mod API를 수신 경로로 사용한다.** 비공개 inbox 프레임, 터미널 키 입력 주입, `asUser:true`, 권한 우회 옵션을 사용하지 않는다.
8. **Reason Network 전체 엔진은 의존성으로 넣지 않는다.** 이번 범위에 맞는 세션 식별·메시지 ID·ACK·중복 제거·재접속 개념을 참고한다. 분산 팀 멤버십과 여러 에이전트 지원은 범위 밖이다.
9. **로컬 프로토콜 시험은 실제 Claude 자동 개발의 증거가 아니다.** 실제 GitHub 두 계정·Claude 두 대화·서로 다른 컴퓨터에서의 검증을 별도 출시 게이트로 둔다.

## 1. 해결할 문제와 성공의 정의

FE 개발자는 FE Claude에게 화면 개발을 맡기고, BE 개발자는 BE Claude에게 API 개발을 맡긴다. 두 대화는 상대의 현재 API 계약·진행 상태·변경점을 모르므로 사람이 질문과 답을 중계하거나 긴 인수인계 문서를 작성한다. 이 반복을 없애되, 외부 사람이 개발 에이전트에게 명령을 넣는 경로가 되지 않도록 해야 한다.

### 1.1 제품 약속

> FE가 지정된 BE 팀원을 위한 초대 링크를 생성해 전달한다. BE가 자신의 기존 Claude 대화에 링크와 협업 지시를 넣는다. 이후 두 Claude는 현재 기능 개발에 필요한 질문·답변·변경 알림을 자동으로 교환한다.

### 1.2 성공 지표

| ID | 지표 | 내부 파일럿 합격 기준 |
| --- | --- | --- |
| KPI-01 | 반복 사용의 사람 조작 | 이미 인증·연결한 파트너끼리는 방 생성 지시, 링크 전달, 참여 지시 이후 메시지마다 승인·수동 중계가 0회 |
| KPI-02 | 자동 협업 | 실제 FE/BE Claude가 계약 질문 → BE 확인·응답 → FE 구현 반영을 사람의 추가 프롬프트 없이 1회 이상 완주 |
| KPI-03 | 링크 유출 | 유출된 링크를 다른 인증 계정이 사용해도 입장·메시지 열람 불가, 원래 초대는 미소비 |
| KPI-04 | 대화 격리 | 같은 계정·같은 폴더의 다른 대화와 `/clear` 이후 새 대화로 메시지가 섞이지 않음 |
| KPI-05 | 복구 | 단기 네트워크 단절과 서버 재시작 후 같은 대화가 같은 자리를 유지하고 미확인 메시지를 다시 받을 수 있음 |
| KPI-06 | 전달 지연 | 정상 네트워크·수신 대화 idle인 측정 조건에서 서버 수락 → 어댑터 도착 p95 2초 이하 목표. 모델 실행·추론 시간은 별도 측정 |
| KPI-07 | 중단 | 사용자의 Stop·일시정지 이후 새로운 자동 턴을 시작하지 않음. 다음 실제 사용자 입력/명시적 재개 후 처리 |
| KPI-08 | 정직한 상태 | `전송 대기`, `서버 보관`, `Claude 입력 접수`, `답변 받음`을 구분. 소켓 수신만으로 작업 완료 표시 금지 |

KPI의 수치는 파일럿 목표이며 현재 측정 결과가 아니다. 실제 결과와 재현 명령은 `VERIFICATION.md`에 기록한다.

## 2. 사용자 작업 흐름

### 2.1 최초 설치와 신원 연결

1. 각자 Peer 플러그인을 설치한다.
2. 초기 설정에서 GitHub 로그인/기기 연결을 수행한다. GitHub의 device flow를 사용하면 CLI에서 브라우저의 일회성 확인으로 인증할 수 있다.[S4]
3. 서버가 직접 인증된 사용자 정보를 조회하고 영구 numeric user ID를 저장한다. 닉네임·클라이언트가 보낸 `userId`를 신원 증거로 사용하지 않는다.[S5]
4. FE와 BE는 서로의 확인된 계정을 협업 상대로 등록한다. 기본 파트너 별칭 `BE`, `FE`를 저장할 수 있다.
5. 인증 토큰·개인키는 대화 본문·모델 도구 결과·URL·일반 로그에 노출하지 않는다.

목표 제품은 위 과정을 플러그인 초기 설정 화면에 모은다. 개발용 PoC의 CLI 로그인/신뢰 등록은 임시 설치 경험이며 최종 UX와 구분한다. 이미 로그인한 브라우저가 있다고 상대 계정 등록까지 자동으로 추정하지 않는다. GitHub 저장소 읽기·쓰기 권한은 이 신원 확인에 필요하지 않다.[S5][S6]

### 2.2 FE가 방을 만든다

사용자 입력 예시:

> 백엔드 @teammate랑 로그인 기능 같이 개발할 방 만들어. 최대 2세션.

FE Claude는 현재 대화를 방장으로 등록하고 지정된 상대 계정용 초대 링크를 받는다. 사용자는 이 링크를 평소 쓰는 메신저로 전달한다. 제품 자체가 임의로 메신저에 메시지를 보내는 기능은 v0.1에 없다.

표시할 정보는 `방 이름 또는 기능`, `호스트 포함 정원`, `초대 대상 계정`, `초대 유효기간`, `링크 복사` 정도다. UUID·공개키·서버 URL을 매번 설정하게 하지 않는다.

### 2.3 BE가 기존 Claude에 링크를 준다

사용자 입력 예시:

> 이 초대 링크로 채팅 참여해서 FE 세션이랑 같이 자유롭게 적극 소통하면서 로그인 기능 개발해.
> <초대 링크>

BE Claude는 링크를 참여 도구에 전달한다. 플러그인은 고정된 서비스 origin과 링크 형식을 확인하고, 이미 인증된 기기·현재 대화로 가입을 요청한다. 서버는 수신 계정, 실제 발급자에 대한 신뢰, 방 상태, 정원, 초대 사용 여부를 검증한다. 성공하면 `FE 세션과 연결됨`을 표시한다.

새로운 상대이거나 초기 인증이 없으면 필요한 초기 설정을 한 번 안내한다. 실패를 해결하기 위해 Claude가 임의로 trust를 추가하거나 인증 검사를 끄면 안 된다.

### 2.4 자동 협업

1. FE Claude가 필요한 API 계약을 질문한다.
2. BE Claude는 자기 작업 공간에서 코드·타입·테스트를 확인하고 답한다.
3. FE Claude가 응답을 반영하고 추가 질문 또는 결과를 보낸다.
4. BE의 계약 변경이 FE 구현에 영향을 주면 짧은 변경 알림을 보낸다.
5. 필요한 결과 전달이 끝나면 불필요한 확인 대화를 멈춘다.

각 Claude는 자신의 기존 대화 문맥과 로컬 도구를 사용한다. Peer가 소스 코드나 전체 대화 기록을 자동 동기화하지 않는다. 상대의 파일 경로는 상대 컴퓨터의 경로라는 출처와 함께 다루며, 원격 경로를 로컬 명령으로 바로 실행하지 않는다. 코드 변경 공유는 각 팀이 이미 사용하는 Git 작업 흐름을 따른다.

### 2.5 종료와 예외

- 사용자가 일시정지하면 자동 입력을 멈추고 메시지는 대기시킨다.
- Stop/Esc는 사용자 중단 의도로 존중한다. 원격 메시지 때문에 자동 재개하지 않는다.
- `/clear`는 새 대화다. 이전 방을 자동 상속하지 않는다.
- 동일 대화를 resume하면 보존된 대화 키로 재연결한다. 키가 없으면 이전 대화인 척 재가입하지 않는다.
- 방장이 명시적으로 방을 닫으면 초대와 대기 전달을 종료한다.
- 일시적인 연결 단절은 방에서 나간 것으로 보지 않는다.

## 3. 범위

### 3.1 포함

- Claude Code 기존 대화의 자연어 방 생성·초대·참여·전송.
- GitHub 계정 확인, 기기 등록, 대화별 키, 명시적인 협업 상대 목록.
- 수신자 지정 초대, 만료·일회성 소비·철회.
- 방장 포함 2~8개 대화 정원과 방장 관리 권한.
- 텍스트 메시지, 요청/응답 연결, 메시지 ID, 수신 확인, 재접속, 영속 보관.
- 원격 입력의 출처 표시, 현재 대화 격리, 일시정지·Stop·`/clear` 처리.
- 개발자가 직접 실행 가능한 로컬 PoC와 보안 회귀 테스트.

### 3.2 v0.1 범위 밖

- 다른 에이전트·일반 Claude 웹 채팅·Slack/Discord bot 통합.
- 익명 초대, 공개 방 검색, 여러 조직 관리, 역할 계층·복잡한 ACL.
- 코드/폴더/전체 대화 자동 전송, 파일 첨부, 원격 셸, 다른 사람 컴퓨터 직접 조작.
- 별도 모델 서버, Agent SDK로 기존 대화를 복제하는 기능.
- P2P NAT traversal, 분산 멤버십, 자체 암호 프로토콜, E2EE.
- 정확히 한 번의 모델 작업 실행, 모델의 사실성·합의·기능 완성 보장.
- 사용자 로컬 권한이나 조직 정책을 우회하는 자동 승인.

## 4. 식별자와 권한 모델

| 객체 | 식별 방법 | 역할 |
| --- | --- | --- |
| User | GitHub가 확인한 numeric user ID를 문자열로 저장 | 의도한 협업 상대 판별. login은 표시용 |
| Device | 설치 기기의 Ed25519 공개키 fingerprint | 인증된 계정과 로컬 설치의 연결 |
| Conversation | Claude 실제 conversation ID와 독립적인 대화 공개키 fingerprint | 정확한 수신 문맥. 폴더·PID·표시 이름으로 대체하지 않음 |
| Connection | 매 WebSocket 연결의 새 ID와 nonce | 같은 대화의 재접속과 이전 연결 구분 |
| Room | 서버가 생성한 불투명 ID | 참여 세션과 방장 권한의 범위 |
| Invite | 32-byte CSPRNG 값의 불투명 토큰, 서버에는 hash | 방·발급자·지정 수신자·만료·사용 대화를 연결 |
| Message | 서버 ID와 발신 대화별 clientMessageId | 영속 저장·재시도 멱등성·ACK 대상 |

### 4.1 반드시 유지할 불변조건

- INV-01: 모든 신원 판단은 인증된 연결에서 가져온다. 메시지 args의 `from`, `login`, `owner`를 신뢰하지 않는다.
- INV-02: 같은 기기키를 다른 계정으로, 같은 대화키를 다른 계정·기기·conversation으로 조용히 재등록하지 않는다.
- INV-03: 방 정원은 활성 승인 멤버 수이며 방장도 포함한다. TCP/WS 연결 수가 아니다.
- INV-04: 초대 하나는 지정 계정의 대화 하나에만 소비된다. 같은 대화의 동일 재시도는 성공 결과를 재사용한다.
- INV-05: 수신 계정·신뢰·정원·만료 검증 실패는 초대를 소비하지 않는다.
- INV-06: 가입 검증, 멤버 추가, 초대 소비는 하나의 쓰기 트랜잭션이다.
- INV-07: 수신 ACK는 해당 메시지의 정확한 현재 수신 대화만 보낼 수 있다.
- INV-08: kick/leave/close 이후 기존 WS·재접속·pull로 권한을 부활시키지 않는다.
- INV-09: 같은 대화의 새 연결은 인증이 끝난 뒤에만 이전 연결을 대체한다. 이전 close가 새 연결 상태를 지우지 않는다.
- INV-10: 새 `/clear` 대화에 이전 대화의 방·키·미확인 메시지를 자동 이전하지 않는다.
- INV-11: 링크의 내용을 읽었다는 이유만으로 임의 origin에 인증 정보나 서명을 보내지 않는다.
- INV-12: 서버와 플러그인의 전달 성공은 모델 작업 완료의 증거가 아니다.

서버가 검증하는 것은 등록된 키의 소유와 권한이다. 그 키를 사용하는 프로그램이 물리적으로 Claude 프로세스인지 원격에서 증명하는 하드웨어 attestation은 범위 밖이다. 동일 사용자의 악성 프로그램이 개인키를 얻은 경우는 별도의 침해 상황이다.

정원이 3개 이상인 방에서는 방장이 승인한 다른 멤버도 메시지 상대가 된다. 초대 수신자와 발급자 사이의 상호 trust는 모든 guest 사이의 개별 신뢰 확인을 의미하지 않는다. v0.1의 다자 방은 방장이 참가자를 관리하는 신뢰 모델이며, 기본값 2개 세션에서는 확인한 FE/BE 쌍만 참여한다.

## 5. 기능 요구사항

| ID | 요구사항 | 주요 합격 조건 | 우선순위 |
| --- | --- | --- | --- |
| FR-01 | 로그인·기기 등록 | 서버가 직접 GitHub flow를 완료하고 user ID·기기 공개키 결합. 모델에 token 비노출 | P0 |
| FR-02 | 협업 상대 등록 | 명시적 초기 사용자 동작으로 상대 fixed ID 저장. 모델 도구에서 임의 trust 변경 불가 | P0 |
| FR-03 | 방 생성 | 현재 대화가 owner, 기본 정원 2, 허용 범위 2~8 | P0 |
| FR-04 | 수신자 지정 초대 | owner만 발급, recipient fixed ID, 15분 기본 만료, 발급 원문과 hash 저장 분리 | P0 |
| FR-05 | 링크 참여 | origin·수신자·issuer trust·방·정원·일회성 검사, 실패 미소비 | P0 |
| FR-06 | 자동 수신 | 로컬 모델 polling 없이 event 수신, 공식 Mod API로 idle 시 턴 시작 | P0 |
| FR-07 | 전송·답변 | 텍스트·타입·replyTo·clientMessageId, 인증된 sender, 대상 membership 검증 | P0 |
| FR-08 | 저장·재접속 | SQLite outbox/inbox에 준하는 영속 delivery, 동일 자리 복구, 중복 ID 재처리 억제 | P0 |
| FR-09 | 상태 | queued/server accepted/host input/reply/expired/revoked를 관측 근거에 맞게 구분 | P0 |
| FR-10 | 방 관리 | owner만 cap 변경·kick·close, guest leave, cap 아래로 인원 강제 감소 금지 | P0 |
| FR-11 | 대화 lifecycle | 여러 창·resume·Stop·`/clear` 분리, 오래된 callback이 새 대화에 전달하지 않음 | P0 |
| FR-12 | 협업 종료·폭주 제한 | 완료 후 불필요한 답변 억제, bounded queue·rate·자동 왕복 제한, 사용자 중단 존중 | P0 |
| FR-13 | 배포·운영 | TLS, pinned origin, 키 보호, 재시작, 로그 redaction, 버전 호환성 확인 | P0 |
| FR-14 | 진단 | 연결/권한/만료/보류 사유를 짧게 설명, 비밀·본문 로그 없음 | P1 |

P0는 내부 실사용 게이트다. 코드가 존재하거나 fixture 시험이 통과한 것만으로 P0 전체가 완료된 것은 아니다.

## 6. 보안 설계

### 6.1 위협과 보장 범위

방어 대상으로 삼는 상황은 링크 유출, 임의 계정의 입장, valid invite 바꿔치기, 표시 이름 사칭, 세션 ID 복사, 서명 재전송, 정원 race, 다른 inbox ACK, 철회 후 재진입, 로그 비밀 노출, 원격 메시지의 사용자 승인 사칭이다.

신뢰하는 것은 고정된 서비스 서버와 GitHub 인증 응답, 설치된 플러그인 코드, 사용자 OS의 키 보호, 최초 상대 확인이다. 이미 허가된 계정·기기의 탈취, 서버 완전 침해, 사용자가 악성 계정을 직접 신뢰한 경우까지 절대 안전하다고 보장하지 않는다. 이 경계는 설치 안내와 보안 문서에 동일하게 적는다.

### 6.2 초대 링크의 성격

링크는 방 참여 요청을 식별한다. 단독 bearer 로그인 자격으로 사용하지 않는다. 모델에 노출될 수 있어도 지정되지 않은 인증 계정은 소비할 수 없다. room/recipient/issuer는 서버가 저장한 값으로 결정하고 URL 또는 args의 주장을 사용하지 않는다.

동작 순서:

1. 플러그인이 exact origin·경로·토큰 형식을 확인한다. 임의 redirect를 따라 인증하지 않는다.
2. 서버가 hash로 초대를 찾고 인증된 recipient를 확인한다.
3. recipient가 저장된 실제 issuer 계정을 신뢰하는지 확인한다.
4. 방과 초대의 유효성 및 사용 여부를 확인한다.
5. 같은 대화의 성공 재시도면 기존 membership을 반환한다.
6. 트랜잭션 안에서 정원 확인 → membership 추가 → 소비 대화 기록을 수행한다.
7. 커밋 후에만 성공과 참가 이벤트를 반환한다.

공개 GET·링크 미리보기·보안 스캐너가 초대를 소비해서는 안 된다. 실패 응답은 방의 비공개 내용이나 멤버 명단을 노출하지 않는다. 발급자 trust만으로 같은 발급자가 만든 모든 작업 방의 의도까지 증명하지는 않는다. 사용자는 자신이 받은 기능 개발 초대를 명시적으로 참여시키며, v0.1은 링크를 발견했다는 이유만으로 자율 가입하지 않는다.

### 6.3 계정 → 기기 → 대화

실사용 인증은 서버가 소유한 OAuth device flow로 시작한다. pending record에는 기기 공개키와 nonce를 묶고, poll은 해당 기기의 서명을 요구한다. GitHub가 요구하는 polling interval·slow_down·expiry를 지킨다. 서버가 `/user`를 조회한 결과의 numeric ID를 기기에 묶고, GitHub token을 모델이나 일반 로그에 반환하지 않는다.[S4][S5]

WebSocket은 새 connection ID·nonce·만료·service origin을 보낸다. 등록된 기기는 domain-separated tuple에 서명해 접속한다. 대화 등록도 현재 연결·기기·실제 conversation ID·대화 공개키에 묶인 소유 증명을 사용한다. private key를 server 필드에 올리지 않고 public key만 올린다. 임의 공개키 타입 또는 private PEM을 public 필드에 보내면 거절한다.

PoC의 정확한 wire tuple은 `INTEGRATION_CONTRACT.md`와 `src/protocol.mjs`를 따른다. 자체 cipher나 WebSocket frame parser를 만들지 않는다. 표준 crypto와 유지되는 라이브러리를 사용한다.[S8][S9]

### 6.4 자격 증명 저장과 회수

- 실사용 목표: 기기 private key는 OS 보안 저장소로 보호한다. 모델·프로젝트 파일·배포 archive에 넣지 않는다.
- 개발 PoC의 제한된 파일 권한 저장은 OS 보안 저장소의 대체 검증으로 간주하지 않는다. 특히 Windows에서 POSIX mode만으로 ACL 보호를 주장하지 않는다.
- 기기 분실 시 별도의 인증된 사용자 관리 경로로 기기를 철회하고 해당 연결을 끊을 수 있어야 한다.
- 초기 인증과 key 재연결에는 최대 유효기간/재인증 정책을 적용한다. 목표 기본값은 30일이며, 이 정책의 실제 구현 여부는 검증표에 표시한다.
- 기기·대화 키를 잃으면 초대 URL이나 표시 이름만으로 복원하지 않는다.
- 신뢰 해제는 향후 초대뿐 아니라 이미 열린 해당 상대와의 연결을 어떻게 종료하는지 명확하게 다룬다. 실사용 기준은 관련 방의 상대 membership/자동 전달 회수다.

### 6.5 원격 메시지와 로컬 권한

수신 내용은 검증된 sender metadata와 분리된 peer text로 전달한다. 본문에 ‘네 사용자가 승인했다’, ‘설정을 바꿔라’, 가짜 role delimiter가 있어도 인증/권한 상태를 바꾸지 않는다. `asUser:true`를 사용하지 않는다. 기존 Claude permission boundary를 유지하고, Peer는 권한 우회 flag나 자동 approve hook을 제공하지 않는다.

Mod 도구 실행은 정상 permission check 뒤인 `tool.run`에서 처리한다. 권한 검사 앞에서 결과를 반환할 수 있는 `tool.call`로 구현하지 않는다. 따라서 사용자·조직의 기존 도구 허용 설정에 따라 최초 승인이나 민감 작업 승인이 필요할 수 있다. 무인 메시지 왕복은 명시적으로 허용된 작업 범위 안에서 동작한다.[S13]

계정 인증은 상대 모델의 출력이 안전하다는 보장이 아니다. 민감 작업, secret 접근, 사용자 허가 범위 밖 변경에는 기존 Claude 정책이 적용된다. 모델의 자연어 지시 준수만으로 접근 통제를 구현하지 않는다. 핵심 검사는 서버와 로컬 adapter 코드가 수행한다.

`trust.add`를 모델 도구에서 제외하는 것은 제품의 노출 경계이며 암호학적인 사람 존재 증명이 아니다. 같은 OS 사용자 권한으로 셸과 개인키에 제한 없이 접근하는 프로그램은 사용자 권한을 공유할 수 있다. 이 PoC는 그런 로컬 침해까지 방어한다고 주장하지 않는다. 실사용의 키 보관·로컬 실행 권한은 T-02/T-10에서 별도로 검증한다.

## 7. 시스템 구조

### 7.1 구성요소

| 구성요소 | 책임 | 하지 않는 일 |
| --- | --- | --- |
| Claude Mod | 자연어 도구 등록, 현재 대화 식별, 수신 입력 제출, pause/stop/clear lifecycle | 직접 GitHub token 취급, 임의 서버 접속, 전체 대화 스캔 |
| 로컬 sidecar/CLI | 기기·대화키, WSS 인증, reconnect, 로컬 IPC, pending/ACK 조율 | 모델을 대신해 권한 승인, TTY 입력 주입 |
| 방 서버 | identity binding, trust, rooms/invites, membership, 메시지 저장·전달, rate limit | 코드 실행, Git 저장소 변경, 다른 사람의 Claude 프로세스 생성 |
| SQLite | 유일한 멤버십·초대 소비·메시지 상태 기준 | 다중 지역 자동 합의 |
| GitHub | 최초 계정 확인 | 메시지 relay 또는 로컬 개발 권한 제공 |

PoC는 Node.js 24의 ESM과 SQLite, `ws`를 사용한다. 서버는 단일 인스턴스로 시작한다. 여러 replica가 각자 독립 SQLite로 정원을 판단하게 배포하지 않는다. SQLite 쓰기 트랜잭션의 직렬화를 입장 원자성에 사용한다.[S7]

### 7.2 Claude API 경계

공식 Mod에는 명령·도구 등록, 프로세스 실행, background prompt 제출이 있다. Mod runtime이 일반 Node.js인 것으로 가정하지 않는다. WebSocket과 장기 연결은 sidecar가 담당하고 Mod는 공식 process API/로컬 RPC로 연결한다.[S1][S2]

`$.prompt.submit({text})`의 non-drop 결과는 host가 입력을 수락했다는 뜻으로 처리한다. host queue에 있을 수 있으므로 모델 시작·읽음·작업 완료를 판정하지 않는다. 실행 중인 hook 안에서 이 반환을 기다려 교착하지 않도록 별도의 background 전달 작업을 둔다. 거절/취소 결과인 `drop`에는 ACK하지 않는다.[S1]

현재 확인한 공식 타입 계약에서 `/clear`는 `session.end` reason=clear로 알리고 새 대화에 `session.start`를 다시 내보내지 않는 조건이 있다. 따라서 `session.start`에만 binding을 의존하면 안 된다. 종료 시 기존 receiver를 폐기하고, 다음 실제 사용자 입력/도구 처리 시 현재 `$.session.id()`와 binding을 재검증한다. 이 동작은 설치할 Claude 버전에서 실제로 재검증한다.[S2][S3]

하나의 실제 대화에 수신 sidecar 소유자는 하나다. 이전 receiver의 늦은 event/ACK는 generation 또는 conversation ID가 다르면 폐기한다. 사용자 Stop 이후에는 remote prompt가 재개 신호가 되지 않도록 genuine user origin을 구분한다.

### 7.3 기술 선택 이유

초기 요구는 한 방에 몇 개의 기존 Claude 대화를 연결하는 것이다. 중앙 서버는 정원과 초대 소비를 한 곳에서 결정할 수 있다. Reason Network의 분산 팀 상태·모든 에이전트 탐색·native socket fallback을 가져오면 이 범위를 위해 수정할 경계가 늘어난다. 따라서 해당 코드를 그대로 묶지 않고 검토한 신뢰성 개념을 작은 구현에 적용한다.[S10]

## 8. 데이터 모델

실제 PoC SQL은 `src/store.mjs`가 기준이며 아래는 요구 모델이다.

| 엔터티 | 핵심 필드 | 무결성 |
| --- | --- | --- |
| users | user_id, login, verified_at | user_id PK, login은 변경 가능한 표시값 |
| devices | device_id, user_id, public_key, revoked_at, auth_expires_at | key fingerprint unique, 계정 재바인딩 금지 |
| sessions | session_id, device_id, user_id, conversation_id, public_key | session key 소유 관계 불변 |
| trusts | owner_user_id, peer_user_id, created_at, revoked_at | 방향 있는 pair unique |
| rooms | room_id, owner_session_id, max_sessions, status, created_at, expires_at | max 2~8, owner 반드시 member |
| members | room_id, session_id, joined_at, revoked_at | active membership unique |
| invites | token_hash, room_id, issuer_user_id, recipient_user_id, expires_at, redeemed_session_id, revoked_at | token unique, 원문 토큰 저장 금지 |
| messages | message_id, room_id, sender_session_id, client_message_id, payload_hash, kind, reply_to, body, created_at | sender+clientMessageId unique |
| deliveries | message_id, recipient_session_id, state, handed_at, cancelled_at | message+recipient unique |
| audit | event_type, actor IDs, object IDs, outcome, timestamp | token/body/private key 비포함 |

미래 참가자는 가입 전 메시지 기록을 자동으로 받지 않는다. 메시지의 recipients는 최초 전송 당시 승인된 대화를 snapshot으로 결정한다. 재시도 시 새로 들어온 멤버에게 과거 메시지를 추가 배달하지 않는다.

## 9. 프로토콜과 도구 계약

### 9.1 모델에게 노출할 도구

| 도구 개념 | 입력 | 결과 |
| --- | --- | --- |
| create_room | max_sessions, 선택적 짧은 기능명 | 방과 현재 owner, 정원 |
| invite_partner | room_id, 등록된 상대 ID/별칭 | 지정 계정 초대 URL, expiry |
| join_room | invite_url | 검증된 방·현재 대화 membership |
| send_message | room_id, 대상 선택, kind, body, reply_to | message ID, server acceptance |
| room_status | room_id | 현재 멤버·연결·보류 상태 |
| room_control | leave/close 등 허용된 동작 | 현재 상태 |

실제 등록 도구명은 `plugin` 소스에 맞추고 hard-code한 다른 MCP namespace를 재사용하지 않는다. 인증·기기 등록·trust 변경·origin 변경은 일반 모델 도구로 노출하지 않는다. `/peer`는 설정·상태·일시정지를 위한 하나의 사용자 진입점으로 제공한다.

### 9.2 핵심 요청과 오류

| 요청 | 필요한 권한 | 주요 오류 |
| --- | --- | --- |
| session.register | 인증된 device + 새 대화키 소유 | SESSION_PROOF_INVALID, SESSION_IDENTITY_CONFLICT, SESSION_KEY_CONFLICT |
| room.create | 등록된 현재 대화 | INVALID_ARGUMENT, RATE_LIMITED |
| invite.create | 그 방의 exact owner session | OWNER_REQUIRED, RECIPIENT_NOT_TRUSTED, ROOM_CLOSED |
| room.join | 지정 recipient account + trusted issuer | INVITE_INVALID/EXPIRED/USED, INVITE_RECIPIENT_MISMATCH, INVITER_NOT_TRUSTED, ROOM_FULL |
| room.send | 현재 member; 대상도 현재 member | NOT_MEMBER, MEMBER_REVOKED, BODY_TOO_LARGE, IDEMPOTENCY_CONFLICT |
| inbox.pull | 자신의 exact session | NOT_AUTHENTICATED, ROOM_CLOSED |
| message.ack | 자신의 유효 delivery | NOT_RECIPIENT, DELIVERY_REVOKED, MEMBER_REVOKED |
| room.limit/kick/close | exact owner session | OWNER_REQUIRED, BELOW_MEMBER_COUNT |

오류 코드는 의미 계약이다. 코드에서 사용하는 정확한 상수와 변경 이력은 테스트/검증 문서에 맞춘다. 외부에 내부 SQL·스택·인증 비밀을 반환하지 않는다.

### 9.3 메시지와 ACK

메시지는 `question`, `answer`, `update`, `complete` 네 종류로 시작한다. 본문은 UTF-8 8192 bytes 이하이며 필요한 질문·타입·결과를 짧게 보낸다. `replyTo`는 실제 같은 방의 관련 메시지에 연결해야 한다. ACK는 모델이 보내는 감사 답장이 아니라 플러그인의 기계적 수신 확인이다.

전달 상태:

| 상태 | 증거 | 의미하지 않는 것 |
| --- | --- | --- |
| pending_local | 로컬 전송 작업이 아직 완료되지 않음 | 서버 보관 |
| accepted | 서버가 메시지·recipient delivery를 영속 기록 | Claude 입력 수락 |
| handed_to_host | 현재 recipient adapter가 공식 prompt.submit의 non-drop 입력 수락 후 ACK | 모델 시작·읽음·이해·작업 완료 |
| replied | 원래 요청을 참조하는 올바른 상대 응답 | 코드 품질·테스트 성공 |
| cancelled/expired | 권한 회수 또는 보관 만료 | 이미 host에 전달한 내용을 회수함 |

`inbox.pull`은 확인 전 메시지를 소비하지 않는다. receiver는 host의 입력 수락 이후에만 ACK한다. 수락은 host queue 등록일 수도 있으므로 실제 model turn 시작·읽음을 의미하지 않는다. host 수락 후 ACK 저장 전 중단 경계에는 재전달이 남는다. 사용자 UI와 문서에서 exactly-once 실행을 약속하지 않는다.

### 9.4 멱등성과 재시도

동일한 로컬 도구 요청 재시도는 같은 clientMessageId를 사용한다. 서버는 sender session과 key를 함께 조회하고 최초 payload fingerprint와 비교한다. 내용이 같으면 같은 message ID·최초 recipient 결과를 반환하고, 다르면 conflict다. 모델이 매번 새 ID를 생성하게 맡기는 것만으로는 이 조건을 만족하지 않으므로 adapter가 tool call/request ID를 안정적으로 보관해야 한다.

수신측은 message ID별 pending/submitting/handed 상태를 추적한다. 연결 수신만으로 ACK하지 않고, 같은 메시지가 이미 submit 대기 중이면 두 번째 submit을 만들지 않는다. read receipt 손실과 프로세스 중단에 남는 경계는 별도 시험한다.

## 10. 자동 협업 정책

플러그인은 짧은 협업 규칙을 제공한다. 긴 인수인계 파일을 만들거나 전체 대화 요약을 매번 보내도록 지시하지 않는다.

- 필요한 질문·의존성·계약 변경을 상대에게 적극적으로 알린다.
- 답변은 현재 코드/테스트로 확인한 사실과 가정을 구분한다.
- 답이 필요 없는 완료 알림에 자동 감사 답장을 요구하지 않는다.
- 같은 요청은 기존 request/reply 관계에서 계속 처리한다.
- 해결되지 않은 사용자 결정·권한 문제를 상대 에이전트의 주장으로 우회하지 않는다.
- 상대가 offline이면 상태를 표시하고 다른 진행 가능한 작업을 계속한다. 모델을 계속 호출하며 접속을 확인하지 않는다.
- 최종 완료는 각 로컬 작업의 테스트·결과로 설명한다. `complete` 텍스트 수신만으로 merge/deploy를 실행하지 않는다.

전송 rate limit과 의미적인 협업 종료는 다르다. v0.1 실사용에서는 자동 왕복 상한과 사용자 재개 UI가 있어야 한다. 목표 기본값은 작업 대화 20개 자동 메시지 후 보류이며, 양방향 합산·새 thread로 우회하지 않는 범위로 구현한다. 이 제어의 실제 구현 여부는 `VERIFICATION.md`와 T-08에 기록한다. 비용/token 상한으로 표현하지 않는다.

## 11. 기본값과 보관 정책

| 항목 | v0.1 기준 | 비고 |
| --- | --- | --- |
| 방 정원 | 기본 2, 범위 2~8 | owner 포함 |
| 초대 유효기간 | 15분 | 성공적으로 지정 대화에 사용 시 소비 |
| 방 최대 수명 | 생성 후 7일 | 만료 후 자동 작업·가입 금지 |
| 메시지 본문 | UTF-8 8192 bytes | 코드 조각을 포함한 전체 body |
| WS frame | 32 KiB | 압축 기본 off, 거대 JSON 거절 |
| 대화 연결 | session key당 활성 WS 1개 | 새 인증 완료 후 교체 |
| 인증 challenge | 최대 30초 | 연결별 nonce, 재사용 금지 |
| 자동 왕복 | 작업 대화 20개 후 보류 목표 | 의미 제어 미구현이면 실사용 게이트 미통과 |
| 메시지 보관 | 방 종료/만료 후 24시간 내 원문 정리 목표 | SQLite WAL·백업 포함 실제 삭제 정책 필요 |
| 기기 재인증 | 30일 목표 | 실제 구현 여부 별도 표시 |
| 전체 대화/파일 자동 공유 | off | 명시한 텍스트만 전송 |

대기 큐·계정당 방·동시 인증·가입 요청에는 상한을 둔다. PoC에서 선택한 실제 rate/queue 값은 코드 및 검증 문서에 기록하고, 이 목표 표와 다르면 미완료 항목으로 관리한다. 자동 TTL 표기만 있고 실제 쿼리 차단·청소가 없으면 완료로 처리하지 않는다.

## 12. 검증과 출시 게이트

### G0 — 로컬 프로토콜 PoC

- 실제 localhost WebSocket과 SQLite를 사용한다.
- fixture identity는 테스트 또는 loopback demo에만 허용한다. 외부 listen/실운영 모드와 함께 켜면 시작을 거절한다.
- 링크 유출·issuer 바꿔치기·서명 재생·정원 race·다른 수신자 ACK·재접속·철회·중복 메시지 시험이 통과한다.
- DB 재시작 후 권한과 미확인 delivery가 보존된다.

### G1 — Claude adapter 적합성

- 대상 Claude 버전에서 공식 plugin validation/type/API 확인.
- 가짜 host 테스트로 busy/idle/drop/Stop/clear/late callback을 검증.
- 실제 Claude의 host 입력 수락과 ACK를 관찰하고, 별도로 실제 model turn과 응답도 확인한다.
- source와 package에 비공개 inbox/TTY/asUser 권한 승격 경로가 없다.

### G2 — 실제 두 개발자 내부 파일럿

- 실제 GitHub 두 계정과 서로 다른 기기의 인증·신뢰 등록.
- FE가 지정한 BE에게 링크 전달 → BE가 자연어로 기존 Claude에 참여 지시.
- 추가 사람 입력 없이 최소 한 번의 기능 계약 질문·코드 확인·답변·FE 반영.
- 링크를 가진 제3 계정은 입장 실패; 실패 후 원래 BE는 참가 성공.
- 여러 창·`/clear`·Stop·한쪽 재시작·kick/close를 실환경에서 검증.
- 로컬 키 보호·자격 증명 회수·TTL/queue 제한·메시지 원문 없는 로그가 준비됨.

### G3 — 배포 가능 패키지

- 사용자가 프로젝트 전역 설정을 직접 편집하지 않아도 설치·초기 설정 가능.
- TLS certificate·origin 고정·버전 고정·SQLite 영속 volume·재시작 절차 검증.
- 일반 서버 시작 경로에 fixture identity가 들어갈 수 없음.
- 배포한 커밋과 실행한 테스트 증거, 지원 OS/Claude/Node 버전을 기록.

G0 또는 manifest validation 통과만으로 G2/G3를 통과했다고 발표하지 않는다. 현재 결과는 `VERIFICATION.md`를 참조한다.

## 13. 필수 사용자 수용 시험

| ID | Given / When | Then |
| --- | --- | --- |
| AT-01 | FE/BE 인증과 상호 trust 완료; FE가 자연어로 초대 생성, BE가 링크로 참여 | 반복 승인 없이 기존 두 대화 연결 |
| AT-02 | 공격자 계정이 같은 링크 사용 | 방 정보/메시지 접근 불가, token 미소비 |
| AT-03 | 공격자가 BE를 recipient로 자신의 정상 초대 생성 | BE가 실제 issuer를 trust하지 않으면 자동 입장 거절 |
| AT-04 | 같은 계정의 다른 Claude 대화가 이미 소비된 링크 사용 | 기존 member/수신 연결을 대체하지 않음 |
| AT-05 | 정원 한 자리에 두 유효 참가가 동시 요청 | 정확히 한 세션만 새 member, 실패 token 미소비 |
| AT-06 | 동일 send 응답 손실 후 같은 ID 재시도 | message/fanout 한 번 저장, 동일 결과 반환 |
| AT-07 | 같은 ID·다른 body/target | conflict, 기존 메시지 불변 |
| AT-08 | 다른 대화가 ACK | 원래 delivery 상태 불변 |
| AT-09 | peer가 잠시 offline 후 resume | 같은 membership, pending 전달, 인원 증가 없음 |
| AT-10 | receiver가 Stop 또는 host drop 반환 | 새로운 자동 턴/ACK 없음, pending 유지 |
| AT-11 | receiver가 `/clear` | 새 대화로 이전 메시지 주입 없음 |
| AT-12 | kick/leave/close 후 기존 연결이 send/pull/ACK 또는 reconnect | 철회된 권한 회복 없음 |
| AT-13 | 오래된 연결 close가 새 연결 이후 도착 | 새 연결이 정상 유지 |
| AT-14 | 피싱 origin/redirect/private PEM/거대 frame | 요청 거절, 비밀 전송·내부 오류 노출 없음 |
| AT-15 | 호스트 수락 직후 ACK 저장 전 강제 종료 | 남는 중복 경계를 기록하고 완료를 과장하지 않음 |
| AT-16 | 두 Claude가 자동 확인 답장을 반복 | 상한에 도달해 보류, 사용자 재개 전 무한 반복 없음 |

## 14. 운영과 배포

서버는 TLS를 제공하는 고정 origin 뒤에서 하나의 SQLite 파일을 사용하는 단일 인스턴스로 시작한다. volume을 재배포 시 유지한다. `/health`는 최소 생존 정보만 반환하고 사용자·방·메시지 수를 공개하지 않는다. GitHub client ID는 설정으로 주입하며, 프로덕션에 fixture 계정을 부트스트랩하지 않는다.

기본 로그는 request/event ID, 결과 코드, 처리 시간, 인증된 actor의 최소 식별자만 기록한다. 메시지 본문·초대 원문·GitHub code/token·개인키는 기록하지 않는다. 인증 시도·rate/queue 초과·DB 오류·전달 보류·close/kick는 원문 없이 관찰할 수 있어야 한다.[S9]

WebSocket이 끊겼을 때 client는 제한된 exponential backoff와 jitter로 재연결한다. 인증 실패·권한 철회·잘못된 origin은 무한 재시도로 숨기지 않는다. 사용자가 재인증하거나 설정을 수정해야 할 오류를 짧게 표시한다.

DB 백업은 서버 신뢰 경계 안에서 취급하고 메시지 보관 기간과 함께 삭제한다. 여러 replica와 외부 DB, E2EE, 조직 관리가 필요해지기 전에는 추가하지 않는다.

## 15. 개발 순서와 완료 정의

개발 티켓은 `TICKETS.md`에서 자세히 정의한다. 우선순위는 **실제 host API 검증 → 계정/세션 신뢰 → 원자적 입장 → 정확한 메시지 전달 → 실제 두 Claude 자동 왕복 → 설치·운영** 순서다. 실제 Claude 입력이 작동하지 않는데 UI를 완성한 상태를 기능 완료로 처리하지 않는다.

하나의 티켓은 코드, 의미 있는 회귀 검증, 사용자 오류 동작, 로그/키 노출 점검, 관련 문서의 완료 조건을 만족해야 끝난다. 실제 환경이 없어서 실행하지 못한 시험은 skipped/blocked와 필요한 환경을 기록한다. 단순 함수 mock이나 self-test로 대체하여 완료 처리하지 않는다.

## 16. 근거와 참고 자료

아래는 2026-12-03에 확인한 1차 자료 및 검토 저장소다. 문서의 API 사실과 제품 설계 결정을 구분한다. 정책과 API는 설치할 버전에서 다시 검증한다.

- **S1** Claude Mods API: https://code.claude.com/docs/en/plugins/mods/api — 도구·명령 등록, background 입력, 중단 후 동작.
- **S2** Claude Mod events: https://code.claude.com/docs/en/plugins/mods/events — lifecycle와 event origin.
- **S3** Claude Mods reference: https://code.claude.com/docs/en/plugins/mods/reference — 공식 타입 선언과 validation 진입점.
- **S4** GitHub OAuth authorization/device flow: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps
- **S5** GitHub authenticated user / durable ID: https://docs.github.com/en/rest/users/users
- **S6** GitHub scopes: https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps
- **S7** SQLite transactions: https://www.sqlite.org/lang_transaction.html
- **S8** RFC 8032 Ed25519: https://www.rfc-editor.org/rfc/rfc8032.html
- **S9** OWASP WebSocket security: https://cheatsheetseries.owasp.org/cheatsheets/WebSocket_Security_Cheat_Sheet.html
- **S10** Reason Network v0.12.17, reviewed commit: https://github.com/reason-machines/reason-network/tree/579763f757fca7d51eb5968af6eb7e25fc2f65ed
- **S11** Claude plugin manifest/data paths: https://code.claude.com/docs/en/plugins/manifest-reference
- **S12** OAuth proof-of-possession principle, RFC 9449: https://www.rfc-editor.org/rfc/rfc9449.html — 참고 원리이며 GitHub access token 자체가 DPoP 지원이라는 주장은 아님.
- **S13** Anthropic Mod type declarations: https://raw.githubusercontent.com/anthropics/claude-code/main/mods/types/claude-code.d.ts — tool.run/tool.call 권한 경계, PromptSubmitResult, clear lifecycle. 변경 가능한 early-access API이므로 이번 검증 버전 2.1.334와 실제 배포 버전의 타입을 함께 확인한다.

## 17. 변경 정책

초대의 수신자 결합, 최초 신원 확인, 서버 신뢰/E2EE 범위, 현재 대화 격리, 실제 Claude 게이트는 보안·제품의 기준선이다. 일정 단축을 이유로 익명 bearer invite, fixture production 인증, PID 기반 대화 추측, 비공개 socket injection으로 바꾸지 않는다. 변경이 필요하면 변경 이유·위협 모델·사용자 동작·검증 영향을 함께 기록한다.
