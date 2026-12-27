"""Generate a conservative requirements inventory from the checked-in spec."""
import csv
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SPEC = ROOT / "StackPort_Functional_Spec_KO.md"
OUTPUT = ROOT / "docs" / "requirements.csv"

# Evidence covers only the stated subset, never the full requirement.
PARTIAL = {
    "SP-BI-001": "관계형 결과 표의 현재 페이지·선택 행 분석, SQLite 테이블·뷰·저장 SQL 템플릿의 원본 참조 등록과 재조회",
    "SP-BI-002": "화면 복사본·SQLite 원본 조회·현재 창의 선택적 메모리 캐시를 구분하고 조회 시각·시간대·만료 표시",
    "SP-BI-003": "세로·가로 막대, 롤리팝, 표, KPI, 선, 영역, 폭포, 파레토, 깔때기, 원형, 도넛, 트리맵, 레이더, 히스토그램, 상자그림, 범위, 산점도, 버블, 히트맵, 오프라인 지도 21종",
    "SP-BI-004": "차트 종류별 제목·그룹·두 축·측정값·집계·단위·색상·정렬·그룹 또는 구간 수·값 레이블·범례·격자선·툴팁 설정과 저장 및 내보내기",
    "SP-BI-005": "원본과 앞선 계산 필드를 조합해 사칙연산, 숫자 조건 분류, 날짜 묶기, 형식 변환과 그룹별 집계를 정의하고 미리보기·편집·저장·재계산",
    "SP-BI-006": "탭 8개와 페이지별 차트 1~6개, 페이지 이름·복제·삭제·순서 변경, 드래그와 키보드로 차트 재배치, 페이지 간 이동과 반응형 정렬",
    "SP-BI-007": "그룹·좌표 쌍·히스토그램 구간의 Ctrl 다중 선택, Shift 연속 범위 선택과 공통 필터 조합, 집계표와 원본 행 탐색",
    "SP-BI-008": "서버 등 열별 값 검색·다중 선택, 날짜와 숫자의 양끝 입력·슬라이더, 조건 조합과 예상 행 수, 필터 이름 및 방식 복원",
    "SP-BI-009": "SQLite 수동·자동 갱신과 화면 복귀 시 지연 처리, 실패·취소·시간 초과 구분, 발표 중에도 오래된 결과 표시",
    "SP-BI-010": "보기 모드의 F11 전체 화면, 탭·버튼·키보드 이동, 5초~1분 자동 전환과 필터 편집·검증·내보내기 중 대기",
    "SP-BI-011": "저장한 SQLite 원본의 현재 Windows 계정 읽기 권한과 승인된 PDF·PNG 공유 방식 안내, 연결 변경 시 재확인 및 누락된 파일 복원 후 재조회",
    "SP-BI-012": "SQLite 시간·결과 예산·행·열 제한, 창별 요청 병합, 캐시 만료, 최근 8건·스캔·정렬·SQLite 실행 시간 진단",
    "SP-BI-013": "차트 PNG·SVG, 대시보드 현재 탭 PNG 및 현재·전체·선택 탭 A4 가로 PDF, 표시 그룹과 두 축·구간별 행 수·사분위수·수염·이상치 수의 CSV·XLSX 집계표",
    "SP-BI-014": "로컬 프로젝트별 대시보드 페이지·계산 규칙 생성·검색·버전 추가·이전 버전 열기·복사·삭제, 페이지별 미리보기, 조회 데이터·SQL·매개변수·필터 값 제외",
    "SP-BI-015": "마스킹 열 제외, SQLite 매개변수 바인딩 재사용, CSV·XLSX 수식 보호 및 SVG·PDF 도형 검증",
    "SP-BI-016": "공통 필터·시간대·집계 및 제외 행 수 확인, 그룹·좌표 쌍·구간별 원본 행 검토와 분포 통계",
    "SP-AT-020": "Windows SQLite 원본 SQL과 연속 계산·월별 합계·지점별 집계·날짜·큰 정수·서버 필터·갱신·CSV·XLSX 대조, SVG 21종과 마스킹·PNG·여러 탭 PDF의 제목과 집계·저장 후 복원 검증",
    "SP-BK-012": "Windows SQLite·PostgreSQL·MySQL·MariaDB·Redis·MongoDB 저장 폴더·파일 이름 규칙과 미리보기·보존 만료일·용량 확인, 단발·반복 예약, 최대 실행 시간·실행 취소·예약 중지·즉시 실행·이력·만료 파일 삭제, PostgreSQL 직접 TLS 또는 검토한 로컬 SSH 경로, Redis 단독 서버 전체 논리 DB의 RDB 백업과 MongoDB 데이터베이스 압축 아카이브, SQL Server 서버 디스크의 검증된 COPY_ONLY 백업 계획·세트 이력, Oracle 스키마 Data Pump 예약 덤프와 SHA-256 검증",
    "SP-AU-001": "앱에 저장된 SQLite·PostgreSQL·MySQL·MariaDB·Redis·MongoDB·SQL Server·Oracle 연결의 검증된 백업 및 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 데이터 사전 생성을 수동 또는 예약 실행",
    "SP-AU-003": "SQLite·PostgreSQL·MySQL·MariaDB·Redis·MongoDB·SQL Server·Oracle 백업 및 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 데이터 사전의 단발·분 간격 반복, IANA 시간대를 지정한 5필드 cron, 서머타임과 제외 날짜 처리, 제외·밀린 예약 이력",
    "SP-AU-004": "백업 단계별 연결과 성공·실패 분기, 순환 검증, 순차·병렬 실행, 접두어 직접 입력과 선행 실행 ID 전달, 백업 파일 출력 이력, 템플릿과 재개",
    "SP-AU-005": "백업 접두어 일반 변수의 Windows 사용자 환경·작업 공간·배치 우선순위와 재개, 배치 알림 인증 토큰의 Windows 자격 증명 관리자 저장",
    "SP-AU-006": "작업 공간별 백업 동시 실행 한도 1~4개와 동일 연결 중복 차단, 계획별 0~5회·1~1,440분 재시도, 배치의 안전한 확정 실패 재시도와 시도 이력, 지원 DB의 실행 시간 제한·취소, SQL Server·Oracle의 결과 미확인 시 계획 중지, SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 데이터 사전의 동시 실행 차단과 파일 게시 전 취소",
    "SP-AU-007": "Windows 앱이 실행 중일 때 SQLite·PostgreSQL·MySQL·MariaDB·Redis·MongoDB·SQL Server·Oracle 백업 및 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 데이터 사전 예약을 처리하고, 앱이 닫힌 동안 지난 예약을 다음 실행에서 한 번 처리",
    "SP-AU-008": "SQLite·PostgreSQL·MySQL·MariaDB·Redis·MongoDB·SQL Server·Oracle 백업의 상태·예정 및 시작 시각·실행 시간·파일 크기·원인, SQL Server 백업 세트와 Oracle 덤프 세트 ID, SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 데이터 사전 예약·수동 실행의 상태와 출력 파일 이력",
    "SP-AU-009": "Windows 상태 표시줄의 예약 백업 결과 알림, 작업 공간별 배치 Webhook·SMTP 이메일, 전송 이력과 선택 가능한 결과 요약 JSON 첨부",
    "SP-AU-017": "배치 Webhook 토큰과 SMTP 암호의 Windows 보관, 설정 조회·이력에서 비밀값 제외, 본문과 첨부에 허용된 결과 필드만 전송, 리디렉션·평문 SMTP 차단",
    "SP-AU-010": "데스크톱과 Windows CLI에서 서로 다른 프로젝트의 저장된 백업 계획을 순차 실행, 항목별 검토 버전·실행 ID·결과 및 부분 성공 기록, 중단과 실행 프로세스 종료 시 남은 항목 건너뛰기",
    "SP-AU-011": "백업 배치 템플릿의 데스크톱·CLI 저장, 이름 검색, 버전 이력·비교·복제, JSON 가져오기·내보내기, 가져온 구성과 변경된 계획의 검토",
    "SP-AU-013": "백업 배치의 항목별 체크포인트와 미실행 항목 재개, 안전한 재시도와 마지막 결과에 따른 분기, 시도 이력과 계획 버전 보존",
    "SP-AU-012": "백업 계획 초안의 예약·저장 권한·원본 연결·용량 검증, DB 엔진별 도구와 백업 권한 확인, 다음 달력 일정 미리보기와 즉시 백업, 데스크톱·CLI에서 배치 순서·실행 조건·예상 저장 경로를 읽기 전용으로 검증",
    "SP-AU-015": "백업 계획·배치의 Windows 로컬 CLI와 승인된 루프백 HTTP 시작·조회·중단, 프로젝트별 배치 접수 및 단계 실행 직전 재승인, 작업 공간·프로젝트에 묶인 토큰의 발급·만료·회수와 감사 기록",
    "SP-AU-016": "SQLite·PostgreSQL·MySQL·MariaDB·Redis·MongoDB 백업 계획의 파일별 보존 만료일, 검토한 만료 파일 삭제와 결과 이력",
    "SP-AT-017": "Windows SQLite·PostgreSQL 달력 예약 실행·중지, SQLite 미리보기·재시작 후 지난 예약 실행, 두 엔진의 실패 알림·재시도, PostgreSQL 복원·SSH 경로 검증, Redis TLS 예약 실행·중지와 RDB 격리 복원, MongoDB TLS 예약과 별도 데이터베이스 복원, SQL Server TLS 예약·즉시 실행과 예약 백업 세트 복원, Oracle 예약·즉시 실행과 예약 덤프의 별도 스키마 복원",
    "SP-UI-001": "프로젝트 관리 메뉴에서 이름 변경·복제·보관·재활성화·삭제, 프로젝트별 데이터베이스 하위 폴더와 연결 배치 및 복제",
    "SP-UI-002": "통합 데이터베이스 목록의 폴더·경로 검색·엔진과 환경 필터, 9종 DBMS의 연결 양식 8개와 주소로 빠른 연결, SSH 연결과 열린 터미널·원격 파일 세션 이동, SQLite 객체 탐색 및 PostgreSQL 검색 결과에서 테이블·뷰 열기, 프로젝트 항목에서 모델·대시보드·SQL 템플릿·백업 계획 열기",
    "SP-UI-003": "개별·그룹으로 연 DB 연결별 탭과 세션 유지·종료, DB 탭 고정·순서 변경·최근 닫은 탭 다시 열기·고정하지 않은 탭 일괄 닫기, 연결별 SQL 다중 탭, Windows 터미널 탭 전환·고정·순서 변경·복제·최근 닫은 탭 다시 열기·고정하지 않은 탭 일괄 닫기, 터미널·RDP 세션 수 표시",
    "SP-UI-004": "도구 간 좌우·상하 및 최대 네 영역 분할·크기 조절, 터미널 탭 간 2·3·4분할, 영역별 교체·확대·복귀와 비율 복원",
    "SP-UI-005": "Windows 터미널 탭의 독립 창 분리·포커스 이동·재결합, 원래 탭과 분리 창의 세션·출력 유지, 창별 F11 전체 화면. 다른 도구 탭의 독립 창 분리는 미구현",
    "SP-AT-004": "Windows에서 실행 중인 터미널의 분할·크기 조절·확대·교체·창 분리와 복귀·동시 입력·종료, 분리 창의 SSH 재연결과 이전 입력 차단, SFTP 경로 분리, 프로세스 재시작 후 영역 복원",
    "SP-UI-006": "탐색기와 명령 팔레트에서 연결·열린 세션·즐겨찾기·SQL 템플릿·모델·대시보드·백업 계획의 표시 정보 검색, 탐색기의 SQLite·PostgreSQL 객체 검색, DB 등록 시 한글 별칭·기본 포트 검색, 명령 팔레트에서 폴더 경로·조회 조건·감사 기록과 활성 DB의 테이블·뷰·MongoDB 컬렉션·Redis 키 이름 검색",
    "SP-UI-007": "Ctrl+Shift+P 명령 팔레트, 도구·프로젝트·저장 연결·열린 터미널과 파일 세션·즐겨찾기·SQL 템플릿·데이터 모델·개별 대시보드·백업 계획·저장된 조회 조건·감사 기록·DB 객체·Redis 키 열기와 최근 명령 우선 표시",
    "SP-UI-008": "Windows 상단·단축키에서 SSH·SFTP·FTP·FTPS·RDP 및 9종 DBMS 주소·SQLite 경로 판별, 프로젝트의 저장 연결 재사용, 새 대상 양식 채우기와 SSH 등록, 파일 연결의 원격 시작 폴더 열기",
    "SP-UI-009": "명세 9종 DB·SSH 연결, 관계형 테이블·뷰, MongoDB 컬렉션·뷰, 연결 폴더·SQL 템플릿·로컬 SQL 파일·저장된 조회 조건·백업 계획과 배치 템플릿을 개인 또는 프로젝트 범위로 고정하고 탐색기·명령 팔레트에서 열기, 복제 가능한 프로젝트 즐겨찾기 재매핑",
    "SP-UI-010": "프로젝트별 가상 그룹 만들기·이름 변경·삭제, DB·SSH 연결과 지원 DB 객체의 다중 그룹 분류 및 탐색기 검색·다시 열기, 프로젝트 복제 시 그룹과 멤버 재매핑",
    "SP-UI-011": "프로젝트·SQLite 작업, SFTP 파일 작업, SSH·PostgreSQL 연결 및 호스트 키 기록, 작업 공간 SQLite·PostgreSQL 백업 이력의 프로젝트·상태·실행 방식 필터와 계획 재실행",
    "SP-UI-012": "재시작 후 마지막 프로젝트·DB 및 터미널 탭의 순서와 고정·선택 상태·도구 배치·분할 크기·탐색기 상태 복원, 원격 DB와 저장된 SSH·파일 전용 SFTP의 수동 재접속, SSH 경유 순서와 SFTP 연동 선택 복원, 로컬 셸 수동 재시작, 복원을 선택한 RDP와 파일로 저장한 SQL 탭의 수동 다시 열기",
    "SP-UI-013": "DB·SSH 다중 선택, 선택 목록과 가상 그룹의 DB 연결 탭·세션 유지와 SSH 순차 접속, DB·SSH 이름 일괄 편집, DB 일괄 폴더 이동·저장 백업 실행, 종류별 JSON 내보내기, 개별·전체 영향 미리보기와 연결 삭제",
    "SP-UI-014": "원격 DB 탭별 연결과 쿼리·SQL 파일 실행 상태, 터미널 새 출력·재연결·종료와 파일 연결 구분, 하단 상태 표시줄과 작업 현황에서 도구·세션으로 이동",
    "SP-UI-018": "프로젝트·SSH·DB 연결·SQL 템플릿·데이터 모델·대시보드·백업 계획의 로컬 링크, DB·SSH 탭에서 링크 만들기, Windows 바로가기 파일, 선택적 사용자별 URL 연결과 데스크톱 앱 실행 인수",
    "SP-UI-019": "SQL 탭·모델 문서·SFTP 편집기와 앱을 닫을 때 미저장 변경 확인, 파일 또는 모델 버전 저장, 초안 보관과 복구",
    "SP-UI-015": "라이트·다크·시스템 테마, 터미널 글꼴·크기·색상표 미리보기, 컴팩트 밀도, 분할·초안·터미널을 유지하는 집중 모드, 탐색기 펼치기·접기, 도구 모음 순서·표시 설정",
    "SP-UI-016": "작업 공간·도구 전환·터미널 단축키의 충돌 확인·변경·해제·복원, Ctrl+Shift+E와 방향키로 탐색기 검색·폴더 이동, DB 연결 양식 검색·키보드 선택, 터미널·DB·SQL 문서 탭 전환, Shift+F10 탭 관리, 분할 창 크기 조절",
    "SP-UI-017": "F1 단축키 도움말과 키 조합·기능·사용 위치별 검색, DB 엔진과 문서 모드에 따른 SQL 실행 범위 표시. 연결 테스트 결과에서 단계별 오류와 진단 기록 열기",
    "SP-UI-020": "SSH·SFTP와 DB 연결 테스트, SFTP 시작, 네트워크 검사에서 실패 단계·코드·재시도 조건·조치 표시, CLI 작업 공간 누락·폴더 지정 오류와 복구 방법 구분",
    "SP-CN-001": "프로젝트별 SQLite 파일, SSH·PostgreSQL·Redis 호스트·포트·사용자·이름·환경 저장과 Redis DB 번호·TLS 설정, DB 연결의 프로젝트별 폴더 배치",
    "SP-CN-002": "SSH·SFTP의 DNS·TCP·키 교환·지문 검증·인증·채널 또는 폴더 접근 단계 검사와 주소 계열별 호스트 키 재조회, 지원 DBMS 9종의 저장 전 파일 또는 네트워크 검사·드라이버 연결·기본 읽기",
    "SP-CN-003": "SQLite 연결 정의 생성·삭제, SSH·PostgreSQL·Redis 정의 생성·수정·삭제와 세션 열기·닫기, DBMS 9종과 SSH 연결 복제, 개별·그룹 DB 탭별 접속·종료와 SSH 순차 접속·건너뛰기·중단",
    "SP-CN-004": "내장 SSH 암호 연결에 한해 세션별 동의, 네트워크 단절 시 1~5회 누적 한도와 지수 백오프, 수동 중지·실패 이유 표시, 인증 실패 시 중단, 새 탭에서 명령·전송 재실행 방지",
    "SP-CN-005": "선택한 SSH·데이터베이스 연결의 버전형 JSON 내보내기, 검토한 파일에서 선택한 연결만 가져오기, DB 이름 변경·로컬 파일 연결과 일괄 등록",
    "SP-CN-006": "stackport:// 링크에 로컬 ID만 허용, 프로젝트와 소속 대상 대조, 승인 시 연결·계획 버전 재확인, SSH 별도 인증, SQLite 읽기 전용 열기와 원격 DB 탭 선택, 편집 중인 배치 보호",
    "SP-CN-007": "SSH 터미널 일회성 암호, SSH·SFTP와 PostgreSQL·MySQL·MariaDB·Redis·MongoDB·SQL Server·Oracle Windows 연결 성공 후 선택적 암호 저장·재사용·삭제",
    "SP-CN-008": "Windows OpenSSH 키 파일 1~8개 선택과 암호화된 키의 터미널 암호 입력, 내장 SSH·SFTP 개인 키 파일 및 SSH 에이전트 서명, 경유 단계별 지문 선택과 재확인",
    "SP-CN-009": "내장 SSH·SFTP와 경유 서버별 대화형 인증, 암호·개인 키·SSH 에이전트 부분 승인 후 추가 인증, 서버 공지, 여러 단계의 질문과 개별 입력 표시 정책, 창별 일회성 응답과 취소, Windows OpenSSH 터미널 인증",
    "SP-CN-010": "SSH 호스트 키 지문 확인·고정·변경 차단과 명시적 교체",
    "SP-CN-011": "PostgreSQL·MySQL 계열 TLS에서 시스템 신뢰 저장소·선택적 PEM CA를 사용해 서버 인증서 체인·호스트 이름·유효기간 검증, MySQL 계열 PEM 클라이언트 인증",
    "SP-CN-012": "Windows 저장 암호를 사용하는 PostgreSQL 연결·모니터·백업·복원, MySQL·MariaDB 연결·예약 백업, Redis 연결·Pub/Sub 구독, MongoDB 연결·백업·복원, SQL Server 로그인·Oracle 연결, Snowflake Windows 저장 PAT·OAuth 토큰",
    "SP-CN-013": "Windows 자격 증명 관리자에 SSH·SFTP와 지원 DB 암호 및 Snowflake 토큰의 선택적 저장·삭제, 작업 공간과 연결 설정으로 재사용 범위 제한",
    "SP-CN-014": "SSH 연결 JSON에서 암호·개인 키·호스트 키 신뢰 정보 제외, DB 연결 JSON에서 암호·토큰·인증서·개인 키 경로 제외 및 가져오는 장치에서 필요한 파일 재선택",
    "SP-CN-015": "같은 프로젝트의 SSH 서버 최대 3개를 순서대로 경유해 SSH 터미널·SFTP 접속, 단계별 지문·인증·실패 표시와 Windows 저장 암호 선택",
    "SP-CN-017": "프로젝트별 로컬(-L)·동적 SOCKS5(-D)·원격(-R) TCP 전달 등록·수정·삭제·시작·중단, 선택적 SSH 경유와 서버별 Windows 저장 암호 사용",
    "SP-CN-018": "로컬 포트 충돌·예약, 원격 수신 거부·대상 연결 오류·SSH 단절, 실행 상태·접속 수·송수신량 표시",
    "SP-CN-019": "저장된 SSH 연결별 글꼴·색상·커서·스크롤백·알림의 선택적 기본값 상속과 내장 SSH 입출력 문자 인코딩",
    "SP-CN-020": "선택한 연결 및 가상 그룹의 SSH 접속 순서·선행 연결·조합별 기억, 서버별 인증·연쇄 건너뛰기·중단과 DB 탭 함께 열기",
    "SP-CN-023": "저장된 SSH·PostgreSQL 연결의 DEV/STAGING/PROD 구분·표시와 PROD 연결 전 확인",
    "SP-CN-024": "SSH 암호·대화형 인증 시도 제한과 지정 방식의 대체 인증 차단",
    "SP-TM-001": "Windows PowerShell·CMD 바로 열기, 설치된 Git Bash·등록된 WSL 배포판 선택, 직접 선택하고 확인한 로컬 실행 파일을 한 번 실행",
    "SP-TM-002": "Windows OpenSSH의 대화형 원격 셸과 SSH 경유 PTY의 입출력·크기 변경·종료 코드",
    "SP-TM-003": "Windows ConPTY와 xterm.js 기반 입출력·크기 조절, UTF-8과 내장 SSH의 Windows-949·Windows-1252 입출력",
    "SP-TM-004": "Windows ConPTY에서 Vim 편집·저장, less 검색, nano 탐색과 화면 크기 변경·셸 복귀, 내장 SSH 대체 화면 및 마우스 보고",
    "SP-TM-005": "새 탭의 스크롤백 줄 수, 탭별 검색과 정규식 줄 필터, TXT·ANSI 내보내기, 검토한 텍스트 인쇄, 완료된 출력 줄의 UTC 시간 로그와 LOG 저장",
    "SP-TM-006": "터미널 복사·붙여넣기 단축키, 선택 시 복사·우클릭 붙여넣기, 마우스 보고와 Backspace·Delete·Home·End 매핑",
    "SP-TM-007": "PROD·여러 줄·비밀값 의심·제어 문자 붙여넣기 전 대상과 위험 확인, 취소 가능한 입력 지연",
    "SP-TM-008": "글꼴·크기·줄 높이, 연산자 합자, 색상표, 커서 모양·깜박임, 활성 탭의 시각적 벨 표시",
    "SP-TM-009": "개인·프로젝트 명령 스니펫, 변수·기본값과 셸별 인수 처리, 입력 미리보기와 수동 JSON 공유",
    "SP-TM-010": "선택한 셸·SSH 프로필의 표시된 명령을 메모리에 기록, 검색·세션 필터·재입력, 민감 명령 가림과 삭제",
    "SP-TM-011": "열린 CMD·PowerShell·SSH 탭이나 가상 그룹을 선택해 한 줄씩 동시 입력, 호스트·환경·권한 경고 및 전송 직전 재검사",
    "SP-TM-012": "연결된 SSH 탭별 별도 채널에서 병렬 실행, 표준·오류 출력과 종료 코드·소요 시간·실패 필터, 제한 시간과 중단",
    "SP-TM-013": "선택한 탭의 표시된 명령과 Ctrl+C·Ctrl+L 기록, 개인 매크로 편집·저장, 셸별 대상과 운영·관리자 확인 후 재생",
    "SP-TM-014": "명령 변수 치환, 새 출력의 문구와 빈 프롬프트 대기, 단계별 시간 제한·오류 감지·중단 및 재생 기록",
    "SP-TM-015": "로컬 CMD·PowerShell에서 검토한 한 줄을 새 탭에서 한 번 실행, 종료 후 탭 유지 또는 성공 시 닫기, 탭 복원 시 재실행 방지",
    "SP-TM-016": "비활성 터미널에 새 출력이 있으면 탭·탐색기·명령 팔레트에 표시하고 확인 시 지움",
    "SP-TM-017": "로컬 터미널·앱 종료 시 실행 작업 확인",
    "SP-TM-018": "Git for Windows의 로그인 셸에서 설치된 Unix 도구 사용, 등록된 WSL 배포판 선택, 별도 도구 번들 없음",
    "SP-TM-019": "Windows와 Git Bash·WSL 기본 드라이브 경로 양방향 변환, 파일 탐색에서 현재 폴더 열기, 로컬 탭별 시작 폴더·환경 변수·PATH 지정",
    "SP-TM-020": "Windows 서명과 SHA-256을 확인한 단일 EXE 설치, SemVer 버전 및 의존성 검증, 변경된 실행 파일 차단, 선택한 로컬 탭에서만 사용",
    "SP-TM-021": "Windows에서 Ctrl+백틱과 선택적 전역 단축키로 현재 세션을 팝업에 표시, 항상 위·트레이 숨김과 복귀·종료 확인, 분할 배치와 SSH 파일 패널 유지",
    "SP-TM-022": "탭별 검색·정규식 줄 필터, 일반 화면의 오류·경고와 사용자 정규식 강조 설정, HTTP(S)·OSC 8 웹 주소 인식과 확인 후 복사·Windows 기본 브라우저 열기",
    "SP-TM-023": "활성 SSH 탭의 OSC 7 경로를 SFTP에서 따라가고, 열린 원격 폴더의 POSIX cd 명령을 검토 후 연결된 탭에 입력. 실행은 직접 Enter로 확인",
    "SP-TM-024": "탭별 선택 녹화, 일반 셸의 명령 제출·Ctrl+C·Ctrl+L 시각과 동작만 저장, 민감 입력 제외, 출력과 입력을 검토한 뒤 ZIP의 output.log·input.jsonl로 분리 저장",
    "SP-NW-001": "Windows 로컬 IPv4·IPv6 TCP 연결·UDP 바인딩과 주소·PID·프로세스명 조회, 마지막 조회 시각, 도구 전환 후 필터 유지와 일괄 초기화, 분할 크기에 맞춘 페이지 탐색",
    "SP-NW-002": "네트워크·SSH 연결 화면의 DNS·TCP 진단과 Windows Ping·경로 추적, 도구 전환 후 진단 상태 유지",
    "SP-NW-003": "Windows HTTP/HTTPS HEAD·GET, 최대 5회 가용성 측정, 상태 코드·헤더·경과 시간·TLS 정보",
    "SP-NW-007": "로컬 터널 루프백 독점 바인딩, SOCKS5 무인증 범위와 원격 수신 범위 확인, 원격 루프백 채널만 허용",
    "SP-FL-001": "직접 입력·저장·경유 SSH의 터미널과 SFTP 자동 표시, 4분할 자동 표시, 탭별 파일 연결 및 폴더 위치·이력 유지, 시작 경로 재조회와 단계별 오류 안내·다른 경로 탐색, 공유 SFTP 거부 시 암호·개인 키 파일 단독은 별도 연결 자동 시도, 에이전트·대화형·추가 인증은 방식만 유지하고 수동 재인증",
    "SP-FL-002": "로컬·SFTP·FTP·FTPS 이중 패널, 두 SFTP 세션 간 탐색과 좌우 전환, 세션별 폴더 트리와 키보드 탐색, 이름 검색과 독립 정렬·방문 기록, 경로 이동과 새로고침, 좁은 창에서 패널 전환",
    "SP-FL-003": "SFTP·FTP·FTPS 원격 폴더 생성, 파일·폴더 이름 변경과 이동, 파일·빈 폴더 단일 삭제, SFTP 단일 세션 복사와 두 원격 창 간 다중 선택·드래그앤드롭 복사 및 SHA-256 확인, 검토 후 일괄 삭제, 세 프로토콜의 다중 선택과 로컬·원격 창 간 드래그앤드롭 전송, Windows 탐색기 파일 업로드",
    "SP-FL-004": "호스트 키 검증을 거치는 SFTP v3, 평문 FTP와 명시적·암시적 FTPS, Active·Passive 파일 탐색 및 전송",
    "SP-FL-005": "평문 전송 확인, FTPS 제어·데이터 채널 TLS와 CA 인증서, Active·Passive, 바이너리·ASCII, UTF-8·CP949·Windows-1252, 수동 전송의 SOCKS5 및 선택적 사용자 인증",
    "SP-FL-006": "SFTP·FTP·FTPS 업·다운로드와 두 SFTP 서버 간 복사의 다중 선택과 순차 대기열, 파일별 진행 바이트·속도·잔여 시간, 파일 간 일시정지·재개, 전송 중단과 남은 파일 재시도",
    "SP-FL-007": "SFTP·FTP·FTPS 대기열의 수동 재연결과 원래 대상·폴더 확인, SFTP 오프셋과 바이너리 FTP REST 다운로드 재개 및 겹치는 구간 검증, 저장 미확인 파일 재시도 제외, SFTP 임시 파일 후 게시",
    "SP-FL-008": "SFTP 충돌 정책과 파일별 결과, 서버 간 복사의 실패·건너뛰기·새 이름·크기와 수정 시각 비교·SHA-256 비교 및 저장 미확인 항목 재시도 제외, FTP·FTPS 다운로드의 같은 이름 보호와 서버 고유 이름 업로드",
    "SP-FL-009": "로컬·SFTP·FTP·FTPS 유형·크기·수정 시각, 숨김 표시와 정렬, SFTP 개별 속성·접근 시각·Unix 권한·UID/GID·링크 대상, 유형 누락 시 속성 재조회와 수동 폴더 열기",
    "SP-FL-010": "SFTP 일반 파일·폴더의 Unix 권한·소유자 변경, 변경 전후 확인과 서버 거부·미지원 사유 표시",
    "SP-FL-011": "로컬·SFTP 파일의 UTF-8 원문, HEX 및 정적 PNG 미리보기, 전체를 읽은 JSON 들여쓰기·XML 구조·CSV 표와 원문 전환",
    "SP-FL-012": "최대 512 KiB SFTP UTF-8 편집기, SQL·JSON·XML 구문 강조, 줄 번호·커서 위치와 찾기·바꾸기, BOM·LF/CRLF 유지, 로컬 초안과 선택형 암호화 복구",
    "SP-FL-013": "SFTP 텍스트 열기·편집, 검증한 원격 임시 파일에서 저장, 원본 해시 충돌 확인과 새 이름 저장",
    "SP-FL-014": "Windows .exe 외부 편집기에서 임시 UTF-8 초안 열기, 저장된 내용 감시와 가져오기, 원격 저장 확인 및 임시 파일 정리",
    "SP-FL-015": "로컬과 SFTP 또는 두 SFTP 연결에서 파일 직접 선택, SHA-256(16 MiB), UTF-8 줄·HEX 차이(64 KiB), 변경 구간 선택 및 UTF-8 병합 결과 별도 저장",
    "SP-FL-016": "로컬·SFTP 또는 두 SFTP 세션의 하위 구조·크기·수정 시각과 미확인 상태, 선택한 쌍의 SHA-256 비교, 로컬·SFTP 동기화 작업 미리보기",
    "SP-FL-017": "단방향·양방향 dry-run·실행, 검증 후 갱신과 단방향 삭제 반영, 제외·충돌 표시, 남은 작업 중단과 작업 기록",
    "SP-FL-018": "Windows PowerShell 드라이브와 SSH의 OSC 7 경로를 파일 창별 선택으로 반영. 직접 입력·저장·경유 SSH와 함께 열린 SFTP는 활성 탭 ID로 구분",
    "SP-FL-019": "SFTP 하위 폴더의 빈 폴더·심볼릭 링크와 SHA-256 중복 내용 검사, 확인하지 못한 항목 표시, 일반 파일·빈 폴더 대량 삭제의 범위 검토·변경 차단·결과 검증",
    "SP-FL-020": "SFTP 원격 ZIP·TAR·TAR.GZ 생성과 해제, 항목·대상 검토, 경로·파일 유형·확장 크기 검증, 임시 경로 검증 후 게시, 원격 압축 도구 없이 동작",
    "SP-FL-021": "SFTP 업로드·원격 복사·편집본의 원격 SHA-256 검증, 다운로드의 수신 SHA-256과 원격 크기·수정 시간 검증",
    "SP-FL-022": "SSH 연결별 폴더 동기화 프로필 저장·삭제, 폴더와 옵션 불러오기 및 최신 목록으로 수동 실행 계획 생성",
    "SP-FL-023": "SFTP 전송·편집·파일 관리·권한 및 소유자 변경·동기화와 일괄 삭제의 시작·결과 및 확인한 삭제 수를 로컬에 기록",
    "SP-FL-024": "SFTP 경로의 누락과 접근 거부, SFTP·FTP·FTPS 새 폴더·파일 이름 충돌 및 전송 오류 표시",
    "SP-RG-001": "Windows 네이티브 RDP 실행, 열린 클라이언트 목록, 창·전체 화면·다중 모니터, 펼칠 수 있는 해상도·색 깊이 설정",
    "SP-RG-002": "사용자·도메인 및 관리 콘솔, Windows CredSSP 사용과 서버 인증 실패 시 연결 거부 설정",
    "SP-RG-003": "RDP의 클립보드·선택 드라이브·프린터·스마트카드 공유와 Windows 단축키 적용 설정",
    "SP-RG-004": "RDP 창 크기에 맞춘 해상도 조정·자동 재연결 및 클라이언트 연결 끊기 옵션",
    "SP-RG-018": "Windows RDP 클라이언트 설치 여부와 브라우저·비지원 OS의 사용 제한 표시",
    "SP-DB-001": "SQLite·PostgreSQL 조회·그리드 편집, MySQL·MariaDB·SQL Server·Oracle·Snowflake 객체 탐색·데이터 미리보기와 SQL 편집기 세션 권한 적용, MongoDB 컬렉션·문서 탐색과 세션별 문서 편집, Redis 단독 서버 키 탐색·타입별 편집. Snowflake 실제 계정 검증 대기",
    "SP-DB-004": "PostgreSQL·MySQL 계열·SQL Server 호스트·포트·DB·사용자와 환경, Oracle 호스트·포트·서비스 이름·SID·사용자와 환경, Snowflake 계정 호스트·데이터베이스·웨어하우스·역할·환경",
    "SP-DB-005": "PostgreSQL·MySQL 계열 TLS 서버 인증서 검증과 SSH 터널·점프 호스트, MySQL 계열 PEM 클라이언트 인증, MongoDB·SQL Server·Oracle 서버 인증서 검증과 선택적 PEM CA, Snowflake HTTPS 인증서 검증",
    "SP-DB-006": "PostgreSQL·MySQL 계열·SQL Server·Oracle 사용자 이름·암호 인증, SQL Server Windows 통합 인증 설정, Snowflake PAT·OAuth 액세스 토큰 입력 또는 Windows 저장값 사용",
    "SP-DB-007": "한 프로젝트에 여러 SQLite·PostgreSQL·MySQL 계열·SQL Server·Oracle·Snowflake 연결 정의",
    "SP-DB-009": "SQLite 테이블·뷰 목록, PostgreSQL·MySQL 계열·SQL Server·Oracle·Snowflake 스키마 및 테이블·뷰의 지연 조회와 접근 불가 표시, Oracle·Snowflake 구체화 뷰 표시",
    "SP-DB-010": "SQLite 테이블·뷰의 열·기본 키·외래 키·인덱스, PostgreSQL 테이블·파티션 테이블·뷰·구체화 뷰의 열·제약조건·인덱스·트리거·파티션, MySQL·MariaDB·SQL Server 열·인덱스·제약조건·양방향 외래 키, Oracle·Snowflake 열 타입·NULL·IDENTITY",
    "SP-DB-011": "SQLite·PostgreSQL·MySQL·MariaDB 모델 비교에서 새 테이블 선택 및 생성. 자료형·NULL·기본값·자동 증가·복합 PK·FK·열 주석·UNIQUE·CHECK·인덱스 적용. SQLite 사전 백업, PostgreSQL 권한 재확인과 트랜잭션 적용, MySQL·MariaDB InnoDB의 SQL 문장별 반영과 일부 적용 표시",
    "SP-DB-012": "모델 비교에서 SQLite·PostgreSQL·MySQL·MariaDB의 지원되는 열 추가와 일반 열 기반 인덱스의 개별 추가·교체·삭제 검토 및 적용, PostgreSQL·MySQL·MariaDB의 기본값 변경",
    "SP-DB-014": "SQLite 테이블·뷰의 생성 SQL 열람, PostgreSQL 뷰·인덱스·트리거·일부 속성 정의 열람·복사·저장, MySQL·MariaDB·Oracle·Snowflake 테이블·뷰 정의, SQL Server 일반 테이블 생성 SQL과 뷰 정의 열람·복사·저장. Snowflake 실제 계정 검증 대기",
    "SP-DB-015": "SQLite 쿼리 빌더의 테이블·뷰 선택, 조인·조건·집계·정렬로 뷰를 생성하거나 기존 뷰의 조회를 다시 구성. 적용 SQL 검토, 사전 백업, 기존 열 이름·순서와 트리거 유지",
    "SP-DB-017": "PostgreSQL 트리거의 생성 SQL로 실행 시점 확인 및 활성 상태 열람",
    "SP-DB-018": "SQLite 인덱스 구성과 고유·부분 여부, PostgreSQL 인덱스 구성·유효 상태·크기, MySQL·MariaDB 인덱스 열·식·순서·접두 길이·가시성·고유값 추정치 열람. 네 엔진의 모델 비교에서 지원 인덱스 삭제·재생성 및 결과 검증. MySQL·MariaDB의 INPLACE 잠금과 외래 키 보조 인덱스 정리 영향 표시. SQL Server 인덱스 키·순서·포함 열·필터·상태·파티션·추정 행 수 열람",
    "SP-DB-020": "PostgreSQL 현재 역할의 객체 단위 유효 권한과 행 수준 보안 설정 열람",
    "SP-DB-021": "SQLite 현재 파일의 테이블·뷰 이름·종류·열 이름·생성 SQL 및 그 안에 보존된 주석 검색. PostgreSQL 데이터베이스·스키마에서 이름·종류·열 이름·객체 및 열 주석·지원 SQL 정의 검색. MySQL·MariaDB 현재 DB 또는 접근 가능한 DB 전체에서 이름·종류·열 이름·주석·뷰 SQL 정의 검색. SQL Server·Oracle·Snowflake의 데이터베이스·스키마별 객체명·열명·종류 검색과 결과 이동. Snowflake 실제 계정 검증 대기",
    "SP-DB-022": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 구조·데이터 조회 및 필터·정렬된 전체 결과 CSV·JSON 내보내기, PostgreSQL 조회 SQL, MySQL·MariaDB·SQL Server 참조 객체 구조 열기, SQL Server 일반 테이블·뷰와 Oracle·Snowflake 테이블·뷰 정의 열기·저장. Snowflake 실제 계정 검증 대기",
    "SP-DB-023": "PostgreSQL 연결의 버전·데이터베이스·사용자·인코딩·시간대와 서버 가동 시간·연결 수·누적 통계, MySQL·MariaDB 버전·문자셋·시간대·기본 스토리지와 연결·문장·트래픽·잠금 지표, MongoDB 버전·가동 시간과 연결 통계",
    "SP-DB-024": "PostgreSQL 독립 읽기 전용 모니터의 세션·실행 SQL·잠금 차단 PID·느린 실행 필터·지표와 pg_stat_statements 누적 통계, MySQL·MariaDB 세션·느린 실행·InnoDB 잠금 대기와 차단 세션, MongoDB 활성 명령·잠금 대기·프로파일러 기록",
    "SP-DB-025": "PostgreSQL·MySQL·MariaDB 세션과 SQL·잠금 대기 조회. 명령 제어 허용 시 대상·권한·영향 재확인 후 PostgreSQL 외부 세션 종료와 쿼리 취소, MySQL·MariaDB 일반 SELECT 취소. MongoDB 단독 서버의 현재 계정 일반 조회 취소",
    "SP-DB-026": "두 SQLite 연결에서 객체·열·외래 키·인덱스·트리거·정의 SQL 비교, 생성·삭제·뷰 재정의 초안",
    "SP-DB-028": "SQLite·PostgreSQL의 읽기 전용 SQL 연결, PostgreSQL 그리드의 SELECT·INSERT·UPDATE·DELETE 권한 확인과 편집 제한 안내",
    "SP-DB-029": "PostgreSQL 접속마다 독립적인 세션, 읽기 전용 쿼리 후 롤백과 세션 상태 정리",
    "SP-DB-030": "MySQL·MariaDB 접속 시 버전·SQL 모드와 예상 계획·실행 분석 문법을 별도로 확인하고 지원 미확인 기능을 연결별로 제한. Redis·Valkey 버전과 JSON 명령 지원 확인",
    "SP-DT-001": "SQLite·PostgreSQL 100행, MySQL·MariaDB 50행 결과 페이지, PostgreSQL 열 페이지, SQL Server·Oracle·Snowflake 기본 키 기준 50행 페이지. Snowflake 실제 계정 검증 대기",
    "SP-DT-002": "관계형 7개 엔진 테이블·뷰의 표시 열을 행 단위 읽기 전용 폼으로 확인. PostgreSQL 일반 힙 테이블에서 원문 텍스트·bytea HEX 페이지와 JSON·JSONB 들여쓰기·XML 트리·정적 PNG 보기",
    "SP-DT-003": "SQLite·PostgreSQL의 행 추가·삭제 및 다중 셀 수정, 탭 구분 복사·붙여넣기, 현재 페이지의 여러 행 수정 및 같은 열 채우기, MySQL·MariaDB 한 행의 다중 셀 수정",
    "SP-DT-004": "SQLite·PostgreSQL의 그리드 변경 미리보기·적용·취소와 초안 닫기 확인, 여러 행의 개별 변경 표시 및 전후 비교, MySQL 계열 한 행 전후 비교·적용·취소·초안 닫기 확인",
    "SP-DT-005": "SQLite·PostgreSQL 기본 키 검증과 키 없는 테이블 편집 차단, MySQL 계열 복합 기본 키의 InnoDB 테이블 편집",
    "SP-DT-006": "SQLite·PostgreSQL의 NULL·빈 문자열·숫자·기본값 구분과 자동 생성 키, 탭 구분 복사·붙여넣기의 NULL·빈 문자열 구분, SQLite의 열별 입력 형식과 PostgreSQL의 서버 타입 검증, MySQL 계열 NULL·빈 문자열·서버 기본값 구분",
    "SP-DT-007": "SQLite 문자열·정수·실수·NULL 셀 편집, PostgreSQL의 숫자·날짜·UUID·JSON 등 지원 타입 바인딩",
    "SP-DT-008": "PostgreSQL 일반 힙 테이블의 긴 텍스트·JSON·XML·bytea 부분 조회, 범위 내 구조·PNG 미리보기와 원본 새 파일 저장",
    "SP-DT-009": "SQLite·PostgreSQL·MySQL·MariaDB 행 편집에서 참조 키와 설명 열 검색, 페이지 이동·중단과 복합 키 초안 입력. SQLite·PostgreSQL은 여러 행 편집과 행 추가도 지원. 다른 엔진과 일부 타입·테이블은 제외",
    "SP-DT-010": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 테이블·뷰의 타입별 비교·기간·포함·NULL 필터, AND/OR, 매개변수 SQL 표시, 연결·객체별 조건 저장과 재적용. Snowflake 실제 계정 검증 대기",
    "SP-DT-011": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 전체 결과를 대상으로 다중 열·방향·NULL 순서 정렬 및 초기화, 저장한 순서 복원. Snowflake 실제 계정 검증 대기",
    "SP-DT-012": "관계형 표 현재 페이지 셀·열 검색, 대소문자·셀 전체·정규식 및 순환 이동. SQLite·PostgreSQL 선택 행 검색과 한 열의 문자열 초안 바꾸기. 관계형 7개 엔진의 일반 테이블 값 검색·중단. 기본 키 필터로 행 열기, Snowflake는 테이블 미리보기. SQL Server·Oracle·Snowflake의 실서버 검색 검증은 미완료",
    "SP-DT-013": "SQLite·PostgreSQL 연결·객체별 열 표시·왼쪽 고정·순서·폭·타입별 색상·숫자 자릿수·ISO 날짜 형식과 보기 프로필 저장, PostgreSQL 열 페이지에 고정 열 반복",
    "SP-DT-014": "관계형 결과 페이지와 SQLite·PostgreSQL 선택 행의 숫자 집계·NULL·빈 문자열·고유값·빈도와 구간별 분포. SQLite 테이블·뷰에서만 필터 전체 집계 지원",
    "SP-DT-015": "표시된 열의 값 유형·문자열 패턴, 중복과 빈도, 이상치 후보와 선택한 두 열의 대응 관계. 현재 페이지 또는 선택 행 기준",
    "SP-DT-016": "관계형 7개 엔진의 테이블 행에서 외래 키로 연결된 부모·자식 행을 별도 읽기 전용 탭으로 탐색. 복합 키·연속 탐색·페이지 이동·중단과 원본 필터 유지. 일부 타입·테이블 제외. SQL Server·Oracle·Snowflake 실서버 검증 필요",
    "SP-DT-017": "관계형 7개 엔진의 읽기 전용 행 보기에서 첫·이전·다음·마지막 행 이동, 행 번호 점프와 필터·정렬별 북마크 저장 및 미리보기 대조. 페이지 이동 불가 객체는 미리보기 범위로 제한. SQL Server·Oracle·Snowflake 실서버 검증 필요",
    "SP-DT-018": "SQLite·PostgreSQL·MySQL·MariaDB 행 편집의 텍스트·JSON 검사/서식과 날짜·시간 선택. SQLite·PostgreSQL 단일 행 추가에서도 JSON·날짜 지원. SQLite 행 편집과 단일 행 추가에서 8KiB 이하 BLOB의 HEX 편집·파일 읽기와 정적 PNG 미리보기. 다른 엔진과 이미지 형식은 제외",
    "SP-DT-019": "SQLite·PostgreSQL의 표시 열과 선택 행을 TSV·CSV·StackPort JSON·SQL INSERT로 복사하고 TSV·CSV·JSON을 열 매핑·검토 후 추가. 잘린 값과 크기만 표시되는 SQLite BLOB은 복사 제외",
    "SP-DT-020": "SQLite·PostgreSQL의 행 변경·추가·삭제·붙여넣기·가져오기 및 MySQL·MariaDB 그리드 변경의 세션 기록. 입력값을 제외한 실행 SQL, 처리 행 수, 실패 범위, 커밋·롤백·결과 미확정 상태를 앱 메모리에 최대 100건 보관. 필터와 선택 범위 삭제 지원",
    "SP-DT-021": "SQLite 행 전체 지문과 PostgreSQL 행 버전을 이용한 동시 수정 감지, MySQL 계열 조회 가능 열 지문과 구조 재확인",
    "SP-DT-022": "SQLite·PostgreSQL 다중 셀·행 수정과 붙여넣기, MySQL·MariaDB 한 행 다중 셀 수정의 명시적 트랜잭션. 행 편집 기록에서 자동 커밋 여부, 적용 범위, 커밋·롤백과 응답 미확정 상태 구분",
    "SP-DT-023": "관계형 7개 엔진에서 실행 환경의 고정 목록과 작업 공간별 열 이름 설정에 따라 표·SQL 결과와 CSV·JSON 파일 마스킹. SQLite·PostgreSQL의 선택 행 복사도 동일한 표시값 사용. 앱 재시작 후 적용. 원본 열 추적, 조직 역할별 관리와 다른 엔진은 제외",
    "SP-DT-024": "SQLite·PostgreSQL·MySQL·MariaDB 행 편집의 제약·형식·권한·충돌·교착 등 오류 분류와 롤백 확인. 실패 행 또는 SQL 처리 범위와 재검토 안내. 부분 재실행은 지원하지 않음",
    "SP-SQ-001": "7개 관계형 엔진의 연결별 다중 SQL 탭, 방언별 구문 강조, 줄 번호·커서 위치, 찾기·바꾸기, 재시작 후 파일 탭 복원, 선택형 Windows 암호화 초안 자동 저장과 닫기 확인",
    "SP-SQ-002": "현재 SQLite 연결의 main 스키마, 테이블·뷰·열·기본 함수와 키워드, 쿼리 별칭 및 CTE 이름 후보, Ctrl+Space·점 입력과 되돌리기",
    "SP-SQ-003": "SQLite 준비 단계의 문법·객체·타입·읽기 전용 진단과 문서 범위 이동, PostgreSQL 실행 전 서버 파싱 오류의 문서 위치 이동",
    "SP-SQ-004": "현재 SQLite 연결의 main 테이블·뷰·열 정보를 호버와 F12로 표시, 생성 SQL과 같은 쿼리 범위의 확인된 참조 위치로 이동",
    "SP-SQ-005": "SQLite 조회의 테이블 별칭과 유효 범위 참조 변경, SQLite의 실행 명령·결과 열 비교, SQL 서식 변경 및 되돌리기",
    "SP-SQ-006": "SQLite 문서 및 범위 서식·축약, 키워드 대소문자·들여쓰기·문장 사이 빈 줄 설정 저장",
    "SP-SQ-007": "SQLite 문서·선택 일괄 실행과 현재 문장, PostgreSQL 단일 조회와 스크립트의 문서·선택·현재 문장 및 SQL 루틴의 BEGIN ATOMIC 경계, MySQL 계열 스크립트 전체·현재·선택 실행과 DELIMITER 프로시저, SQL Server 전체·현재 배치·선택 실행과 GO 경계·반복 처리, Oracle SQL·PL/SQL 경계와 Snowflake 스크립팅 인용 경계를 처리하는 전체·현재·선택 실행",
    "SP-SQ-008": "SQLite 개별·일괄 조회 결과와 시간·페이지·내보내기, PostgreSQL 탭별 조회·계획과 스크립트 문장별 결과·영향 행·알림·시간·SQLSTATE·오류 위치와 전체 JSON 저장, MySQL 계열 문장·복수 결과 집합·시간·SQLSTATE·영향 행과 읽기 전용 결과 내보내기, SQL Server 복수 결과 집합·시간·오류 위치, Oracle 문장별 결과·오류·경고·DML 영향 행 수, Snowflake 문장별 결과·쿼리 ID·SQLSTATE와 DML 통계",
    "SP-SQ-009": "SQLite 조회 중단과 시간 초과, PostgreSQL 조회·스크립트의 검증 TLS 서버 취소·중단 확인·시간 제한과 스크립트 트랜잭션 정리, MySQL 계열 스크립트 서버 취소 확인·시간 제한·롤백 확인 및 읽기 전용 조회 중단, SQL Server 타임아웃·중단 응답 확인, Oracle 호출 사이 중단·소켓 시간 제한과 별도 실행 연결 종료로 트랜잭션 정리, Snowflake 비동기 실행 핸들 취소와 결과 수신 중단 구분",
    "SP-SQ-010": "SQLite 슬롯 감지와 형식·값 바인딩, SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 프로젝트·SQL별 세트 저장·기본값·숨김 값 재입력, PostgreSQL 읽기 전용 조회·스크립트의 서버 타입 추론과 값·NULL 바인딩, 읽기 전용 값 수정, 스크립트 실행 전 번호 검증·정밀 소수·입력 오류 상세 숨기기, MySQL 계열 위치별 문자열·정수·실수·NULL 바인딩, SQL Server 번호별 타입 바인딩, Oracle 범위별 이름 감지와 타입 바인딩, Snowflake 단일 문장 위치별 타입 바인딩, SQL Server·Oracle·Snowflake 38자리 소수와 값·오류 상세 숨기기. Snowflake 실제 계정 검증 대기",
    "SP-SQ-011": "PostgreSQL·MySQL 계열 스크립트의 자동 커밋 선택·저장점·롤백 확인, SQL Server·Oracle 스크립트에서 COMMIT·ROLLBACK 실행과 종료 시 트랜잭션 정리, Snowflake 스크립트의 단일 SQL API 요청에서 명시적 트랜잭션 실행",
    "SP-SQ-012": "SQLite 테이블·뷰 드래그와 조인 관계 표시, 외래 키와 수동 열 조인, WHERE·GROUP BY·HAVING·ORDER BY·LIMIT, 새 탭에서 SQL 실행",
    "SP-SQ-013": "SQLite SQL 탭마다 조회 페이지 고정, 동일 페이지의 열·값·행 차이 표시, 저장 쿼리와 매개변수 재실행",
    "SP-SQ-014": "SQLite EXPLAIN QUERY PLAN과 PostgreSQL·MySQL·MariaDB의 예상 계획 및 실제 분석을 텍스트·단계 트리로 표시",
    "SP-SQ-015": "SQLite 스캔·조건 검색·임시 B-Tree, PostgreSQL·MySQL·MariaDB 스캔·조인·정렬·인덱스와 엔진별 비용·예상/실제 행 및 긴 리프 표시, PostgreSQL 행 오차 표시",
    "SP-SQ-016": "SQLite 조회·스캔·정렬·인덱스·가상 머신 지표와 비교, PostgreSQL 실행 계획·시간·버퍼와 pg_stat_statements 누적 실행·블록 통계",
    "SP-SQ-017": "관계형 엔진의 프로젝트별 템플릿·폴더·방언·개인 및 프로젝트 즐겨찾기·검색과 선택 SQL 저장, 엔진별 매개변수 구문 안내, 탐색기와 명령 팔레트에서 미리보기 및 새 탭 열기, 연결별 최근 SQL",
    "SP-SQ-018": "7개 관계형 엔진에서 1 MiB 이하 UTF-8·UTF-16 LE/BE·Windows-949·Windows-1252 SQL 파일 열기·저장 및 BOM·LF/CRLF 유지, SQLite·PostgreSQL·MySQL·MariaDB 대용량 UTF-8 실행과 SQL Server 다중 인코딩 GO 배치 실행",
    "SP-SQ-022": "쓰기 가능한 관계형 SQL 편집기에서 선택한 실행 범위의 조건 없는 DML·DDL·대량 작업·동적 실행 식별, 줄 번호·반복·연결·환경 표시와 운영 확인. SQLite·PostgreSQL·MySQL 계열 읽기 전용 실행 보호",
    "SP-SQ-023": "관계형 편집기 연결별 메모리 기록, 실행 범위·상태·시간·행 수·트랜잭션 정보, 기본 마스킹·원문 선택 보관·검색·기간·삭제",
    "SP-MD-001": "프로젝트별 개념·논리·물리·하이브리드 유형의 독립 편집 문서",
    "SP-MD-002": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 스키마 ERD와 모델 문서의 편집 가능한 관계형 ERD",
    "SP-MD-003": "관계도와 속성 패널에서 엔터티·속성·PK·FK 대응 관계 생성 및 편집",
    "SP-MD-004": "1:1·1:N·N:1·N:M, 식별 여부·선택 여부와 복합 속성 대응 편집, 물리 관계의 기본 키·UNIQUE 참조 선택",
    "SP-MD-005": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 물리 모델의 자료형, 기본값, 자동 증가, 키와 열 기반 인덱스 구성. Snowflake 표준·하이브리드 테이블 및 보조 인덱스 INCLUDE, 지원 엔진의 인덱스 UNIQUE·ASC·DESC·WHERE 지정",
    "SP-MD-006": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 스키마 관계도에서 선택·필터한 테이블의 키·관계·일반 열 기반 인덱스를 담은 편집 가능한 물리 모델 생성, SQLite·PostgreSQL·SQL Server·Oracle·Snowflake의 일반 UNIQUE 제약과 지원 엔진의 인덱스 WHERE 또는 INCLUDE 가져오기",
    "SP-MD-007": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake SQL 파일의 테이블 정의, 자동 증가, 외래 키, UNIQUE·CHECK와 열 기반 인덱스를 분석해 편집 가능한 물리 모델로 저장. MySQL·MariaDB·Snowflake USE, SQL Server GO 배치, Oracle CURRENT_SCHEMA와 문자 길이 단위, Snowflake 하이브리드 보조 인덱스 INCLUDE 및 엔진별 열 주석 보존",
    "SP-MD-008": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 모델의 생성 DDL과 키 참조 미리보기 및 저장, NULL 허용 열 추가와 지원 인덱스 추가·교체·삭제 DDL, PostgreSQL·MySQL·MariaDB·SQL Server·Oracle 기본값 변경, Snowflake 선택 테이블 생성·열 주석 변경·하이브리드 보조 인덱스 생성 및 대상 카탈로그 재확인",
    "SP-MD-009": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 라이브 스키마와 저장 버전의 3자 비교, 충돌 검토와 확인된 변경의 선택 초안 병합. 지원 엔진의 변경 SQL 저장·검토 후 적용·재비교 및 Oracle·Snowflake 문장별 적용 검증과 중단 결과",
    "SP-MD-010": "저장 모델·버전과 엔터티·열·기본 키·관계·모델 유형 비교, 선택 병합, 키·관계 의존성 검토와 기존 버전을 보존하는 초안 저장",
    "SP-MD-011": "논리→SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 물리 모델과 지원 엔진 간 변환, 정밀도·문자 길이·시간대 매핑, 자동 증가·기본값·제약·필터 인덱스·INCLUDE 손실 검토와 원본 초안을 보존하는 별도 모델 저장",
    "SP-MD-012": "프로젝트별 테이블·열·키 접두·접미·길이·대소문자 규칙과 SQLite·PostgreSQL 키워드 검사, 키 이름 편집·DDL 가져오기 및 출력",
    "SP-MD-013": "작업 공간 공통·프로젝트별 도메인 용어·정의·자료형·표준명·금지어 관리와 검색, 프로젝트 우선 규칙과 모델 이름 검사 연결",
    "SP-MD-014": "모델의 여러 테이블 열 이름·자료형·필수 조건·주석 표 편집, 선택 열에 프로젝트 명명 규칙 적용, 변경 미리보기 및 초안 반영",
    "SP-MD-015": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 인접 ERD 자동 배치와 확대·축소, 모델의 저장 배치·정렬 가이드·그룹·레이어·색상·주석·페이지 편집",
    "SP-MD-016": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 테이블·뷰 구조 문서와 모델 초안·저장 버전의 열·주석·자료형·기본값·키 순서·공개 제약·관계 데이터 사전 생성",
    "SP-MD-017": "모델·SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 관계도의 전체·선택 범위 SVG·고해상도 PNG·Windows 벡터 PDF, 모델 저장 배치와 페이지 보존 출력, 생성·변경 DDL의 SQL 파일 저장",
    "SP-MD-018": "모델 버전 이력·초안 복구·프로젝트 복제, 모델 문서 v1·v2 호환, 이력 또는 선택 버전·초안의 JSON 파일 교환과 새 모델로 가져오기",
    "SP-MD-019": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake·모델의 고립 테이블, 유사·동명 식별자와 참조 문제 탐지 및 위치 이동, SQLite 외래 키 위반 행 검사, PostgreSQL·SQL Server·Oracle 미검증 외래 키, SQL Server·Oracle 비활성 외래 키와 Snowflake 표준 테이블의 선언 전용 외래 키 표시",
    "SP-MD-020": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 테이블·뷰 사전과 모델 초안·버전 및 선택 엔터티 데이터 사전의 PDF·HTML·Markdown·CSV 저장",
    "SP-SQ-025": "SQL 파일 BOM 자동 확인, UTF-8·UTF-16 LE/BE·Windows-949·Windows-1252 수동 선택과 무손실 변환, 표현할 수 없는 문자 경고, DB 연결 문자 전송과 분리",
    "SP-SQ-026": "PostgreSQL 연결당 단일 실행, 읽기 전용 트랜잭션, 결과 100행·24열 및 서버 문장 제한 8초",
    "SP-MG-001": "SQLite·PostgreSQL의 CSV·TSV·TXT 구분 텍스트, JSON 객체 배열과 StackPort 결과 JSON, 경로를 선택한 XML 레코드 가져오기, MongoDB의 UTF-8 Extended JSON 객체·배열, JSON Lines와 CSV 가져오기",
    "SP-MG-002": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 필터·정렬된 테이블·뷰 결과와 SQLite·PostgreSQL·MySQL·MariaDB SQL 전체 결과를 UTF-8 CSV·버전형 JSON으로 내보내기, MongoDB 문서·뷰의 Canonical Extended JSON·필드 지정 CSV, PostgreSQL 스크립트의 문장별 전체 결과 JSON 저장. Snowflake 실제 계정 검증 대기",
    "SP-MG-004": "SQLite·PostgreSQL 파일·형식·인코딩·구분자·헤더와 XML 레코드 경로 선택, JSON·XML 열 매핑과 검증 미리보기, MongoDB JSON·CSV 선택, 머리글·대상 필드와 BSON 타입 매핑 및 표본 검토",
    "SP-MG-005": "JSON 숫자 토큰과 중첩 값, XML 중첩 셀, SQL NULL·빈 문자열·생략 구분, SQLite 저장 타입 확인과 BLOB·bytea 복원, PostgreSQL 서버 타입 변환, SQL Server·Oracle·Snowflake 내보내기에서 큰 수·날짜·유니코드·바이너리·NULL 보존, MongoDB CSV 열별 BSON 변환과 null·문자열 구분. Snowflake 실제 계정 검증 대기",
    "SP-MG-006": "SQLite·PostgreSQL 기존 테이블에 추가, 한 트랜잭션의 커밋·제약 오류 시 전체 롤백, MongoDB 기존 컬렉션에 추가와 복제 세트의 전체 롤백, 독립 서버에서 첫 오류까지의 성공 건수 확인",
    "SP-MG-007": "인코딩, 구분 텍스트 따옴표·열 수, JSON 문법·중복 속성, XML DTD·처리 지시문·반복 필드, DB 타입·제약 위반 메시지 표시, MongoDB 중복 키·유효성 검사 오류 문서 위치 표시",
    "SP-MG-008": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake·MongoDB CSV·JSON 내보내기 스트리밍과 진행 건수, 중단·시간 제한, 완료 파일만 저장, PostgreSQL 스크립트 실행 중 JSON으로 행 기록 및 취소 시 임시 파일 정리. Snowflake 실제 계정 검증 대기",
    "SP-MG-009": "등록된 SQLite 일반 테이블·뷰에서 PostgreSQL 기존·새 테이블로 검토한 값을 한 트랜잭션에 추가하고 반환 데이터 검증, 이름을 지정한 전송 프로필 저장과 복원",
    "SP-MG-025": "SQLite → PostgreSQL 연결·매핑·필터·전체 취소 충돌 정책·대상 테이블 설정 저장, 현재 구조로 다시 검토하는 수동 실행",
    "SP-MG-010": "SQLite 저장 타입으로 PostgreSQL 새 열 타입을 제안하고 정수 범위·실수 정확도·소수 반올림·문자열 길이·UTF-8·NULL 검증, 기존 대상 ID·시퀀스는 서버 기본값 사용",
    "SP-MG-011": "SQLite 전체 테이블·뷰 또는 조건부 행, 선택 열 및 대상 이름 매핑으로 PostgreSQL에 추가",
    "SP-MG-012": "SQLite 원본의 선택 열·타입·NOT NULL·선택 기본 키로 PostgreSQL 생성 SQL과 수동 이전용 원본 DDL을 표시하고 테이블 생성·삽입·검증을 한 트랜잭션에 실행",
    "SP-MG-013": "SQLite 기준·대상 스키마의 객체와 선언 속성 차이, 한쪽 객체 생성·삭제와 뷰 재정의 SQL 초안",
    "SP-MG-014": "SQLite 새 일반 테이블·뷰와 출력 열이 같은 뷰의 재정의를 선택 검토한 뒤 대상 백업과 트랜잭션 적용",
    "SP-MG-015": "SQLite 일반 테이블 한 쌍의 기본·사용자 복합 키 기반 차이 집계와 전체 차이 행의 타입·값 비교 및 탐색",
    "SP-MG-016": "SQLite 단방향·양방향 동기화, 키 충돌 기준·대상 우선순위와 행별 선택, 삭제·수정·추가, 변경할 파일별 사전 백업과 트랜잭션 적용",
    "SP-MG-017": "SQLite 양쪽 조건·키·열과 행별 제외를 선택하고 반대쪽 범위 밖에 존재하는 키의 변경 방지",
    "SP-MG-018": "SQLite 스키마 정의·뷰 열·외래 키 확인, 데이터 동기화 파일별 적용 건수·바인딩 SQL 검토, 적용 후 양쪽 값과 범위의 SHA-256 확인",
    "SP-MG-024": "SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 선택 객체 또는 전체 스키마의 자료형·주석·공개 키·규칙을 Markdown·HTML·PDF·CSV로 내보내고 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 데이터 사전의 생성과 파일 저장 예약",
    "SP-MG-026": "SQLite·PostgreSQL 파일 가져오기에서 대상과 환경, 추가 예정 건수와 값 미리보기, 운영 확인 및 실패 시 전체 롤백",
    "SP-MG-028": "SQLite·MySQL·MariaDB CSV·JSON 내보내기의 행 수·파일 크기·보호 필드 보고, SQLite·PostgreSQL 파일 가져오기의 예상·저장 행 수와 대상 작업 기록",
    "SP-BK-001": "SQLite 전체 DB, PostgreSQL 전체 DB·스키마·일반 테이블과 MySQL·MariaDB 전체 DB·일반 테이블에서 구조 및 데이터 선택, SQL Server 전체 사용자 DB, Oracle 로그인 스키마의 구조 및 데이터 선택",
    "SP-BK-002": "SQLite 온라인 백업 API, PostgreSQL pg_dump, MySQL mysqldump와 MariaDB mariadb-dump, SQL Server BACKUP DATABASE, Oracle DBMS_DATAPUMP",
    "SP-BK-003": "SQLite 바이너리, PostgreSQL 압축 아카이브, MySQL·MariaDB 네이티브 SQL, SQL Server 서버 디스크 BAK, Oracle Data Pump DMP",
    "SP-BK-004": "직접 연결의 MySQL·MariaDB DB와 테이블 논리 SQL 백업과 새 DB 복원, 구조 및 데이터 선택, utf8mb4와 InnoDB 스냅샷, 구조 전용 SQL과 데이터 전용 SQL 복원",
    "SP-BK-005": "버전이 일치하는 pg_dump·pg_restore 탐색, 전체·스키마·일반 테이블 백업, 커스텀 아카이브 목차 확인 후 새 DB에 단일 트랜잭션 복원",
    "SP-BK-006": "SQLite WAL 포함 스냅샷과 무결성 검사",
    "SP-BK-007": "SQL Server 전체 COPY_ONLY 백업과 로컬 디스크 백업 세트의 새 DB 복원, 파일 재배치·권한·경로·이름 충돌, 체크섬 검증, 진행률과 중단 요청",
    "SP-BK-008": "Oracle DIRECTORY 권한·서버 경로 확인과 스키마 Data Pump 내보내기 및 예약 SHA-256 검증, 단일 덤프의 빈 스키마 복원·기존 테이블 데이터 추가, 덤프 헤더 재확인, 서버 작업 진행률·중단, 대상 객체 검사",
    "SP-BK-011": "SQLite 백업 계획 파일의 생성 시 SHA-256과 재검증, PostgreSQL 압축 아카이브와 PostgreSQL·MySQL 계열 SHA-256 표시 및 작업마다 별도로 입력한 암호 전달, SQL Server 백업 압축 및 서버 체크섬, Oracle Data Pump SHA-256 생성·검증",
    "SP-BK-013": "SQLite 복원 경로·버전·행 수, PostgreSQL 새 DB·권한·버전·목차·SHA-256, MySQL 계열 새 DB·원본·객체 목록·서버와 도구 버전·보존한 사본 및 SHA-256, MongoDB 원본과 새 대상·객체 목록·문서 수·SHA-256, Redis 사본의 SHA-256 대조, SQL Server 새 DB·원본 서버 버전·파일별 논리 이름·크기·원래 경로와 배치, Oracle 원본 덤프와 대상 스키마·서버 버전·기본 테이블스페이스·추가 대상과 부분 반영 안내",
    "SP-BK-014": "SQLite 백업·복원본 무결성 및 행 검증, PostgreSQL 아카이브 SHA-256과 새 DB 테이블 수·행·복합 외래 키·롤백 확인, MySQL 계열 새 DB의 객체 목록·행 수·복원 사본 SHA-256과 부분 복원 상태, MongoDB 복원 객체·인덱스·문서·버킷 수와 체크섬·UUID 확인, Redis RDB 체크섬·격리 복원 키 수와 만료 상태·단일 및 다중 AOF 구조·파일별 SHA-256 검사, SQL Server 백업 세트의 판독·체크섬과 복원 DB의 온라인 상태·파일 위치 확인, Oracle 덤프 SHA-256 검증, 헤더와 작업 이름 대조 및 가져온 객체 수·유효 상태 확인",
    "SP-BK-015": "PostgreSQL 커스텀 아카이브·SQLite 독립 백업의 오프라인 SQL 변환과 SHA-256 확인, PostgreSQL 텍스트 COPY·SQLite SQL·MySQL 계열 DELIMITER 덤프·SQL Server GO 배치의 대용량 실행과 진행률·취소·재실행 상태 표시",
    "SP-BK-016": "SQLite 백업 계획의 파일 경로·생성 시각·크기·백업 엔진 버전·SHA-256·지문 재검증·보존 만료·삭제 결과, MySQL 계열 로컬 백업 및 Redis 백업 세트의 용량·SHA-256·버전 정보",
    "SP-BK-017": "PostgreSQL 백업 로컬 경로와 복원 대상·CREATEDB 권한, MySQL 계열 로컬 SQL 경로와 복원할 서버·새 DB·계정 권한 안내, MongoDB 백업 로컬 경로와 새 DB·컬렉션·목록 조회 권한, Redis 서버 파일 경로와 별도 전송·읽기 권한 안내, SQL Server 디스크 경로와 서비스 계정·SQL 계정 권한, Oracle 디렉터리 객체·서버 경로·READ 및 WRITE 권한",
    "SP-NS-009": "Redis 6.2 이상과 호환되는 단독 서버, ACL·암호 인증, 검증 TLS·일반 TCP와 논리 DB 선택",
    "SP-NS-010": "SCAN 커서와 서버 패턴·타입 필터, JSON 명령을 확인한 서버의 JSON 타입 필터, 허용 시 DB 전체 키 수와 선택한 키의 TTL·메모리 표시",
    "SP-NS-011": "String 교체, Hash 필드 저장, List 항목 교체, Set 멤버 추가, Sorted Set 점수 저장, Stream 메시지 추가, 지원 서버에서 64 KiB 이하 JSON 문서 조회·검토 후 교체, UTF-8·HEX 미리보기와 키 TTL 설정·해제",
    "SP-NS-012": "읽기 전용 명령 콘솔, Tab 명령 완성, RESP 응답 타입·HEX 표시, 연결별 최근 30건과 방향키 재입력, 변경·삭제·관리 명령 차단 사유",
    "SP-NS-013": "단독 서버의 채널·패턴 구독, UTF-8·HEX 수신 미리보기, 자동 재연결, 최근 100건 보관·지우기, 검토 후 UTF-8 발행",
    "SP-NS-014": "단독 서버의 메모리·클라이언트·초당 작업, DB별 키·만료 통계, 복제 역할·연결과 권한이 허용하는 최근 슬로로그 표시",
    "SP-NS-015": "단독 서버의 RDB·AOF 상태와 경로 조회, 세션별 허용·권한·승인으로 RDB 스냅샷과 AOF 재작성 요청과 완료 확인, 로컬 RDB 및 단일·다중 AOF 검사",
    "SP-NS-017": "접속 때 Redis 호환 주·부 버전과 Cluster 여부 확인, JSON.GET·JSON.SET 확인과 권한으로 명령 정보를 읽을 수 없는 상태 처리, 서버 지원 여부에 따른 JSON 필터·편집 UI",
    "SP-NS-018": "Redis 개별 키 또는 선택한 최대 50개 키의 미리보기와 동시 변경 차단, MongoDB 단일 문서·인덱스·일반 컬렉션 삭제 검토, 인덱스 영향 또는 전체 문서·인덱스·의존 뷰 표시, 컬렉션 UUID와 검토 정보 재확인, DELETE·DROP 및 PROD 승인",
    "SP-ST-004": "내장 SSH에서 유휴 연결 확인과 탭별 자동 재연결 횟수 설정, DNS·프록시·대역폭의 통합 설정은 미지원",
    "SP-ST-006": "프로젝트·연결 정의·즐겨찾기·열린 DB 연결 탭과 SQL 파일 탭·작업 공간 배치 저장, 이전 배치 스냅샷 복원, 메타데이터 이관 전 검증 백업",
    "SP-ST-009": "로컬 독립 실행형 도구의 설치·업데이트·직전 버전 전환·삭제·정리 재시도, 기존 PATH 우선 및 탭별 선택",
    "SP-ST-016": "연결 테스트·SFTP 시작·네트워크 진단의 세션별 기록 수준과 최근 100건 관리, 허용된 항목만 담은 JSON 미리보기와 로컬 저장",
    "SP-ST-017": "SQLite 트랜잭션과 버전 비교로 여러 창의 작업 공간 배치 저장 충돌 감지",
    "SP-ST-011": "Windows 휴대형·표준·지정 데이터 경로 및 새 폴더로 검증 복사",
    "SP-ST-012": "작업 공간별 상단 표시 이름·정지 PNG 로고·시작 안내와 시작 도구 선택, 조직 지정 프로필과 시작 도구 적용, 이전 분할 배치 보존",
    "SP-ST-013": "도구 모음에서 여섯 도구의 표시를 개인이 선택하거나 조직이 지정, 숨긴 도구를 더보기와 명령 팔레트에서 실행. 서비스와 기능별 실행 차단은 남아 있음",
    "SP-ST-001": "화면 설정의 테마·밀도, 터미널 표시·스크롤백·시각적 알림 설정과 재시작 뒤 선택 유지",
    "SP-ST-002": "터미널 글꼴·색상·스크롤백, 내장 SSH 연결별 문자 인코딩, 키 매핑, 붙여넣기 확인·지연 정책, 기기별 출력·로그 기본 폴더",
    "SP-ST-014": "Windows 작업 공간과 선택한 SSH 신뢰 파일을 검증하여 새 폴더에 백업",
    "SP-SEC-016": "PostgreSQL·MySQL·MariaDB 모니터에서 요청 접수와 후속 조회로 본 종료 여부를 구분하고 응답 유실 시 결과 미확인 안내. MongoDB 모니터에서 취소 요청과 실제 종료를 구분",
    "SP-SEC-007": "Tauri 콘텐츠 보안 정책",
    "SP-SEC-008": "메타데이터·셀 변경 값 바인딩, 일반 SQL 읽기 전용 검사와 SSH 인자 분리·대상 검증",
    "SP-SEC-003": "SFTP 원격 단일·일괄 삭제와 SQLite 셀 변경의 영향·운영 확인, 쓰기 SQL의 범위·연결·환경·위험 유형 표시, MySQL 계열 복원의 원본·새 DB·환경 확인과 기존 이름 충돌 방지",
    "SP-SEC-004": "SSH 호스트 키 지문 확인·변경 차단과 이력, 웹 TLS 인증서 검증, RDP 서버 인증 실패 시 연결 거부 설정",
    "SP-SEC-006": "SSH·SFTP와 PostgreSQL, MySQL·MariaDB, Redis, MongoDB, SQL Server 로그인, Oracle 연결 암호 및 Snowflake 토큰의 Windows 사용자별 자격 증명 저장, 작업 공간·프로필 설정과 SSH 호스트 키 검증, 임시 버퍼 정리",
    "SP-SEC-009": "작업 기록에서 SQL·행 데이터·경로·자격 증명 제외, 감사 기록 검색에서 객체·작업 ID·정책 세부 정보 제외, 최근 SQL의 자격 증명 추정 문장 제외·보관 기간·개별 및 연결별 삭제",
    "SP-SEC-011": "로컬 변경·백업·복원·DB 내보내기·편집, PostgreSQL·MySQL 계열·SQL Server·Oracle·Snowflake SQL 실행 결과와 PostgreSQL 스크립트 JSON 저장 결과, Redis 키와 MongoDB 문서 변경·삭제 및 결과 미확인, SFTP 파일 작업과 SSH 연결·키 이력 기록",
    "SP-SEC-015": "운영 SQL 실행에서 PostgreSQL·MySQL 계열 스크립트 및 SQL Server·Oracle·Snowflake의 식별된 변경에 PROD 확인. SQLite·PostgreSQL·MySQL 계열 그리드 변경, Redis 키·MongoDB 문서 변경, SFTP 삭제·원격 편집 저장에도 확인",
    "SP-NFR-001": "SQLite 작업을 별도 스레드에서 실행",
    "SP-NFR-002": "한 번에 최대 100행 표시",
    "SP-NFR-004": "내장 SSH 네트워크 단절과 정상 종료 구분, 수동·선택형 자동 재연결, 이전 출력과 로그 보존, 연결된 SFTP와 수동 해제 상태 복구",
    "SP-NFR-005": "작업 공간·연결 복원, 선택형 Windows SQL·SFTP 초안 암호화, 로컬 모델 초안과 비정상 종료 뒤 복구",
    "SP-NFR-006": "v1~v4 작업 공간을 백업한 뒤 트랜잭션으로 v5 이관, 손상된 배치의 이전 스냅샷 복원",
    "SP-NFR-009": "SQLite 대시보드 최초 조회와 갱신에서 중단 요청, SQLite 중단 확인, 완료 결과 폐기, 시간 초과와 확인 불가를 구분",
    "SP-NFR-010": "단축키 설정 창의 키보드 탐색과 동작 이름, 좁은 화면·강제 색 모드 지원, 도구와 연결·문서 탭 탐색. 전체 화면의 스크린리더·확대 검증은 남아 있음",
    "SP-NFR-013": "연결 테스트·SSH 연동·파일 전용·경유 SFTP 시작과 네트워크 검사별 오류 ID와 구성 요소, 프로토콜 단계, 재시도 조건, 확인할 항목을 기록하고 결과와 연결",
    "SP-NFR-014": "Windows 작업 현황에서 터미널·파일 연결·RDP·SSH 터널과 클라이언트 수, DB 탭별 쿼리, 전송 상태·크기, 작업 공간의 백업 예약과 최근 실행을 확인하고 상세 기록으로 이동. 백업 이외의 예약 작업은 미집계",
    "SP-AT-025": "작업 공간 이관 전 검증된 백업과 실패 시 원본 보존, v32 이관 후 기본 이름 규칙 적용과 기존 계획·이력·파일 지문 보존",
    "SP-SEC-013": "Windows SQLite 예약 백업에 생성 지문 저장, 보존 기간 이후 미리보기와 파일 ID·경로·크기·SHA-256 재확인 및 대상 핸들로 영구 삭제",
    "SP-AT-024": "SQLite 로컬 메타데이터 및 로컬 조회",
    "SP-AT-016": "SQLite 격리 파일 복원, PostgreSQL 새 DB 행·복합 외래 키·SHA-256·오류 롤백, MySQL·MariaDB 앱 격리 복원에서 객체·행·SHA-256·이름 충돌·부분 결과 검증, MongoDB TLS 독립 서버와 복제 세트에서 일반·빈 컬렉션·시계열·의존 뷰의 내용·정의·인덱스 비교, Redis 격리 RDB에서 DB 0·3·31 키 수와 만료 확인 및 별도 검증 서버에서 RDB·AOF 값과 TTL 확인, SQL Server 앱의 BAK 생성·체크섬과 격리 새 DB 복원 행·큰 정수·바이너리·파일 경로·충돌 검증, Oracle 앱의 예약 덤프 SHA-256 검사와 세 가지 방식 가져오기 및 대상 스키마·테이블스페이스·기존 행 보존·38자리 숫자·RAW·유니코드 대조",
    "SP-NS-001": "MongoDB에서 계정에 공개된 데이터베이스·컬렉션·뷰·인덱스 조회, 새 데이터베이스의 첫 컬렉션과 유효성 규칙·읽기 전용 뷰 생성, 서버에 저장된 유효성 규칙과 뷰 정의 조회, 검토를 거친 유효성 규칙 변경·제거와 뷰 원본·파이프라인 수정, 일반 컬렉션의 동일 데이터베이스 내 이름 변경과 삭제, 인덱스 생성·숨김과 TTL 변경·삭제",
    "SP-NS-002": "MongoDB 일반 컬렉션에서 JSON·트리·그리드로 단일 문서 삽입·복제·수정·삭제, 중첩 필드와 배열 편집, BSON 타입·필드 순서 보존과 원본/변경 검토, 문서 및 컬렉션의 동시 변경 차단",
    "SP-NS-003": "MongoDB 비교·논리 필터, 표시 필드, 정렬과 페이지 조회, 중첩 AND·OR와 BSON 값의 찾기 빌더, 컬렉션·뷰의 적용 필터 전체 일치 건수, BSON Canonical Extended JSON 표시",
    "SP-NS-004": "MongoDB 집계 단계 편집·순서 변경·활성 토글, 중간 및 전체 읽기 전용 미리보기, 프로젝트 저장·복제와 JSON 교환",
    "SP-NS-005": "MongoDB 컬렉션·뷰의 무작위 문서 표본, 중첩 필드·배열 경로별 등장 비율과 BSON 유형별 문서 수, 혼합 유형 필터",
    "SP-NS-006": "MongoDB 인덱스 키 순서·고유·TTL·숨김 조회, 일반 컬렉션의 단일·복합·텍스트·TTL·지리·해시 인덱스 생성, 검토 후 숨김·TTL 변경 및 단일 삭제",
    "SP-NS-007": "MongoDB 필터·표시 필드·정렬 결과를 Canonical Extended JSON 또는 CSV로 내보내기, BSON 왕복 검증과 CSV 타입 손실 표시, 기존 컬렉션에 Extended JSON·JSON Lines·CSV 가져오기와 BSON 매핑, mongodump 아카이브 생성과 일반 컬렉션 또는 데이터베이스 복원",
    "SP-NS-008": "MongoDB 연결 통계·활성 명령·선택 DB의 최근 프로파일러 기록 각 권한별 조회, 5초 자동 새로 고침 선택, 단독 서버에서 본인 find·count·distinct의 대상 확인과 승인 후 취소 및 감사 기록",
    "SP-BK-009": "MongoDB JSON·CSV 가져오기와 내보내기, mongodump로 데이터베이스나 일반 컬렉션 백업, 서버·도구 버전을 확인하고 mongorestore로 새 컬렉션 또는 새 데이터베이스에 복원",
    "SP-BK-010": "직접 TLS·ACL 연결을 통한 단독 Redis의 전체 논리 DB RDB 다운로드와 검증, 서버 RDB 스냅샷·AOF 재작성 완료 확인, RDB와 단일·다중 AOF 검사 및 로컬 RDB 격리 복원",
    "SP-AT-018": "실제 MongoDB 서버에서 제한 계정·TLS·BSON 문서 조회, 문서 편집 및 동시 변경 차단, 표본 스키마 분석, 단계별 집계 미리보기와 파이프라인 저장·교환, 실제 Redis 서버에서 ACL·TLS·논리 DB·SCAN, 여섯 타입 조회·편집, 바이너리 입력, TTL 설정·해제, 선택 삭제의 동시 변경 차단, Pub/Sub 구독·발행·재연결·결과 미확인 검증. Redis JSON 명령 감지·검토·동시 변경 응답은 RESP 테스트로 확인하며 모듈 활성 서버 검증 대기",
    "SP-AT-010": "SQLite·PostgreSQL의 기본 키 기반 다중 셀·행 미리보기·적용·취소·롤백·동시 수정 검사, PostgreSQL 행 수준 보안과 커밋 제약 오류에서 전체 롤백, MySQL·MariaDB 복합 키·미리보기·적용·취소·롤백·동시 변경 확인",
    "SP-AT-011": "SQLite 바인딩·실행 계획·페이지·취소·시간 초과, PostgreSQL 타입별 바인딩·예상/실제 계획·SSH 경유 서버 취소, MySQL·MariaDB 매개변수 계획·실제 분석·요청 중단 확인",
    "SP-AT-012": "Windows 앱의 SQLite→PostgreSQL 기존·새 테이블 전송에서 값과 타입 대조, 길이·정밀도 오류, 복합 기본 키와 생성 SQL 확인, 중복 키의 새 테이블 롤백 및 미리보기 이후 이름 충돌 검증",
    "SP-AT-014": "Windows SQLite 단방향·양방향, 13번째 행 이동, 수동 선택·대상 우선, 범위 충돌과 제외 열 보존, 운영 확인·양쪽 백업·재검증. 코어에서 제약 오류 시 두 파일 롤백과 WAL 처리 검증",
    "SP-AT-005": "Windows 앱에서 선택 대상과 운영 확인, 암호 질문 전환 시 전체 중단, Enter 포함 여부와 SSH 인코딩별 전송 결과 검증",
    "SP-AT-007": "Windows 로컬 CMD·PowerShell 입출력과 종료 정리",
    "SP-AT-001": "SSH 동일 알고리즘 키 변경 차단·명시적 재확인·교체 후 이전 키 차단",
    "SP-AT-002": "저장된 SSH 접속과 인증을 공유하는 SFTP 파일 창에서 UTF-8 원격 파일 편집·저장·재조회",
    "SP-AT-003": "SFTP 원본 변경 시 해시 충돌 감지, 편집 내용 유지와 새 원격 파일 또는 로컬 초안 보관",
    "SP-AT-006": "Windows에서 SSH 점프 경유 PostgreSQL·MySQL·MariaDB 연결, 터널 중단 안내와 동일 터널 재연결, SQL 초안 유지 및 실행",
}

