# Peer PoC 검증 기록과 실사용 게이트

검증일: **2026-12-03 (Asia/Seoul)**. 환경: Linux, Node.js **24.22.3**, npm **11.19.1**, `ws` **8.23.1**, 공식 Claude Code CLI **2.1.334**.

이 문서는 현재 패키지의 실행 증거와 남은 작업을 기록한다. `PRD.md`는 목표 요구사항이며, 그 모든 항목이 이미 구현됐다는 뜻은 아니다. 실제 두 Claude의 기능 개발 성공이나 프로덕션 보안 인증으로 이 결과를 표현하지 않는다.

## 1. 수행한 검증

| 검증 | 결과 | 증명 범위 |
| --- | --- | --- |
| `npm test` | **30/30 PASS** | 서버 18개 + 클라이언트/bridge/Mod harness 12개. 실제 localhost WS·SQLite, mock GitHub/Claude 사용 |
| `npm run demo` | **PASS**, 9개 확인 항목 | 링크 탈취 거절, 의도한 참가자 입장, 질문/답변, 수신만으로 ACK 금지, dedupe, 재접속, 정원 유지, 강퇴 |
| `claude plugin validate ./plugin` | **core validation PASS, 경고 있음** | manifest/Mod 정적 분석. marketplace 제출 허가는 아님 |
| plugin 폴더에서 `claude plugin test` | **5/5 PASS** | 공식 offline runner의 host/process stub 시험. 실제 모델 호출 없음 |
| 실제 GitHub 두 계정 로그인 | **미수행** | OAuth 앱과 두 사람의 계정 확인 필요 |
| 실제 두 Claude 자동 요청·응답 | **미수행** | 로그인한 두 Claude, 두 workspace, 실제 도구 권한/host lifecycle 필요 |
| 공개 서버·TLS 운영 | **미수행** | 배포·영속 volume·TLS·관측·복구 검증 필요 |

테스트 fixture는 실제 GitHub identity를 대체하지 않는다. demo에서 입력 수락과 답변을 스크립트로 만드는 부분은 실제 Claude 실행의 증거가 아니다. 공식 offline runner도 모델을 호출하지 않는다.

원본 패키지에는 실행 로그와 체크섬이 포함돼 있다. 이 저장소에서는 위 명령과 GitHub Actions에서 검증을 재현할 수 있다.

## 2. 서버 18개 시험의 내용

1. Ed25519 식별자와 domain-separated tuple 서명; 잘못된 key 형식 거절.
2. fixture 인증의 loopback/명시적 모드 제한과 DB 인증 출처 분리.
3. 다른 기기키, 이전 connection challenge 재생의 인증 거절.
4. 기기·대화 키의 다른 계정/기기/conversation 재바인딩 거절.
5. 잘못된 수신자와 상호 issuer trust 미충족이 초대를 소비하지 않음.
6. 변조·만료·회수 초대 거절, 같은 초대·같은 대화만 재시도 성공.
7. 마지막 자리의 동시 가입 원자성; 방장 포함 정원과 실패 초대 미소비.
8. 발신 권한, 영속 dedupe, 수신 대화 결합 ACK.
9. 방 안의 다른 유효 멤버도 타인의 targeted delivery에 ACK할 수 없음.
10. 재접속으로 자리 보존·pending push; 이전 close가 새 연결을 제거하지 않음.
11. kick 후 pending 취소; duplicate·reconnect·old invite로 권한 복구 금지.
12. 닫히거나 만료된 방의 delivery/ACK 차단.
13. 동일 계정의 여러 대화 중 지정한 한 대화만 철회.
14. UTF-8 본문과 WS frame 크기 제한.
15. 방별 분당 전송량 영속 제한; retry 예외와 window reset.
16. pending/방 저장량 제한; 실패 시 부분 delivery를 남기지 않음.
17. SQLite 재시작 후 identity·membership·dedupe·inbox 유지.
18. mock GitHub provider의 device flow 소유, 기기 서명, polling, provider 계정 binding, token 비노출.

인증 challenge의 실제 deadline 경계 전체, GitHub provider 오류 조합 전체, 프로세스 강제 종료 타이밍 전체를 모두 시험한 것은 아니다. 자동 시험 목록을 전체 공격 표면의 보안 증명으로 확대하지 않는다.

## 3. 클라이언트·Mod 검증

Node 12개 시험은 고정 origin/초대 parser, private key 원자적 생성과 대화별 분리, 실제 서명 WS 연결, 소켓 수신 미ACK, 중복 전송, receiver 교체의 terminal 처리, 로컬 IPC capability·exact conversation, trust RPC 비노출, 철회된 대기 메시지 제거, mock enrollment, Mod opt-in/idle/Stop/clear/drop을 확인한다.

