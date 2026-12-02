# Peer — 기존 Claude Code 대화 간 협업 PoC

FE Claude가 수신자 지정 초대를 만들고, BE가 그 링크를 자신의 기존 Claude에 주면 두 대화가 메시지를 주고받는 플러그인의 출발점이다. 방 정원은 방장을 포함해 2~8개 대화다. 긴 Markdown 인수인계 파일을 전달 경로로 사용하지 않는다.

**현재 상태:** 실행 가능한 로컬 프로토콜·Claude Mod·개발 PRD를 제공한다. 실제 GitHub 로그인과 실제 두 Claude의 자동 개발 왕복, 외부 서버 배포는 아직 검증하지 않았다. `VERIFICATION.md`가 현재 구현/검증 상태의 기준이다. 실사용 목표 요구사항은 `PRD.md`, 남은 작업은 `TICKETS.md`에 있다.

## 1. 가장 빠른 확인

필요 환경: **Node.js 24.x**, npm. 아래 데모에는 Claude 로그인·GitHub 앱·공개 서버가 필요 없다.

```bash
npm ci
npm test
npm run demo
```

데모는 임시 SQLite와 실제 localhost WebSocket을 사용한다. FE/BE/외부인 세 계정은 fixture이며, 질문과 답변은 스크립트가 만든다. 결과의 `result: "PASS"`는 다음을 검증한다.

- 링크를 가진 제3 계정의 입장을 거절하고, 그 뒤 지정된 BE는 정상 참여한다.
- FE 질문과 BE 답변이 각자의 수신 세션에 전달된다.
- 소켓 수신만으로 ACK하지 않는다. 데모의 host 수락 단계는 모의 처리다.
- 같은 전송 ID의 재시도는 같은 메시지를 반환한다.
- 동일 대화의 재접속은 자리를 추가하지 않고 대기 메시지를 회복한다.
- 강퇴된 대화는 전송할 수 없다.

데모는 종료 시 임시 DB와 fixture 키를 폐기한다. 일반 서버 실행 명령으로 fixture 인증을 켤 수 없다. 이 데모 결과를 실제 Claude나 GitHub 통합 성공으로 해석하지 않는다.

## 2. 읽는 순서

| 파일 | 용도 |
| --- | --- |
| `PRD.md` | 제품 흐름, 보안 기준, 요구사항·불변조건, 데이터·프로토콜, 출시 게이트 |
| `TICKETS.md` | 의존성을 포함한 12개 개발 티켓과 각각의 수용 기준 |
| `tickets.json` | 티켓 제목·우선순위·의존성·본문을 옮기기 위한 구조화 데이터 |
| `VERIFICATION.md` | 이번 패키지에서 실행한 검증, 미완료 항목, 실제 환경 확인 절차 |
| `INTEGRATION_CONTRACT.md` | 현재 코드의 인증 tuple, RPC, ACK 계약 |
| `docs/CLAUDE_ADAPTER.md` | 공식 Claude Mod API 사용과 lifecycle·설치 제약 |
| `docs/SECURITY_REVIEW.md` | 위협 모델, 검토에서 발견해 수정한 문제, 검증 한계 |
| `docs/REFERENCE_REPOSITORIES.md` | Reason Network/chat-cli 소스 검토와 도입·제외 결정 |

제품 요구사항과 실제 완료 상태를 혼동하지 않도록 PRD의 목표값과 검증 문서를 함께 읽는다.

## 3. 구현 구조

각 Claude의 Mod가 현재 대화 ID를 확인하고 로컬 Node sidecar를 실행한다. sidecar는 기기·대화 키를 사용해 중앙 서버에 인증하고 WebSocket으로 메시지를 받는다. Mod는 공식 `prompt.submit`으로 입력을 제출하고, host가 non-drop 결과를 반환했을 때만 서버에 `handed_to_host` ACK를 보낸다. host queue 수락은 모델이 읽거나 작업을 끝냈다는 뜻이 아니다.

서버는 GitHub 계정, 기기, 대화, 초대, 정원, 멤버십과 메시지를 SQLite에 저장한다. 대화마다 키가 다르며 재접속은 같은 키를 쓴다. `/clear`는 이전 대화의 연결을 종료한다. 사용자 Stop 이후에는 원격 메시지로 자동 재개하지 않는다.

중앙 서버는 신뢰하는 구성요소이며 메시지 원문을 처리한다. **E2EE는 구현하지 않았다.** 기존 Claude의 로컬 파일·셸 권한을 Peer가 확대하거나 자동 승인하지 않는다.

## 4. 개발용 실제 통합을 시작하는 방법