items = {}
for line in SPEC.read_text(encoding="utf-8").splitlines():
    bullet = re.match(r"^- \*\*(SP-[A-Z]+-\d{3})\s+([^:]+):\*\*\s*(.*)", line)
    table = re.match(r"^\|\s*(SP-(?:NFR|AT)-\d{3})\s*\|\s*([^|]+)\|\s*([^|]+)\|", line)
    match = bullet or table
    if match:
        requirement_id, title, detail = (part.strip() for part in match.groups())
        if requirement_id in items:
            raise ValueError(f"중복 요구사항 ID: {requirement_id}")
        items[requirement_id] = (title, detail)

referenced = set(re.findall(r"SP-[A-Z]+-\d{3}", SPEC.read_text(encoding="utf-8")))
if not items or set(PARTIAL) - items.keys() or referenced != items.keys():
    raise ValueError(f"명세 ID 확인 실패. 누락: {sorted(referenced - items.keys())}")

with OUTPUT.open("w", encoding="utf-8-sig", newline="") as target:
    writer = csv.writer(target)
    writer.writerow(["id", "title", "requirement", "status", "implemented_subset", "evidence"])
    for requirement_id, (title, detail) in items.items():
        subset = PARTIAL.get(requirement_id, "")
        evidence = ""
        if subset:
            if requirement_id in {"SP-UI-018", "SP-CN-006"}:
                evidence = "src-tauri/src/workspace_link.rs; src-tauri/src/workspace_shortcut.rs; src-tauri/src/workspace_protocol.rs; src-tauri/src/data_location.rs; src-tauri/src/main.rs; src/WorkspaceLinkDialog.tsx; src/QuickConnectDialog.tsx; src/workspaceLink.ts; src/workspaceLink.css; src/main.tsx; tests/workspace-link.test.mjs; tests/workspace-link.cjs; tests/workspace-link-launch.cjs"
                evidence += "; src/databaseCatalog.ts; src/backupPlanTarget.ts; src/BackupBatchView.tsx; src/ConnectionTabDialog.tsx; src/DatabaseConnectionTabs.tsx; src/TerminalWorkspace.tsx; tests/workspace-database-link.cjs; tests/workspace-backup-link.cjs; tests/workspace-ssh-link.cjs"
            elif requirement_id.startswith("SP-BI-") or requirement_id == "SP-AT-020":
                evidence = "src/BiDashboard.tsx; src/biData.ts; src/biAggregate.ts; tests/bi-dashboard.cjs"
                if requirement_id in {"SP-BI-005", "SP-BI-014", "SP-BI-015", "SP-BI-016", "SP-AT-020"}:
                    evidence += "; src/BiFieldEditor.tsx; src/biFieldEditor.css; src/biFields.ts; src/biCalculate.ts; crates/stackport-core/src/dashboards/fields.rs"
                    evidence += "; tests/bi-calculate.test.mjs; tests/bi-fields.cjs"
                if requirement_id == "SP-BI-011":
                    evidence += "; src/BiExport.tsx; src/biLibrary.css; tests/bi-access.cjs; crates/stackport-core/src/lib.rs"
                if requirement_id in {"SP-BI-001", "SP-BI-005", "SP-BI-006", "SP-BI-009", "SP-BI-011", "SP-BI-014", "SP-BI-015", "SP-AT-020"}:
                    evidence += "; src/BiProjectLibrary.tsx; src/BiLibrary.tsx; src/BiSave.tsx; src/biLayout.ts; src/biStorage.ts; src-tauri/src/main.rs"
                    evidence += "; crates/stackport-core/src/dashboards.rs; crates/stackport-core/src/query.rs; crates/stackport-core/tests/dashboard_sources.rs; crates/stackport-core/tests/dashboards.rs; tests/bi-template.cjs; tests/bi-layout.test.mjs"
                if requirement_id in {"SP-BI-001", "SP-BI-002", "SP-BI-009", "SP-BI-012", "SP-BI-015", "SP-AT-020"}:
                    evidence += "; src/BiLaunch.tsx; src/useBiDataset.ts; crates/stackport-core/src/query.rs; crates/stackport-core/tests/sqlite_dataset.rs; tests/bi-data.test.mjs"
                if requirement_id in {"SP-BI-002", "SP-BI-009", "SP-BI-012", "SP-BI-015", "SP-AT-020"}:
                    evidence += "; src/biRefresh.ts; src/BiRefreshDialog.tsx; src/biRefresh.css; tests/bi-refresh.test.mjs; tests/bi-refresh.cjs"
                if requirement_id in {"SP-BI-002", "SP-BI-012"}:
                    evidence += "; src/biStorage.ts; src/BiProjectLibrary.tsx; tests/bi-template.cjs; crates/stackport-core/tests/dashboard_sources.rs"
                if requirement_id in {"SP-BI-003", "SP-BI-004", "SP-BI-006", "SP-BI-007", "SP-BI-010", "SP-BI-016", "SP-AT-020"}:
                    evidence += "; src/BiInspector.tsx; src/BiChart.tsx; src/biChartGeometry.ts; src/biDashboard.css; tests/bi-chart-geometry.test.mjs; tests/bi-aggregate.test.mjs"
                if requirement_id in {"SP-BI-004", "SP-BI-013", "SP-BI-014", "SP-BI-015", "SP-AT-020"}:
                    evidence += "; src/BiChartTips.tsx; tests/bi-style.cjs"
                if requirement_id == "SP-BI-004":
                    evidence += "; src/BiReport.tsx; src/biLayout.ts; crates/stackport-core/src/dashboards.rs; crates/stackport-core/tests/dashboards.rs; tests/bi-layout.test.mjs"
                if requirement_id in {"SP-BI-006", "SP-BI-010", "SP-BI-013", "SP-BI-014", "SP-AT-020"}:
                    evidence += "; src/biPages.ts; src/BiPageBar.tsx; src/biPages.css; tests/bi-pages.test.mjs; tests/bi-pages.cjs"
                if requirement_id == "SP-BI-010":
                    evidence += "; src/WindowFullscreen.tsx; src-tauri/src/terminal_window.rs"
                if requirement_id in {"SP-BI-007", "SP-BI-008", "SP-BI-014", "SP-BI-016", "SP-AT-020"}:
                    evidence += "; src/BiFilterEditor.tsx; src/biRange.ts; tests/bi-range.test.mjs; tests/bi-ranges.cjs"
                if requirement_id in {"SP-BI-007", "SP-AT-020"}:
                    evidence += "; src/biSelection.ts; tests/bi-selection.test.mjs"
                if requirement_id in {"SP-BI-003", "SP-BI-004", "SP-BI-007", "SP-BI-013", "SP-BI-015", "SP-BI-016", "SP-AT-020"}:
                    evidence += "; src/biKinds.ts; src/biAnalysis.ts; src/biDistribution.ts; tests/bi-analysis.test.mjs; tests/bi-distribution.test.mjs; tests/bi-visuals.cjs"
                if requirement_id in {"SP-BI-003", "SP-BI-004", "SP-AT-020"}:
                    evidence += "; src/biChartKit.ts; src/BiCategoryCharts.tsx; src/BiDistributionCharts.tsx; src/BiCoordinateCharts.tsx; src/biWorld.ts; tools/build_bi_land.py"
                    evidence += "; src/biCategoryGeometry.ts; src/biCoordinateGeometry.ts; tests/bi-category-geometry.test.mjs; tests/bi-coordinate-geometry.test.mjs"
                if requirement_id in {"SP-BI-013", "SP-BI-015", "SP-AT-020"}:
                    evidence += "; src/BiExport.tsx; crates/stackport-core/src/result_export/chart.rs; crates/stackport-core/tests/bi_chart_csv.rs; tests/column-mask-native.cjs"
                    evidence += "; src/biScene.ts; crates/stackport-core/src/bi_artwork.rs; crates/stackport-core/src/bi_artwork/scene.rs; crates/stackport-core/src/result_export/chart/workbook.rs"
                    evidence += "; crates/stackport-core/tests/bi_artwork.rs; crates/stackport-core/tests/bi_chart_xlsx.rs; tests/bi-export.cjs"
                    evidence += "; src/BiReport.tsx; src/biPrint.ts; src/biPrintRender.tsx; tests/bi-print.test.mjs; tests/bi-report.cjs; tests/verify-bi-report.py"
            elif requirement_id in {"SP-NS-001", "SP-NS-003", "SP-NS-006"}:
                evidence = "crates/stackport-core/src/mongo.rs; crates/stackport-core/src/mongo/query.rs; src/MongoWorkspace.tsx; tests/mongo-smoke.cjs"
                if requirement_id == "SP-NS-003":
                    evidence += "; crates/stackport-core/src/mongo/find_builder.rs; src/MongoFindBuilder.tsx"
            elif requirement_id == "SP-NS-002":
                evidence = "crates/stackport-core/src/mongo/document_edit.rs; crates/stackport-core/src/mongo/document_snapshot.rs; crates/stackport-core/src/mongo/document_structure.rs; src/MongoDocumentEditDialog.tsx; src/MongoDocumentStructure.tsx; tests/mongo-smoke.cjs"
            elif requirement_id == "SP-NS-004":
                evidence = "crates/stackport-core/src/mongo/pipeline.rs; crates/stackport-core/src/mongo/pipeline_store.rs; crates/stackport-core/tests/mongo_pipelines.rs; src/MongoPipeline.tsx; tests/mongo-smoke.cjs"
            elif requirement_id == "SP-NS-005":
                evidence = "crates/stackport-core/src/mongo/schema.rs; src/MongoSchemaAnalysis.tsx; tests/mongo-smoke.cjs"
            elif requirement_id == "SP-NS-008":
                evidence = "crates/stackport-core/src/mongo.rs; src-tauri/src/main.rs; src/MongoWorkspace.tsx"
            elif requirement_id.startswith("SP-NS-") or requirement_id == "SP-AT-018":
                evidence = "crates/stackport-core/src/redis.rs; crates/stackport-core/src/redis/keys.rs; src/RedisWorkspace.tsx; tests/redis-smoke.cjs"
            elif requirement_id in {"SP-BK-013", "SP-BK-014", "SP-AT-016"}:
                evidence = "crates/stackport-core/tests/restore.rs; tests/desktop-smoke.cjs; src/SqliteRestoreDialog.tsx; src-tauri/"
            elif requirement_id in {"SP-BK-005", "SP-BK-011", "SP-BK-017"}:
                evidence = "crates/stackport-core/src/postgres/backup.rs; src/PostgresBackupDialog.tsx; tests/postgres-smoke.cjs"
            elif requirement_id == "SP-BK-015":
                evidence = "crates/stackport-core/src/backup_sql.rs; crates/stackport-core/src/backup_sql/sqlite.rs; crates/stackport-core/src/postgres/sql_file.rs; crates/stackport-core/src/query/file.rs; crates/stackport-core/src/mysql/sql/file.rs; crates/stackport-core/src/sql_server/query/file.rs; src/BackupSqlDialog.tsx; src/SqlFileExecutionDialog.tsx; tests/postgres-smoke.cjs; tests/desktop-smoke.cjs; tests/mysql-smoke.cjs; tests/sql-server-smoke.cjs"
            elif requirement_id.startswith("SP-BK-"):
                evidence = "crates/stackport-core/tests/backup.rs; tests/desktop-smoke.cjs; src/; src-tauri/"
            elif requirement_id in {"SP-DB-010", "SP-DB-014", "SP-DB-018"}:
                evidence = "crates/stackport-core/tests/schema.rs; tests/desktop-smoke.cjs; src/; src-tauri/"
            elif requirement_id == "SP-DB-011":
                evidence = "src/ModelComparisonDialog.tsx; src/modelComparison.ts; crates/stackport-core/src/model_ddl_export.rs; crates/stackport-core/src/schema_sync.rs; crates/stackport-core/src/postgres/model_sync/creation.rs; tests/schema-model-smoke.cjs; tests/postgres-smoke.cjs"
                evidence += "; crates/stackport-core/src/model_ddl_export/mysql_creation.rs; crates/stackport-core/src/mysql/model_sync/creation.rs; tests/mysql-smoke.cjs"
                evidence += "; src/ModelDefinitionEditor.tsx; crates/stackport-core/tests/model_ddl.rs"
                evidence += "; crates/stackport-core/src/model_ddl_export/identity.rs"
                evidence += "; crates/stackport-core/src/model_ddl_export/indexes.rs"
            elif requirement_id == "SP-DB-015":
                evidence = "src/SqlQueryBuilderDialog.tsx; src/SqliteViewSave.tsx; src/sqlQueryBuilder.ts; crates/stackport-core/src/schema_sync/view.rs; tests/desktop-smoke.cjs"
            elif requirement_id in {"SP-DB-017", "SP-DB-020"}:
                evidence = "tests/postgres-smoke.cjs"
            elif requirement_id in {"SP-DB-023", "SP-DB-024", "SP-DB-025", "SP-SEC-016"}:
                evidence = "crates/stackport-core/src/postgres/monitor.rs; crates/stackport-core/src/postgres/session.rs; src/PostgresServerMonitor.tsx; tests/postgres-smoke.cjs"
            elif requirement_id == "SP-DB-030":
                evidence = "crates/stackport-core/src/mysql.rs; crates/stackport-core/src/mysql/capabilities.rs; crates/stackport-core/src/mysql/plan.rs; crates/stackport-core/src/mysql/sql.rs; src/MysqlPlanSupport.tsx; src/MysqlSqlWorkspace.tsx; tests/mysql-smoke.cjs"
                evidence += "; crates/stackport-core/tests/support/mysql-plan-8.4.json"
                evidence += "; crates/stackport-core/src/redis.rs; crates/stackport-core/src/redis/json.rs; src/RedisWorkspace.tsx; tests/redis-smoke.cjs"
            elif requirement_id in {"SP-DT-002", "SP-DT-008"}:
                evidence = "crates/stackport-core/src/postgres/value.rs; crates/stackport-core/src/local_file.rs; crates/stackport-core/src/png_preview.rs; src/PostgresValueDialog.tsx; src/StructuredPreviewView.tsx; tests/postgres-smoke.cjs"
            elif requirement_id == "SP-DT-017":
                evidence = "src/main.tsx; src/PostgresWorkspace.tsx; src/RelationalWorkspace.tsx; src/databaseSearchRequest.ts; src-tauri/src/main.rs; crates/stackport-core/src/table_query.rs; crates/stackport-core/src/query/column_statistics.rs; crates/stackport-core/src/postgres/session.rs; crates/stackport-core/src/mysql/record_count.rs; crates/stackport-core/src/sql_server/catalog.rs; crates/stackport-core/src/oracle/catalog.rs; crates/stackport-core/src/oracle/query/value_search.rs; crates/stackport-core/src/snowflake/catalog.rs; crates/stackport-core/src/snowflake/api/tests/record_count.rs; crates/stackport-core/tests/sqlite_column_statistics.rs; tests/sqlite-relations-smoke.cjs; tests/grid-clipboard-smoke.cjs; tests/record-form.cjs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs; tests/relational-value-search-smoke.cjs"
            elif requirement_id == "SP-DT-009":
                evidence = "src/ForeignKeyPicker.tsx; src/foreignKeyPicker.css; src/databaseSearchRequest.ts; src/SqliteEditDialog.tsx; src/PostgresEditDialog.tsx; src/RowChangeDialog.tsx; src/MysqlGridEditDialog.tsx; src-tauri/src/main.rs; crates/stackport-core/src/foreign_key_picker.rs; crates/stackport-core/src/query/foreign_keys.rs; crates/stackport-core/src/postgres/foreign_keys.rs; crates/stackport-core/src/postgres/session.rs; crates/stackport-core/src/mysql/foreign_keys.rs; crates/stackport-core/tests/sqlite_foreign_keys.rs; tests/database-search-request.test.mjs; tests/sqlite-foreign-key-smoke.cjs; tests/grid-clipboard-smoke.cjs; tests/mysql-smoke.cjs"
            elif requirement_id == "SP-DT-012":
                evidence = "src/GridFindBar.tsx; src/gridFindBar.css; src/gridSearch.ts; src/gridSearchCore.ts; src/gridSearch.worker.ts; src/GridDraftReplace.tsx; src/gridDraftReplace.css; src/gridReplace.ts; src/gridEditDialog.css; src/DatabasePreviewGrid.tsx; src/SqliteEditDialog.tsx; src/PostgresEditDialog.tsx; tests/grid-search.test.mjs; tests/grid-replace.test.mjs; tests/grid-search-smoke.cjs; tests/grid-clipboard-smoke.cjs; src/DatabaseValueSearch.tsx; src/databaseValueSearch.css; src-tauri/src/main.rs; crates/stackport-core/src/data_search.rs; crates/stackport-core/src/query/value_search.rs; crates/stackport-core/src/postgres/value_search.rs; crates/stackport-core/src/mysql/value_search.rs; crates/stackport-core/tests/sqlite_value_search.rs; tests/database-value-search-smoke.cjs; tests/mysql-smoke.cjs; src/RelationalWorkspace.tsx; crates/stackport-core/src/sql_server/query/value_search.rs; crates/stackport-core/src/oracle/query/value_search.rs; crates/stackport-core/src/snowflake/query/value_search.rs; crates/stackport-core/src/snowflake/api/tests/value_search.rs; tests/relational-value-search.cjs; tests/relational-value-search-smoke.cjs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs; tests/snowflake-smoke.cjs"
            elif requirement_id == "SP-DT-013":
                evidence = "src/GridColumnLayout.ts; src/GridColumnLayoutDialog.tsx; src/gridValuePresentation.ts; crates/stackport-core/src/postgres/grid_layout.rs; tests/grid-value-presentation.test.mjs; tests/desktop-smoke.cjs; tests/postgres-smoke.cjs"
            elif requirement_id == "SP-DT-018":
                evidence = "src/CellTextEditor.tsx; src/cellTextEditor.css; src/cellCalendar.ts; src/cellJson.ts; src/BlobCellEditor.tsx; src/blobCell.ts; src/blobCellEditor.css; src/SqliteEditDialog.tsx; src/PostgresEditDialog.tsx; src/MysqlGridEditDialog.tsx; src/RowChangeDialog.tsx; crates/stackport-core/src/edit.rs; crates/stackport-core/tests/edit.rs; tests/cell-json.test.mjs; tests/cell-calendar.test.mjs; tests/blob-cell.test.mjs; tests/cell-editor.cjs; tests/grid-clipboard-smoke.cjs; tests/mysql-smoke.cjs"
                evidence += "; src/gridEditDialog.css; crates/stackport-core/src/edit/row.rs; crates/stackport-core/src/postgres/edit/row.rs"
            elif requirement_id == "SP-DT-019":
                evidence = "src/GridRowSelection.tsx; src/gridClipboard.ts; src/GridPasteDialog.tsx; src/structuredFilePreview.ts; src/main.tsx; src/PostgresWorkspace.tsx; src/PostgresSqlWorkspace.tsx; crates/stackport-core/src/json_import.rs; crates/stackport-core/src/edit/row.rs; crates/stackport-core/src/postgres/edit/row/paste.rs; src-tauri/src/main.rs; crates/stackport-core/tests/json_import.rs; crates/stackport-core/tests/json_paste.rs; tests/structured-preview.test.mjs; tests/grid-clipboard.test.mjs; tests/grid-clipboard-smoke.cjs; tests/postgres-smoke.cjs"
            elif requirement_id == "SP-DT-016":
                evidence = "src/relationNavigation.ts; src/RelationBrowser.tsx; src/relationBrowser.css; src/databaseSearchRequest.ts; src/main.tsx; src/PostgresWorkspace.tsx; src/MysqlWorkspace.tsx; src/DatabasePreviewGrid.tsx; src-tauri/src/main.rs; crates/stackport-core/src/relations.rs; crates/stackport-core/src/query/relations.rs; crates/stackport-core/src/postgres/relations.rs; crates/stackport-core/src/postgres/session.rs; crates/stackport-core/src/mysql/relations.rs; crates/stackport-core/tests/sqlite_relations.rs; tests/relation-navigation.test.mjs; tests/sqlite-relations-smoke.cjs; tests/grid-clipboard-smoke.cjs; tests/mysql-smoke.cjs; src/RelationalWorkspace.tsx; crates/stackport-core/src/sql_server/relations.rs; crates/stackport-core/src/oracle/relations.rs; crates/stackport-core/src/snowflake/relations.rs; crates/stackport-core/src/snowflake/api/tests/relations.rs; tests/relational-value-search-smoke.cjs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs; tests/snowflake-smoke.cjs"
            elif requirement_id in {"SP-DT-014", "SP-DT-015"}:
                evidence = "src/GridStatisticsDialog.tsx; src/gridStatisticsDialog.css; src/gridStatistics.ts; src/databaseStatCell.ts; src/DatabasePreviewGrid.tsx; src/main.tsx; src/PostgresWorkspace.tsx; src/MysqlWorkspace.tsx; src/RelationalWorkspace.tsx; tests/grid-statistics.test.mjs; tests/database-stat-cell.test.mjs; tests/grid-statistics-smoke.cjs"
                if requirement_id == "SP-DT-014":
                    evidence += "; crates/stackport-core/src/query/column_statistics.rs; crates/stackport-core/src/table_query.rs; crates/stackport-core/tests/sqlite_column_statistics.rs; src-tauri/src/main.rs"
            elif requirement_id == "SP-AT-006":
                evidence = "crates/stackport-core/src/ssh_tunnel/runtime.rs; crates/stackport-core/src/postgres/session.rs; src/PostgresWorkspace.tsx; tests/postgres-smoke.cjs"
            elif requirement_id in {"SP-DB-026", "SP-MG-013"}:
                evidence = "crates/stackport-core/src/schema_compare.rs; crates/stackport-core/tests/schema_compare.rs; src/SchemaComparisonDialog.tsx; src-tauri/src/main.rs; tests/sql-file-smoke.cjs"
            elif requirement_id in {"SP-MG-014", "SP-MG-018"}:
                evidence = "crates/stackport-core/src/schema_sync.rs; crates/stackport-core/tests/schema_sync.rs; src/SchemaComparisonDialog.tsx; src-tauri/src/main.rs; tests/sql-file-smoke.cjs"
                if requirement_id == "SP-MG-018":
                    evidence += "; crates/stackport-core/src/sqlite_data_sync/plan.rs; crates/stackport-core/src/sqlite_data_sync/transaction.rs; crates/stackport-core/tests/sqlite_data_sync.rs; src/SqliteDataComparisonDialog.tsx; tests/sqlite-data-sync-smoke.cjs"
            elif requirement_id in {"SP-MG-015", "SP-MG-016", "SP-MG-017", "SP-AT-014"}:
                evidence = "crates/stackport-core/src/sqlite_data_sync.rs; crates/stackport-core/src/sqlite_data_sync/snapshot.rs; crates/stackport-core/src/sqlite_data_sync/plan.rs; crates/stackport-core/src/sqlite_data_sync/transaction.rs; crates/stackport-core/tests/sqlite_data_sync.rs; src/SqliteDataComparisonDialog.tsx; src-tauri/src/main.rs; tests/sqlite-data-sync-smoke.cjs"
            elif requirement_id in {"SP-MG-009", "SP-MG-010", "SP-MG-011", "SP-MG-012", "SP-AT-012"}:
                evidence = "crates/stackport-core/src/postgres/edit/row/sqlite_transfer.rs; crates/stackport-core/src/postgres/edit/row/sqlite_transfer/create.rs; crates/stackport-core/src/postgres/edit/row/paste.rs; src/SqlitePostgresTransferDialog.tsx; src/PostgresWorkspace.tsx; src-tauri/src/main.rs; tests/sqlite-postgres-transfer-smoke.cjs; tests/sqlite-postgres-create-transfer-smoke.cjs"
                if requirement_id == "SP-MG-009":
                    evidence += "; crates/stackport-core/src/postgres/edit/row/sqlite_transfer/profiles.rs"
            elif requirement_id == "SP-MG-025":
                evidence = "crates/stackport-core/src/postgres/edit/row/sqlite_transfer/profiles.rs; src/SqlitePostgresTransferDialog.tsx; src/PostgresWorkspace.tsx; crates/stackport-core/tests/migration.rs; tests/sqlite-postgres-transfer-smoke.cjs; tests/sqlite-postgres-create-transfer-smoke.cjs"
            elif requirement_id in {"SP-MD-016", "SP-MD-020", "SP-MG-024"}:
                evidence = "crates/stackport-core/src/schema_document.rs; crates/stackport-core/tests/schema.rs; src/SchemaDocumentDialog.tsx; src-tauri/src/main.rs; tests/sql-file-smoke.cjs"
                evidence += "; crates/stackport-core/src/schema_dictionary.rs; crates/stackport-core/src/postgres/catalog.rs; crates/stackport-core/src/mysql/structure.rs; src/LiveSchemaDictionaryDialog.tsx; tests/postgres-smoke.cjs; tests/mysql-smoke.cjs"
                evidence += "; crates/stackport-core/src/sql_server/dictionary.rs; crates/stackport-core/src/oracle/dictionary.rs; crates/stackport-core/src/snowflake/dictionary.rs; crates/stackport-core/src/snowflake/api/tests.rs; src/RelationalWorkspace.tsx; tests/relational-dictionary.cjs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs; tests/snowflake-smoke.cjs"
                if requirement_id in {"SP-MD-016", "SP-MD-020"}:
                    evidence += "; crates/stackport-core/src/model_dictionary.rs; crates/stackport-core/tests/schema_model.rs; src/ModelDictionaryDialog.tsx; src-tauri/src/pdf_export.rs; tests/schema-model-smoke.cjs"
            elif requirement_id in {"SP-MG-001", "SP-MG-004", "SP-MG-006", "SP-MG-007", "SP-MG-026"}:
                evidence = "src/main.tsx; src/PostgresWorkspace.tsx"
            elif requirement_id == "SP-DB-022" or requirement_id.startswith("SP-MG-"):
                evidence = "crates/stackport-core/tests/schema.rs; crates/stackport-core/tests/result_export.rs; tests/desktop-smoke.cjs; src/ResultExportDialog.tsx; src-tauri/"
            elif requirement_id in {"SP-UI-011", "SP-SEC-011", "SP-FL-023"}:
                evidence = "crates/stackport-core/tests/audit.rs; crates/stackport-core/src/sftp/audit.rs; tests/sftp-smoke.cjs; tests/ssh-smoke.cjs; src/main.tsx"
            elif requirement_id == "SP-SEC-009":
                evidence = "crates/stackport-core/tests/audit.rs; tests/desktop-smoke.cjs; src/; src-tauri/"
            elif requirement_id == "SP-AT-025":
                evidence = "crates/stackport-core/tests/migration.rs"
            elif requirement_id == "SP-NFR-005":
                evidence = "crates/stackport-core/src/sql_recovery.rs; crates/stackport-core/src/sftp_recovery.rs; crates/stackport-core/src/schema_model.rs; tests/sql-draft-recovery-smoke.cjs; tests/sftp-smoke.cjs; tests/schema-model-smoke.cjs; tests/workspace-resume-smoke.cjs"
            elif requirement_id == "SP-NFR-006":
                evidence = "crates/stackport-core/tests/migration.rs; crates/stackport-core/tests/workspace_resume.rs"
            elif requirement_id in {"SP-ST-011", "SP-ST-014"}:
                evidence = "src-tauri/src/data_location.rs; tests/portable-smoke.cjs; crates/stackport-core/tests/workspace_copy.rs; tests/desktop-smoke.cjs"
            elif requirement_id == "SP-CN-015":
                evidence = "crates/stackport-core/src/ssh_transport.rs; crates/stackport-core/src/terminal/routed.rs; src/SshRouteDialog.tsx; src-tauri/src/main.rs; tests/sftp-smoke.cjs"
            elif requirement_id in {"SP-CN-017", "SP-CN-018", "SP-NW-007"}:
                evidence = "crates/stackport-core/src/ssh_tunnel.rs; crates/stackport-core/src/ssh_tunnel/runtime.rs; crates/stackport-core/tests/ssh_tunnel.rs; src/SshTunnelPanel.tsx; tests/ssh-tunnel-smoke.cjs"
            elif requirement_id == "SP-TM-004":
                evidence = "src/TerminalWorkspace.tsx; src/terminalDisplay.css; crates/stackport-core/src/terminal.rs; tests/terminal-interactive-smoke.cjs; tests/terminal-ssh-input.cjs"
            elif requirement_id == "SP-TM-006":
                evidence = "src/TerminalWorkspace.tsx; src/AppearanceDialog.tsx; src/terminalInput.ts; src/terminalClipboard.ts; tests/terminal-input.test.mjs; tests/terminal-clipboard.cjs; tests/terminal-ssh-input.cjs; tests/terminal-smoke.cjs; tests/ssh-terminal-settings.cjs"
            elif requirement_id == "SP-TM-007":
                evidence = "src/TerminalWorkspace.tsx; src/terminalClipboard.ts; src/terminalPaste.ts; src/TerminalPasteDialog.tsx; tests/terminal-paste.test.mjs; tests/terminal-clipboard.cjs; tests/terminal-smoke.cjs; tests/ssh-terminal-settings.cjs"
            elif requirement_id == "SP-TM-009":
                evidence = "src/TerminalSnippetLibrary.tsx; src/TerminalSnippetFields.tsx; src/terminalSnippets.ts; src/TerminalWorkspace.tsx; crates/stackport-core/src/terminal_snippets.rs; crates/stackport-core/tests/terminal_snippets.rs; tests/terminal-snippets.test.mjs; tests/terminal-snippets-smoke.cjs; tests/terminal-ssh-snippets.cjs"
            elif requirement_id == "SP-TM-010":
                evidence = "src/terminalHistory.ts; src/terminalHistoryCapture.ts; src/TerminalHistoryDialog.tsx; src/TerminalWorkspace.tsx; tests/terminal-history.test.mjs; tests/terminal-history-capture.test.mjs; tests/terminal-history-smoke.cjs; tests/terminal-ssh-history.cjs"
            elif requirement_id in {"SP-TM-020", "SP-ST-009"}:
                evidence = "src/TerminalToolsDialog.tsx; src/terminalTools.ts; src/LocalTerminalDialog.tsx; src/TerminalWorkspace.tsx; src-tauri/src/tool_packages.rs; src-tauri/src/main.rs; crates/stackport-core/src/tool_packages.rs; crates/stackport-core/src/tool_packages/signature.rs; crates/stackport-core/src/tool_packages/catalog.rs; crates/stackport-core/src/terminal/local.rs; crates/stackport-core/tests/tool_packages.rs; tests/local-terminal.test.mjs; tests/terminal-tool-picker.cjs; tests/terminal-tools-smoke.cjs"
            elif requirement_id in {"SP-TM-001", "SP-TM-018", "SP-TM-019"}:
                evidence = "src/TerminalWorkspace.tsx; src/LocalTerminalDialog.tsx; src/localTerminal.ts; src/SftpWorkspace.tsx; src-tauri/src/main.rs; crates/stackport-core/src/terminal/local.rs; crates/stackport-core/tests/local_terminal.rs; crates/stackport-core/tests/workspace_resume.rs; tests/local-terminal.test.mjs; tests/local-terminal-smoke.cjs; tests/local-folder-terminal-smoke.cjs"
            elif requirement_id == "SP-TM-015":
                evidence = "src/TerminalWorkspace.tsx; src/terminalStartup.ts; src/TerminalStartupDialog.tsx; src-tauri/src/main.rs; crates/stackport-core/src/terminal/startup.rs; crates/stackport-core/tests/terminal_startup.rs; tests/terminal-startup.test.mjs; tests/terminal-startup-smoke.cjs"
            elif requirement_id in {"SP-TM-013", "SP-TM-014"}:
                evidence = "src/TerminalWorkspace.tsx; src/terminalMacros.ts; src/terminalMacroPort.ts; src/useTerminalMacros.tsx; src/TerminalMacroDialog.tsx; src/TerminalMacroStepEditor.tsx; crates/stackport-core/src/terminal_macros.rs; crates/stackport-core/tests/terminal_macros.rs; src-tauri/src/main.rs; tests/terminal-macros.test.mjs; tests/terminal-macros-smoke.cjs; tests/terminal-ssh-macros.cjs"
            elif requirement_id == "SP-TM-012":
                evidence = "src/TerminalWorkspace.tsx; src/TerminalBroadcastDialog.tsx; src/TerminalBatchResults.tsx; src/terminalBatch.ts; crates/stackport-core/src/terminal/batch.rs; crates/stackport-core/src/terminal/batch/channel.rs; src-tauri/src/main.rs; tests/terminal-batch.test.mjs; tests/terminal-ssh-batch.cjs; tests/terminal-ssh-batch-group.cjs; tests/sftp-smoke.cjs"
            elif requirement_id in {"SP-TM-011", "SP-AT-005"}:
                evidence = "src/TerminalWorkspace.tsx; src/TerminalBroadcastDialog.tsx; src/terminalBroadcast.ts; src/terminalInputQueue.ts; src/terminalHistoryCapture.ts; crates/stackport-core/src/terminal/encoded_input.rs; src-tauri/src/main.rs; tests/terminal-broadcast.test.mjs; tests/terminal-input-queue.test.mjs; tests/terminal-broadcast-smoke.cjs; tests/terminal-ssh-broadcast.cjs; tests/ssh-terminal-settings.cjs"
            elif requirement_id in {"SP-CN-019", "SP-TM-003"}:
                evidence = "src/SshTerminalSettingsDialog.tsx; src/sshTerminalSettings.ts; src/TerminalWorkspace.tsx; crates/stackport-core/src/terminal.rs; crates/stackport-core/src/terminal/encoded_input.rs; src-tauri/src/main.rs; tests/ssh-terminal-settings.test.mjs; tests/ssh-terminal-settings.cjs; tests/sftp-smoke.cjs; tests/terminal-smoke.cjs"
            elif requirement_id == "SP-CN-020":
                evidence = "src/main.tsx; src/WorkspaceExplorer.tsx; src/TerminalWorkspace.tsx; src/sshGroupPlan.ts; src/SshGroupPlanDialog.tsx; tests/ssh-group-plan.test.mjs; tests/sftp-smoke.cjs; tests/database-group-smoke.cjs"
            elif requirement_id in {"SP-CN-004", "SP-ST-004", "SP-NFR-004"}:
                evidence = "crates/stackport-core/src/ssh_transport.rs; crates/stackport-core/src/ssh/credentials.rs; crates/stackport-core/src/terminal/routed/recovery.rs; crates/stackport-core/src/terminal/routed.rs; src-tauri/src/main.rs; src/TerminalWorkspace.tsx; src/SshRecovery.tsx; src/SftpWorkspace.tsx; src/terminalDirectory.ts; src/QuickTerminalBar.tsx; src/main.tsx; tests/terminal-directory.test.mjs; tests/ssh-reconnect.cjs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-001":
                evidence = "crates/stackport-core/src/terminal/routed.rs; crates/stackport-core/src/sftp.rs; crates/stackport-core/src/ssh_diagnostics.rs; src/main.tsx; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; src/SshDiagnosticResult.tsx; src/SshRouteDialog.tsx; src-tauri/src/main.rs; tests/sftp-smoke.cjs"
                evidence += "; crates/stackport-core/src/ssh_transport/interactive.rs; src/SshInteractive.tsx"
                evidence += "; crates/stackport-core/src/ssh_transport/agent.rs; tests/ssh-agent.cjs"
            elif requirement_id == "SP-TM-002":
                evidence = "crates/stackport-core/src/ssh.rs; crates/stackport-core/src/terminal/routed.rs; src/TerminalWorkspace.tsx; tests/ssh-smoke.cjs; tests/sftp-smoke.cjs"
            elif requirement_id in {"SP-UI-001", "SP-UI-002", "SP-CN-001", "SP-CN-003", "SP-CN-023"}:
                evidence = "crates/stackport-core/tests/ssh_profiles.rs; crates/stackport-core/tests/workspace.rs; tests/ssh-smoke.cjs; src/; src-tauri/"
            elif requirement_id == "SP-UI-012":
                evidence = "crates/stackport-core/src/workspace_resume.rs; crates/stackport-core/tests/workspace_resume.rs; tests/workspace-resume-smoke.cjs; tests/sftp-smoke.cjs; tests/rdp-smoke.cjs; src/WorkspaceResume.ts; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; src/RdpWorkspace.tsx; src/SqlTabs.tsx; src/main.tsx"
            elif requirement_id in {"SP-ST-006", "SP-ST-017"}:
                evidence = "crates/stackport-core/src/workspace_resume.rs; crates/stackport-core/tests/workspace_resume.rs; tests/workspace-resume-smoke.cjs; src/WorkspaceResume.ts; src/main.tsx"
            elif requirement_id == "SP-UI-013":
                evidence = "src/WorkspaceExplorer.tsx; src/TerminalWorkspace.tsx; tests/sftp-smoke.cjs; src/DatabaseFolderDialog.tsx; crates/stackport-core/tests/database_folders.rs; src/ConnectionRenameDialog.tsx; crates/stackport-core/tests/connection_rename.rs; src/ConnectionDeleteDialog.tsx; crates/stackport-core/tests/connection_delete.rs; tests/workspace-batch-selection-smoke.cjs; src/BackupBatchView.tsx; tests/backup-batch-smoke.cjs"
            elif requirement_id in {"SP-ST-012", "SP-ST-013"}:
                evidence = "src-tauri/src/workspace_presentation.rs; src-tauri/src/main.rs; src/WorkspaceProfile.tsx; src/profileLogo.ts; src/workspaceProfile.css; src/main.tsx; tests/profile-logo.test.mjs; tests/workspace-profile.cjs"
            elif requirement_id in {"SP-UI-015", "SP-ST-001", "SP-TM-008"}:
                evidence = "src/appearance.ts; src/theme.css; src/styles.css; src/main.tsx; src/AppearanceDialog.tsx; src/terminalAppearance.ts; src/TerminalWorkspace.tsx; tests/appearance-smoke.cjs; tests/terminal-appearance.test.mjs; tests/terminal-appearance-smoke.cjs; tests/terminal-smoke.cjs"
            elif requirement_id == "SP-ST-002":
                evidence = "src/AppearanceDialog.tsx; src/terminalAppearance.ts; src/sshTerminalSettings.ts; src/terminalInput.ts; src/terminalPaste.ts; src/TerminalPasteDialog.tsx; src/TerminalWorkspace.tsx; src/terminalOutputPath.ts; src/TerminalOutputDialog.tsx; tests/terminal-appearance-smoke.cjs; tests/ssh-terminal-settings.cjs; tests/terminal-input.test.mjs; tests/terminal-paste.test.mjs; tests/terminal-clipboard.cjs; tests/terminal-output-path.test.mjs; tests/terminal-output-folder-smoke.cjs; tests/terminal-tool-picker.cjs"
            elif requirement_id in {"SP-UI-006", "SP-UI-007"}:
                evidence = "src/CommandPalette.tsx; src/WorkspaceNavigation.tsx; src/WorkspaceSplit.tsx; src/TerminalWorkspace.tsx; src/main.tsx; tests/desktop-smoke.cjs; tests/terminal-smoke.cjs"
            elif requirement_id == "SP-NFR-014":
                evidence = "src/main.tsx; src/WorkspaceStatus.tsx; src/operationsOverview.css; src/SshTunnelPanel.tsx; tests/ssh-tunnel-smoke.cjs"
            elif requirement_id == "SP-NFR-009":
                evidence = "src/BiProjectLibrary.tsx; src/useBiDataset.ts; src/biRefresh.ts; src/biStorage.ts; src/BiDashboard.tsx; src/BiRefreshDialog.tsx; crates/stackport-core/src/query.rs; crates/stackport-core/tests/sqlite_dataset.rs; tests/bi-refresh.test.mjs; tests/bi-refresh.cjs; tests/bi-template.cjs"
            elif requirement_id in {"SP-UI-016", "SP-NFR-010"}:
                evidence = "src/KeyboardShortcutsDialog.tsx; src/keyboardShortcuts.css; src/workspaceShortcuts.ts; src/ShortcutContext.tsx; src/WorkspaceNavigation.tsx; src/WorkspaceSplit.tsx; src/DatabaseConnectionTabs.tsx; src/SqlTabs.tsx; src/TerminalWorkspace.tsx; src/main.tsx; tests/workspace-shortcuts.test.mjs; tests/keyboard-shortcuts-smoke.cjs; tests/keyboard-shortcuts-sql.cjs; tests/terminal-smoke.cjs"
            elif requirement_id in {"SP-UI-004", "SP-AT-004"}:
                evidence = "src/TerminalWorkspace.tsx; src/TerminalGrid.tsx; src/terminalGrid.css; src/terminalCells.css; src/terminalLayout.ts; src/TerminalBroadcastDialog.tsx; src/WorkspaceResume.ts; crates/stackport-core/src/workspace_resume.rs; crates/stackport-core/tests/workspace_resume.rs; tests/terminal-layout.test.mjs; tests/terminal-grid-smoke.cjs; tests/terminal-grid-resume-smoke.cjs; tests/sftp-smoke.cjs; tests/ssh-terminal-grid.cjs"
                if requirement_id == "SP-AT-004":
                    evidence += "; src-tauri/src/terminal_window.rs; src/DetachedTerminal.tsx; tests/terminal-detach-smoke.cjs"
                else:
                    evidence += "; src/WorkspaceLayout.ts; src/WorkspaceSplit.tsx; src/main.tsx; tests/desktop-smoke.cjs; tests/terminal-smoke.cjs"
            elif requirement_id == "SP-UI-005":
                evidence = "src-tauri/src/terminal_window.rs; src/TerminalWorkspace.tsx; src/DetachedTerminal.tsx; src/useTerminalWindow.ts; src/WindowFullscreen.tsx; src/terminalMirror.ts; tests/terminal-mirror.test.mjs; tests/terminal-detach-smoke.cjs; tests/ssh-terminal-grid.cjs"
            elif requirement_id == "SP-UI-019":
                evidence = "src/WorkspaceExitDialog.tsx; src/SqlRecoveryDialog.tsx; src/SqlTabs.tsx; src/main.tsx; src/SftpEditorDialog.tsx; src/SftpRecoveryDialog.tsx; src/ModelDocumentEditor.tsx; tests/schema-model-smoke.cjs; tests/sftp-smoke.cjs; tests/sql-file-smoke.cjs; tests/sql-draft-recovery-smoke.cjs"
            elif requirement_id == "SP-UI-003":
                evidence = "src/SqlTabs.tsx; tests/sql-file-smoke.cjs; src/WorkspaceNavigation.tsx; src/TerminalWorkspace.tsx; src/ConnectionTabDialog.tsx; tests/terminal-smoke.cjs; tests/ssh-smoke.cjs; tests/ssh-key-smoke.cjs; tests/rdp-smoke.cjs"
            elif requirement_id in {"SP-CN-005", "SP-CN-014"}:
                evidence = "crates/stackport-core/tests/ssh_exchange.rs; tests/ssh-profile-exchange-smoke.cjs; src/SshProfileExchange.tsx; crates/stackport-core/src/database_exchange.rs; crates/stackport-core/tests/database_exchange.rs; src/DatabaseProfileExchange.tsx; tests/desktop-smoke.cjs; src-tauri/"
            elif requirement_id == "SP-NW-001":
                evidence = "crates/stackport-core/tests/ports.rs; tests/ports-smoke.cjs; src/NetworkWorkspace.tsx; src/styles.css; src-tauri/"
            elif requirement_id == "SP-NW-002":
                evidence = "crates/stackport-core/tests/network.rs; tests/ports-smoke.cjs; src/NetworkDiagnosticsPanel.tsx; src-tauri/"
            elif requirement_id == "SP-NW-003":
                evidence = "crates/stackport-core/tests/web_check.rs; tests/ports-smoke.cjs; src/WebDiagnosticResult.tsx; src-tauri/"
            elif requirement_id == "SP-FL-007":
                evidence = "crates/stackport-core/src/sftp/queue_recovery.rs; crates/stackport-core/src/sftp/download.rs; crates/stackport-core/src/sftp/transfer.rs; crates/stackport-core/src/sftp/remote_stage.rs; src/SftpWorkspace.tsx; src/FileTransferQueueDialog.tsx; tests/sftp-smoke.cjs; crates/stackport-core/src/ftp/download.rs; crates/stackport-core/src/ftp/transfer.rs; src/FtpDialogs.tsx; tests/ftp-smoke.cjs"
            elif requirement_id in {"SP-FL-006", "SP-FL-021"}:
                evidence = "crates/stackport-core/src/sftp/download.rs; crates/stackport-core/src/sftp/upload.rs; crates/stackport-core/src/sftp/remote_stage.rs; crates/stackport-core/src/sftp/copy.rs; tests/sftp-smoke.cjs; src/SftpTransferStatus.tsx; src/FileTransferQueueDialog.tsx; src-tauri/"
                if requirement_id == "SP-FL-006":
                    evidence += "; src/SftpWorkspace.tsx; src/sftpPair.ts; tests/sftp-pair.test.mjs; crates/stackport-core/src/ftp/transfer.rs; src-tauri/src/ftp_commands.rs; tests/ftp-smoke.cjs"
            elif requirement_id == "SP-FL-010":
                evidence = "src/SftpPermissionsDialog.tsx; crates/stackport-core/src/sftp/permissions.rs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-011":
                evidence = "crates/stackport-core/src/sftp/preview.rs; crates/stackport-core/src/png_preview.rs; src/FilePreviewDialog.tsx; src/StructuredPreviewView.tsx; src/structuredFilePreview.ts; tests/structured-preview.test.mjs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-012":
                evidence = "src/CodeTextarea.tsx; src/editorSyntax.ts; src/SftpEditorDialog.tsx; src/SftpRecoveryDialog.tsx; crates/stackport-core/src/sftp/editor.rs; crates/stackport-core/src/sftp_recovery.rs; crates/stackport-core/tests/text_draft.rs; tests/editor-syntax.test.mjs; tests/sftp-smoke.cjs"
            elif requirement_id in {"SP-FL-013", "SP-AT-002", "SP-AT-003"}:
                evidence = "crates/stackport-core/src/sftp/editor.rs; crates/stackport-core/src/sftp/remote_stage.rs; crates/stackport-core/tests/text_draft.rs; tests/sftp-smoke.cjs; src/SftpEditorDialog.tsx"
            elif requirement_id == "SP-FL-014":
                evidence = "src/SftpExternalEditor.tsx; src/SftpEditorDialog.tsx; crates/stackport-core/src/sftp/editor/external.rs; tests/sftp-smoke.cjs"
            elif requirement_id in {"SP-FL-003", "SP-FL-024"}:
                evidence = "crates/stackport-core/src/sftp/mutation.rs; crates/stackport-core/src/sftp/copy.rs; crates/stackport-core/src/sftp/delete.rs; tests/sftp-smoke.cjs; src/SftpWorkspace.tsx; src-tauri/; crates/stackport-core/src/ftp/mutation.rs; src/FtpMutationDialog.tsx; tests/ftp-smoke.cjs"
                if requirement_id == "SP-FL-003":
                    evidence += "; src/SftpPairDialog.tsx; src/sftpPair.ts; src/FileTransferQueueDialog.tsx; crates/stackport-core/src/sftp/transfer.rs; crates/stackport-core/src/sftp/audit.rs; tests/sftp-pair.test.mjs"
            elif requirement_id == "SP-FL-015":
                evidence = "src/FilePairCompareDialog.tsx; src/FileDifferenceDialog.tsx; src/FileMergeDialog.tsx; src/fileCompare.ts; src/fileDifference.ts; src/FolderCompareDialog.tsx; crates/stackport-core/src/sftp/compare.rs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-016":
                evidence = "src/FolderCompareDialog.tsx; src/folderComparison.ts; src/fileCompare.ts; src/FolderSyncPlanDialog.tsx; crates/stackport-core/src/sftp/folder_tree.rs; tests/folder-comparison.test.mjs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-017":
                evidence = "src/FolderSyncPlanDialog.tsx; src/folderSyncPlan.ts; crates/stackport-core/src/sftp/sync.rs; crates/stackport-core/src/sftp/sync_replace.rs; crates/stackport-core/src/sftp/sync_delete.rs; tests/folder-sync-plan.test.mjs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-TM-021":
                evidence = "src/main.tsx; src/QuickTerminalBar.tsx; src/quickTerminal.ts; src/TerminalWorkspace.tsx; src-tauri/src/main.rs; src-tauri/src/quick_terminal.rs; src-tauri/src/quick_shortcut.rs; tests/quick-terminal.test.mjs; tests/quick-terminal-smoke.cjs; tests/quick-terminal-tray.cjs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-TM-023":
                evidence = "src/terminalDirectory.ts; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; src/SshDirectoryDialog.tsx; src/main.tsx; tests/terminal-directory.test.mjs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-TM-024":
                evidence = "src/TerminalOutputDialog.tsx; src/TerminalWorkspace.tsx; src/terminalTimeLog.ts; src/terminalLogMask.ts; src/terminalHistoryCapture.ts; src-tauri/src/main.rs; crates/stackport-core/src/terminal_output.rs; crates/stackport-core/tests/terminal_output.rs; tests/terminal-history-capture.test.mjs; tests/terminal-time-log.test.mjs; tests/terminal-recording-smoke.cjs; tests/terminal-ssh-recording.cjs; tests/ssh-terminal-settings.cjs"
            elif requirement_id == "SP-FL-018":
                evidence = "crates/stackport-core/src/terminal.rs; crates/stackport-core/tests/terminal.rs; src/terminalDirectory.ts; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; tests/terminal-smoke.cjs; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-022":
                evidence = "crates/stackport-core/src/sftp/sync_profile.rs; crates/stackport-core/tests/migration.rs; src/FolderSyncProfilesDialog.tsx; src/FolderSyncPlanDialog.tsx; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-019":
                evidence = "crates/stackport-core/src/sftp/delete.rs; crates/stackport-core/src/sftp/inspection.rs; crates/stackport-core/src/sftp/folder_tree.rs; src/SftpDeleteDialog.tsx; src/SftpBatchDeleteDialog.tsx; src/SftpFolderInspectionDialog.tsx; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-020":
                evidence = "crates/stackport-core/src/sftp/archive.rs; crates/stackport-core/src/sftp/archive_package.rs; crates/stackport-core/src/sftp/zip_package.rs; src/SftpArchiveDialog.tsx; src/SftpWorkspace.tsx; tests/sftp-smoke.cjs"
            elif requirement_id == "SP-FL-008":
                evidence = "crates/stackport-core/src/sftp/collision.rs; crates/stackport-core/src/sftp/compare.rs; crates/stackport-core/src/sftp/overwrite.rs; crates/stackport-core/src/sftp/mutation.rs; crates/stackport-core/src/sftp/download.rs; crates/stackport-core/src/sftp/upload.rs; crates/stackport-core/src/sftp/remote_stage.rs; src/FileTransferQueueDialog.tsx; src/SftpOverwriteDialog.tsx; tests/sftp-smoke.cjs"
                evidence += "; crates/stackport-core/src/sftp/copy.rs; crates/stackport-core/src/sftp/queue_recovery.rs; src/sftpPair.ts"
                evidence += "; crates/stackport-core/src/ftp/transfer.rs; tests/ftp-smoke.cjs"
            elif requirement_id in {"SP-FL-002", "SP-FL-004", "SP-FL-005", "SP-FL-009"}:
                evidence = "crates/stackport-core/src/ftp.rs; crates/stackport-core/src/ftp/transfer.rs; src-tauri/src/ftp_commands.rs; src/FtpDialogs.tsx; src/SftpWorkspace.tsx; tests/ftp-smoke.cjs"
                if requirement_id == "SP-FL-005":
                    evidence += "; crates/stackport-core/src/ftp/proxy.rs; tests/ftp_fixture.py"
                else:
                    evidence += "; crates/stackport-core/src/sftp.rs; tests/sftp-smoke.cjs"
                    if requirement_id in {"SP-FL-002", "SP-FL-009"}:
                        evidence += "; src/fileBrowse.ts"
                    if requirement_id == "SP-FL-002":
                        evidence += "; src/sftpPair.ts; src/sftp-pair.css; tests/sftp-pair.test.mjs"
                        evidence += "; crates/stackport-core/src/sftp/folder_tree.rs; crates/stackport-core/src/ftp/mutation.rs; src-tauri/src/main.rs; src/FolderNavigation.tsx; src/folderOutline.ts; src/folder-navigation.css; tests/folder-outline.test.mjs"
                    if requirement_id == "SP-FL-009":
                        evidence += "; crates/stackport-core/src/sftp/properties.rs; src-tauri/src/main.rs; src/SftpPropertiesDialog.tsx; src/sftpProperties.ts; tests/sftp-properties.test.mjs"
            elif requirement_id.startswith("SP-FL-"):
                evidence = "crates/stackport-core/src/sftp.rs; tests/sftp-smoke.cjs; src/SftpWorkspace.tsx; src-tauri/"
            elif requirement_id in {"SP-RG-001", "SP-RG-002", "SP-RG-003", "SP-RG-004", "SP-RG-018"}:
                evidence = "crates/stackport-core/src/rdp.rs; tests/rdp-smoke.cjs; src/RdpWorkspace.tsx; src-tauri/"
            elif requirement_id in {"SP-CN-002", "SP-UI-017", "SP-UI-020", "SP-ST-016", "SP-NFR-013"}:
                evidence = "crates/stackport-core/tests/network.rs; crates/stackport-core/src/network.rs; crates/stackport-core/src/ssh.rs; crates/stackport-core/src/ssh_diagnostics.rs; crates/stackport-core/src/database_diagnostics.rs; src/SshDiagnosticResult.tsx; src/DatabaseProfileTest.tsx; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; tests/ssh-smoke.cjs; tests/sftp-smoke.cjs; tests/database-profile-test.cjs; tests/desktop-smoke.cjs; src-tauri/"
                evidence += "; crates/stackport-core/src/diagnostic_journal.rs; crates/stackport-core/src/diagnostic_sample.rs; crates/stackport-core/src/sftp/diagnostics.rs; crates/stackport-core/src/sftp.rs; src-tauri/src/main.rs; src/DiagnosticJournal.tsx; src/DiagnosticResultNote.tsx; src/NetworkDiagnosticsPanel.tsx; src/WebDiagnosticResult.tsx; src/SshRouteDialog.tsx; tests/diagnostic-journal.cjs"
                if requirement_id == "SP-UI-017":
                    evidence += "; src/KeyboardShortcutsDialog.tsx; src/shortcutReference.ts; src/workspaceShortcuts.ts; tests/keyboard-shortcuts-smoke.cjs"
                if requirement_id == "SP-UI-020":
                    evidence += "; src-tauri/src/bin/stackport-cli.rs; src-tauri/tests/backup_cli.rs"
            elif requirement_id in {"SP-UI-014", "SP-SQ-009"}:
                evidence = "crates/stackport-core/tests/query_cancel.rs; crates/stackport-core/src/query.rs; tests/desktop-smoke.cjs; src/; src-tauri/"
            elif requirement_id == "SP-SQ-001":
                evidence = "src/CodeTextarea.tsx; src/editorSyntax.ts; src/SqlTabs.tsx; src/SqlFileDialog.tsx; src/main.tsx; tests/editor-syntax.test.mjs; tests/sql-file-smoke.cjs; tests/sql-document-tabs.cjs; tests/workspace-resume-smoke.cjs; tests/sql-draft-recovery-smoke.cjs"
            elif requirement_id == "SP-SQ-002":
                evidence = "crates/stackport-core/src/sql_completion.rs; src/sqlCompletion.ts; src/useEditorCompletion.ts; tests/sql-completion.test.mjs; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-003":
                evidence = "crates/stackport-core/src/sql_diagnostics.rs; crates/stackport-core/src/sql_statement.rs; src/SqlDiagnostics.tsx; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-004":
                evidence = "src/editorHover.tsx; src/sqlCompletion.ts; src/SqlDefinitionDialog.tsx; src/SqlSchemaDetails.tsx; crates/stackport-core/tests/schema.rs; tests/sql-completion.test.mjs; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-005":
                evidence = "src/sqlCompletion.ts; src/SqlAliasRenameDialog.tsx; crates/stackport-core/src/sql_refactor.rs; src/sqlFormatting.ts; tests/sql-completion.test.mjs; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-006":
                evidence = "src/sqlFormatting.ts; src/sqlFormatting.worker.ts; src/SqlFormatDialog.tsx; tests/sql-formatting.test.mjs; tests/sql-file-smoke.cjs"
            elif requirement_id in {"SP-SQ-018", "SP-SQ-025"}:
                evidence = "crates/stackport-core/src/sql_file.rs; crates/stackport-core/tests/sql_file.rs; src/SqlFileDialog.tsx; src/SqlTabs.tsx; tests/sql-file-smoke.cjs; tests/sql-document-tabs.cjs"
                if requirement_id == "SP-SQ-018":
                    evidence += "; crates/stackport-core/src/query/file.rs; crates/stackport-core/src/postgres/sql_file.rs; crates/stackport-core/src/mysql/sql/file.rs; crates/stackport-core/src/sql_server/query/file.rs; src/SqlFileExecutionDialog.tsx; tests/mysql-smoke.cjs; tests/sql-server-smoke.cjs"
            elif requirement_id == "SP-SQ-007":
                evidence = "src/main.tsx; crates/stackport-core/src/query.rs; crates/stackport-core/src/sql_statement.rs; crates/stackport-core/tests/sql_statement.rs; crates/stackport-core/tests/query_cancel.rs; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-008":
                evidence = "src/main.tsx; crates/stackport-core/src/query.rs; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-013":
                evidence = "src/main.tsx; src/SqlResultComparison.tsx; src/sqlResults.ts; tests/sql-results.test.mjs; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-012":
                evidence = "src/SqlQueryBuilderDialog.tsx; src/SqlBuilderClauses.tsx; src/sqlQueryBuilder.ts; tests/sql-query-builder.test.mjs; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-016":
                evidence = "crates/stackport-core/src/query.rs; crates/stackport-core/tests/table_query.rs; src/SqlQueryMetrics.tsx; tests/sql-file-smoke.cjs"
            elif requirement_id == "SP-SQ-017":
                evidence = "crates/stackport-core/src/sql_templates.rs; crates/stackport-core/tests/sql_templates.rs; src/SqlTemplateLibrary.tsx; src/SqlHistoryDialog.tsx; tests/sql-file-smoke.cjs; tests/postgres-smoke.cjs; tests/snowflake-editor-smoke.cjs"
            elif requirement_id == "SP-SQ-023":
                evidence = "src/main.tsx; src/sqlHistory.ts; src/SqlHistoryDialog.tsx; src/SqlTabs.tsx; crates/stackport-core/src/sql_risk.rs; tests/sql-history.test.mjs; tests/sql-file-smoke.cjs; tests/postgres-smoke.cjs; tests/mysql-smoke.cjs; tests/snowflake-editor-smoke.cjs"
            elif requirement_id in {"SP-MD-001", "SP-MD-003", "SP-MD-004", "SP-MD-005", "SP-MD-018"}:
                evidence = "src/ModelWorkspace.tsx; src/ModelDocumentEditor.tsx; src/ModelDefinitionEditor.tsx; crates/stackport-core/src/schema_model.rs; crates/stackport-core/tests/schema_model.rs; tests/schema-model-smoke.cjs"
                if requirement_id in {"SP-MD-005", "SP-MD-018"}:
                    evidence += "; src/modelImport.ts; tests/model-import.test.mjs; tests/postgres-smoke.cjs"
                if requirement_id == "SP-MD-005":
                    evidence += "; crates/stackport-core/src/model_ddl_export/oracle_generation.rs; crates/stackport-core/src/oracle/diagram/model_metadata.rs; tests/oracle-smoke.cjs"
                    evidence += "; crates/stackport-core/src/model_ddl_export/identity.rs; crates/stackport-core/tests/model_ddl.rs; tests/mysql-smoke.cjs"
                    evidence += "; crates/stackport-core/src/model_ddl_export/indexes.rs"
                    evidence += "; crates/stackport-core/src/model_ddl_export/snowflake_generation.rs; tests/snowflake-smoke.cjs"
                if requirement_id == "SP-MD-018":
                    evidence += "; crates/stackport-core/src/schema_model/archive.rs; crates/stackport-core/tests/model_archive.rs; src/ModelArchiveDialogs.tsx; src-tauri/src/main.rs"
            elif requirement_id == "SP-MD-007":
                evidence = "crates/stackport-core/src/model_ddl.rs; crates/stackport-core/src/model_ddl/mysql.rs; crates/stackport-core/tests/model_ddl.rs; src/ModelDdlImportDialog.tsx; src/SchemaModelImportDialog.tsx; tests/schema-model-smoke.cjs; tests/mysql-smoke.cjs"
                evidence += "; crates/stackport-core/src/model_ddl/sql_server.rs; crates/stackport-core/src/model_ddl/oracle.rs"
                evidence += "; crates/stackport-core/src/model_ddl/snowflake.rs; crates/stackport-core/src/model_ddl/snowflake/syntax.rs; tests/snowflake-smoke.cjs"
            elif requirement_id in {"SP-MD-008", "SP-MD-017"}:
                evidence = "crates/stackport-core/src/model_ddl_export.rs; crates/stackport-core/tests/model_ddl.rs; src/ModelDdlPreviewDialog.tsx; src/ModelComparisonDialog.tsx; src/ObjectDefinitionPanel.tsx; tests/schema-model-smoke.cjs; tests/postgres-smoke.cjs"
                evidence += "; crates/stackport-core/src/model_ddl_export/mysql_generation.rs; tests/mysql-smoke.cjs"
                evidence += "; crates/stackport-core/src/model_ddl_export/sql_server_generation.rs; tests/sql-server-smoke.cjs"
                if requirement_id == "SP-MD-008":
                    evidence += "; crates/stackport-core/src/model_ddl_export/oracle_generation.rs; tests/oracle-smoke.cjs"
                    evidence += "; crates/stackport-core/src/oracle/diagram/model_changes.rs; crates/stackport-core/src/model_ddl_export/oracle_changes.rs"
                    evidence += "; crates/stackport-core/src/model_ddl_export/sql_server_changes.rs"
                    evidence += "; crates/stackport-core/src/mysql/model_sync.rs"
                    evidence += "; crates/stackport-core/src/model_ddl_export/snowflake_generation.rs; tests/snowflake-smoke.cjs"
                    evidence += "; crates/stackport-core/src/model_ddl_export/snowflake_generation/changes.rs; crates/stackport-core/src/snowflake/diagram/model_baseline/changes.rs; crates/stackport-core/src/snowflake/diagram/model_baseline/changes/tests.rs"
                if requirement_id == "SP-MD-017":
                    evidence += "; crates/stackport-core/src/diagram_export.rs; crates/stackport-core/src/diagram_export/saved_layout.rs; crates/stackport-core/tests/diagram_export.rs; src/DiagramExportDialog.tsx; src/diagramExport.ts; src/SqlSchemaDiagramDialog.tsx; src-tauri/src/pdf_export.rs"
                    evidence += "; src/MysqlSchemaDiagramDialog.tsx; src/SqlServerSchemaDiagramDialog.tsx; src/OracleSchemaDiagramDialog.tsx; tests/oracle-smoke.cjs"
                    evidence += "; src/SnowflakeSchemaDiagramDialog.tsx; tests/snowflake-smoke.cjs"
            elif requirement_id in {"SP-MD-009", "SP-MD-010"}:
                evidence = "src/modelComparison.ts; src/ModelComparisonDialog.tsx; src/modelMerge.ts; crates/stackport-core/src/schema_model.rs; crates/stackport-core/src/schema_diagram.rs; tests/model-import.test.mjs; tests/schema-model-smoke.cjs; tests/postgres-smoke.cjs"
                if requirement_id == "SP-MD-009":
                    evidence += "; crates/stackport-core/src/model_ddl_export/sql_server_changes.rs"
                    evidence += "; crates/stackport-core/src/sql_server/diagram.rs; crates/stackport-core/src/sql_server/diagram.sql; src/sqlServerDiagram.ts; tests/sql-server-smoke.cjs"
                    evidence += "; crates/stackport-core/src/sql_server/model_sync.rs; src/SqlServerModelSyncReview.tsx"
                    evidence += "; crates/stackport-core/src/oracle/diagram.rs; tests/oracle-smoke.cjs"
                    evidence += "; crates/stackport-core/src/oracle/diagram/model_changes.rs; crates/stackport-core/src/model_ddl_export/oracle_changes.rs"
                    evidence += "; crates/stackport-core/src/oracle/diagram/model_changes/apply.rs; crates/stackport-core/src/oracle/diagram/model_changes/verify.rs; src/StatementModelSyncReview.tsx"
                    evidence += "; crates/stackport-core/src/postgres/diagram.rs; crates/stackport-core/src/postgres/session.rs; src/postgresDiagram.ts; crates/stackport-core/src/schema_sync.rs; crates/stackport-core/tests/schema_sync.rs; src/SchemaSyncReviewForm.tsx; crates/stackport-core/src/postgres/model_sync.rs; src/PostgresModelSyncReview.tsx"
                    evidence += "; crates/stackport-core/src/mysql/model_sync.rs; crates/stackport-core/src/mysql/model_sync/apply.rs; src/mysqlDiagram.ts; src/MysqlModelSyncReview.tsx; tests/mysql-smoke.cjs"
                    evidence += "; crates/stackport-core/src/snowflake/diagram/model_baseline.rs; crates/stackport-core/src/snowflake/api/tests.rs; src/snowflakeDiagram.ts; tests/snowflake-smoke.cjs"
                    evidence += "; crates/stackport-core/src/snowflake/diagram/model_baseline/changes.rs; crates/stackport-core/src/model_ddl_export/snowflake_generation/changes.rs"
                    evidence += "; crates/stackport-core/src/snowflake/diagram/model_baseline/apply.rs; crates/stackport-core/src/snowflake/diagram/model_baseline/verify.rs; crates/stackport-core/src/snowflake/api/tests/model_sync.rs"
            elif requirement_id == "SP-MD-011":
                evidence = "crates/stackport-core/src/model_conversion.rs; crates/stackport-core/src/model_conversion/mysql.rs; crates/stackport-core/tests/model_conversion.rs; src/ModelConversionDialog.tsx; src/ModelDocumentEditor.tsx; tests/schema-model-smoke.cjs; tests/postgres-smoke.cjs; tests/mysql-smoke.cjs"
                evidence += "; crates/stackport-core/src/model_conversion/sql_server.rs; crates/stackport-core/src/model_conversion/oracle.rs"
                evidence += "; crates/stackport-core/src/model_conversion/snowflake.rs"
            elif requirement_id == "SP-MD-012":
                evidence = "crates/stackport-core/src/model_naming.rs; crates/stackport-core/src/schema_model.rs; crates/stackport-core/src/model_ddl.rs; crates/stackport-core/src/model_ddl_export.rs; crates/stackport-core/tests/model_naming.rs; src/ModelNamingDialogs.tsx; src/ModelDefinitionEditor.tsx; tests/schema-model-smoke.cjs; tests/postgres-smoke.cjs"
            elif requirement_id == "SP-MD-013":
                evidence = "crates/stackport-core/src/model_glossary.rs; crates/stackport-core/src/model_naming.rs; crates/stackport-core/tests/model_glossary.rs; src/ModelGlossaryDialog.tsx; src/ModelWorkspace.tsx; tests/schema-model-smoke.cjs"
            elif requirement_id == "SP-MD-014":
                evidence = "crates/stackport-core/src/model_bulk_edit.rs; crates/stackport-core/src/model_naming.rs; crates/stackport-core/src/model_ddl_export.rs; crates/stackport-core/tests/schema_model.rs; src/ModelBulkEditDialog.tsx; src/ModelDocumentEditor.tsx; tests/schema-model-smoke.cjs; tests/postgres-smoke.cjs"
            elif requirement_id in {"SP-MD-002", "SP-MD-006", "SP-MD-015", "SP-MD-019"}:
                evidence = "crates/stackport-core/src/schema_diagram.rs; crates/stackport-core/src/postgres/diagram.rs; crates/stackport-core/tests/schema.rs; src/sqlSchemaDiagram.ts; src/SqlSchemaDiagramDialog.tsx; src/PostgresSchemaDiagramDialog.tsx; tests/sql-schema-diagram.test.mjs; tests/sql-file-smoke.cjs; tests/postgres-smoke.cjs"
                evidence += "; crates/stackport-core/src/mysql/diagram.rs; src/MysqlSchemaDiagramDialog.tsx; tests/mysql-smoke.cjs"
                evidence += "; crates/stackport-core/src/oracle/diagram.rs; crates/stackport-core/src/oracle/diagram_scope.sql; src/OracleSchemaDiagramDialog.tsx; tests/oracle-smoke.cjs"
                evidence += "; crates/stackport-core/src/sql_server/diagram.rs; crates/stackport-core/src/sql_server/diagram.sql; src/SqlServerSchemaDiagramDialog.tsx; tests/sql-server-smoke.cjs"
                if requirement_id in {"SP-MD-002", "SP-MD-015", "SP-MD-019"}:
                    evidence += "; crates/stackport-core/src/snowflake/diagram.rs; crates/stackport-core/src/snowflake/api/tests.rs; src/SnowflakeSchemaDiagramDialog.tsx; tests/snowflake-smoke.cjs"
                if requirement_id == "SP-MD-019":
                    evidence += "; src/diagramAnalysis.ts; src/DiagramAnalysisDialog.tsx; src/ModelDefinitionEditor.tsx; tests/schema-model-smoke.cjs"
                if requirement_id in {"SP-MD-002", "SP-MD-015"}:
                    evidence += "; src/ModelDefinitionEditor.tsx; tests/schema-model-smoke.cjs"
                if requirement_id == "SP-MD-015":
                    evidence += "; src/ModelLayoutDialog.tsx; src/ModelLayoutCanvas.tsx; src/modelDiagramLayout.ts; crates/stackport-core/src/schema_model/diagram_layout.rs; crates/stackport-core/tests/schema_model.rs"
                if requirement_id == "SP-MD-006":
                    evidence += "; crates/stackport-core/src/oracle/diagram/model_metadata.rs"
                    evidence += "; crates/stackport-core/src/snowflake/diagram/model_metadata.rs; src/SnowflakeSchemaDiagramDialog.tsx; tests/snowflake-smoke.cjs"
                    evidence += "; src/SchemaModelImportDialog.tsx; src/modelImport.ts; crates/stackport-core/src/schema_model.rs; crates/stackport-core/tests/schema_model.rs; tests/model-import.test.mjs; tests/schema-model-smoke.cjs"
            elif requirement_id in {"SP-SQ-010", "SP-SQ-014", "SP-SQ-015", "SP-AT-011"}:
                evidence = "crates/stackport-core/tests/query_parameters.rs; crates/stackport-core/tests/query_cancel.rs; tests/desktop-smoke.cjs; src/SqlParameterFields.tsx; src/SqliteQueryPlan.tsx; src-tauri/"
            elif requirement_id == "SP-CN-008":
                evidence = "crates/stackport-core/src/ssh.rs; tests/ssh-key-smoke.cjs; src/TerminalWorkspace.tsx; src-tauri/"
                evidence += "; crates/stackport-core/src/ssh_transport.rs; crates/stackport-core/src/ssh_transport/interactive.rs; src/SftpWorkspace.tsx; tests/sftp-smoke.cjs"
                evidence += "; crates/stackport-core/src/ssh_transport/agent.rs; src/SshAgentKeyField.tsx; src/SshRouteDialog.tsx; tests/ssh-agent.cjs"
            elif requirement_id == "SP-SEC-004":
                evidence = "crates/stackport-core/src/ssh.rs; crates/stackport-core/src/web_check/windows.rs; crates/stackport-core/src/rdp.rs; tests/ssh-smoke.cjs; tests/ports-smoke.cjs; tests/rdp-smoke.cjs"
            elif requirement_id == "SP-UI-008":
                evidence = "src/quickConnect.ts; src/QuickConnectDialog.tsx; src/main.tsx; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; src/RdpWorkspace.tsx; tests/quick-connect.test.mjs; tests/desktop-smoke.cjs; tests/postgres-smoke.cjs; tests/database-group-smoke.cjs; tests/sftp-smoke.cjs"
                evidence += "; src/FtpDialogs.tsx; crates/stackport-core/src/ftp.rs; tests/ftp-smoke.cjs"
            elif requirement_id == "SP-CN-009":
                evidence = "crates/stackport-core/src/ssh.rs; crates/stackport-core/src/ssh_transport/interactive.rs; crates/stackport-core/src/ssh_transport.rs; crates/stackport-core/src/ssh_diagnostics.rs; src-tauri/src/ssh_interactive.rs; src-tauri/src/main.rs; src/SshInteractive.tsx; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; src/SshRouteDialog.tsx; tests/ssh-smoke.cjs; tests/sftp-smoke.cjs"
                evidence += "; crates/stackport-core/src/ssh_transport/agent.rs; tests/ssh-agent.cjs"
            elif requirement_id in {"SP-CN-007", "SP-CN-010", "SP-CN-024", "SP-SEC-008", "SP-AT-001"}:
                evidence = "crates/stackport-core/src/ssh.rs; tests/ssh-smoke.cjs; src/TerminalWorkspace.tsx; src-tauri/"
            elif requirement_id in {"SP-TM-005", "SP-TM-022"}:
                evidence = "src/TerminalWorkspace.tsx; src/TerminalFilterDialog.tsx; src/terminalFilter.ts; src/terminalFilter.worker.ts; src/terminalText.ts; tests/terminal-text.test.mjs; tests/terminal-filter.test.mjs; tests/terminal-smoke.cjs"
                if requirement_id == "SP-TM-005":
                    evidence += "; crates/stackport-core/tests/terminal_output.rs; src/TerminalOutputDialog.tsx; src/terminalOutputDialog.css; src/terminalAppearance.ts; tests/terminal-appearance-smoke.cjs; src/TerminalPrintPreview.tsx; src/terminalPrint.css; src/terminalTimeLog.ts; src/terminalLogMask.ts; tests/terminal-time-log.test.mjs; tests/terminal-log-mask.test.mjs; tests/terminal-output-smoke.cjs; tests/ssh-terminal-settings.cjs"
                else:
                    evidence += "; src/terminalBufferLine.ts; src/terminalHighlights.ts; src/terminalHighlights.worker.ts; src/TerminalHighlightDialog.tsx; src/terminalHighlightSettings.ts; src/terminalLinks.ts; src/TerminalLinkDialog.tsx; src-tauri/src/terminal_link.rs; tests/terminal-links.test.mjs; tests/terminal-highlight-settings.test.mjs; tests/terminal-highlights.test.mjs; tests/terminal-highlights-smoke.cjs"
            elif requirement_id.startswith("SP-TM-") or requirement_id in {"SP-UI-003", "SP-UI-016", "SP-AT-007"}:
                evidence = "crates/stackport-core/tests/terminal.rs; tests/terminal-smoke.cjs; src/TerminalWorkspace.tsx; src-tauri/"
            elif requirement_id in {"SP-DT-010", "SP-DT-011"}:
                evidence = "crates/stackport-core/tests/table_query.rs; tests/desktop-smoke.cjs; src/TableQueryControls.tsx; src-tauri/"
            elif requirement_id in {"SP-SEC-003", "SP-SEC-015"}:
                evidence = "crates/stackport-core/tests/edit.rs; crates/stackport-core/src/sftp/delete.rs; crates/stackport-core/src/sftp/editor.rs; tests/desktop-smoke.cjs; tests/sftp-smoke.cjs; src/SftpDeleteDialog.tsx; src/SftpEditorDialog.tsx"
            elif requirement_id == "SP-DT-023":
                evidence = "crates/stackport-core/src/column_mask.rs; crates/stackport-core/src/result_export.rs; crates/stackport-core/src/result_export/masking.rs; crates/stackport-core/src/query.rs; crates/stackport-core/tests/column_mask.rs; crates/stackport-core/tests/migration.rs"
                evidence += "; crates/stackport-core/src/postgres/session.rs; crates/stackport-core/src/mysql.rs; crates/stackport-core/src/oracle/catalog.rs; crates/stackport-core/src/sql_server/catalog.rs; crates/stackport-core/src/snowflake/catalog.rs"
                evidence += "; src-tauri/src/main.rs; src/AppearanceDialog.tsx; src/ColumnMaskPanel.tsx; src/columnMask.css; src/GridRowSelection.tsx; tests/column-mask.cjs; tests/column-mask-native.cjs"
            elif (requirement_id.startswith("SP-DT-") and requirement_id != "SP-DT-001") or requirement_id == "SP-AT-010":
                evidence = "crates/stackport-core/tests/edit.rs; tests/desktop-smoke.cjs; src/; src-tauri/"
            else:
                evidence = "crates/stackport-core/tests/workspace.rs; src/; src-tauri/"
            if requirement_id in {"SP-BK-012", "SP-AU-001", "SP-AU-003", "SP-AU-006", "SP-AU-007", "SP-AU-008", "SP-AU-009", "SP-AU-012", "SP-AT-017"}:
                evidence = "crates/stackport-core/src/backup_schedule.rs; crates/stackport-core/src/backup_schedule/calendar.rs; crates/stackport-core/src/postgres/schedule.rs; crates/stackport-core/src/mysql/schedule.rs; crates/stackport-core/src/redis/schedule.rs; crates/stackport-core/src/mongo/schedule.rs; crates/stackport-core/src/sql_server/backup/schedule.rs; crates/stackport-core/src/oracle/data_pump/schedule.rs; src/BackupPlanDialog.tsx; src-tauri/src/backup_schedule.rs; tests/sqlite-backup-plan-smoke.cjs; tests/postgres-smoke.cjs; tests/mysql-smoke.cjs; tests/redis-smoke.cjs; tests/mongo-smoke.cjs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs"
            if requirement_id in {"SP-UI-011", "SP-BK-012", "SP-AU-008"}:
                evidence += "; crates/stackport-core/src/backup_schedule/history.rs; src/BackupHistoryView.tsx"
                if requirement_id == "SP-UI-011":
                    evidence += "; tests/sqlite-backup-plan-smoke.cjs; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-MG-024", "SP-AU-001", "SP-AU-003", "SP-AU-006", "SP-AU-007", "SP-AU-008"}:
                evidence += "; crates/stackport-core/src/dictionary_schedule.rs; crates/stackport-core/tests/dictionary_schedule.rs; src-tauri/src/dictionary_schedule.rs; src/DictionaryScheduleDialog.tsx; tests/sql-file-smoke.cjs; tests/relational-dictionary-schedule.cjs; tests/postgres-smoke.cjs; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-BK-012", "SP-AU-012"}:
                evidence += "; crates/stackport-core/src/backup_schedule/validation.rs"
            if requirement_id == "SP-AU-012":
                evidence += "; crates/stackport-core/src/backup_schedule/batch/preview.rs; src/BackupBatchPreview.tsx; src-tauri/src/bin/stackport-cli.rs; src-tauri/tests/backup_batch.rs; tests/backup-batch-smoke.cjs"
            if requirement_id == "SP-AU-015":
                evidence = "src-tauri/src/bin/stackport-cli.rs; src-tauri/src/bin/stackport-cli/backup_http.rs; crates/stackport-core/src/backup_schedule/automation.rs; crates/stackport-core/src/backup_schedule/automation_auth.rs; crates/stackport-core/src/backup_schedule/batch/api.rs; crates/stackport-core/src/backup_schedule/execution.rs; src-tauri/tests/backup_cli.rs; src-tauri/tests/backup_http.rs; tests/sqlite-backup-plan-smoke.cjs; .github/workflows/windows-release.yml"
            if requirement_id in {"SP-AU-004", "SP-AU-010", "SP-AU-013"}:
                evidence = "crates/stackport-core/src/backup_schedule/batch.rs; src/BackupBatchView.tsx; src-tauri/src/bin/stackport-cli.rs; src-tauri/tests/backup_batch.rs; tests/backup-batch-smoke.cjs"
            if requirement_id == "SP-AU-004":
                evidence += "; crates/stackport-core/src/backup_schedule/batch_template.rs; src/BackupBatchTemplateDialog.tsx"
            if requirement_id == "SP-AU-006":
                evidence += "; crates/stackport-core/src/backup_schedule/batch.rs; src/BackupBatchView.tsx; src-tauri/tests/backup_batch.rs; tests/backup-batch-smoke.cjs"
            if requirement_id == "SP-AU-005":
                evidence = "crates/stackport-core/src/backup_schedule/variables.rs; crates/stackport-core/src/backup_schedule/batch.rs; src/BackupWorkspaceVariablesDialog.tsx; src/BackupBatchView.tsx; src-tauri/src/bin/stackport-cli.rs; src-tauri/tests/backup_batch.rs; tests/backup-batch-smoke.cjs"
            if requirement_id in {"SP-AU-005", "SP-AU-009", "SP-AU-017"}:
                webhook_evidence = "crates/stackport-core/src/backup_schedule/batch_webhook.rs; src/BackupWebhookDialog.tsx"
                if requirement_id != "SP-AU-005":
                    webhook_evidence += "; src-tauri/tests/backup_batch.rs; tests/backup-batch-smoke.cjs"
                evidence = webhook_evidence if requirement_id == "SP-AU-017" else evidence + "; " + webhook_evidence
            if requirement_id in {"SP-AU-009", "SP-AU-017"}:
                evidence += "; crates/stackport-core/src/backup_schedule/batch_email.rs; crates/stackport-core/src/backup_schedule/batch_email/smtp/tests.rs; src/BackupEmailDialog.tsx"
            if requirement_id == "SP-AU-011":
                evidence = "crates/stackport-core/src/backup_schedule/batch_template.rs; src/BackupBatchTemplateDialog.tsx; src/BackupTemplateComparison.tsx; src/backupTemplateChanges.ts; tests/backup-template-changes.test.mjs; src/BackupBatchView.tsx; src-tauri/src/bin/stackport-cli.rs; src-tauri/tests/backup_batch.rs; tests/backup-batch-smoke.cjs"
            if requirement_id == "SP-BK-012":
                evidence += "; crates/stackport-core/src/backup_schedule/file_name.rs"
            if requirement_id in {"SP-BK-011", "SP-BK-012", "SP-BK-016", "SP-AU-016", "SP-SEC-013"}:
                backup_evidence = "crates/stackport-core/src/backup_artifact.rs; crates/stackport-core/src/backup_artifact/windows.rs; src/BackupPlanDialog.tsx; tests/sqlite-backup-plan-smoke.cjs; tests/postgres-smoke.cjs"
                evidence = evidence + "; " + backup_evidence if requirement_id.startswith("SP-BK-") else backup_evidence
            if requirement_id in {"SP-CN-007", "SP-CN-012", "SP-CN-013", "SP-SEC-006"}:
                credential_evidence = "crates/stackport-core/src/credential_store/windows.rs; crates/stackport-core/src/ssh/credentials.rs; src/SshPasswordOptions.tsx; src/SshRouteDialog.tsx; tests/sftp-smoke.cjs; tests/ssh-tunnel-smoke.cjs; crates/stackport-core/src/postgres/credentials.rs; crates/stackport-core/src/mysql/credentials.rs; crates/stackport-core/src/redis/credentials.rs; crates/stackport-core/src/mongo/credentials.rs; crates/stackport-core/src/db_profiles.rs; src/DatabasePasswordField.tsx; tests/postgres-smoke.cjs; tests/mysql-smoke.cjs; tests/redis-smoke.cjs; tests/mongo-smoke.cjs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs; crates/stackport-core/src/snowflake/api/tests.rs; tests/snowflake-editor-smoke.cjs"
                evidence = credential_evidence if requirement_id in {"SP-CN-013", "SP-SEC-006"} else evidence + "; " + credential_evidence
            if requirement_id in {
                "SP-UI-002", "SP-UI-006", "SP-UI-011", "SP-CN-001", "SP-CN-003", "SP-CN-011", "SP-CN-012",
                "SP-CN-023", "SP-DB-001", "SP-DB-004", "SP-DB-005", "SP-DB-006", "SP-DB-007", "SP-DB-009",
                "SP-DB-010", "SP-DB-021", "SP-DB-022", "SP-DB-028", "SP-DB-029", "SP-DT-001",
                "SP-DT-006",
            }:
                evidence += "; crates/stackport-core/src/postgres/; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-ST-012", "SP-ST-013", "SP-UI-015", "SP-UI-012", "SP-ST-001"}:
                evidence += "; src/AppearanceDialog.tsx; src/ToolPreferencesPanel.tsx; src/toolPreferencesPanel.css; src/toolPreferences.ts; src/WorkspaceNavigation.tsx; src/WorkspaceLayout.ts; tests/tool-preferences.test.mjs; tests/tool-preferences.cjs"
            if requirement_id in {"SP-UI-006", "SP-UI-007", "SP-UI-018", "SP-CN-006"}:
                evidence += "; src/ModelWorkspace.tsx; src/schemaModel.ts; crates/stackport-core/src/schema_model.rs; crates/stackport-core/tests/schema_model.rs; tests/workspace-model-link.cjs"
            if requirement_id in {"SP-UI-001", "SP-UI-002", "SP-UI-006"}:
                evidence += "; src/WorkspaceExplorer.tsx; src/workspaceExplorer.css"
                if requirement_id != "SP-UI-006":
                    evidence += "; tests/desktop-smoke.cjs"
            if requirement_id in {"SP-UI-001", "SP-UI-002", "SP-CN-001"}:
                evidence += "; crates/stackport-core/src/database_folders.rs; crates/stackport-core/tests/database_folders.rs; src/DatabaseFolderDialog.tsx; tests/database-folders-smoke.cjs"
            if requirement_id in {"SP-UI-001", "SP-UI-002", "SP-UI-010"}:
                evidence += "; crates/stackport-core/src/workspace_favorites/groups.rs; crates/stackport-core/tests/workspace_groups.rs; src/WorkspaceGroups.tsx; tests/workspace-groups-smoke.cjs"
            if requirement_id in {"SP-UI-006", "SP-UI-009", "SP-ST-006"}:
                evidence += "; src/workspaceFavorites.ts; crates/stackport-core/src/workspace_favorites.rs; crates/stackport-core/tests/workspace_favorites.rs; tests/workspace-resume-smoke.cjs"
                if requirement_id == "SP-UI-009":
                    evidence += "; src/WorkspaceExplorer.tsx; src/PostgresWorkspace.tsx; tests/desktop-smoke.cjs; tests/postgres-smoke.cjs; tests/database-folders-smoke.cjs"
                    evidence += "; src/ObjectFavoriteButton.tsx; tests/network-object-favorite.cjs; tests/mysql-smoke.cjs; tests/mongo-smoke.cjs"
                    evidence += "; src/RelationalWorkspace.tsx; tests/snowflake-editor-smoke.cjs; crates/stackport-core/src/snowflake/api/tests.rs"
                    evidence += "; src/SqlTemplateLibrary.tsx; crates/stackport-core/tests/sql_templates.rs; tests/sql-file-smoke.cjs"
                    evidence += "; crates/stackport-core/src/workspace_favorites/tasks.rs; src/ScopedFavoriteButton.tsx; tests/backup-batch-smoke.cjs"
                    evidence += "; crates/stackport-core/src/workspace_favorites/sql_scripts.rs; crates/stackport-core/tests/sql_script_favorites.rs; src/SqlScriptFavoriteButton.tsx; tests/sql-script-favorites-smoke.cjs"
            if requirement_id in {"SP-UI-006", "SP-UI-007", "SP-UI-009"}:
                evidence += "; crates/stackport-core/src/table_query_presets/shortcuts.rs; src/TableQueryPresetsDialog.tsx; tests/query-preset-shortcuts-smoke.cjs"
            if requirement_id in {"SP-UI-002", "SP-UI-006", "SP-UI-007"}:
                evidence += "; src/BiProjectLibrary.tsx; src/BiLibrary.tsx; tests/bi-dashboard.cjs"
                evidence += "; src/projectItems.ts; src/useProjectItems.ts; src-tauri/src/backup_schedule.rs; crates/stackport-core/src/backup_schedule/automation.rs; tests/project-items.test.mjs; tests/explorer-project-items.cjs"
            if requirement_id in {"SP-UI-002", "SP-UI-006", "SP-UI-007", "SP-UI-012", "SP-UI-014", "SP-TM-016"}:
                evidence += "; src/sessionNavigation.ts; src/WorkspaceExplorer.tsx; src/TerminalWorkspace.tsx; src/SftpWorkspace.tsx; tests/session-navigation.test.mjs; tests/explorer-sessions.cjs; tests/sftp-smoke.cjs; tests/ftp-smoke.cjs"
            if requirement_id in {"SP-UI-006", "SP-UI-016", "SP-UI-017"}:
                evidence += "; src/explorerNavigation.ts; tests/explorer-keyboard.cjs"
            if requirement_id in {"SP-UI-006", "SP-UI-007"}:
                evidence += "; src/WorkspaceExplorer.tsx; src/SqlTemplateLibrary.tsx; tests/database-folders-smoke.cjs; tests/postgres-smoke.cjs; tests/sql-file-smoke.cjs"
                evidence += "; src/catalogPalette.ts; src/RelationalWorkspace.tsx; src/MysqlWorkspace.tsx; tests/mysql-smoke.cjs; tests/snowflake-editor-smoke.cjs; tests/mongo-smoke.cjs; tests/redis-smoke.cjs"
            if requirement_id in {"SP-SQ-023", "SP-SEC-009"}:
                evidence += "; src/sqlHistorySession.ts; src/sqlHistoryPreview.ts; src/sqlHistorySecrets.ts; src/sqlHistoryDialog.css; tests/sql-history-preview.test.mjs; tests/sql-history-secrets.test.mjs; tests/sql-history-privacy.cjs; tests/sql-history-opt-in.cjs; tests/column-mask-native.cjs"
            if requirement_id in {"SP-UI-006", "SP-UI-007", "SP-SEC-009"}:
                evidence += "; crates/stackport-core/src/audit_search.rs; src/auditSearch.ts; tests/audit-search-smoke.cjs"
            if requirement_id == "SP-UI-014":
                evidence += "; src/WorkspaceStatus.tsx; tests/terminal-smoke.cjs; tests/rdp-smoke.cjs; tests/ssh-tunnel-smoke.cjs"
            if requirement_id in {"SP-UI-014", "SP-NFR-014", "SP-AU-008"}:
                evidence += "; src/OperationsOverview.tsx; src/OperationsButton.tsx; src/transferActivity.ts; src/SftpTransferStatus.tsx; tests/transfer-activity.test.mjs; tests/sftp-smoke.cjs"
                evidence += "; src/networkQueryActivity.ts; src/DatabaseNetworkPane.tsx; src/SqlFileExecutionDialog.tsx; tests/mysql-smoke.cjs; tests/postgres-smoke.cjs; tests/desktop-smoke.cjs"
                evidence += "; crates/stackport-core/src/backup_schedule/activity.rs; tests/operations-overview.cjs"
            if requirement_id in {"SP-DT-003", "SP-DT-004", "SP-DT-006"}:
                evidence += "; crates/stackport-core/src/edit/row.rs; crates/stackport-core/src/postgres/edit/row.rs; src/RowChangeDialog.tsx"
            if requirement_id in {"SP-DT-003", "SP-DT-004", "SP-DT-006", "SP-DT-022"}:
                evidence += "; src/GridPasteDialog.tsx; crates/stackport-core/src/postgres/edit/row/paste.rs; tests/structured-preview.test.mjs; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-DT-003", "SP-DT-006"}:
                evidence += "; src/GridRowSelection.tsx; src/structuredFilePreview.ts"
            if requirement_id in {"SP-DT-003", "SP-DT-004", "SP-DT-022", "SP-AT-010"}:
                evidence += "; crates/stackport-core/src/edit.rs; src/SqliteEditDialog.tsx"
            if requirement_id in {"SP-DT-003", "SP-DT-004", "SP-DT-022", "SP-AT-010"}:
                evidence += "; crates/stackport-core/src/postgres/edit/grid.rs; src/PostgresEditDialog.tsx"
            if requirement_id in {"SP-DB-012", "SP-DB-018"}:
                evidence += "; crates/stackport-core/src/schema_sync.rs; crates/stackport-core/tests/schema_sync.rs; src/ModelComparisonDialog.tsx; tests/schema-model-smoke.cjs"
            if requirement_id in {"SP-DB-012", "SP-DB-018", "SP-MD-006", "SP-MD-009"}:
                evidence += "; crates/stackport-core/src/postgres/diagram/indexes.rs"
                evidence += "; crates/stackport-core/src/mysql/diagram/indexes.rs"
            if requirement_id in {"SP-DB-012", "SP-DB-018"}:
                evidence += "; crates/stackport-core/src/postgres/model_sync.rs; src/PostgresModelSyncReview.tsx"
                evidence += "; crates/stackport-core/src/mysql/model_sync/apply.rs; src/MysqlModelSyncReview.tsx"
                if "tests/postgres-smoke.cjs" not in evidence:
                    evidence += "; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-DB-010", "SP-DB-014", "SP-DB-017", "SP-DB-018", "SP-DB-020", "SP-DB-022"}:
                evidence += "; crates/stackport-core/src/postgres/catalog.rs; src/PostgresObjectStructure.tsx"
                if requirement_id in {"SP-DB-014", "SP-DB-018"}:
                    evidence += "; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-DB-010", "SP-DB-014", "SP-DB-018", "SP-DB-022"}:
                evidence += "; crates/stackport-core/src/mysql/structure.rs; src/MysqlObjectStructure.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-DB-014", "SP-DB-022"}:
                evidence += "; src/ObjectDefinitionPanel.tsx; crates/stackport-core/src/sql_file.rs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs; crates/stackport-core/src/snowflake/api/tests.rs"
                evidence += "; crates/stackport-core/src/sql_server/definition.rs; crates/stackport-core/src/sql_server/table_definition.sql"
            if requirement_id in {"SP-DB-010", "SP-DB-018", "SP-DB-022"}:
                evidence += "; crates/stackport-core/src/sql_server/structure.rs; src/SqlServerObjectStructure.tsx"
                if requirement_id != "SP-DB-022":
                    evidence += "; tests/sql-server-smoke.cjs"
            if requirement_id == "SP-DB-021":
                evidence += "; crates/stackport-core/src/sqlite_search.rs; tests/desktop-smoke.cjs"
                evidence += "; crates/stackport-core/src/postgres/search.rs; src/PostgresSearchDialog.tsx"
                evidence += "; crates/stackport-core/src/mysql/search.rs; src/RelationalObjectSearchDialog.tsx; tests/mysql-smoke.cjs"
                evidence += "; crates/stackport-core/src/relational_object_search.rs; crates/stackport-core/src/snowflake/catalog.rs; src/RelationalWorkspace.tsx; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs"
            if requirement_id in {"SP-DB-024", "SP-SQ-016"}:
                evidence += "; crates/stackport-core/src/postgres/statement_stats.rs; src/PostgresStatementStats.tsx"
            if requirement_id in {"SP-DB-023", "SP-DB-024", "SP-DB-025", "SP-SEC-016"}:
                evidence += "; crates/stackport-core/src/mysql/monitor.rs; src/MysqlServerMonitor.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-DB-025", "SP-SEC-016"}:
                evidence += "; crates/stackport-core/src/postgres/monitor/control.rs; crates/stackport-core/src/mysql/monitor/control.rs; src/MonitorActions.tsx; src/auditSearch.ts"
                evidence += "; tests/postgres-monitor-action.cjs; tests/postgres-monitor-client.py; tests/mysql-monitor-action.cjs"
            if requirement_id in {"SP-DT-010", "SP-DT-011"}:
                evidence += "; crates/stackport-core/src/table_query.rs; crates/stackport-core/src/postgres/session.rs; src/PostgresWorkspace.tsx; tests/postgres-smoke.cjs"
                evidence += "; crates/stackport-core/src/table_query_presets.rs; src/TableQueryPresetsDialog.tsx"
            if requirement_id in {"SP-DT-002", "SP-DT-017"}:
                evidence += "; src/RecordForm.tsx; src/recordForm.css; src/recordNavigation.ts; src/recordData.ts; tests/record-navigation.test.mjs"
            if requirement_id in {"SP-DT-020", "SP-DT-022", "SP-DT-024"}:
                evidence += "; crates/stackport-core/src/edit_history.rs; crates/stackport-core/tests/edit_history.rs; src-tauri/src/main.rs; src/main.tsx; src/EditHistoryView.tsx; src/editHistory.ts; src/editHistory.css; tests/edit-history.test.mjs; tests/edit-history.cjs; tests/cell-editor.cjs; tests/grid-clipboard-smoke.cjs"
                evidence += "; crates/stackport-core/src/edit.rs; crates/stackport-core/src/edit/row.rs; crates/stackport-core/src/postgres/edit/grid.rs; crates/stackport-core/src/postgres/edit/row.rs; crates/stackport-core/src/postgres/edit/row/paste.rs"
                evidence += "; crates/stackport-core/src/audit_search.rs; src/auditSearch.ts; tests/audit-search-smoke.cjs"
            if requirement_id == "SP-DT-001":
                evidence += "; crates/stackport-core/src/snowflake/api/tests/record_count.rs"
            if requirement_id in {"SP-DT-001", "SP-DT-010", "SP-DT-011", "SP-DT-017"}:
                evidence += "; crates/stackport-core/src/mysql.rs; crates/stackport-core/src/mysql/grid.rs; src/MysqlWorkspace.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-DT-001", "SP-DT-010", "SP-DT-011"}:
                evidence += "; src/RelationalWorkspace.tsx; crates/stackport-core/src/snowflake/catalog.rs; tests/sql-server-smoke.cjs; tests/oracle-smoke.cjs"
            if requirement_id in {
                "SP-DB-001", "SP-DB-028", "SP-DT-003", "SP-DT-004", "SP-DT-005", "SP-DT-006", "SP-DT-007",
                "SP-DT-020", "SP-DT-021", "SP-DT-022", "SP-DT-024", "SP-SEC-015", "SP-AT-010",
            }:
                evidence += "; crates/stackport-core/src/postgres/edit.rs; src/PostgresEditDialog.tsx"
                if requirement_id not in {"SP-DB-001", "SP-DB-028", "SP-DT-006"}:
                    evidence += "; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-CN-001", "SP-CN-003", "SP-UI-011", "SP-AT-025"}:
                evidence += "; crates/stackport-core/tests/postgres_profiles.rs"
            if requirement_id == "SP-CN-003":
                evidence += "; src/profileActions.ts; tests/profile-actions.test.mjs; tests/desktop-smoke.cjs; src/TerminalWorkspace.tsx; tests/sftp-smoke.cjs"
            if requirement_id in {"SP-CN-003", "SP-UI-003", "SP-UI-013"}:
                evidence += "; src/DatabaseConnectionTabs.tsx; src/DatabaseNetworkPane.tsx; tests/database-group-smoke.cjs"
            if requirement_id in {
                "SP-UI-014", "SP-UI-019", "SP-SQ-001", "SP-SQ-003", "SP-SQ-007", "SP-SQ-008", "SP-SQ-009",
                "SP-SQ-018", "SP-SQ-022", "SP-SQ-025", "SP-SQ-026",
            }:
                evidence += "; crates/stackport-core/src/postgres/sql.rs; src/PostgresSqlWorkspace.tsx; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-SQ-010", "SP-AT-011"}:
                evidence += "; crates/stackport-core/src/postgres/parameters.rs; src/PostgresParameterDialog.tsx; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-SQ-022", "SP-SEC-003", "SP-SEC-015"}:
                evidence += "; crates/stackport-core/src/sql_risk.rs; src/SqlRiskReview.tsx; tests/sql-server-smoke.cjs; tests/snowflake-editor-smoke.cjs"
            if requirement_id in {"SP-SQ-014", "SP-SQ-015", "SP-SQ-016", "SP-AT-011"}:
                evidence += "; crates/stackport-core/src/postgres/plan.rs; src/PostgresQueryPlan.tsx"
                if requirement_id != "SP-AT-011":
                    evidence += "; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-DB-022", "SP-MG-002", "SP-MG-005", "SP-MG-008", "SP-SEC-011"}:
                evidence += "; crates/stackport-core/src/postgres/export.rs; src/PostgresResultExport.tsx"
                if requirement_id != "SP-DB-022":
                    evidence += "; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-SQ-008", "SP-MG-002", "SP-MG-008", "SP-SEC-011"}:
                evidence += "; crates/stackport-core/src/postgres/sql/script/export_io.rs; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-DB-022", "SP-SQ-008", "SP-MG-002", "SP-MG-008", "SP-MG-028", "SP-SEC-011"}:
                evidence += "; crates/stackport-core/src/mysql/export.rs; src/MysqlResultExport.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-DB-022", "SP-MG-002", "SP-MG-005", "SP-MG-008", "SP-SEC-011"}:
                evidence += "; crates/stackport-core/src/sql_server/export.rs; crates/stackport-core/src/oracle/export.rs; crates/stackport-core/src/snowflake/export.rs; crates/stackport-core/src/snowflake/export/stream.rs; src/ResultExportDialog.tsx"
                if "tests/sql-server-smoke.cjs" not in evidence:
                    evidence += "; tests/sql-server-smoke.cjs"
                if "tests/oracle-smoke.cjs" not in evidence:
                    evidence += "; tests/oracle-smoke.cjs"
                for path in ("crates/stackport-core/src/snowflake/api/tests.rs", "tests/snowflake-smoke.cjs"):
                    if path not in evidence:
                        evidence += f"; {path}"
            if requirement_id in {"SP-MG-001", "SP-MG-004", "SP-MG-005", "SP-MG-006", "SP-MG-007", "SP-MG-026", "SP-MG-028"}:
                evidence += "; src/GridPasteDialog.tsx; src/structuredFilePreview.ts; crates/stackport-core/src/edit/row.rs; crates/stackport-core/src/postgres/edit/row/paste.rs; crates/stackport-core/tests/edit.rs; tests/structured-preview.test.mjs"
                if requirement_id not in {"SP-MG-005", "SP-MG-028"}:
                    evidence += "; tests/desktop-smoke.cjs"
                if requirement_id != "SP-MG-005":
                    evidence += "; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-MG-001", "SP-MG-004", "SP-MG-005", "SP-MG-007"}:
                evidence += "; crates/stackport-core/src/json_import.rs; crates/stackport-core/tests/json_import.rs; src/xmlGridImport.ts"
                if requirement_id == "SP-MG-005":
                    evidence += "; tests/desktop-smoke.cjs"
            if requirement_id in {"SP-BK-001", "SP-BK-002", "SP-BK-003", "SP-BK-014", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/postgres/backup.rs; src/PostgresBackupDialog.tsx; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-BK-005", "SP-BK-013", "SP-BK-014", "SP-BK-017", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/postgres/restore.rs; src/PostgresRestoreDialog.tsx"
                if requirement_id == "SP-BK-013":
                    evidence += "; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-UI-002", "SP-UI-006", "SP-UI-016"}:
                evidence += "; src/DatabasePicker.tsx; src/DatabaseProfileFields.tsx; tests/database-picker-smoke.cjs"
            if requirement_id in {"SP-UI-002", "SP-UI-006"}:
                evidence += "; src/databaseExplorerFilter.ts; tests/database-explorer-filter.test.mjs; tests/database-explorer-filter-smoke.cjs"
            if requirement_id in {"SP-UI-002", "SP-CN-001", "SP-CN-003", "SP-DB-001"}:
                evidence += "; src/RedisProfileDialog.tsx; crates/stackport-core/tests/redis_profiles.rs; tests/redis-smoke.cjs"
            if requirement_id in {"SP-UI-002", "SP-DB-001", "SP-DB-005", "SP-AT-018"}:
                evidence += "; crates/stackport-core/src/mongo.rs; src/MongoProfileDialog.tsx; tests/mongo-smoke.cjs"
            if requirement_id in {"SP-DB-001", "SP-NS-018", "SP-SEC-011", "SP-SEC-015", "SP-AT-018"}:
                evidence += "; crates/stackport-core/src/mongo/document_edit.rs; src/MongoDocumentEditDialog.tsx"
                if requirement_id in {"SP-NS-018", "SP-SEC-011", "SP-SEC-015"}:
                    evidence += "; tests/mongo-smoke.cjs"
            if requirement_id in {"SP-UI-002", "SP-DB-001", "SP-DB-004", "SP-DB-005", "SP-DB-006", "SP-DB-007", "SP-DB-009", "SP-DB-010"}:
                evidence += "; crates/stackport-core/src/sql_server.rs; crates/stackport-core/src/sql_server/catalog.rs; src/RelationalWorkspace.tsx; tests/sql-server-smoke.cjs"
                evidence += "; crates/stackport-core/src/oracle.rs; crates/stackport-core/src/oracle/catalog.rs; src/OracleProfileDialog.tsx; tests/oracle-smoke.cjs"
                evidence += "; crates/stackport-core/src/snowflake.rs; crates/stackport-core/src/snowflake/api/tests.rs; src/SnowflakeProfileDialog.tsx; tests/snowflake-smoke.cjs"
            if requirement_id in {"SP-UI-002", "SP-DB-001", "SP-DB-004", "SP-DB-005", "SP-DB-006", "SP-DB-007", "SP-DB-009", "SP-DB-010", "SP-DB-022"}:
                evidence += "; crates/stackport-core/src/mysql.rs; crates/stackport-core/tests/mysql_profiles.rs; src/MysqlWorkspace.tsx; tests/mysql-smoke.cjs"
            if requirement_id == "SP-AT-006":
                evidence += "; crates/stackport-core/src/mysql.rs; src/MysqlWorkspace.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-CN-011", "SP-DB-005"}:
                evidence += "; crates/stackport-core/src/mysql/tls.rs; src/MysqlProfileDialog.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-SQ-014", "SP-SQ-015", "SP-AT-011"}:
                evidence += "; crates/stackport-core/src/mysql/plan.rs; src/MysqlQueryPlan.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-DT-003", "SP-DT-004", "SP-DT-005", "SP-DT-006", "SP-DT-020", "SP-DT-021", "SP-DT-022", "SP-DT-024", "SP-SEC-015", "SP-AT-010"}:
                evidence += "; crates/stackport-core/src/mysql/edit.rs; src/MysqlGridEditDialog.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-SQ-001", "SP-SQ-007", "SP-SQ-008", "SP-SQ-009", "SP-SQ-010", "SP-SQ-014"}:
                evidence += "; crates/stackport-core/src/mysql/sql.rs; src/MysqlSqlWorkspace.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-SQ-007", "SP-SQ-008", "SP-SQ-009", "SP-SQ-010", "SP-SQ-011", "SP-SEC-011", "SP-SEC-015"}:
                evidence += "; crates/stackport-core/src/postgres/sql/script.rs; src/PostgresScriptResults.tsx; tests/postgres-smoke.cjs"
            if requirement_id in {"SP-DB-001", "SP-SQ-007", "SP-SQ-008", "SP-SQ-009", "SP-SQ-010", "SP-SQ-011", "SP-SEC-011", "SP-SEC-015"}:
                evidence += "; crates/stackport-core/src/mysql/sql/script.rs; crates/stackport-core/src/mysql/sql/execution.rs; src/MysqlScriptResults.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-DB-001", "SP-SQ-001", "SP-SQ-007", "SP-SQ-008", "SP-SQ-009", "SP-SQ-011", "SP-SEC-011"}:
                evidence += "; crates/stackport-core/src/sql_server/query.rs; src/SqlServerSqlWorkspace.tsx; tests/sql-server-smoke.cjs"
                evidence += "; crates/stackport-core/src/oracle/query.rs; src/RelationalScriptWorkspace.tsx; tests/oracle-smoke.cjs"
                evidence += "; crates/stackport-core/src/snowflake/query.rs; crates/stackport-core/src/snowflake/api/tests/sql_editor.rs; tests/snowflake-editor-smoke.cjs"
            if requirement_id == "SP-SQ-010":
                evidence += "; crates/stackport-core/src/sql_parameter_sets.rs; src/SqlParameterSets.tsx; crates/stackport-core/tests/query_parameters.rs"
            if requirement_id == "SP-SQ-010":
                evidence += "; crates/stackport-core/src/sql_server/query/parameters.rs; src/SqlParameterFields.tsx; tests/sql-server-smoke.cjs"
                evidence += "; crates/stackport-core/src/oracle/query/parameters.rs; src/RelationalScriptWorkspace.tsx; tests/oracle-smoke.cjs"
                evidence += "; crates/stackport-core/src/snowflake/query/parameters.rs; crates/stackport-core/src/snowflake/api/tests/sql_editor.rs; tests/snowflake-editor-smoke.cjs"
            if requirement_id in {"SP-NS-011", "SP-NS-018", "SP-SEC-011", "SP-SEC-015", "SP-AT-018"}:
                evidence += "; crates/stackport-core/src/redis/edit.rs; src/RedisEditDialog.tsx"
                if requirement_id in {"SP-SEC-011", "SP-SEC-015"}:
                    evidence += "; tests/redis-smoke.cjs"
            if requirement_id in {"SP-NS-010", "SP-NS-011", "SP-NS-017", "SP-AT-018"}:
                evidence += "; crates/stackport-core/src/redis/json.rs"
            if requirement_id in {"SP-NS-001", "SP-NS-006", "SP-NS-018"}:
                evidence += "; crates/stackport-core/src/mongo/index_admin.rs; src/MongoIndexDialog.tsx; tests/mongo-smoke.cjs"
            if requirement_id == "SP-NS-001":
                evidence += "; crates/stackport-core/src/mongo/namespace_admin.rs; src/MongoNamespaceDialog.tsx"
            if requirement_id in {"SP-NS-001", "SP-NS-018"}:
                evidence += "; crates/stackport-core/src/mongo/namespace_admin/collection_changes.rs; src/MongoCollectionActionDialog.tsx"
            if requirement_id in {"SP-NS-007", "SP-BK-009", "SP-MG-002", "SP-MG-008"}:
                evidence += "; crates/stackport-core/src/mongo/export.rs; src/MongoDocumentExportDialog.tsx; tests/mongo-smoke.cjs"
            if requirement_id in {"SP-NS-007", "SP-BK-009", "SP-MG-001", "SP-MG-004", "SP-MG-006", "SP-MG-007"}:
                evidence += "; crates/stackport-core/src/mongo/import.rs; crates/stackport-core/src/mongo/import_file.rs; src/MongoDocumentImportDialog.tsx; tests/mongo-smoke.cjs"
            if requirement_id in {"SP-NS-007", "SP-MG-001", "SP-MG-004", "SP-MG-005", "SP-MG-007"}:
                evidence += "; crates/stackport-core/src/mongo/csv_import.rs; src/MongoDocumentImportDialog.tsx; tests/mongo-smoke.cjs"
            if requirement_id in {"SP-NS-007", "SP-BK-009", "SP-BK-013", "SP-BK-014", "SP-BK-017", "SP-SEC-011", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/mongo/backup.rs; crates/stackport-core/src/mongo/restore.rs; crates/stackport-core/src/mongo/restore/database.rs; src/MongoArchiveDialog.tsx; tests/mongo-smoke.cjs"
            if requirement_id in {"SP-NS-008", "SP-DB-023", "SP-DB-024", "SP-DB-025", "SP-SEC-016"}:
                evidence += "; crates/stackport-core/src/mongo/monitor.rs; crates/stackport-core/src/mongo/monitor/metrics.rs; crates/stackport-core/src/mongo/monitor/operations.rs; src/MongoServerMonitor.tsx; tests/mongo-smoke.cjs; tests/mongo-monitor.cjs; tests/mongo-monitor-fixture.py"
            if requirement_id == "SP-NS-014":
                evidence += "; crates/stackport-core/src/redis/monitor.rs; src/RedisServerMonitor.tsx"
            if requirement_id in {"SP-NS-015", "SP-BK-010", "SP-BK-017", "SP-SEC-011", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/redis/persistence.rs; src/RedisPersistenceDialog.tsx; tests/redis-smoke.cjs"
            if requirement_id in {"SP-NS-015", "SP-BK-010", "SP-BK-013", "SP-BK-014", "SP-BK-016", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/redis/backup_file.rs; src/RedisBackupFileDialog.tsx"
                if "tests/redis-smoke.cjs" not in evidence:
                    evidence += "; tests/redis-smoke.cjs"
            if requirement_id in {"SP-BK-010", "SP-BK-013", "SP-BK-014", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/redis/backup_file/recovery.rs"
            if requirement_id in {"SP-BK-010", "SP-BK-014", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/redis/backup_file/download.rs; src/RedisRdbDownloadDialog.tsx"
            if requirement_id in {"SP-BK-001", "SP-BK-002", "SP-BK-003", "SP-BK-004", "SP-BK-011", "SP-BK-014", "SP-BK-016", "SP-BK-017", "SP-AT-016", "SP-SEC-011"}:
                evidence += "; crates/stackport-core/src/mysql/backup.rs; src/MysqlBackupDialog.tsx; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-BK-004", "SP-BK-013", "SP-BK-014", "SP-BK-017", "SP-AT-016", "SP-SEC-003", "SP-SEC-011"}:
                evidence += "; crates/stackport-core/src/mysql/restore.rs; crates/stackport-core/src/mysql/restore/snapshot.rs; src/MysqlRestoreDialog.tsx"
                if "tests/mysql-smoke.cjs" not in evidence:
                    evidence += "; tests/mysql-smoke.cjs"
            if requirement_id in {"SP-BK-001", "SP-BK-002", "SP-BK-003", "SP-BK-007", "SP-BK-011", "SP-BK-014", "SP-BK-017", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/sql_server/backup.rs; src/SqlServerBackupDialog.tsx; tests/sql-server-smoke.cjs"
            if requirement_id in {"SP-BK-007", "SP-BK-013", "SP-BK-014", "SP-BK-017", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/sql_server/backup/restore.rs; src/SqlServerRestoreDialog.tsx"
            if requirement_id in {"SP-BK-001", "SP-BK-002", "SP-BK-003", "SP-BK-008", "SP-BK-014", "SP-BK-017", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/oracle/data_pump.rs; crates/stackport-core/src/oracle/data_pump/verification.rs; src/OracleDataPumpDialog.tsx; tests/oracle-smoke.cjs; tests/oracle-pump-fixture.py"
            if requirement_id in {"SP-BK-008", "SP-BK-013", "SP-BK-014", "SP-BK-017", "SP-AT-016"}:
                evidence += "; crates/stackport-core/src/oracle/data_pump/import.rs"
            if requirement_id == "SP-NS-012":
                evidence += "; crates/stackport-core/src/redis/console.rs; src/RedisConsoleDialog.tsx"
            if requirement_id in {"SP-NS-013", "SP-AT-018"}:
                evidence += "; crates/stackport-core/src/redis/pubsub.rs; src/RedisPubSubDialog.tsx"
        if requirement_id in {"SP-UI-002", "SP-UI-006", "SP-UI-007", "SP-UI-012", "SP-UI-014", "SP-TM-016", "SP-DT-020", "SP-DT-022", "SP-DT-024", "SP-NFR-014", "SP-AU-008"}:
            evidence = "; ".join(dict.fromkeys(p for p in evidence.split("; ") if p not in {"src/", "src-tauri/"}))
        writer.writerow([requirement_id, title, detail, "partial" if subset else "not_started", subset, evidence])
print(f"{len(items)} requirements written to {OUTPUT}")