공식 runner 5개 시험은 interactive 도구 등록, headless 비등록, subagent의 부모 대화 사용 거절, plugin-origin prompt가 Stop을 해제하지 않음, 공식 process 필드를 통한 Mod dispatch를 확인한다. 테스트 host는 stub이며 실제 Claude의 permission prompt, busy/idle 전환, 다른 Mod와의 상호작용을 모두 재현하지 않는다.

최종 코드는 여섯 도구를 `tool.run`에서 처리해 정상 permission check를 유지한다. `tool.call`로 검사 전에 결과를 반환하지 않는다. 공식 offline 시험은 이미 허용된 tool.run을 dispatch하므로 실제 승인 dialog의 동작까지 증명하지는 않는다. 이 변경 후 전체 검증을 다시 실행했다.

`handed_to_host`는 공식 `prompt.submit`의 non-drop 수락 뒤에만 보낸다. 입력이 host queue에 있을 수 있으므로 모델 시작·읽음·이해·완료를 뜻하지 않는다. 수락 직후 ACK 저장 전 crash에서 중복이 남을 수 있다.

정적 validator는 게시용 `LICENSE` 부재를 directory 제출 거절 사유로 보고하고, author/icon/network host 선언·marketplace 설치 안내 등의 보강을 요구하거나 권고한다. core validation 성공과 marketplace 승인·공개 패키지 출시를 구분한다. 라이선스를 임의로 정하거나 외부 마켓플레이스에 제출하지 않았다.

## 4. 구현됨과 아직 필요한 것

| 영역 | 이번 패키지 | 실사용 전 남은 조건 / 티켓 |
| --- | --- | --- |
| 계정 등록 | server-owned device flow, 기기 서명, provider mock | 실제 OAuth 앱의 성공/거절/만료 확인 — T-01 |
| 기기·대화 identity | Ed25519 키, 변경 불가 소유 관계, private files | OS keychain/지원 OS 보호, 사용자용 기기 회수, 즉시 WS 차단, 30일 재인증 — T-02 |
| 파트너 설정 | CLI login/trust와 fixed numeric ID | `/peer` 설정, @handle/별칭, 신뢰 해제 시 기존 방 회수 — T-03 |
| 초대/정원 | 지정 수신자, 상호 trust, 15분 초대, 원자적 정원 | 개별 초대 철회 UX/API, 참가 이벤트·오류 UX — T-04 |
| 메시지 | 저장·send dedupe·inbox·exact ACK | 안정적인 tool request ID→clientMessageId 영속 연결, 발신자 전달상태 UI — T-05 |
| 재접속 | 같은 대화 키, pending push, stale close 보호 | terminal 인증 오류 정책·jitter, full process resume의 UX, crash 복구 — T-06 |
| Claude 연결 | 공식 Mod, 대화별 sidecar, Stop/clear harness | 실제 host 검증, 권한 동작, 사용자 pause/leave/kick/close 제어 — T-07 |
| 자동 협업 | 짧은 송수신 규칙, 본문/frame/rate/queue 상한 | 양방향 합산 자동 메시지 20개 후 pause, 새 thread 우회 금지, 재개 UX — T-08 |
| 보안 회귀 | 의미 있는 적대적 시험과 독립 소스 검토 | 실제 환경에서 권한·중단·복구·피싱·credential 노출 회귀 — T-09 |
| 설치/운영 | Node package, 개발용 plugin-dir 실행 | runtime 동봉/설치, TLS, 업데이트, 백업/복구, 원문 삭제, 배포 metadata — T-10 |
| 사용자 흐름 | 로컬 scripted demo | 실제 FE/BE 기능 개발 왕복과 편의성 측정 — T-11 |

`room.limit/kick/leave/close`는 서버와 bridge 프로토콜에 있지만 현재 여섯 Mod 도구와 human CLI에는 관리 진입점이 없다. PoC의 protocol 검증과 실제 사용자가 즉시 끊을 수 있는 UX를 혼동하지 않는다. 실사용 전 T-07에서 이 경로를 완성한다.

`trust.remove`는 현재 향후 초대/참가만 막고 기존 방의 send/ACK를 막지 않는다. 7일 방 만료는 접근 차단이며 SQLite/WAL/백업의 원문 삭제를 수행하지 않는다. 이미 성공한 같은 초대·같은 대화의 retry는 초대의 15분이 지나도 방과 membership이 유효하면 기존 성공을 반환할 수 있다.

## 5. 현재 구현한 한도