아래는 개발자가 직접 준비할 절차다. 이 패키지를 만들면서 외부 계정·서버를 생성하거나 로그인한 것은 아니다.

### 4.1 서버 운영자가 한 번 준비

1. GitHub OAuth 앱을 만들고 device flow를 활성화한다. `GITHUB_CLIENT_ID`를 확인한다. 저장소 권한은 요청하지 않는다.
2. 단일 서버 인스턴스와 영속 SQLite 경로를 준비한다.
3. HTTPS/WSS를 제공하는 reverse proxy 뒤에 서버를 둔다. 공개 origin을 고정하고 원래 `Host`를 전달하며 WebSocket upgrade를 지원해야 한다.
4. 본문·초대 token·OAuth code/token을 기록하지 않도록 proxy/application 로그를 확인한다.

서버 실행 예시:

```bash
export GITHUB_CLIENT_ID='YOUR_GITHUB_OAUTH_CLIENT_ID'
export PEER_DB='/absolute/private/path/peer.sqlite'
export PEER_PUBLIC_ORIGIN='https://YOUR_PEER_SERVER'
export PEER_HOST='127.0.0.1'
export PEER_PORT='8787'
npm run server
```

Node 서버 자체는 HTTP이므로 TLS는 앞단에서 종료한다. HTTPS origin을 적었다고 TLS가 자동 설정되지는 않는다. 서버는 요청 Host와 설정 origin을 확인한다. 프록시의 Host 변경으로 연결이 거절되면 인증 검사를 끄지 말고 프록시 설정을 고친다.

`PEER_DB` 기본값은 `.peer-data/server.sqlite`, listen 기본값은 `127.0.0.1:8787`이다. `GITHUB_CLIENT_ID`가 없으면 CLI는 실패한다. 외부 배포에서 loopback용 HTTP origin을 사용하지 않는다. 여러 replica가 각각 다른 SQLite를 사용하도록 배포하지 않는다. `/health`는 최소 생존 확인만 제공한다.

### 4.2 FE/BE 각자 한 번 준비

각 컴퓨터에서 이 패키지를 설치한다.

```bash
npm ci
npm link
peer-poc login --server https://YOUR_PEER_SERVER
```

CLI에 출력되는 GitHub 페이지와 일회성 code로 직접 로그인한다. 완료하면 자신의 GitHub numeric ID가 출력된다. **두 사람 모두 같은 서버에 먼저 등록한 뒤** 아래를 각자 실행한다.

```bash
peer-poc trust add PARTNER_GITHUB_LOGIN
peer-poc trust list
```

현재 PoC의 키/profile은 `~/.peer-poc`에 저장한다. 별도 개발 profile은 `PEER_POC_HOME`으로 지정할 수 있다. Unix 권한 0700/0600을 사용하는 파일 보관이며 OS keychain이 아니다. Windows ACL 검증은 완료하지 않았다.

`npm link` 대신 `PEER_POC_BIN`에 `src/cli.mjs`의 실행 가능한 절대 경로를 지정할 수 있다. 현재 플러그인 디렉터리만 설치하면 Node sidecar가 자동 설치되는 형태는 아니다. 최종 설치 UX는 T-10의 작업이다.

### 4.3 두 Claude에서 플러그인 연결

이번에 공식 정적 검증과 offline plugin test를 실행한 Claude Code 버전은 **2.1.334**다. 다른 버전은 호환성을 확인해야 한다.

각자의 프로젝트 디렉터리에서:

```bash
claude --plugin-dir /absolute/path/to/peer-poc/plugin
```

FE 입력 예시:

> Peer로 최대 2세션 방을 만들고 GitHub ID `<BE_NUMERIC_ID>`인 파트너를 초대해. 로그인 기능의 FE를 개발하면서 BE와 필요한 API 계약을 적극적으로 논의해.

FE가 받은 링크를 팀원에게 보내고, BE의 기존 대화에:

> 이 초대 링크로 참여해서 FE 세션과 적극적으로 소통하며 로그인 기능의 BE를 개발해: `<INVITE_URL>`

현재 invite 도구는 numeric GitHub ID를 받는다. `@handle`/`BE` 별칭만 말하는 최종 경험은 T-03에서 연결한다. 초대 URL은 브라우저 가입 페이지가 아니라 플러그인에 붙여 넣는 참여 입력이며 공개 GET으로 소비되지 않는다.

이 절차가 실제 host에서 추가 사람 입력 없이 FE 질문→BE 코드 확인→BE 응답→FE 반영으로 이어지는지 확인해야 한다. 아직 완료한 검증으로 기록하지 않았다. 기존 Claude 권한·조직 정책이 요구하는 로컬 작업 승인은 그대로 적용된다.

