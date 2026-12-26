export const editEngines = { sqlite: "SQLite", postgres: "PostgreSQL", mysql: "MySQL", mariadb: "MariaDB" };
export const editStates = {
  running: "실행 중", committing: "커밋 중", committed: "커밋 완료", rejected: "시작 전 중단",
  rolled_back: "롤백 완료", aborted: "처리 중단", unknown: "커밋 미확정",
};
const operations: Record<string, string> = {
  "sqlite.cell.update": "셀 변경", "sqlite.row.update": "행 변경", "sqlite.grid.update": "여러 행 변경",
  "postgres.edit.cell": "셀 변경", "postgres.edit.row": "행 변경", "postgres.edit.grid": "여러 행 변경",
  "mysql.grid.update": "행 변경", "postgres.transfer.sqlite.create": "테이블 생성 및 전송",
  "postgres.transfer.sqlite": "SQLite 데이터 전송",
};
const rowActions: Record<string, string> = {
  insert: "행 추가", delete: "행 삭제", paste: "붙여넣기", import: "파일 가져오기",
};
const issues: Record<string, [string, string]> = {
  constraint: ["제약조건 위반", "기본 키와 고유 키의 중복, 참조하는 행, 필수 열과 CHECK 조건을 확인하세요."],
  type: ["값 형식 또는 범위 오류", "열의 자료형과 길이, 입력값의 범위를 확인하세요."],
  conflict: ["원본 변경 감지", "최신 행을 다시 조회해 변경된 내용을 비교하세요."],
  stale: ["원본 또는 편집 권한 변경", "최신 행과 현재 연결의 편집 권한을 다시 확인하세요."],
  locked: ["잠금 또는 동시 작업 충돌", "다른 트랜잭션이 끝난 뒤 최신 행을 다시 조회하세요."],
  deadlock: ["교착 상태", "같은 행을 변경하는 작업의 처리 순서를 맞추고 최신 데이터를 조회하세요."],
  permission: ["쓰기 권한 없음", "연결의 읽기 전용 설정과 테이블의 쓰기 권한을 확인하세요."],
  connection: ["연결 오류", "연결을 복구한 뒤 실제 저장된 값을 확인하세요."],
  timeout: ["시간 초과", "잠금 상태와 연결을 확인하고 한 번에 변경할 행 수를 줄여 보세요."],
  other: ["변경 중단", "연결과 테이블 구조, 최신 행을 확인하세요."],
};

export type EditStatement = { sql: string; first_row: number; rows: number; repetitions: number; truncated: boolean };
export type EditEntry = {
  id: string; started_at: number; elapsed_ms: number; engine: keyof typeof editEngines;
  profile_id: string; environment: string; table: string; operation: string; status: keyof typeof editStates;
  planned_rows: number; affected_rows: number | null; transaction_started: boolean; commit_attempted: boolean;
  first_row: number | null; row_count: number; issue: string | null; statements: EditStatement[]; omitted: number;
};
export function editAction(operation: string) {
  return operations[operation] ?? rowActions[operation.split(".").at(-1)!] ?? operation;
}
export function editActive(entry: EditEntry) {
  return entry.status === "running" || entry.status === "committing";
}

export function editGuidance(entry: EditEntry) {
  const [title, help] = issues[entry.issue ?? "other"] ?? issues.other;
  switch (entry.status) {
    case "running": return { title: entry.transaction_started ? "트랜잭션 진행 중" : "실행 준비 중",
      help: "적용 결과를 기다리고 있습니다. 같은 작업을 다시 실행하지 마세요." };
    case "committing": return { title: "커밋 응답 대기 중", help: "서버의 처리 결과가 확인될 때까지 다시 실행하지 마세요." };
    case "committed": return { title: "커밋 완료", help: "트랜잭션이 종료되어 이 변경을 롤백할 수 없습니다." };
    case "unknown": return { title: "커밋 결과를 확인할 수 없습니다", help: "저장됐을 수 있습니다. 다시 실행하기 전에 원본을 조회해 반영된 행을 확인하세요." };
    case "aborted": return { title, help: "롤백 응답을 확인하지 못했습니다. 재시도 전에 원본을 조회해 적용 여부를 확인하세요." };
    case "rejected": return { title, help: "쓰기 트랜잭션을 시작하지 못했습니다. " + help };
    case "rolled_back": return { title, help: help + (entry.planned_rows > 1
      ? " 이전 행까지 모두 롤백됐습니다. 수정 후 전체 범위를 다시 검토하세요."
      : " 원인을 해결한 뒤 해당 행을 다시 편집하세요.") };
  }
}

export function editRange(first: number, count: number) {
  return count <= 1 ? first.toLocaleString("ko-KR") + "번째 행"
    : first.toLocaleString("ko-KR") + "–" + (first + count - 1).toLocaleString("ko-KR") + "번째 행";
}

export function filterEdits(entries: EditEntry[], names: Map<string, string>, query: string, engine: string, result: string) {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return entries.filter(entry => {
    if (engine && entry.engine !== engine) return false;
    if (result === "attention" ? editActive(entry) || entry.status === "committed" : result && result !== entry.status) return false;
    const text = [entry.table, names.get(entry.profile_id) ?? entry.profile_id, editEngines[entry.engine],
      entry.environment, editAction(entry.operation), editStates[entry.status]].join(" ").toLowerCase();
    return terms.every(term => text.includes(term));
  });
}
