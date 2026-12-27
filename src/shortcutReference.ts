export type ShortcutGuide = {
  group: string;
  title: string;
  keys: string;
  context: string;
  keywords?: string;
  desktop?: boolean;
};

// These bindings belong to their individual controls, not the workspace dispatcher.
export const shortcutReference: readonly ShortcutGuide[] = [
  { group: "작업 공간", title: "작업 도구 사이에서 초점 이동", keys: "← / →", context: "상단 도구에서 이동한 뒤 Enter로 열기", keywords: "ArrowLeft ArrowRight 방향키" },
  { group: "작업 공간", title: "첫 도구 또는 마지막 도구로 이동", keys: "Home / End", context: "상단 작업 도구에 초점이 있을 때" },
  { group: "작업 공간", title: "명령 선택 후 실행", keys: "↑ / ↓ / Enter", context: "명령 팔레트 검색창에서 결과 선택", keywords: "ArrowUp ArrowDown 방향키" },
  { group: "탐색기", title: "검색 결과 이동과 열기", keys: "↑ / ↓ / Enter", context: "검색창에서 ↓로 첫 항목을 선택하고 Enter로 열기", keywords: "ArrowUp ArrowDown 방향키" },
  { group: "탐색기", title: "그룹과 폴더 탐색", keys: "← / →", context: "접기·펼치기 또는 상위 항목과 첫 하위 항목으로 이동", keywords: "ArrowLeft ArrowRight 방향키" },
  { group: "탐색기", title: "목록 처음과 끝으로 이동", keys: "Home / End", context: "표시 중인 첫 항목 또는 마지막 항목으로 이동" },
  { group: "탐색기", title: "검색창으로 돌아가기", keys: "Esc", context: "목록에서 검색창으로 이동하고 한 번 더 누르면 검색어 지우기", keywords: "Escape" },
  { group: "작업 공간", title: "전체 화면 전환", keys: "F11", context: "작업 공간과 분리한 터미널 창에서 각각 전환", keywords: "fullscreen", desktop: true },
  { group: "작업 공간", title: "분할 영역 크기 조절", keys: "← / → / ↑ / ↓", context: "작업 공간이나 터미널 분할선에서 너비 또는 높이 조절", keywords: "방향키 ArrowLeft ArrowRight ArrowUp ArrowDown", desktop: true },
  { group: "작업 공간", title: "분할선을 양 끝으로 이동", keys: "Home / End", context: "분할선에서 첫 영역을 최소 또는 최대 크기로 조절", desktop: true },

  { group: "탭 관리", title: "탭 사이에서 이동", keys: "← / →", context: "SQL·터미널 탭은 바로 전환, DB 연결 탭은 Enter로 열기", keywords: "ArrowLeft ArrowRight 방향키 데이터베이스", desktop: true },
  { group: "탭 관리", title: "첫 탭 또는 마지막 탭으로 이동", keys: "Home / End", context: "DB 연결·SQL 문서·터미널 탭 목록", desktop: true },
  { group: "탭 관리", title: "탭 순서 변경", keys: "Alt+← / Alt+→", context: "DB 연결·터미널에서 고정 상태가 같은 탭끼리 이동", keywords: "Alt+ArrowLeft Alt+ArrowRight 왼쪽 오른쪽", desktop: true },
  { group: "탭 관리", title: "탭 관리 메뉴 열기", keys: "Shift+F10", context: "DB 연결·터미널 탭에서 메뉴 키로도 열기", keywords: "컨텍스트 우클릭 ContextMenu 고정", desktop: true },
  { group: "탭 관리", title: "탭 닫기", keys: "Delete", context: "초점이 있는 DB 연결 탭 또는 SQL 문서 탭", keywords: "Del", desktop: true },

  { group: "SQL", title: "선택 영역 또는 문서 실행", keys: "Ctrl+Enter", context: "SQLite·PostgreSQL 스크립트에서 선택이 없으면 전체 실행", keywords: "쿼리 실행 postgres", desktop: true },
  { group: "SQL", title: "읽기 전용 쿼리 실행", keys: "Ctrl+Enter", context: "PostgreSQL 읽기 전용 조회에서 한 문장 실행", keywords: "쿼리 실행 postgres", desktop: true },
  { group: "SQL", title: "선택 영역 또는 현재 문장 실행", keys: "Ctrl+Enter", context: "MySQL·MariaDB 스크립트, Oracle·Snowflake 편집기", keywords: "쿼리 실행", desktop: true },
  { group: "SQL", title: "선택 영역 또는 현재 배치 실행", keys: "Ctrl+Enter", context: "SQL Server 편집기", keywords: "mssql 쿼리 실행", desktop: true },
  { group: "SQL", title: "현재 문장 실행", keys: "Ctrl+Shift+Enter", context: "SQLite·PostgreSQL에서 커서가 있는 문장만 실행", keywords: "쿼리 실행 postgres", desktop: true },
  { group: "SQL", title: "문서 전체 실행", keys: "Ctrl+Alt+Enter", context: "SQLite에서 선택 영역이 있어도 전체 실행", keywords: "쿼리 실행", desktop: true },
  { group: "SQL", title: "SQL 파일로 저장", keys: "Ctrl+S", context: "열린 SQL 문서의 편집 영역", keywords: "save", desktop: true },
  { group: "SQL", title: "SQL 서식 미리보기", keys: "Ctrl+Alt+F", context: "SQLite 편집기의 선택 영역 또는 문서 전체", keywords: "정렬 포맷 format", desktop: true },
  { group: "SQL", title: "별칭 변경", keys: "F2", context: "SQLite 편집기에서 별칭에 커서를 두고 사용", keywords: "rename alias", desktop: true },
  { group: "SQL", title: "정의 보기", keys: "F12", context: "SQLite 편집기의 테이블·별칭·열 이름", keywords: "definition", desktop: true },

  { group: "편집기", title: "텍스트 찾기", keys: "Ctrl+F", context: "SQL·원격 텍스트 등 코드 편집기", keywords: "검색 find", desktop: true },
  { group: "편집기", title: "찾아 바꾸기", keys: "Ctrl+H", context: "수정 가능한 코드 편집기", keywords: "찾기 치환 replace", desktop: true },
  { group: "편집기", title: "다음 또는 이전 일치 항목", keys: "F3 / Shift+F3", context: "편집기 찾기가 열려 있을 때", keywords: "검색", desktop: true },
  { group: "편집기", title: "자동 완성 목록 열기", keys: "Ctrl+Space", context: "자동 완성을 지원하는 편집기에서 커서 위치 기준", keywords: "자동완성 공백 스페이스 completion", desktop: true },
  { group: "편집기", title: "자동 완성 항목 삽입", keys: "Enter / Tab", context: "자동 완성 목록에서 ↑·↓로 고른 항목", keywords: "자동완성 ArrowUp ArrowDown", desktop: true },
  { group: "편집기", title: "찾기 또는 자동 완성 닫기", keys: "Esc", context: "코드 편집기에서 열린 목록이나 찾기 표시줄", keywords: "Escape 자동완성", desktop: true },

  { group: "데이터", title: "행 선택 또는 해제", keys: "Space", context: "SQLite·PostgreSQL의 행 선택 모드에서 체크박스에 초점을 둔 뒤 사용", keywords: "결과 표 그리드 grid 스페이스", desktop: true },
  { group: "데이터", title: "열 너비 조절", keys: "↑ / ↓", context: "열 설정에서 폭 입력값을 1px씩 변경", keywords: "그리드 grid ArrowUp ArrowDown", desktop: true },
  { group: "데이터", title: "Redis 명령 기록 탐색", keys: "↑ / ↓", context: "Redis 콘솔의 명령 입력란", keywords: "ArrowUp ArrowDown 이력", desktop: true },
  { group: "데이터", title: "Redis 명령어 자동 완성", keys: "Tab", context: "콘솔에서 일치하는 명령이 하나일 때", keywords: "자동완성", desktop: true },

  { group: "터미널", title: "선택 영역 복사", keys: "Ctrl+Shift+C", context: "터미널에서 선택한 텍스트를 클립보드에 복사", keywords: "copy", desktop: true },
  { group: "터미널", title: "클립보드 붙여넣기", keys: "Ctrl+Shift+V", context: "터미널 입력 시 여러 줄·민감한 내용·운영 환경은 확인 후 전송", keywords: "paste", desktop: true },
  { group: "터미널", title: "다음 또는 이전 출력 찾기", keys: "Enter / Shift+Enter", context: "터미널 출력 검색어 입력란", keywords: "스크롤백", desktop: true },
  { group: "터미널", title: "다른 앱에서 빠른 터미널 호출", keys: "Ctrl+Alt+T", context: "Windows에서 빠른 터미널의 전역 단축키를 켜면 앱 종료까지 사용", keywords: "팝업 트레이 global", desktop: true },

  { group: "파일 탐색", title: "현재 경로 선택", keys: "Ctrl+L", context: "로컬·원격 파일 창의 주소 입력란으로 이동", keywords: "SFTP 경로", desktop: true },
  { group: "파일 탐색", title: "뒤로 또는 앞으로 이동", keys: "Alt+← / Alt+→", context: "로컬·원격 파일 창에서 방문한 폴더 탐색", keywords: "SFTP Alt+ArrowLeft Alt+ArrowRight", desktop: true },
  { group: "파일 탐색", title: "이름 필터 지우기", keys: "Esc", context: "파일 창의 이름으로 찾기 입력란", keywords: "SFTP Escape 검색", desktop: true },
  { group: "파일 탐색", title: "원격 텍스트 저장", keys: "Ctrl+S", context: "SFTP 편집기에서 현재 모드에 따라 원격 파일 또는 초안 저장", keywords: "save", desktop: true },

  { group: "모델", title: "관계도 항목 이동", keys: "← / → / ↑ / ↓", context: "배치 편집 중 Shift를 함께 누르면 다섯 배씩 이동", keywords: "ERD 방향키 ArrowLeft ArrowRight ArrowUp ArrowDown", desktop: true },
];