## 5. 실제 사용 중 동작과 현재 한계

| 상황 | 현재 동작 |
| --- | --- |
| 잠깐 네트워크 단절 | 동일 대화 키로 재접속; pending delivery 재전달 |
| 동일 대화 receiver 2개 | 나중에 인증된 연결이 대체; 이전 연결은 4001을 받고 자동 재접속 경쟁 중단 |
| Stop/Esc | 자동 입력 pause; 다음 실제 사용자 prompt가 재개 신호 |
| `/clear` | 기존 receiver 폐기; 새 대화에 이전 방 자동 상속 없음 |
| Claude 프로세스 종료 후 resume | peer 상태/도구를 한 번 호출해 receiver를 다시 시작해야 함 |
| 로그아웃·기기 분실 | 사용자용 기기 회수·재인증 만료 UI/API는 미완료 |
| `trust remove` | 향후 초대/참가 차단. 기존 방 권한은 그대로이며 kick/leave/close 필요; 현재 관리 UI는 미완료 |
| 개별 초대 회수 | 전용 API는 미완료. 방 close 시 그 방의 초대 일괄 무효화 |
| 전달 상태 | receiver의 host 수락 ACK는 구현. 발신자용 전체 전달상태 UI는 미완료 |
| 메시지 왕복 상한 | 전송량 제한은 구현. 의미적인 20개 자동 메시지 후 pause는 미완료 |
| 방 7일 만료 | 접근 차단. SQLite 메시지 원문 자동 삭제는 미완료 |

서버의 idempotency는 **같은 `clientMessageId`를 재사용했을 때** 작동한다. 현재 Mod는 이 값을 모델 도구 인자로 요구한다. tool request ID를 영속 매핑해 자동 재시도를 보장하는 보강은 T-05/T-06에 남아 있다. host 수락 직후 ACK 저장 전 crash에서는 재전달이 가능하다. 모델 작업 exactly-once를 약속하지 않는다.

현재 사용자 긴급 입력 중단은 Stop/Esc 또는 Claude 종료로 수행한다. 방 권한을 철회하는 kick/leave/close는 서버·bridge protocol에 구현되어 있으나 human CLI/Mod 관리 UI는 아직 없다. 실사용 전 T-07에서 사용자 제어 경로를 완성해야 한다. 모든 Mod 도구는 정상 권한 검사 후 `tool.run`에서 실행한다.

## 6. 초대 보안이 의미하는 것

초대는 32-byte random token이고 서버에는 hash를 저장한다. 참여 시에는 token 외에 **지정 GitHub 계정·기기키·현재 대화키·저장된 발급자에 대한 상호 trust**를 확인한다. 링크를 훔친 제3 계정은 참가하지 못한다. 공격자의 정상 초대로 링크 전체를 바꿔도 그 발급자를 수신자가 trust하지 않으면 참가하지 못한다.

최초 파트너 확인은 한 번 필요하다. 상대 신원을 아무 정보 없이 판단하면서 링크 탈취를 막는 경험은 제공하지 않는다. 공격자가 이미 허용된 계정·기기·OS 또는 신뢰 서버를 장악한 경우까지 안전하다고 주장하지 않는다. 같은 OS 사용자로 무제한 shell/key 접근을 가진 프로세스를 CLI-only 설정으로 격리할 수도 없다.

3개 이상 세션의 방에서는 방장이 승인한 다른 멤버도 대화 상대다. 모든 guest 쌍이 서로 trust한 것은 아니다. 기본 2세션은 요청한 FE/BE 흐름에 맞춘 값이다.

## 7. 개발 시작 순서

T-00의 실제 Claude 수신 게이트부터 확인한다. 이어 인증/키 보호/초기 UX(T-01~03), 방/전달(T-04~05), sidecar/Mod(T-06~07)를 병렬로 보강한다. T-08의 중단·왕복 상한, T-09의 보안 회귀, T-10의 패키징·TLS·데이터 운영을 마치고 T-11에서 실제 두 개발자 파일럿을 통과시킨다.

Node 전송 테스트는 `npm test`, 데모는 `npm run demo`로 재현한다. 공식 plugin 명령과 mock/live 구분은 `docs/CLAUDE_ADAPTER.md`에 있다. 외부 이슈·PR·패키지 배포는 생성하지 않았다. 새 코드는 이 PoC용 구현이며 Reason Network 소스를 복사하지 않았다. 공개 배포 시 프로젝트 라이선스와 배포 메타데이터를 확정해야 한다.
