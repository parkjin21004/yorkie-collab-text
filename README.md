# Yorkie Collab Text

Yorkie Text CRDT(`@yorkie-js/sdk`)와 Next.js 기반 실시간 다중 세션 협업 텍스트 에디터입니다.

## 주요 기능

- **CRDT 기반 동시 편집 (`yorkie.Text`)**: 여러 세션에서 동시에 입력·삭제·붙여넣기를 해도 문자열 덮어쓰기나 깨짐 없이 결정적으로 병합됩니다.
- **정확한 커서 및 선택 영역 유지**:
  - 비제어(uncontrolled) `<textarea>` 동기화로 원격 변경 시 커서가 문서 끝으로 튀는 현상을 방지합니다.
  - Yorkie `EditOpInfo` 연산 단위로 커서 위치, 선택 범위, 선택 방향(`forward`/`backward`) 및 스크롤 위치를 동기적으로 보정합니다.
  - 한글/CJK IME 조합 중 원격 변경이 도착해도 조합을 끊지 않고, 조합 완료 시점에 원격 변경과 병합합니다.
  - 이모지 등 UTF-16 서로게이트 페어를 분리하지 않고 원자적으로 편집합니다.
- **실시간 참여자 및 원격 커서 표시**: 접속 중인 참여자 목록, 닉네임 변경, 각 참여자의 실시간 커서·선택 영역 오버레이, 연결/동기화 상태를 표시합니다.
- **협업 안전 실행 취소/다시 실행**: `Cmd/Ctrl+Z`, `Cmd/Ctrl+Shift+Z`로 다른 사용자의 편집을 건드리지 않고 내 편집만 되돌릴 수 있습니다.
- **편의 기능**: 랜덤 문서 생성, 문서 키 유효성 검증, 최근 연 문서 목록, URL/내용 복사, `.txt` 다운로드.

## 시작하기

1. 환경 변수 설정 (`.env.example` 참고):

```bash
cp .env.example .env.local
```

`.env.local`에 `YORKIE_API_KEY`(또는 `NEXT_PUBLIC_YORKIE_API_KEY`)와 필요 시 `YORKIE_RPC_ADDR`를 입력합니다.

2. 의존성 설치 및 개발 서버 실행:

```bash
npm ci
npm run dev
```

3. 브라우저에서 [http://localhost:3000](http://localhost:3000)을 열고 문서를 생성한 뒤, 같은 URL을 여러 탭에 열어 동시 편집을 테스트해 보세요.

## 테스트 및 검증

```bash
npm test
npm run lint
npm run build
```