| 항목 | 구현값 |
| --- | --- |
| 방 정원 | owner 포함 2~8, 기본 2 |
| 새 초대 유효기간 | 최대 15분, 방 만료를 넘지 않음 |
| 방 유효기간 | 생성 후 7일 |
| 방당 새 메시지 | 30개/분; 같은 ID의 유효 retry는 별도 저장 안 함 |
| 수신 대화의 pending | 최대 256개 |
| 방의 저장 메시지 | 최대 1000개; 만료 청소 미구현 |
| owner conversation의 열린 방 | 최대 32개; 계정 전체 quota와 다름 |
| 기기의 등록 conversation | 최대 1024개 |
| 방의 활성 미사용 초대 | 최대 64개 |
| 본문 / frame | 8192 UTF-8 bytes / 32 KiB |

이 값들은 테스트용·초기 운영 방어선이다. 디스크 전체 quota, 모델 비용 상한, 의미적인 대화 종료를 보장하지 않는다. 목표로 적은 20개 자동 메시지 상한·30일 기기 재인증·종료 후 24시간 내 삭제는 현재 구현값에 포함하지 않는다.

## 6. 검토에서 수정한 문제

- Fixture 계정을 저장한 DB를 GitHub 모드로 다시 열어 가짜 계정을 재사용할 수 있던 경계를 차단했다. DB의 인증 모드를 영속 고정하고 출처 불명 기존 identity DB도 거절한다.
- 중복 전송의 과거 recipient 목록으로 강퇴 후 메시지를 다시 push할 수 있는 경계를 차단했다. duplicate는 재방송하지 않고 현재 승인된 inbox에서만 전송한다.
- offline pending/방 메시지 저장량 상한을 넣었다.
- 두 receiver가 같은 대화 키를 사용하며 서로 재접속으로 쫓아내는 경쟁을 terminal close 처리로 차단했다.
- 동시 최초 키 생성에서 부분 JSON을 읽지 않도록 완전히 기록한 파일을 원자적으로 게시한다.
- Stop의 즉시 pause, plugin-origin 자동 재개 금지, clear의 이전 receiver 무효화, host drop 미ACK를 검증했다.

독립 소스 검토에서 남은 P0 소스 결함을 발견하지 못했다는 결과는 무결점 보증이 아니다. 실제 host/OAuth/TLS 및 미구현 운영 통제가 남는다.

## 7. 실제 두 개발자 시험 절차

1. 고정 HTTPS origin과 영속 DB를 가진 한 서버를 준비하고 fixture 모드가 아닌지 확인한다.
2. FE와 BE가 실제 GitHub 계정으로 각각 기기를 등록하고 서로를 한 번 trust한다.
3. 두 컴퓨터의 각 프로젝트에서 검증 대상 버전 Claude를 plugin-dir로 시작한다. 지원되지 않는 권한 우회 flag를 사용하지 않는다.
4. FE가 정원 2의 방과 BE용 초대를 생성하고 BE가 링크로 참가한다.
5. FE가 API 계약을 물으면 BE가 자기 코드를 확인해 답하고 FE가 구현에 반영하는지 관찰한다. 메시지마다 사람이 입력하지 않아야 한다.
6. 다른 계정의 동일 링크 참가, 같은 계정의 다른 Claude 창, 단절/재접속, Stop, clear, leave/kick/close를 확인한다.
7. tool permission과 조직 정책상 필요한 초기/민감 작업 승인, 프로세스 resume 후 receiver 재개를 기록한다. 이를 숨겨 무조건 무승인 자동화라고 표현하지 않는다.
8. 원문·초대·token을 제거한 증거, 지연 측정, 실패 이유, 정확한 버전·OS를 남긴다.

성공 기준: 초기 연결 이후 FE↔BE에 적어도 두 번의 유용한 요청/응답이 이어지고 실제 기능 코드·테스트에 반영되며, 권한 없는 계정/다른 대화의 메시지 접근과 사용자 중단 후 자동 재개가 없어야 한다. 자동 메시지 상한과 사용자 긴급 종료도 구현·검증되어야 내부 파일럿을 통과한다.

## 8. 재현 명령과 배포 판정

```bash
npm ci
npm test
npm run demo
claude plugin validate ./plugin
cd plugin
claude plugin test
```

공식 CLI가 없는 컴퓨터에서는 앞의 Node 시험/데모만 실행할 수 있다. Claude CLI 검증은 login 없이 실행했으며 라이브 모델 시험이 아니다. 정확한 환경별 실행 경로와 API 근거는 `docs/CLAUDE_ADAPTER.md`에 있다.

판정: **G0 로컬 protocol PoC 통과. G1은 정적·mock/offline 부분 통과, 실제 host 확인 대기. G2 실제 두 개발자와 G3 실사용 운영은 대기.** 외부 이슈/PR 생성, 공개 서버 배포, marketplace 게시, 실제 계정 로그인은 수행하지 않았다.
