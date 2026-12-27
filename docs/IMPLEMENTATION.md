# 구현 현황과 경계

기준 명세는 `StackPort_Functional_Spec_KO.md`입니다. `requirements.csv`는 명세의 SP 요구사항과 수용 테스트를 기계적으로 추출한 목록입니다. `partial`은 일부 동작만 존재한다는 의미이며 해당 요구사항이나 수용 테스트가 완료되었다는 뜻이 아닙니다. 목록은 `python tools/generate_requirement_inventory.py`로 다시 생성합니다.

## 구성

React/TypeScript 화면은 Tauri 명령을 통해 Rust 코어를 호출합니다. 네트워크·파일 처리와 장시간 SQL은 웹 UI에서 직접 수행하지 않고 별도 작업 스레드로 넘깁니다. 브라우저에는 네이티브 명령이나 임의 TCP 프록시를 제공하지 않습니다. 게이트웨이 인증 및 접근 제어는 아직 구현하지 않았습니다.

**MongoDB**는 탐색기의 **데이터베이스 연결 추가**에서 등록합니다. URI·사용자·인증 데이터베이스·환경·선택한 PEM CA 경로를 작업 공간 메타데이터에 저장합니다. 암호는 접속할 때 입력하고, 운영 연결에는 `PROD` 확인이 필요합니다. TLS가 기본이며, 별도 CA를 지정하지 않으면 Rust 드라이버의 기본 신뢰 루트를 사용합니다. `mongodb+srv` 형식도 등록할 수 있으며 TLS가 필요합니다. [MongoDB Rust 드라이버 TLS](https://www.mongodb.com/docs/drivers/rust/current/security/tls/)

MongoDB 작업 공간은 계정 권한 안에서 데이터베이스·컬렉션·뷰를 검색합니다. 문서는 필터·표시 필드·정렬을 서버에 전달해 20개씩 읽고, BSON 타입을 보존하는 Canonical Extended JSON으로 표시합니다. BSON과 표시 문자열 모두 문서당 64 KiB까지 미리 볼 수 있고, 페이지의 표시 문자열 합계는 384 KiB까지입니다. 큰 문서는 표시 필드를 줄여 다시 조회할 수 있습니다. 컬렉션 인덱스는 64개까지 키 순서·고유 여부·TTL·숨김 상태를 읽습니다. [MongoDB Rust 드라이버 데이터베이스와 컬렉션](https://www.mongodb.com/docs/drivers/rust/current/database-collection/)

데이터베이스 목록의 **서버 모니터**에서 [연결 통계](https://www.mongodb.com/docs/manual/reference/command/serverstatus/)와 [활성 명령](https://www.mongodb.com/docs/manual/reference/operator/aggregation/currentop/), 선택한 데이터베이스의 [프로파일러 기록](https://www.mongodb.com/docs/manual/reference/database-profiler/)을 확인합니다. 각 항목은 계정에 허용된 범위에서 독립적으로 읽습니다. 활성 명령은 서버 전체에서 실행 시간이 긴 순서로 최대 50개를 표시합니다. 기본 범위는 현재 계정이며 **모든 사용자**를 켜면 서버에 더 넓은 범위를 요청합니다. 자동 새로 고침은 기본적으로 꺼져 있습니다. 켜면 조회가 끝난 뒤 5초마다 다시 읽고, 취소를 확인하는 동안 멈춥니다.

모니터 조회는 [복제 세트의 주 노드](https://www.mongodb.com/docs/manual/core/read-preference/)를 기준으로 하며 직접 연결이면 지정한 노드에서 읽습니다. 일반 문서 조회에 사용하는 읽기 설정은 바꾸지 않습니다. 각 항목의 조회 시점은 다를 수 있습니다. 인증된 계정이 없으면 기본 화면에서 활성 명령을 조회하지 않습니다.

프로파일러 탭은 기존 `system.profile`에서 최근 50건의 시각·작업 유형·대상·소요 시간·검사 및 반환 문서 수만 읽습니다. 수집 설정을 변경하지 않습니다. 모니터는 조회 조건과 원문 명령, 클라이언트 주소를 화면과 감사 기록에 포함하지 않습니다.

**명령 취소**는 인증한 단독 서버에서 현재 계정의 일반 `find`, `count`, `distinct`만 대상으로 합니다. 다른 앱에서 해당 계정으로 실행한 조회도 중단될 수 있습니다. 시스템 컬렉션, 트랜잭션, 쓰기, 모든 사용자 보기, 복제 세트, 라우터, SRV 및 다중 호스트 연결에서는 취소를 제공하지 않습니다. 목록을 새로 고치거나 닫으면 이전 확인은 만료됩니다. 60초 안에 명령 ID를 입력하고 운영 환경에서는 `PROD`도 입력해야 합니다. 서버 프로세스와 명령·연결 ID, 계정, 대상, 경과 시간을 다시 확인한 뒤 [killOp](https://www.mongodb.com/docs/manual/reference/command/killop/)를 요청합니다. 재확인과 요청은 원자적이지 않습니다. 요청이 접수되면 활성 목록을 다시 조회해 명령이 사라졌는지 표시합니다. 응답을 잃으면 결과를 미확인으로 기록하며 자동으로 다시 요청하지 않습니다.

**문서 → 문서 내보내기**는 적용된 필터·표시 필드·정렬로 컬렉션이나 뷰의 전체 결과를 다시 읽습니다. UTF-8 JSON은 Canonical Extended JSON 배열입니다. 각 문서를 BSON으로 되돌려 원본 바이트와 일치하는지 확인하며, 변환 결과가 일치하지 않으면 파일 저장을 중단합니다. CSV는 한 줄에 한 필드 경로를 지정하고 점으로 하위 필드나 배열 위치를 선택합니다. 누락된 값과 BSON null은 `\N`으로 쓰고, 문자열 수식 보호 옵션과 CSV의 BSON 타입 손실을 표시합니다. 문서는 나눠 읽고 진행 건수를 표시합니다. 파일 준비 중 작업을 취소하거나 5분 제한을 넘기면 부분 결과를 저장하지 않습니다. 기존 파일은 보존됩니다. 감사 기록에는 연결, 대상, 형식과 결과를 남깁니다. [MongoDB Extended JSON](https://www.mongodb.com/docs/manual/reference/mongodb-extended-json/)

Windows 앱과 TLS를 적용한 MongoDB 8.0.38에서 읽기 전용 계정으로 컬렉션·뷰를 내보냈습니다. 화면의 페이지와 문서 크기 한도를 넘는 전체 결과, BSON 타입 왕복, CSV 필드 순서와 수식 보호, 취소·변환 오류·기존 파일 충돌을 확인했습니다.

문서 편집을 허용한 연결에서 **문서 → 문서 가져오기**를 열면 기존 일반 컬렉션에 문서를 추가할 수 있습니다. UTF-8 JSON 객체·배열과 JSON Lines를 파일당 32 MiB, 1,000개 문서까지 읽고, 처음 세 문서의 Canonical Extended JSON과 건수를 검토합니다. 파일에 `_id`가 없으면 검토할 때 새 ObjectId를 만듭니다. 확인은 같은 연결에서 5분 동안 한 번 사용할 수 있으며 적용 전에 파일 해시를 다시 검사합니다. 각 쓰기에 검토한 컬렉션 UUID를 보내고 `PROD` 연결은 적용할 때 환경을 확인합니다. [MongoDB Extended JSON](https://www.mongodb.com/docs/manual/reference/mongodb-extended-json/) · [MongoDB insert 명령](https://www.mongodb.com/docs/manual/reference/command/insert/)

CSV도 같은 가져오기 화면에서 엽니다. UTF-8 쉼표 구분 파일의 첫 행을 머리글로 선택할 수 있고, 64개까지의 열을 대상 필드에 매핑합니다. 각 열은 문자열, Int32, Int64, Double, Decimal128, 불리언, RFC 3339 날짜, Extended JSON 중 하나로 읽거나 건너뜁니다. 따옴표 안의 쉼표·따옴표·줄바꿈과 빈 문자열은 보존합니다. 따옴표 없는 `\N`은 BSON null입니다. 텍스트 값 `'=`처럼 내보낼 때 추가한 수식 보호 문자도 파일에 있는 그대로 읽습니다. 점이 있는 이름은 점을 포함한 단일 필드 이름입니다. 열을 읽은 뒤 파일이 바뀌면 열을 다시 읽어야 합니다. [CSV 형식](https://www.rfc-editor.org/rfc/rfc4180) · [MongoDB Extended JSON](https://www.mongodb.com/docs/manual/reference/mongodb-extended-json/)

독립 서버와 복제 세트에서 내보낸 CSV의 줄바꿈·따옴표·큰 정수·null을 다시 읽었습니다. 머리글 없는 파일의 타입 변환, 중복 매핑과 열 확인 이후 바뀐 파일의 거절, Windows 화면의 대상 이름 변경·열 제외와 가져온 문서 재조회를 확인했습니다.

서버가 복제 세트나 샤드 라우터를 보고하면 하나의 트랜잭션으로 추가합니다. 독립 서버에서 문서를 여러 개 가져올 때는 첫 오류 전까지 저장된 문서가 유지됨을 확인합니다. 결과에 확인된 저장 건수와 오류 위치 또는 결과 미확인 상태를 표시합니다. 작업 기록에는 대상과 결과를 남깁니다. [MongoDB 트랜잭션](https://www.mongodb.com/docs/drivers/rust/current/crud/transactions/)

Windows 앱과 TLS MongoDB 8.0.38 독립 서버 및 단일 노드 복제 세트에서 BSON과 큰 문서의 내보내기→가져오기→다시 내보내기 바이트 일치, 파일·컬렉션 교체 차단, 읽기 전용 계정 거부, 오류 위치와 두 번째 묶음 실패 시 롤백 여부를 확인했습니다. 복제 세트 검사는 `STACKPORT_MONGO_REPLICA=1`로 실행합니다.

데이터베이스 목록의 **백업**에서 일반 데이터베이스 전체 또는 일반 컬렉션 하나를 `mongodump` gzip 아카이브로 로컬에 저장합니다. 같은 버전의 `mongodump.exe`와 `mongorestore.exe`가 있는 MongoDB Database Tools 폴더를 선택합니다. Windows의 로컬 명명된 파이프로 도구에 연결 설정을 전달합니다. 앱은 아카이브의 네임스페이스별 레코드 수·체크섬과 파일 SHA-256을 검사한 뒤 새 파일로 저장합니다. 백업에는 oplog가 포함되지 않아 동시 쓰기가 있으면 컬렉션별 시점이 다를 수 있습니다. [MongoDB mongodump](https://www.mongodb.com/docs/database-tools/mongodump/)

MongoDB 연결의 **백업 계획**에서 백업할 데이터베이스, 도구 폴더, 저장 위치와 일정을 정합니다. 앱이 실행 중일 때 검증된 `.archive.gz` 파일을 저장하고 실행 기록과 보존 만료일을 남깁니다. 사용자 이름을 지정한 연결은 Windows에 저장한 암호를 사용하고, 프로필을 수정하면 계획을 다시 검토해야 합니다. 계획 검증은 연결과 도구를 확인하고 `dbStats.dataSize`로 압축 전 원본 데이터 크기를 보여 줍니다. [MongoDB dbStats](https://www.mongodb.com/docs/manual/reference/command/dbstats/)

`STACKPORT_MONGO_PLAN_ONLY=1`은 TLS·저장 암호, 예약과 즉시 실행, 파일 지문, 작업 기록, 별도 데이터베이스 복원과 프로필 변경을 검사합니다. `STACKPORT_MONGO_PLAN_NO_AUTH=1`은 격리된 인증 없는 서버의 계획 실행을 검사합니다.

Windows의 MongoDB 연결 창에서 **연결 성공 후 Windows에 암호 저장**을 선택하면 접속에 성공한 뒤 현재 사용자의 자격 증명 관리자에 암호를 보관합니다. 연결 창과 백업·복원 화면에서 **저장한 암호 사용**을 선택할 수 있습니다. 각 작업에 설정된 `PROD` 확인과 서버 권한이 적용됩니다.

컬렉션·뷰 관리를 허용한 연결에서는 **백업·복원**에서 아카이브에 담긴 일반 컬렉션 하나를 골라 새 이름으로 복원합니다. 아카이브와 대상 서버는 MongoDB 8.0 이상에서 주·부 버전이 같아야 하며, 설치된 도구는 아카이브를 생성한 도구와 같거나 더 최신이어야 합니다. 실행 전 원본과 대상의 버전·네임스페이스·문서 수·SHA-256을 검토합니다. `mongorestore`로 같은 데이터베이스의 임시 컬렉션에 복원한 뒤 문서 수와 컬렉션 UUID를 확인하고 새 이름으로 변경합니다. 대상 이름이 사용 중이면 서버가 이름 변경을 거절합니다. 복원이 중단된 뒤 임시 컬렉션이 남아 있으면 결과에 이름을 표시합니다. 운영 연결은 실행 시 `PROD`를 확인하고 백업·복원 결과를 작업 기록에 남깁니다. [MongoDB mongorestore](https://www.mongodb.com/docs/database-tools/mongorestore/) · [MongoDB renameCollection](https://www.mongodb.com/docs/manual/reference/command/renameCollection/)

Windows 앱, MongoDB 8.0.38 TLS 독립 서버와 단일 노드 복제 세트, MongoDB Database Tools 100.20.1에서 백업과 복원을 확인했습니다. 복원한 컬렉션을 다시 내보내 원본 문서의 BSON과 인덱스가 유지되는지 비교했습니다. 손상된 아카이브, 검토 이후 변경한 파일, 같은 이름으로 먼저 만든 컬렉션, 읽기 전용 연결의 복원 요청은 거절됐습니다.

**전체 데이터베이스** 복원은 아카이브에서 원본 데이터베이스 하나를 골라 일반·빈 컬렉션, 시계열 컬렉션과 뷰를 함께 복원합니다. 입력한 이름 앞부분에 고유 접미사를 붙여 검토 화면에 실제 대상 이름을 표시합니다. 새 데이터베이스의 목록 조회·생성·삽입·인덱스 생성과 데이터 검증 권한이 필요합니다. 대상에 이미 객체가 있으면 실행을 거절합니다. 암호화 컬렉션과 원본 컬렉션이 빠진 뷰가 있는 데이터베이스는 전체 복원을 할 수 없습니다. [MongoDB mongorestore](https://www.mongodb.com/docs/database-tools/mongorestore/)

복원 후 대상의 객체 목록·유형, 뷰 원본, 인덱스 이름, 문서 수와 시계열 버킷 수를 아카이브와 대조합니다. 복원이 실패하거나 중단되면 새 데이터베이스에 일부 객체가 남을 수 있습니다. 대상에 객체가 남았거나 상태를 확인하지 못한 경우 결과 메시지에 확인할 이름을 표시합니다. [MongoDB collStats](https://www.mongodb.com/docs/manual/reference/command/collstats/)

Windows 앱과 MongoDB 8.0.38 TLS 독립 서버·단일 노드 복제 세트에서 전체 복원을 검증했습니다. 빈 일반·시계열 컬렉션을 포함해 복원된 문서, 인덱스, 컬렉션 옵션과 서로 참조하는 뷰의 정의를 원본과 비교했습니다. 복원 전에 다른 클라이언트가 만든 대상의 데이터가 보존되는지 확인했습니다. 기본 데이터베이스를 지정하지 않은 연결의 복원 화면에서 한글 이름으로 복원한 뷰도 다시 조회했습니다.

**이 연결에서 컬렉션·뷰 관리 허용**을 선택하면 **컬렉션·뷰 만들기**에서 기존 데이터베이스를 사용하거나 첫 컬렉션과 함께 새 데이터베이스를 만들 수 있습니다. 컬렉션에는 선택적으로 Extended JSON 유효성 규칙과 검사 범위, 위반 시 쓰기 거부 또는 서버 경고를 설정합니다. 뷰는 같은 데이터베이스의 원본과 읽기 전용 집계 단계 최대 24개를 사용합니다. 생성은 서버 명령을 검토한 뒤 5분 안에 한 번 적용하며 운영 환경에서는 `PROD`를 입력합니다. [MongoDB create](https://www.mongodb.com/docs/manual/reference/command/create/) · [MongoDB 뷰 생성](https://www.mongodb.com/docs/manual/core/views/create-view/) · [MongoDB 유효성 검사 범위](https://www.mongodb.com/docs/manual/core/schema-validation/specify-validation-level/)

Windows 앱과 로컬 MongoDB 8.0.38에서 새 데이터베이스의 첫 컬렉션 생성, 규칙 위반 문서의 삽입 거절, 뷰의 필터 결과와 생성 후 목록 갱신을 확인했습니다. TLS와 사용자 인증을 적용한 서버에서 읽기 전용 계정은 생성 요청을 거절당하고, 별도 연결에서 같은 이름을 먼저 생성하면 이전 검토의 적용이 거절됩니다.

**정의** 화면에서는 서버에 저장된 옵션을 Canonical Extended JSON으로 읽습니다. 컬렉션의 유효성 규칙·검사 범위·위반 시 동작과 뷰의 원본·파이프라인을 확인할 수 있습니다. 이 화면은 서버의 상세 조회 권한을 따르며 최대 64 KiB를 표시합니다. [MongoDB listCollections](https://www.mongodb.com/docs/manual/reference/command/listcollections/)

컬렉션·뷰 관리가 허용된 연결에서 뷰의 **정의 → 뷰 정의 편집**을 열면 같은 데이터베이스의 원본 컬렉션이나 뷰를 바꾸고 파이프라인을 수정할 수 있습니다. 서버에 저장된 정의와 변경할 정의를 표시하며 운영 환경에서는 `PROD`를 입력합니다. 적용 전에 원본의 존재와 뷰 정의를 다시 확인합니다. 새 파이프라인은 중첩된 쓰기 단계와 서버 JavaScript를 차단하며, 그 밖의 단계 지원 여부와 뷰의 순환 참조는 서버가 검사합니다. [MongoDB collMod 뷰 변경](https://www.mongodb.com/docs/manual/reference/command/collmod/#modify-views)

Windows 앱과 MongoDB 8.0.38 TLS 환경에서 원본을 다른 뷰로 바꾼 뒤 새 파이프라인의 조회 결과를 확인했습니다. 오래된 검토, 적용 전에 사라진 원본, 순환 참조, 읽기 전용 계정의 변경 요청은 거절됐습니다.

컬렉션·뷰 관리가 허용된 연결에서 일반 컬렉션의 **정의 → 유효성 규칙 편집**을 열면 규칙과 검사 옵션을 변경할 수 있습니다. 규칙 입력을 비우면 규칙을 제거합니다. 적용 전에 변경 전후를 표시하며 운영 환경에서는 `PROD`를 입력합니다. 서버의 변경 권한이 필요하고 적용 직전에 컬렉션 UUID와 기존 규칙·검사 옵션을 다시 읽습니다. 기존 문서는 설정된 검사 범위에 따라 이후 수정 시 검사됩니다. [MongoDB collMod](https://www.mongodb.com/docs/manual/reference/command/collmod/)

Windows 앱과 TLS를 적용한 MongoDB 8.0.38에서 규칙 변경으로 인한 쓰기 거부, 경고 설정 및 규칙 제거 후 쓰기 허용, 읽기 전용 계정의 변경 거절을 확인했습니다. 두 연결에서 같은 규칙을 동시에 변경하면 한 건만 적용되고, 같은 이름으로 다시 생성한 컬렉션에는 이전 검토를 적용할 수 없습니다.

일반 컬렉션은 **정의 → 컬렉션 삭제**에서 영향을 검토할 수 있습니다. 문서 수 추정치와 인덱스 수, 같은 데이터베이스의 직접·간접 의존 뷰를 표시합니다. `$lookup`, `$graphLookup`, `$unionWith`와 중첩 파이프라인의 참조도 포함합니다. `DROP` 승인과 운영 환경의 `PROD` 확인 뒤 UUID와 의존 뷰를 다시 읽고, 서버 삭제 명령에도 UUID를 전달합니다. 영향 조회 후 추가된 문서도 같은 컬렉션을 삭제할 때 함께 지워집니다. 의존 뷰의 정의는 보존됩니다. [MongoDB drop](https://www.mongodb.com/docs/manual/reference/command/drop/) · [MongoDB 8 서버의 UUID 확인](https://github.com/mongodb/mongo/blob/r8.0.0/src/mongo/db/catalog/drop_collection.cpp#L208-L229)

Windows 앱과 MongoDB 8.0.38 TLS 환경에서 승인 후 삭제와 읽기 전용 계정의 요청 거절을 확인했습니다. 의존 뷰가 추가되거나 같은 이름의 컬렉션이 재생성되면 이전 검토가 거절됐습니다. MongoDB는 잘못된 UUID를 포함한 삭제 명령도 거절했습니다. 뷰는 UUID가 없으므로 뷰 삭제에는 서버에서 대상의 이름과 타입을 함께 확인할 수단이 필요합니다. [MongoDB 8 서버의 뷰 삭제 처리](https://github.com/mongodb/mongo/blob/r8.0.0/src/mongo/db/catalog/drop_collection.cpp#L148-L159)

일반 컬렉션은 **정의 → 컬렉션 이름 변경**에서 같은 데이터베이스 안의 새 이름을 검토할 수 있습니다. 기존 이름에 의존하는 뷰와 새 이름에 연결될 뷰를 각각 표시하고 운영 환경에서는 `PROD`를 확인합니다. 기존 뷰 정의는 그대로 유지됩니다. 적용 전에 두 이름의 의존 뷰와 원본 UUID를 다시 확인하며, 서버에 원본 UUID와 `dropTarget: false`를 전달합니다. 성공하면 새 이름을 선택하고 감사 기록에 두 이름을 남깁니다. [MongoDB renameCollection](https://www.mongodb.com/docs/manual/reference/command/renamecollection/) · [MongoDB 8 서버의 원본 UUID 확인](https://github.com/mongodb/mongo/blob/r8.0.0/src/mongo/db/commands/rename_collection_cmd.cpp#L86-L104)

Windows 앱과 MongoDB 8.0.38 TLS 환경에서 이름 변경 후 문서와 인덱스가 보존되고, 새 이름을 참조하던 뷰가 데이터를 반환하는 것을 확인했습니다. 기존 이름을 참조하던 뷰의 정의와 별도 컬렉션의 데이터도 보존됐습니다. 검토 뒤 새 이름이 사용되거나 의존 뷰가 추가되거나 원본이 재생성되면 이전 검토가 거절됐으며, 서버도 잘못된 UUID를 포함한 이름 변경을 거절했습니다.

**이 연결에서 인덱스 관리 허용**을 선택하면 일반 컬렉션의 **인덱스** 화면에서 이름과 키 순서를 지정해 인덱스를 만들 수 있습니다. 오름차순·내림차순 단일 및 복합 키, 텍스트, 2d·2dsphere, 해시를 지원합니다. TTL은 `_id`를 제외한 일반 키 하나에 지정하고, 이미 만료된 문서에 미칠 영향을 생성 검토에 표시합니다. 인덱스 종류와 옵션 조합은 서버가 검사합니다. [MongoDB createIndexes](https://www.mongodb.com/docs/manual/reference/command/createindexes/) · [MongoDB TTL 인덱스](https://www.mongodb.com/docs/manual/core/index-ttl/)

**옵션 변경**에서 쿼리 플래너의 인덱스 숨김을 켜거나 끄고, 지원하는 단일 키에 TTL을 추가하거나 변경할 수 있습니다. 검토 화면에 변경 전후 정의를 표시합니다. TTL을 새로 설정하거나 줄이면 이미 만료된 문서를 서버가 삭제할 수 있습니다. 숨김 인덱스도 고유 제약을 검사하고 TTL 만료를 처리합니다. 적용은 서버의 `collMod` 권한을 따르며, 컬렉션 UUID와 인덱스 정의를 다시 확인한 뒤 실행합니다. [MongoDB collMod](https://www.mongodb.com/docs/manual/reference/command/collmod/) · [MongoDB 숨김 인덱스](https://www.mongodb.com/docs/manual/core/index-hidden/)

인덱스 삭제 검토는 현재 정의와 쿼리 계획·고유 제약·자동 만료에 미칠 영향을 표시합니다. `$indexStats`를 읽을 수 있으면 응답한 노드의 사용 횟수를 합산합니다. 인덱스 한 개를 대상으로 5분 이내에 `DROP`을 입력하며, 운영 환경에서는 `PROD`도 입력합니다. 적용 직전에 컬렉션 UUID와 인덱스 정의를 다시 읽습니다. 서버에 보내는 명령에는 컬렉션 UUID와 인덱스 이름을 포함합니다. 시작과 결과를 감사 기록에 남기고, 연결이나 시간 초과로 결과를 확인할 수 없으면 목록에서 상태를 다시 확인하도록 안내합니다. [MongoDB dropIndexes](https://www.mongodb.com/docs/manual/reference/command/dropindexes/) · [MongoDB 인덱스 사용 통계](https://www.mongodb.com/docs/manual/reference/operator/aggregation/indexstats/)

Windows 앱과 로컬 MongoDB 8.0.38에서 복합 고유 인덱스와 TTL·텍스트·2dsphere 인덱스의 생성과 삭제를 확인했습니다. 숨김과 숨김 해제, 기존 인덱스에 TTL 추가·변경, Windows 화면의 `DROP`·`PROD` 승인도 검사했습니다. 다른 연결에서 인덱스 키 또는 TTL을 바꾼 뒤 이전 검토가 거절되는 것을 확인했습니다.

문서 화면의 **찾기 빌더**에서 필드·비교 연산자·값으로 조건을 만들고 AND·OR 그룹을 중첩할 수 있습니다. 문자열 입력과 Extended JSON 값을 사용하며, 목록 연산에는 배열을 입력하고 필드 존재 여부는 선택합니다. 기존 필터도 함께 적용하면 AND로 연결합니다. **조회 적용**은 생성한 필터를 JSON 입력란에 채우고 현재 표시 필드·정렬 설정과 함께 첫 페이지를 조회합니다. Rust에서 BSON 타입과 필드 순서를 보존해 필터를 만들고 조회에 쓰는 검사 규칙을 적용합니다. [MongoDB 조회 조건](https://www.mongodb.com/docs/manual/reference/operator/query/)

**일치 건수 조회**는 적용된 필터 전체를 `countDocuments`로 계산합니다. 컬렉션과 뷰 모두에서 사용할 수 있으며, 현재 페이지·표시 필드·정렬과 관계없이 일치한 문서를 셉니다. 새 필터를 적용하면 이전 건수는 지워집니다. 건수 요청은 현재 연결의 권한으로 실행하고, 서버에는 7초 처리 한도를 전달합니다. [MongoDB countDocuments](https://www.mongodb.com/docs/manual/reference/method/db.collection.countDocuments/)

Windows 앱과 로컬 MongoDB 8.0.38에서 문서 23개의 전체 건수, 필터 적용 결과와 뷰의 건수를 확인했습니다. 찾기 빌더에서 중첩 조건을 적용하고 다시 열어 수정할 때 표시 필드·정렬 설정이 반영되는지도 확인했습니다.

접속할 때 **이 연결에서 문서 편집 허용**을 선택하면 일반 컬렉션에서 문서 한 건을 삽입·복제·수정·삭제할 수 있습니다. 수정·복제·삭제는 `_id`로 전체 문서를 새로 읽습니다. Extended JSON으로 64 KiB 이하의 문서를 편집할 수 있으며, 기존 BSON을 손실 없이 표현할 수 있는지 확인합니다. 수정할 때는 `_id`를 유지합니다. 삽입과 복제는 `_id`를 생략하면 검토 화면에 새 ObjectId를 표시합니다. 중복 필드 이름이 있는 입력은 거절합니다.

문서 편집기의 **JSON**, **트리**, **그리드**는 같은 초안을 사용합니다. 트리에서 중첩 객체와 배열을 펼치고, 그리드에서 값 셀을 눌러 편집하거나 객체·배열 안으로 들어갑니다. 필드 추가·이름 변경·제거와 배열 항목 추가·이동·제거를 지원합니다. **초안에 반영**하면 네이티브 BSON 변환으로 필드 순서와 Int64·Decimal128 등 BSON 유형을 보존합니다. 서버에 쓰려면 기존 변경 검토를 거쳐야 합니다. Windows의 로컬 MongoDB 8.0.38에서 세 보기 전환, 64비트 정수와 배열 순서의 저장·재조회를 확인했습니다.

**변경 검토**에서 전체 원본과 입력값을 확인합니다. 검토는 5분 이내에 한 번 적용할 수 있습니다. `PROD`에서 적용할 때는 `PROD`, 삭제할 때는 `DELETE`를 입력합니다. 수정과 삭제는 MongoDB 단일 문서 쓰기 조건으로 원본 값과 BSON 타입을 검사합니다. 쓰기 명령에는 검토한 컬렉션의 UUID를 포함합니다. 서버의 `collectionUUID`와 `$getField` 지원이 필요합니다. 권한·컬렉션 유효성 검사·고유 인덱스는 서버에서 적용되며, 응답이 끊겨 결과를 확인하지 못한 경우 다시 조회하도록 안내합니다. 작업 기록에는 연결·환경·결과를 남깁니다. [MongoDB 단일 문서 쓰기](https://www.mongodb.com/docs/manual/core/write-operations-atomicity/) · [MongoDB BSON 비교](https://www.mongodb.com/docs/manual/reference/bson-type-comparison-order/)

컬렉션과 뷰의 **스키마 분석**은 선택한 대상에서 `$sample`로 최대 20·50·100개의 문서를 읽습니다. 분석에 포함된 문서를 분모로 필드 등장 비율을 계산하고, 각 BSON 유형을 문서당 한 번 집계합니다. 배열 항목은 `[]`로 표시하며, `a.b`처럼 점이 포함된 단일 필드 이름은 `["a.b"]`로 구분합니다. 화면에서 필드 경로를 검색하고 두 가지 이상의 유형이 나온 경로만 볼 수 있습니다. 64 KiB를 넘는 문서, 경로 제한을 넘는 필드는 집계에서 제외하고 화면에 알립니다. 결과에는 필드 경로와 유형별 개수를 표시합니다. 서버 처리 시간은 최대 7초로 설정하고, 디스크를 사용하는 집계는 비활성화합니다. [MongoDB 무작위 표본](https://www.mongodb.com/docs/manual/reference/operator/aggregation/sample/) · [MongoDB 집계 실행 옵션](https://www.mongodb.com/docs/manual/reference/command/aggregate/)

**집계 파이프라인**에서 단계의 연산자와 Extended JSON 값을 편집하고, 위아래로 옮기거나 활성화 여부를 바꿀 수 있습니다. **여기까지 미리보기**는 지정한 단계까지의 활성 단계만 실행합니다. **전체 미리보기**는 모든 활성 단계를 실행합니다. `$match`, `$project`, `$group`, `$sort`, `$lookup`, `$facet` 등을 지원합니다. 중첩 파이프라인을 포함해 최대 24단계까지 실행하고, 실행 단계에서 서버 JavaScript와 쓰기 연산자를 차단합니다. 현재 연결의 권한으로 실행하며 서버 처리 시간은 7초, 디스크 사용은 비활성으로 설정합니다. 미리보기는 최대 문서 20개를 Canonical Extended JSON으로 표시하고 문서당 64 KiB, 전체 384 KiB 한도를 적용합니다. [MongoDB 집계 단계](https://www.mongodb.com/docs/manual/reference/mql/aggregation-stages/) · [MongoDB Rust 드라이버 집계](https://www.mongodb.com/docs/drivers/rust/current/aggregation/)

이름을 붙여 저장한 파이프라인은 프로젝트 내 다른 MongoDB 컬렉션이나 뷰에서도 열 수 있습니다. 작업 공간 스키마 v21은 단계 순서와 JSON 원문 및 활성 상태를 보관합니다. 프로젝트를 복제하면 파이프라인도 복사됩니다. **JSON 교환**에서 복사한 StackPort 형식은 다른 프로젝트에서도 가져올 수 있습니다. 불러오기와 가져오기는 편집기에 단계를 채우며, 집계는 미리보기 버튼으로 실행합니다.

**SQL Server**는 호스트·TCP 포트·시작 데이터베이스·인증 방식·환경을 프로젝트에 저장합니다. SQL Server 로그인은 매번 암호를 입력하거나 Windows에 저장한 암호를 선택할 수 있습니다. Windows 통합 인증을 선택하면 현재 Windows 계정으로 연결합니다. TLS는 필수이며 OS 신뢰 저장소와 선택한 PEM CA로 서버 인증서를 검증합니다. 서버가 TDS 8.0을 제공하면 엄격한 TLS를 선택할 수 있습니다. 운영 연결에는 `PROD` 확인이 필요합니다. [Tiberius](https://github.com/tiberius-rs/tiberius/releases/tag/v0.13.0) · [SQL Server의 엄격한 암호화](https://learn.microsoft.com/en-us/sql/relational-databases/security/networking/connect-with-strict-encryption)

SQL Server 작업 공간은 접속한 데이터베이스에서 계정에 공개된 스키마, 테이블, 뷰를 검색합니다. 열 이름·타입·NULL·IDENTITY를 표시하며, 미리보기는 앞 64개 열을 읽습니다. 테이블은 기본 키의 열 순서와 정렬 방향으로 50행씩 읽습니다. 기본 키가 없으면 한 번에 최대 50행을 표시합니다. 큰 정수와 소수는 문자열로, 바이너리는 HEX로 보존하며 값은 처음 256문자 또는 256바이트까지 표시합니다. 잘린 문자열의 크기는 UTF-16으로 변환한 전체 값의 바이트 수입니다. [SQL Server 메타데이터 공개 범위](https://learn.microsoft.com/en-us/sql/relational-databases/security/metadata-visibility-configuration)

SQL Server 작업 공간의 **DB 백업**에서 SQL Server 2017 이상에 연결된 온라인 사용자 DB의 전체 `COPY_ONLY` 백업을 만들 수 있습니다. Windows 드라이브 또는 Linux의 서버 로컬 디스크 절대 경로를 입력하면 새 `.bak` 경로를 제안합니다. 미리보기에서 대상 DB·파일·압축 옵션을 확인합니다. `PROD` 연결에서는 `PROD` 입력이 필요합니다. SQL 계정에는 `BACKUP DATABASE`, 서버 서비스 계정에는 폴더의 읽기·쓰기 권한이 필요합니다. 실행 직전에 같은 이름의 파일이나 폴더와 부모 폴더를 확인한 뒤 `CHECKSUM`, `NOFORMAT`, `NOINIT`을 적용합니다. [SQL Server 전체 백업](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/create-a-full-database-backup-sql-server) · [BACKUP](https://learn.microsoft.com/en-us/sql/t-sql/statements/backup-transact-sql)

**파일 검증**은 서버의 파일 경로와 백업 세트 위치를 입력받습니다. SQL 계정에 `CREATE DATABASE` 권한이 필요합니다. `RESTORE HEADERONLY`로 원본 DB·서버 버전·세트 ID를 읽고 `RESTORE VERIFYONLY`로 백업을 검사합니다. 체크섬이 있는 세트는 체크섬까지 검증하며, 없는 세트는 판독 결과를 표시합니다. 백업과 검증은 작업 공간 세션과 별도의 TLS 연결에서 실행되며 서버가 진행률을 공개하면 현재 작업의 퍼센트를 표시합니다. 작업당 최대 30분이며 중단 요청에 대한 서버 응답을 표시합니다. 작업 기록에는 연결과 작업 ID·결과를 남깁니다. [백업 헤더](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/backup-history-and-header-information-sql-server) · [RESTORE VERIFYONLY](https://learn.microsoft.com/en-us/sql/t-sql/statements/restore-statements-verifyonly-transact-sql) · [백업 진행률](https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/backup-restore/backup-restore-operations)

**백업 계획**에서 서버의 폴더, 파일 이름 규칙, 압축, 실행 일정과 보존 기간을 지정합니다. SQL Server 로그인은 Windows에 저장된 암호를 사용하며 Windows 통합 인증은 앱을 실행한 계정으로 접속합니다. 계획을 검증하면 서버 폴더, 온라인 사용자 DB, 백업과 검사 권한 및 원본 DB 할당량을 확인합니다. 서버 볼륨의 남은 용량은 서버에서 별도로 확인합니다.

예약과 **지금 백업**은 전체 `COPY_ONLY` 백업의 체크섬을 검사하고 이력에 서버 경로, 백업 세트 ID 및 세트 크기를 기록합니다. 수동 **DB 백업**에서도 **저장 후 파일 검증**를 선택할 수 있습니다. 서버에서 쓰기나 검증 결과를 확인하지 못하면 예약을 멈추고 해당 경로를 이력에 남깁니다. 서버에서 결과를 확인한 뒤 계획을 다시 저장할 수 있습니다. 이력은 파일의 보존 만료일을 표시하며 서버의 파일 정리는 서버 관리 정책으로 수행합니다.

SQL Server 작업 공간의 **DB 복원**에서 서버 로컬 디스크의 일반 전체 DB 백업 세트 하나를 SQL Server 2017 이상의 새 DB에 복원합니다. 미리보기는 원본 DB와 버전, 백업 세트와 체크섬, 논리 파일·원래 경로·크기 및 새 서버 경로를 보여줍니다. 서버의 기본 데이터·로그 폴더를 사용하거나 각각 지정할 수 있습니다. 한 세트의 파일은 최대 1,000개까지 검토합니다. 전환까지 수행하려면 SQL 계정에 DB 생성 및 `ALTER ANY DATABASE`·`CONNECT ANY DATABASE` 권한이 필요합니다. SQL Server 서비스 계정에는 백업 읽기와 대상 폴더 쓰기 권한이 필요합니다. 서버 로그인과 SQL Server Agent 작업은 별도로 구성합니다. [FILELISTONLY](https://learn.microsoft.com/en-us/sql/t-sql/statements/restore-statements-filelistonly-transact-sql) · [새 위치로 복원](https://learn.microsoft.com/en-us/sql/relational-databases/backup-restore/restore-a-database-to-a-new-location-sql-server)

미리보기는 5분 안에 한 번 사용하며 대상 이름과 파일 위치를 확인합니다. 운영 환경에서는 `PROD`를 입력합니다. 실행 직전에 백업 세트와 파일 목록을 다시 읽고 `VERIFYONLY`로 판독·복원 위치를 확인합니다. 임시 DB에 `MOVE`와 `RECOVERY`로 복원하고 온라인 상태 및 파일 위치를 확인한 후 SQL Server에서 검토한 이름으로 바꿉니다. 검토 이후 같은 이름의 DB가 생기면 SQL Server가 이름 변경을 거부합니다. 복원 도중 중단되거나 이름 전환이 실패하면 확인할 임시 DB를 결과에 표시하며 작업 기록에 연결과 결과를 남깁니다. [RESTORE](https://learn.microsoft.com/en-us/sql/t-sql/statements/restore-statements-transact-sql) · [SQL Server 데이터베이스 이름 변경](https://learn.microsoft.com/en-us/sql/relational-databases/databases/rename-a-database)

**SQL 편집기**는 T-SQL 구문 강조와 줄 번호를 제공하며, 전체 문서·현재 배치·선택 영역을 실행합니다. `Ctrl+Enter`는 선택이 있으면 선택 영역을, 없으면 커서가 있는 배치를 실행합니다. 전체·선택 실행은 독립된 줄의 `GO`와 `GO n`으로 나눈 배치를 같은 실행 연결에서 최대 100회 처리합니다. 현재 배치 실행은 한 번 처리합니다. 문서의 최대 크기는 UTF-8 기준 256 KiB입니다. [SQL Server 배치 구분 명령](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/sql-server-utilities-statements-go)

로그인 계정의 실제 권한으로 SQL을 실행합니다. 실행마다 별도 TLS 연결을 사용하므로 임시 테이블과 세션 설정은 같은 실행의 배치 사이에서 유지됩니다. 실행이 끝나면 열린 트랜잭션을 롤백하고 연결을 닫습니다. 실패 배치 다음의 배치는 실행하지 않으며, 이미 커밋한 변경은 유지됩니다. 30초 실행 타임아웃과 수동 중단에서 서버의 중단 확인 여부를 표시합니다. SQL Server 2022 실서버 테스트에서는 드라이버가 일부 중단 응답을 확인하지 못했습니다. 이 경우 실행 연결을 닫고 중단 응답과 롤백 완료가 미확인임을 표시합니다. [SQL Server의 TDS 중단 응답](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-tds/9bcc4b79-a791-41d0-bf76-73a97e501b35)

결과는 앞 16개 집합을 각각 최대 100행·128열까지 표시합니다. 값당 텍스트 최대 2 KiB, 바이너리 최대 1 KiB와 전체 미리보기 저장 한도를 적용합니다. 제한에 도달한 뒤에도 실행 결과를 읽어 성공이나 오류를 확인합니다. 실행 시간·서버 오류 코드·줄 번호를 표시하며, 감사 로그에는 연결과 실행 결과만 기록합니다. 현재 편집기는 연결을 닫으면 초기화되며, 서버 정보 메시지·영향받은 행 집계는 구현 범위에 남아 있습니다.

**SQL 편집기 → SQL 파일 실행**은 선택한 서버와 시작 데이터베이스에서 파일을 순서대로 읽어 실행합니다. BOM이 있으면 UTF-8 또는 UTF-16 LE/BE를 자동 감지하고, BOM이 없는 파일은 UTF-8로 읽습니다. 파일 인코딩에서 Windows-949와 Windows-1252 등도 직접 선택할 수 있습니다. `GO`로 배치를 나누며 `GO n`은 1~100회 반복합니다. 배치당 UTF-8 기준 최대 32 MiB, 실행 전체에 30분 한도를 적용합니다. sqlcmd의 파일 포함·서버 전환·셸 지시문은 지원 범위 밖입니다. [SQL Server GO](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/sql-server-utilities-statements-go) · [sqlcmd 지시문](https://learn.microsoft.com/sql/tools/sqlcmd/sqlcmd-commands)

파일을 실행할 때 별도의 TLS 연결에서 시작하며, `USE`가 있으면 연결의 현재 데이터베이스가 바뀔 수 있습니다. 읽기 진행률, 완료된 배치 수, 서버 오류 코드와 줄을 표시합니다. 파일을 보내기 전에 실패한 경우 같은 창에서 대상을 확인하고 재실행할 수 있습니다. 오류나 중단 뒤 다음 배치는 실행하지 않습니다. 종료 시 열린 트랜잭션의 롤백과 중단 응답을 확인하며, 이미 커밋된 변경은 유지됩니다. 드라이버에서 중단 응답을 확인하지 못하면 실행 연결을 닫고 중단 응답과 롤백 상태를 미확인으로 표시합니다. [SQL Server 트랜잭션 정리](https://learn.microsoft.com/en-us/troubleshoot/sql/database-engine/performance/understand-resolve-blocking)

**매개변수 실행**은 선택한 SQL이나 커서가 있는 배치 하나에서 대문자 `@P1`~`@P64`를 찾아 입력 폼을 엽니다. 같은 번호는 한 번 입력하며 번호 사이를 건너뛸 수 있습니다. 문자열·인용 식별자·주석에 들어 있는 이름은 건너뜁니다. 유니코드 텍스트, 64비트 정수, 최대 38자리 소수, 부동소수점, `bit`, 16진수 바이너리와 `NULL`을 선택할 수 있습니다. 값은 실행할 때 `sp_executesql`의 별도 RPC 인자로 전달합니다. **값 숨기기**는 입력을 가리고 해당 실행에서 서버 오류 본문을 숨깁니다. [SQL Server sp_executesql](https://learn.microsoft.com/en-us/sql/relational-databases/system-stored-procedures/sp-executesql-transact-sql)

SQL Server 테이블·뷰의 **결과 내보내기**는 적용된 필터와 정렬로 모든 결과 행과 공개된 열을 스트리밍합니다. UTF-8 CSV 또는 타입과 HEX 인코딩을 기록하는 버전형 JSON을 선택할 수 있습니다. 38자리 소수, 날짜·시간, 긴 유니코드 문자열, 바이너리, `NULL`과 빈 값을 보존합니다. 내보내기에는 같은 인증 및 TLS 설정을 적용한 별도 연결을 사용합니다. 로그인 암호는 현재 세션이 열린 동안만 메모리에 두고 세션을 닫을 때 지웁니다. 진행 행 수를 표시하고 중단할 수 있으며, 완료된 파일만 지정한 경로에 저장합니다. 성공 시 객체와 행 수를 작업 기록에 남깁니다. 제한 시간은 5분입니다. 열이 4,095개를 넘거나 한 행의 큰 값이 합계 32 MiB를 넘으면 내보내기를 중단합니다. `sql_variant`와 사용자 정의 CLR 타입 등 지원 범위 밖의 열은 이름과 타입을 오류에 표시합니다.

SQL Server의 **키와 인덱스**는 현재 계정에 공개된 인덱스, 제약조건, 외래 키를 항목별로 50개씩 보여줍니다. 인덱스의 종류·고유 여부·비활성 상태, 키 순서와 정렬 방향, 포함 열, 공개된 필터와 파티션별 추정 행 수의 합계를 표시합니다. 제약조건에서 기본 키·고유 키·CHECK·DEFAULT를 확인합니다. 외래 키는 들어오는 참조·나가는 참조·자기 참조를 구분하며, 복합 키의 열 대응과 갱신·삭제 동작을 표시합니다. 공개된 테이블은 열 구조로 바로 이동하고 공개 범위 밖의 대상 이름과 열은 가립니다. [sys.index_columns](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-index-columns-transact-sql) · [sys.foreign_keys](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-foreign-keys-transact-sql)

**Oracle Database**는 Oracle의 Rust Thin 드라이버 프리릴리스 버전을 고정해 사용합니다. Windows 실행 파일에서 별도 Oracle Instant Client 설치 없이 호스트·포트·서비스 이름 또는 SID를 지정해 접속합니다. 기본 전송 방식인 TCPS는 호스트 이름과 인증서를 검증하며 드라이버에 포함된 신뢰 루트와 선택한 PEM CA를 사용합니다. 일반 TCP도 선택할 수 있습니다. 암호는 연결할 때 입력하거나 Windows에 저장한 암호를 선택할 수 있으며, 운영 환경에서는 `PROD`를 확인합니다. [Oracle Rust Thin 드라이버](https://oracle.github.io/rust-oracledb/)

Oracle 작업 공간은 접속한 서비스에서 계정에 공개된 스키마·테이블·뷰·구체화 뷰와 열 구조를 보여줍니다. 미리보기는 앞 64개 열을 표시하며, 유효한 기본 키가 있는 테이블은 50행씩 이동할 수 있습니다. Oracle NUMBER는 지정된 자릿수를 부동소수점으로 변환하지 않고 문자열로 표시합니다. 문자와 CLOB은 앞부분을, RAW와 BLOB은 앞 256바이트를 HEX로 읽습니다. [Oracle ALL_TAB_COLUMNS](https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/ALL_TAB_COLUMNS.html)

Oracle 작업 공간의 **Data Pump**에서 로그인한 계정의 스키마를 서버의 `.dmp` 파일로 내보냅니다. 구조와 데이터, 구조만, 데이터만을 선택할 수 있습니다. 데이터는 `FLASHBACK_TIME`으로 같은 시점을 읽습니다. Oracle 디렉터리 객체와 실제 서버 경로, 새 파일과 작업 이름을 미리 보고 실행합니다. 계정에 디렉터리 `WRITE`와 `CREATE TABLE`, 기본 테이블스페이스 할당량이 필요합니다. 운영 환경에서는 `PROD`를 입력합니다. 실행 직전에 계정과 경로를 다시 확인하며 Oracle이 같은 이름의 파일을 보존하도록 설정합니다. 작업별 한도는 30분입니다. 데이터 진행률, 서버 오류 및 중단 결과를 표시하며 작업 기록에 연결과 결과를 남깁니다. [Oracle Data Pump API와 권한](https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_DATAPUMP.html) · [Oracle 디렉터리 개체](https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/ALL_DIRECTORIES.html)

**저장 후 SHA-256 검증**을 선택하면 Oracle이 체크섬을 포함한 덤프를 만들고 `VERIFY_ONLY`로 파일을 검사합니다. `COMPATIBLE` 20.0 이상과 선택한 디렉터리의 `READ` 권한이 필요합니다. 검증이 통과하면 덤프 세트 ID와 크기를 표시합니다. 뒤이어 검증을 마치지 못하면 이미 생성한 서버 파일과 작업 이름을 결과에 남깁니다. [Oracle Data Pump 체크섬 생성](https://docs.oracle.com/en/database/oracle/oracle-database/26/sutil/parameters-available-command-line-mode-export-oracle-data-pump.html) · [Oracle Data Pump 파일 검증](https://docs.oracle.com/en/database/oracle/oracle-database/26/sutil/parameters-available-command-line-mode-import-oracle-data-pump.html)

Oracle 연결의 **백업 계획**은 Windows에 저장한 암호로 접속한 계정의 스키마 전체를 예약 또는 즉시 내보냅니다. Oracle 디렉터리 이름을 입력하고 실제 서버 경로와 스키마를 확인한 뒤 계획을 저장합니다. 실행 직전에 같은 경로와 원본을 다시 확인하고 SHA-256을 검증합니다. 실행 이력에는 파일 경로·덤프 세트 ID·크기·보존 만료일이 남습니다. 결과가 미확인이면 서버 파일을 검토할 때까지 계획을 중지합니다. 서버 볼륨의 여유 공간과 만료 파일 정리는 서버에서 관리합니다.

**덤프 헤더 확인**은 `READ` 권한이 있는 Oracle 디렉터리 안의 파일을 읽습니다. 파일 크기, 덤프 세트 ID, 작업·파일 형식 버전과 생성 정보를 표시합니다. 방금 만든 파일을 선택하면 헤더의 작업 이름을 대조합니다. 헤더 확인 결과와 내보내기 결과는 각각 표시됩니다. Data Pump를 제공하는 Oracle 설치가 필요하며 Oracle Free 컨테이너는 Full 이미지를 사용합니다. [Oracle GET_DUMPFILE_INFO](https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_DATAPUMP.html) · [Oracle Free 이미지 비교](https://container-registry.oracle.com/ords/ocr/ba/database/free)

**덤프 가져오기**는 로그인한 Oracle 사용자 스키마에 마스터 정보가 포함된 단일 덤프를 적용합니다. 미리보기는 입력한 원본 스키마, 서버 파일과 덤프 세트, 원본 작업 버전, 대상 Oracle 버전과 기본 테이블스페이스를 표시합니다. 대상 계정은 디렉터리 `READ`, `CREATE TABLE`, 저장 할당량과 객체별 생성 권한이 필요합니다. 실행 때 덤프 헤더, 파일 크기, 디렉터리 경로와 대상 스키마를 다시 확인합니다. 대상 이름을 그대로 입력하고, 운영 연결에서는 `PROD`도 입력합니다. [Oracle Data Pump 가져오기와 REMAP_SCHEMA](https://docs.oracle.com/en/database/oracle/oracle-database/26/sutil/parameters-available-command-line-mode-import-oracle-data-pump.html)

구조를 포함하는 가져오기는 빈 사용자 스키마에 대상의 기본 저장 설정으로 객체를 만들며 Oracle의 `SKIP` 정책을 사용합니다. 사용자 정의와 시스템·역할 권한 등 계정 설정은 가져오기에서 제외합니다. 구조만 선택하면 행을 가져오지 않습니다. 데이터만 선택하면 검토 목록에 있는 기존 테이블과 덤프가 일치하는 범위에서 행을 추가합니다. 원본 스키마 이름이 뷰나 저장 코드 안에 포함된 경우 참조를 별도로 확인합니다. 가져오기 도중 실패하거나 중단하면 일부 변경이 대상에 남을 수 있습니다. 완료 뒤에는 사용자 객체·테이블 수와 유효하지 않은 객체 수를 표시합니다. [Oracle Data Pump 필터와 변환](https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_DATAPUMP.html)

Oracle **SQL 편집기**는 전체 문서, 현재 문장, 선택 영역을 실행합니다. 일반 SQL은 세미콜론으로 나눕니다. 연달아 실행할 PL/SQL 블록과 저장 프로그램은 별도 줄의 `/`로 구분합니다. Oracle 대체 인용 문자열과 인용 식별자 안의 구분 문자는 유지합니다. 문서의 최대 크기는 256 KiB이며 한 번에 최대 100개 문장을 실행합니다. [Oracle SQL*Plus의 PL/SQL 구분](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqpug/SQL-Plus-basics.html)

실행 범위에 `:name` 같은 입력 변수가 있으면 타입과 값을 실행 전에 입력합니다. 일반 이름은 대소문자 구분 없이 같은 값으로 바인딩하고 인용된 이름은 대소문자를 유지합니다. 문자열, 64비트 정수, 최대 38자리 `NUMBER`, `BINARY_DOUBLE`, 16진수 `RAW`, `NULL`을 지원합니다. 실행 범위 전체의 변수와 제출한 값이 일치해야 첫 문장을 실행합니다. 값을 숨기면 입력란, 실행 오류의 상세 메시지, 서버 경고를 가립니다. 쿼리에서 반환한 값은 결과 표에 표시됩니다. 감사 로그에는 연결과 실행 결과를 기록합니다. [Oracle Rust 드라이버의 SQL 실행과 바인딩](https://github.com/oracle/rust-oracledb/blob/main/doc/sql_execution.md)

실행마다 같은 로그인과 전송 설정으로 별도 연결을 엽니다. Oracle에서 커밋한 작업은 유지하고, 열린 트랜잭션은 실행 종료 시 롤백합니다. 한 문장이 실패하거나 중단 요청을 확인하면 다음 문장부터 실행을 멈춥니다. 스크립트 실행 시간은 최대 30초로 관리하며, 소켓 읽기·쓰기에는 최대 8초 한도를 적용합니다. 수동 중단 요청은 진행 중인 호출이 반환된 뒤 적용됩니다. 중단·시간 초과 과정에서 Oracle의 중단 응답과 실행 종료 시의 롤백 확인 상태를 표시합니다.

결과에서 문장 시작 줄, Oracle 오류와 드라이버가 제공한 경고, DML의 영향받은 행 수를 확인할 수 있습니다. 조회마다 앞 100행과 128열을 표시하며, 텍스트 값은 2 KiB, 바이너리는 1 KiB까지 미리 봅니다. NUMBER는 정밀도를 보존하고 CLOB·BLOB은 제한된 부분만 읽습니다. 전체 미리보기 저장 한도에 도달한 뒤에도 해당 결과를 읽어 실행 성공 여부를 확인합니다. 출력 바인드와 `DBMS_OUTPUT` 수집은 남아 있습니다.

Oracle의 **결과 내보내기**는 테이블·뷰·구체화 뷰에서 적용한 필터와 정렬로 전체 결과를 UTF-8 CSV 또는 버전형 JSON에 저장합니다. `NUMBER`는 정밀도를 유지하고, 시간대가 있는 타임스탬프는 오프셋과 저장된 지역을 기록합니다. `WITH LOCAL TIME ZONE` 값은 UTC로 기록합니다. `CLOB`·`NCLOB`·`BLOB`은 작은 단위로 읽고 SQL `NULL`과 비어 있는 LOB를 구분합니다. 네이티브 `JSON` 값은 Oracle이 표준 JSON 텍스트로 직렬화합니다. [Oracle JSON_SERIALIZE](https://docs.oracle.com/en/database/oracle/oracle-database/26/sqlrf/JSON_SERIALIZE.html)

내보내기는 같은 인증과 전송 설정으로 별도 연결을 엽니다. 암호는 열린 세션 동안 메모리에 유지하고 종료 시 지웁니다. 진행 행 수를 표시하며, 중단은 진행 중인 서버 호출이 반환된 뒤 처리합니다. 제한은 4,096열, 행당 값 합계 32 MiB, 전체 5분입니다. `BFILE`·`LONG` 등 지원 범위 밖의 열은 이름과 타입을 오류에 표시합니다. 성공한 파일만 지정 경로에 저장하고 대상 객체와 행 수를 작업 기록에 남깁니다.

**Snowflake**는 공식 SQL API에 Windows의 인증서 검증을 사용하는 HTTPS로 연결합니다. 계정 식별자 또는 계정 호스트, 데이터베이스, 선택한 웨어하우스와 역할, 인증 방식과 환경을 프로젝트에 저장합니다. PAT 또는 OAuth 액세스 토큰을 입력하거나 Windows에 저장한 토큰을 선택할 수 있으며 운영 프로필에는 PROD 확인이 필요합니다. 업무 화면에 연결된 실제 역할과 웨어하우스를 표시합니다. [Snowflake SQL API](https://docs.snowflake.com/en/developer-guide/sql-api/intro) · [Snowflake 인증 방식](https://docs.snowflake.com/en/developer-guide/snowflake-rest-api/authentication)

**연결 성공 후 Windows에 토큰 저장**을 선택하면 서버의 인증과 데이터베이스·역할·웨어하우스 확인을 마친 뒤 토큰을 보관합니다. 연결 설정이나 인증 방식을 바꾸거나 토큰이 만료되면 새 토큰을 입력할 수 있습니다. 연결 창의 **저장한 토큰 삭제**나 프로필·프로젝트 삭제로 해당 Windows 항목을 지웁니다.

Snowflake 작업 공간은 현재 역할로 볼 수 있는 데이터베이스의 스키마, 테이블, 뷰, 구체화 뷰를 검색합니다. 열 구조는 이름, 데이터 타입, NULL 허용 여부와 IDENTITY를 표시합니다. 미리보기는 한 페이지에 최대 50행과 64열을 읽습니다. NUMBER의 정밀도를 문자열로 보존하고, 긴 문자와 바이너리 값은 앞 256문자 또는 256바이트를 표시합니다. [Snowflake TABLES](https://docs.snowflake.com/en/sql-reference/info-schema/tables) · [Snowflake COLUMNS](https://docs.snowflake.com/en/sql-reference/info-schema/columns)

Snowflake **관계도**에서는 스키마 전체나 선택 테이블과 직접 연결된 범위를 볼 수 있습니다. 현재 역할에 공개된 기본 테이블을 최대 150개 표시하며 같은 데이터베이스의 다른 스키마로 이어지는 참조도 따라갈 수 있습니다. 복합 기본 키와 외래 키는 선언된 열 순서를 유지합니다. 표준 테이블의 외래 키는 **선언 전용**으로 표시하고 조회 권한이 없는 참조는 **스키마 분석**에서 확인할 수 있습니다. 관계도에서 연결된 테이블의 열을 바로 열거나 SVG, PNG, Windows PDF로 저장할 수 있습니다. [Snowflake 기본 키](https://docs.snowflake.com/en/sql-reference/sql/show-primary-keys) · [Snowflake 제약 조건](https://docs.snowflake.com/en/sql-reference/constraints-overview)

Snowflake **관계도 → 모델로 가져오기**에서 테이블을 골라 편집 가능한 물리 모델을 만듭니다. 표준·하이브리드 테이블 구분, 열 기본값·주석과 자동 증가 시작값·간격·순서, 복합 키, UNIQUE·CHECK 제약, 하이브리드 보조 인덱스의 키 열과 INCLUDE 열을 보존합니다. 지원 범위를 벗어난 테이블 옵션, 작성 중인 인덱스와 확인할 수 없는 관계는 가져오기 화면에 표시합니다. **DDL 미리보기**에서 대상 데이터베이스에 실행할 생성 SQL을 파일로 저장할 수 있으며, 스키마를 비워 만든 엔터티에는 `PUBLIC`을 사용합니다. [Snowflake 하이브리드 테이블](https://docs.snowflake.com/en/sql-reference/sql/create-hybrid-table) · [Snowflake 인덱스 열](https://docs.snowflake.com/en/sql-reference/info-schema/index_columns)

Snowflake 물리 모델의 **모델 비교 → Snowflake 연결**에서 같은 프로젝트에 연결된 데이터베이스와 스키마를 고를 수 있습니다. 공통 기준으로 저장 버전을 선택하면 DB에서 바뀐 항목, 모델에서 바뀐 항목, 양쪽이 수정한 충돌을 구분합니다. 현재 역할로 확인할 수 없는 테이블이나 키·제약의 정의는 별도로 표시하고, 확인된 차이를 골라 모델 초안에 반영할 수 있습니다. 반영 직전에 카탈로그를 다시 읽으므로 화면을 연 뒤 구조가 바뀌면 새로 비교해야 합니다. [Snowflake 테이블 제약 카탈로그](https://docs.snowflake.com/en/sql-reference/info-schema/table_constraints)

**변경 SQL**에서 새 표준·하이브리드 테이블, NULL을 허용하는 일반 열 추가, 기존 열의 주석 변경·제거, 하이브리드 보조 인덱스 생성을 선택합니다. **변경 DDL 미리보기**는 비교 시점의 데이터베이스·스키마·역할과 현재 카탈로그를 대조합니다. 새 외래 키는 같은 스키마에서 생성할 테이블과 확인된 기존 키를 참조할 수 있습니다. 새 열이 필요한 인덱스는 해당 열과 함께 선택하세요. 파일에 저장한 SQL에는 데이터베이스와 스키마가 명시됩니다. 같은 테이블에 인덱스를 여러 개 만들 때는 각 인덱스 빌드가 완료된 뒤 다음 문장을 실행하세요. [Snowflake 열 변경](https://docs.snowflake.com/en/sql-reference/sql/alter-table-column) · [하이브리드 보조 인덱스 생성](https://docs.snowflake.com/en/sql-reference/sql/create-index)

현재 역할에 보이는 테이블과 뷰의 이름이 중복되거나 4,096개를 초과하면 비교와 모델 병합만 제공합니다. 권한에 따라 보이지 않는 객체가 있을 수 있으므로 새 테이블은 일반 `CREATE` 문으로 작성합니다. 기존 테이블 변경은 정의를 확인할 수 있고 모델과 테이블 종류가 같은 경우에 지원합니다. [Snowflake TABLES 뷰](https://docs.snowflake.com/en/sql-reference/info-schema/tables)

**Snowflake 적용 검토**에서 대상 연결·데이터베이스·스키마와 SQL을 확인합니다. 먼저 Snowflake에서 필요한 백업을 준비하고 복구 방법을 확인하세요. 직접 적용은 한 번에 변경 32개, SQL 64문까지 지원합니다. 순환 참조는 테이블 생성 후 별도 외래 키 추가 문장으로 처리합니다. 검토 결과는 해당 연결에서 5분간 한 번만 사용할 수 있으며 다시 검토하거나 검토 창을 닫으면 이전 승인은 폐기됩니다. 운영 연결은 확인란 선택 후 `PROD`를 입력해야 합니다.

적용을 시작하면 저장된 연결과 프로젝트 상태를 확인하고 스키마를 다시 읽습니다. 대소문자에 따라 다른 객체에 적용될 수 있어 `QUOTED_IDENTIFIERS_IGNORE_CASE`가 `FALSE`인 경우에만 실행합니다. 같은 연결의 다른 작업이 끝나야 적용할 수 있습니다. 다른 클라이언트가 동시에 구조를 바꿀 수 있으므로 적용하는 동안에는 별도 변경을 피하세요. [Snowflake 식별자 규칙](https://docs.snowflake.com/en/sql-reference/identifiers-syntax)

각 문장을 따로 전송하고 실행 직후 카탈로그에서 변경한 정의와 주변 테이블을 대조합니다. 이미 확정된 DDL은 이후 문장이 실패해도 유지됩니다. 서버가 실행을 거부하거나, 응답을 잃거나, 예상한 결과를 확인하지 못하면 다음 문장을 보내지 않습니다. 아직 생성 중인 보조 인덱스, 카탈로그에 표시되지 않는 시간 정밀도, 서버가 다시 작성한 기본값·CHECK 표현식은 확인이 필요할 수 있습니다. 문장별 결과와 자동 재비교 화면을 확인하고 남은 변경만 다시 선택하세요. [Snowflake 트랜잭션](https://docs.snowflake.com/en/sql-reference/transactions) · [SQL API 응답](https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses)

적용 시작을 기록하지 못하면 실행하지 않습니다. 문장별 기록에 실패하면 후속 문장을 중단합니다. 작업 기록에는 연결, 환경, 대상 테이블, 실행 결과와 확인한 문장 수를 남기며 SQL 본문, 승인 토큰, 서버 오류 원문은 저장하지 않습니다. 로컬 HTTPS 테스트는 승인·취소, 동시 변경, 감사 기록 실패, 일부 적용과 응답 유실을 검사합니다. Windows 화면 검증은 모의 카탈로그와 적용 결과를 사용합니다.

Snowflake **SQL 편집기**는 전체 문서, 현재 문장, 선택 영역을 실행합니다. 세미콜론으로 문장을 나누고 인용 문자열·인용 식별자·주석의 구분 문자를 보존합니다. 익명 Snowflake Scripting 블록은 `EXECUTE IMMEDIATE $$…$$`로 감쌉니다. 한 번에 최대 100개 SQL 문장을 하나의 SQL API 요청에 담으므로 명시적 트랜잭션과 세션 문맥을 그 요청 안에서 이어서 사용할 수 있습니다. [Snowflake 다중 문장 요청](https://docs.snowflake.com/en/developer-guide/sql-api/submitting-multiple-statements)

**매개변수 실행**은 현재 문장이나 선택한 문장의 `?`에 값을 등장 순서대로 연결합니다. Snowflake SQL API는 매개변수가 있는 요청을 한 문장으로 제한합니다. 문자열, 64비트 정수, 최대 38자리 `DECFLOAT`, 실수, 불리언, 16진수 바이너리, `NULL` 값을 요청의 `bindings`에 담습니다. 숨긴 값이 있으면 입력란, 서버 오류 상세, 경고를 가립니다. 쿼리에서 직접 반환한 값은 결과 표에 표시됩니다. SQL과 입력값은 감사 기록에 남기지 않습니다. [Snowflake SQL API의 바인딩](https://docs.snowflake.com/en/developer-guide/sql-api/submitting-requests)

문장별 쿼리 ID·DML 삽입/수정/삭제 통계·서버 오류 코드와 SQLSTATE를 표시합니다. 개별 결과는 필요한 파티션에서 최대 100행·128열을 표시하며, 소수는 서버가 반환한 문자열을 사용합니다. HTTP 응답당 8 MiB와 전체 미리보기 저장 한도를 적용합니다. 중단 시 실행 핸들을 받았으면 SQL API에 취소를 요청하고 서버의 응답을 표시합니다. 서버 실행이 완료된 결과는 수신만 중단합니다. API 실행 제한 시간은 30초이고 앱의 결과 대기 한도는 45초입니다. 쿼리 본문은 실행 감사 기록에서 제외합니다. [Snowflake SQL API 응답과 중단](https://docs.snowflake.com/en/developer-guide/sql-api/reference)

HTTPS 모의 서버로 스크립트 제출, 타입별 바인딩 요청, 문장별 결과 파티션과 중단을 검증했고 Windows 앱에서 편집기 조작을 확인했습니다. 실제 Snowflake 계정 검증이 남아 있습니다.

Snowflake의 **결과 내보내기**는 현재 역할·웨어하우스에서 필터와 정렬이 적용된 테이블·뷰·구체화 뷰를 다시 조회합니다. SQL API 파티션을 번호순으로 요청하고 행을 읽는 대로 UTF-8 CSV 또는 버전형 JSON 파일에 기록합니다. 숫자는 SQL API의 문자열 값을 사용하고, 바이너리는 HEX, 공간 데이터는 EWKB의 HEX로 기록합니다. `VARIANT`와 배열·객체 등은 Snowflake의 `TO_JSON` 표기로 저장합니다. SQL `NULL`은 빈 문자열과 구분합니다. [Snowflake SQL API 결과](https://docs.snowflake.com/en/developer-guide/sql-api/handling-responses) · [Snowflake TO_JSON](https://docs.snowflake.com/en/sql-reference/functions/to_json)

내보내기는 진행 행 수를 표시하며, 중단 시 임시 파일을 정리하고 실행 중인 SQL의 핸들을 받았으면 서버에 중단을 요청합니다. 전체 결과가 확인된 뒤 파일을 저장하고 대상과 행 수를 작업 기록에 남깁니다. 열 4,096개, 행당 값 합계 32 MiB, 압축을 푼 파티션당 512 MiB, 전체 5분 제한이 있습니다. HTTPS 테스트 서버로 압축된 다중 파티션, 다시 요청, 중단을 확인했습니다. 실제 Snowflake 계정 검증이 남아 있습니다.

SQL Server·Oracle·Snowflake에서 열 타입에 맞는 비교와 범위, 문자열 포함, NULL 조건을 서버에서 적용합니다. 여러 열을 정렬하고 NULL 위치를 지정할 수 있습니다. 조회 SQL에는 매개변수 자리가 표시되고 입력값은 별도로 바인딩합니다. 기본 키로 정렬의 동점을 처리해 50행씩 이동합니다. 사용할 수 있는 기본 키가 없으면 첫 50행을 표시합니다. Snowflake는 미리보기 열에 선언된 기본 키가 모두 있고 정렬이 가능해야 합니다. 키 중복이 허용되는 표에서는 페이지마다 행 순서가 달라질 수 있습니다. 필터와 정렬은 연결·객체별로 저장하고 다시 적용할 수 있습니다.

세 엔진의 스키마 패널에서 **객체 검색**을 열면 연결된 데이터베이스 전체 또는 현재 스키마를 대상으로 객체 이름과 열 이름을 검색할 수 있습니다. 테이블·뷰·지원되는 구체화 뷰 중 종류를 선택할 수 있습니다. 검색어의 `%`와 `_`도 문자 그대로 찾습니다. 현재 계정 또는 역할에 공개된 객체가 스키마와 함께 50개씩 표시되며, 객체 이름으로 찾으면 데이터 화면을, 열 이름으로 찾으면 열 구조를 엽니다. [SQL Server 카탈로그 공개 범위](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-objects-transact-sql) · [Oracle ALL_OBJECTS](https://docs.oracle.com/en/database/oracle/oracle-database/26/refrn/ALL_OBJECTS.html) · [Snowflake Information Schema](https://docs.snowflake.com/en/sql-reference/info-schema)

**정의 SQL**에서 SQL Server 뷰의 저장된 모듈 정의, Oracle 테이블·뷰·구체화 뷰의 `DBMS_METADATA.GET_DDL`, Snowflake 테이블·뷰·구체화 뷰의 `GET_DDL` 결과를 확인할 수 있습니다. SQL Server에서 권한이 없거나 뷰가 암호화된 경우, Oracle에서 계정에 객체 메타데이터가 공개되지 않은 경우 원문 대신 사유를 표시합니다. Snowflake 보안 뷰의 정의는 소유 역할에 공개됩니다. [SQL Server sys.sql_modules](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-sql-modules-transact-sql) · [Oracle DBMS_METADATA 권한](https://docs.oracle.com/en/database/oracle/oracle-database/26/arpls/DBMS_METADATA.html) · [Snowflake GET_DDL](https://docs.snowflake.com/en/sql-reference/functions/get_ddl)

SQL Server의 **생성 SQL**은 `VIEW DEFINITION` 권한이 있는 일반 디스크 테이블의 카탈로그에서 스크립트를 구성합니다. 열 타입과 정렬 규칙, `IDENTITY`, 계산 열, 마스킹, `SPARSE`, 기본값, 기본·고유 키, CHECK, 나가는 외래 키, 일반 행 저장소 인덱스와 파일그룹을 포함합니다. 스크립트를 재실행할 때는 참조 스키마, 사용자 정의 타입, XML 스키마 모음, 참조 테이블과 파일그룹이 대상 DB에 있어야 합니다. 파티션, 시스템 버전 관리, 특수 인덱스 또는 참조 메타데이터의 비공개로 완전한 스크립트를 구성할 수 없으면 화면에 사유를 표시합니다. [SQL Server CREATE TABLE](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-table-transact-sql) · [SQL Server CREATE INDEX](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-index-transact-sql)

정의 SQL은 UTF-8 기준 1 MiB까지 표시하고 복사합니다. 새 `.sql` 파일에 저장할 때 원문의 줄바꿈과 문자를 그대로 기록하며 같은 경로의 기존 파일을 보호합니다. MySQL과 MariaDB의 생성 SQL도 같은 복사·저장 화면을 사용합니다.

Oracle Free 컨테이너에서 정의 SQL을 조회하려면 XML DB가 포함된 Full 이미지가 필요합니다. Full 이미지에서 소유자의 테이블·뷰·구체화 뷰 정의를 반환하는 것을 검증했습니다. Lite 이미지에서는 소유 객체의 `GET_DDL`을 호출할 때 서버가 XDB 라이브러리 오류를 반환했습니다. Oracle 정의 조회는 최대 60초까지 기다리고 완료 후 기존 연결의 호출 제한을 복원합니다. [Oracle Free 컨테이너 이미지 기능 비교](https://container-registry.oracle.com/ords/ocr/ba/database/free)

**화면 설정**은 상단 또는 명령 팔레트에서 엽니다. 기본값은 시스템 테마이며 OS 설정이 바뀌면 작업 공간과 터미널에도 반영합니다. 라이트·다크를 직접 선택하면 창 제목 표시줄까지 적용합니다. 설정은 현재 WebView2 프로필에 저장합니다. 터미널에서는 실행 중인 세션을 유지한 채 화면 색상과 라이트 테마의 기본 ANSI 팔레트를 갱신합니다.

<a id="workspace-presentation"></a>

**작업 도구와 시작 화면**은 **화면 설정 → 작업 도구**에서 바꿉니다. 표시할 항목을 하나 이상 선택하고 화살표로 순서를 맞추세요. 상단의 **도구 더보기**에서 숨긴 항목을 열거나 설정으로 돌아올 수 있습니다. 메뉴에서는 방향키와 `Home`·`End`로 이동하고 `Esc`로 닫습니다. 현재 사용 중인 도구는 다른 도구로 전환할 때까지 표시됩니다. 숨겨도 열린 세션과 단축키는 유지됩니다. 새로 분할할 때는 표시한 순서대로 비어 있는 도구를 먼저 제안합니다.

기본 시작 옵션은 **이전 화면 복원**입니다. 특정 도구를 고르면 다음 실행 시 첫 칸에 엽니다. 같은 도구가 다른 칸에 있으면 두 위치를 바꿉니다. 분할 방향과 비율을 유지하며 이 선택으로 서버에 접속하거나 셸을 시작하지 않습니다.

**프로필**에서는 상단 표시 이름, 로고, 다음 실행 시 보여 줄 시작 메시지를 설정합니다. 실행 파일과 Windows 제목 표시줄의 제품 이름은 유지됩니다. 메시지는 일반 텍스트로 표시되며 닫으면 다음 실행까지 나타나지 않습니다. 로고는 2 MiB 이하의 정지 PNG로 가로·세로가 각각 2,048픽셀 이하여야 합니다. 이미지 비율을 유지한 72×72 PNG만 저장합니다.

도구 설정은 같은 WebView2 프로필에서 공유합니다. 표시 이름·로고·메시지는 표준, 휴대형, 사용자 지정 데이터 폴더별로 구분합니다. 사용자 지정 폴더는 경로로 구분하므로 경로를 바꾸면 프로필을 다시 지정해야 합니다. 설정은 로컬에 저장됩니다. 시작 메시지에는 비밀번호나 접속 토큰을 입력하지 마세요.

**조직 배포**에서는 앱을 실행할 프로세스에 `STACKPORT_WORKSPACE_PROFILE` 환경 변수를 JSON으로 지정할 수 있습니다.

```json
{
  "branding": {
    "name": "운영센터",
    "message": "변경하기 전에 대상 프로젝트와 승인 내역을 확인하세요."
  },
  "hidden": ["rdp", "models"],
  "startup": "files"
}
```

- `branding`은 표시 이름·시작 메시지·로고를 한 묶음으로 지정합니다. 이름은 최대 32자, 메시지는 최대 280자이며 UTF-16 코드 단위로 계산합니다. 선택 사항인 `logo`에는 72×72 PNG의 `data:image/png;base64,` 형식을 사용합니다. 환경 변수 크기는 운영체제 제한과 앱의 64 KiB 제한을 모두 따릅니다.
- `hidden`에는 `workspace`, `terminal`, `files`, `rdp`, `network`, `models` 중 최대 다섯 가지를 중복 없이 넣습니다. 빈 배열은 모든 도구를 표시합니다. `startup`은 이 중 하나 또는 `restore`입니다.
- 지정한 항목만 잠깁니다. 개인별 순서는 계속 바꿀 수 있으며 조직 설정을 제거하고 다시 실행하면 원래 개인 설정이 적용됩니다. 도구 숨김은 표시 범위에만 적용합니다. 기능 실행 권한이나 서버 접근 권한에는 영향을 주지 않습니다.

Windows 검증에는 `tests/tool-preferences.cjs`와 `tests/workspace-profile.cjs`를 사용합니다. 실제 재시작 검증은 같은 격리 WebView2 프로필에서 `STACKPORT_PROFILE_PHASE`를 `write`, `other`, `managed`, `read` 순서로 바꾸면서 앱을 네 번 실행합니다. `other`에서만 별도 데이터 폴더를 사용하고 `managed`에서만 위 배포 설정을 적용합니다.

**화면 밀도**를 **컴팩트**로 설정하면 작업 도구, 탐색기, SQL 결과 및 파일 목록의 여백을 줄입니다. 선택한 밀도는 같은 WebView2 프로필에서 다시 적용됩니다. 상단 버튼이나 명령 팔레트에서 **집중 모드**를 켜면 탐색기, 도구 표시줄과 하단 상태 표시줄이 숨겨집니다. 현재 도구와 분할 위치, SQL 초안 및 열린 터미널은 유지됩니다. 집중 모드를 끝내면 기존 탐색기 상태가 돌아옵니다. 앱을 다시 열면 저장된 분할 배치와 탐색기 설정을 복원하고 도구 표시줄을 표시합니다.

**키보드 단축키**(SP-UI-016, SP-UI-017)는 `F1`, 명령 팔레트 또는 **화면 설정 → 일반 → 단축키 설정**에서 엽니다. 기능 이름, 사용 위치, 키 조합으로 검색합니다. 같은 키라도 사용하는 화면에 따라 달라지는 동작을 각각 표시합니다. 가령 `Ctrl+Enter`를 검색하면 DB 엔진과 편집 모드별 실행 범위를 비교할 수 있습니다.

**탐색기 검색**의 기본 단축키는 `Ctrl+Shift+E`입니다. 집중 모드를 해제하고 접힌 탐색기를 펼친 뒤 검색어를 선택합니다. 기존에 다른 작업에 이 키를 지정한 경우에는 이전 설정을 유지하므로 `F1`에서 탐색기 검색에 사용할 키를 따로 지정하세요.

- 검색창에서 `↓`로 첫 항목에, `↑`로 마지막 항목에 이동합니다. 목록에서 방향키로 항목 사이를 이동하고 `Enter`로 선택한 항목을 엽니다. 행 옆의 편집·삭제 등 보조 버튼에는 `Tab`으로 이동합니다.
- `←`와 `→`로 그룹과 폴더를 접고 펼치거나 상위 폴더와 첫 하위 항목 사이를 이동합니다. 검색 중에는 일치한 항목을 표시하도록 폴더가 펼쳐집니다.
- `Home`과 `End`로 보이는 목록의 처음과 끝에 이동합니다. 목록에서 `Esc`를 누르면 검색어를 유지한 채 검색창으로 돌아갑니다. 한 번 더 누르면 검색어가 지워집니다.

- 연필 아이콘이 있는 항목은 새 키 조합을 직접 입력해 바꿀 수 있습니다. 키를 입력하는 중 `Esc`를 누르면 해당 입력을 취소합니다. 같은 조합을 다른 기능에 쓰려면 먼저 기존 기능에서 ×로 해제하세요. 초기화와 해제도 **저장**을 눌러야 적용됩니다. **변경한 항목**으로 좁혀서 기본값과 다른 설정만 확인할 수 있습니다.
- 앱 안에서 사용하는 키만 바뀝니다. 작업 공간은 기기별 웹 프로필에 기본값과 달라진 항목만 저장합니다. SQL 실행, 터미널 복사·붙여넣기와 Windows 전역 빠른 터미널 호출 등은 고정입니다. 아래 설명의 키 조합은 기본 설정을 기준으로 합니다.
- Windows에서 `Ctrl+Tab`과 `Ctrl+Shift+Tab`은 입력 중인 터미널 또는 SQL 문서 안에서 각각 다음·이전 탭으로 이동합니다. 연결을 바꾸려면 DB 연결 탭에 초점을 두고 사용하세요. 분할 화면에서 SQL을 입력할 때 터미널의 **출력 찾기**가 열리지 않습니다. 대화상자와 IME 문자 조합 중에는 작업 공간 단축키를 적용하지 않습니다.
- **도구 전환**에서 데이터베이스와 터미널에 각각 키를 지정하면 분할 순서를 유지하면서 둘 사이를 오갈 수 있습니다. 단축키로 떠난 도구로 돌아갈 때 기존 입력란이 화면에 남아 있으면 초점을 복원합니다. 선택한 SQL 구간과 셸에 입력한 내용도 그대로 유지됩니다.

탐색기의 **MySQL 계열 연결 추가**에서 MySQL·MariaDB의 호스트, 포트, 사용자, 시작 데이터베이스와 환경을 저장합니다. TLS를 기본으로 사용하고, 시스템 신뢰 저장소와 선택한 CA로 호스트 이름과 인증서를 검증합니다. 운영 연결에는 `PROD` 확인이 필요합니다. 접속 직후 서버 종류·버전을 읽고 세션의 기본 트랜잭션을 읽기 전용으로 설정합니다. 메타데이터 v15에서 연결을 프로젝트에 저장하고 복제할 때 연결 설정을 함께 복사합니다. [mysql_async TLS 옵션](https://docs.rs/mysql_async/0.37.1/mysql_async/struct.SslOpts.html)

Windows에서는 **연결 성공 후 Windows에 암호 저장**을 선택하고 접속하면 현재 사용자의 자격 증명 관리자에 암호가 저장됩니다. 다음 연결에서 **저장한 암호 사용**을 선택할 수 있습니다. 직접 연결과 SSH 터널을 모두 지원합니다.

**클라이언트 인증서**에서 PEM 인증서 체인과 암호화되지 않은 PEM 개인 키의 절대 경로를 지정할 수 있습니다. 두 파일은 각각 256 KiB까지 지원합니다. 프로필에는 경로만 저장하고 드라이버가 연결할 때 파일을 읽습니다. `REQUIRE X509` 계정에 인증서를 제시하며 계정 암호와 서버 인증서도 검증합니다. 직접 연결과 SSH 터널의 SQL·내보내기·서버 모니터에도 같은 인증 설정을 사용합니다. [MySQL 암호화 연결](https://dev.mysql.com/doc/refman/8.4/en/using-encrypted-connections.html) · [MariaDB 계정의 TLS 정책](https://mariadb.com/docs/server/reference/sql-statements/account-management-sql-statements/create-user)

**연결 경로**에는 같은 프로젝트에서 프로필의 호스트와 포트로 전달하는 로컬 SSH 터널이 표시됩니다. SSH 점프를 거쳐 시작한 터널도 선택할 수 있습니다. 목록, SQL 실행, 내보내기, 서버 모니터는 선택한 경로를 사용하며 TLS를 켜면 데이터베이스 프로필의 호스트 이름과 신뢰 체인을 검증합니다. 터널이 중단되면 작업 공간에 연결 끊김을 표시합니다. 같은 작업 공간에서 SQL 초안을 유지하며, 터널을 다시 시작하고 연결 창에서 목록을 새로 고침하면 같은 경로로 연결할 수 있습니다. [터널 연결에서의 TLS 호스트 이름 설정](https://docs.rs/mysql_async/0.37.1/mysql_async/struct.SslOpts.html#method.with_danger_tls_hostname_override)

MySQL 작업 공간은 계정이 볼 수 있는 데이터베이스와 테이블·뷰를 각각 검색하고 100개씩 표시합니다. 선택한 객체의 열 이름, 타입, NULL 허용 여부와 키 표시를 읽습니다. 데이터 미리보기는 50행씩 읽으며 처음·이전·다음 페이지로 이동합니다. 한 화면에 앞 128개 열과 값당 512바이트를 표시합니다. 큰 정수와 소수는 문자열로 보존하고 바이너리 값은 HEX로 표시합니다. 긴 UTF-8 값은 문자 경계를 지켜 자릅니다. [MySQL 열 메타데이터](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html)

데이터베이스 목록의 **객체 검색**에서 현재 데이터베이스 또는 연결 계정에 공개된 전체 데이터베이스의 테이블·뷰를 검색합니다. 객체 이름, 열 이름, 테이블·열 주석과 열람 권한이 있는 뷰 SQL 정의를 대상으로 합니다. 결과는 100개씩 표시하며, 선택한 객체의 데이터 미리보기·열 구조·생성 SQL로 이동합니다. [MySQL 객체 메타데이터](https://dev.mysql.com/doc/refman/8.4/en/information-schema-tables-table.html) · [MySQL 뷰 메타데이터](https://dev.mysql.com/doc/refman/8.4/en/information-schema-views-table.html) · [MariaDB 뷰 메타데이터](https://mariadb.com/kb/en/information-schema-views-table/)

객체 상세는 **인덱스**, **제약조건**, **들어오는 외래 키**를 열 때 각각 조회합니다. 인덱스는 방식, 고유 여부, 열 또는 함수 식, 순서, 접두 길이와 고유값 추정치를 표시합니다. 서버가 제공하면 MySQL 인덱스 가시성 또는 MariaDB의 무시 상태를 표시합니다. 제약조건은 기본 키·고유 키·외래 키·CHECK를 표시하며, 복합 외래 키의 열 대응과 갱신·삭제 규칙을 선언 순서로 읽습니다. 양방향으로 참조 관계를 확인하고, 계정 메타데이터에 표시되는 참조 객체의 구조로 이동할 수 있습니다. 구역마다 최대 100개 항목씩 표시합니다. [MySQL 키 열 대응](https://dev.mysql.com/doc/refman/8.4/en/information-schema-key-column-usage-table.html) · [MariaDB 인덱스 메타데이터](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-statistics-table)

테이블 목록의 **관계도**는 선택한 데이터베이스의 테이블과 다른 데이터베이스에서 직접 참조하거나 참조되는 테이블을 표시합니다. 현재 계정에 공개된 `information_schema`를 읽어 복합 기본 키 순서, 외래 키의 열 대응, 자기 참조와 갱신·삭제 규칙을 표시합니다. 접근할 수 없는 참조 대상은 확인이 필요한 항목으로 표시하며, 조회 가능한 테이블은 관계도에서 열 구조로 바로 이동할 수 있습니다. 연결 대상을 포함해 테이블 150개, 열 16,000개, 외래 키 열 대응 4,000개까지 검사합니다. 관계도에서 스키마 분석과 SVG·PNG·PDF 출력을 사용할 수 있습니다. [MySQL 키 열 메타데이터](https://dev.mysql.com/doc/refman/8.4/en/information-schema-key-column-usage-table.html) · [MariaDB 참조 규칙 메타데이터](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-referential_constraints-table)

**모델로 가져오기**에서 보관할 테이블을 선택하면 현재 프로젝트에 MySQL 또는 MariaDB 물리 모델이 생성됩니다. 데이터베이스명, 선언 자료형, NULL 허용 여부, 기본값과 열 주석, 복합 기본 키 순서와 선택한 테이블 간 외래 키를 보존합니다. 현재 계정이 조회할 수 없는 참조와 선택 범위 밖의 참조는 가져오기 전에 표시합니다. 자동 증가, 생성식, 자동 갱신, 숨김 옵션과 인덱스·별도 제약 조건의 세부 설정은 모델에 포함되지 않습니다. 저장한 모델은 편집·버전 관리·교환 파일 저장이 가능하며 작업 공간 v73에 보관됩니다. [MySQL 식별자 대소문자](https://dev.mysql.com/doc/refman/8.4/en/identifier-case-sensitivity.html) · [MariaDB 열 기본값](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-columns-table)

MariaDB의 SELECT 전용 계정에는 키 열과 CHECK를 별도 카탈로그에서 읽습니다. 서버가 해당 계정에 갱신·삭제 규칙을 공개하지 않으면 그 상태를 표시합니다. [MariaDB 키 열 메타데이터](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-key_column_usage-table) · [MariaDB CHECK 메타데이터](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-check_constraints-table)

**생성 SQL**은 테이블 또는 뷰의 `SHOW CREATE` 결과를 표시합니다. 정의 전체를 읽은 경우 복사하거나 새 UTF-8 SQL 파일로 저장할 수 있습니다. 표시 한도는 262,144자입니다. 뷰의 정의를 읽는 데 필요한 권한이 없으면 해당 구역에 사유를 표시합니다. [MySQL SHOW CREATE VIEW](https://dev.mysql.com/doc/refman/8.4/en/show-create-view.html)

**서버 모니터**는 현재 연결과 같은 사용자 및 TLS 설정으로 별도 세션을 엽니다. 기본값은 읽기 전용입니다. 서버 버전·문자셋·시간대·기본 스토리지 엔진과 가동 시간, 연결 수·한도·실패, 누적 문장·느린 쿼리·트래픽, 행 잠금 대기와 교착 상태 통계를 표시합니다. 보이는 세션은 50개씩 조회하며 실행 중, 잠금 대기, 지정 시간 이상 실행 중인 세션으로 필터링할 수 있습니다. 시간 열은 서버가 보고한 현재 상태의 경과 시간입니다. 실행 SQL은 사용자가 켤 때만 최대 2,048자를 읽습니다. 수동 갱신 또는 5초마다 갱신할 수 있으며 화면을 나가면 모니터 연결을 닫습니다. [MySQL 세션 목록](https://dev.mysql.com/doc/refman/8.4/en/information-schema-processlist-table.html) · [MariaDB 세션 목록](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-processlist-table)

**명령 제어 허용**으로 모니터를 연결하고 **실행 SQL 가져오기**를 켜면 서버가 같은 사용자명과 접속 호스트로 보고한 일반 SELECT에 **쿼리 취소**가 표시됩니다. 현재 작업 공간의 기본 연결과 모니터 자체, 일부 관리 계정, 잘린 SQL이나 실행을 식별할 수 없는 행은 제외합니다. 별도 실행 연결이나 같은 계정을 공유하는 다른 앱의 쿼리일 수 있습니다.

연결 ID를 입력하세요. 운영 환경에서는 `PROD`도 입력합니다. 확인은 조회 시점부터 60초 동안 한 번만 유효하며 새로 고침하면 만료됩니다. 요청 직전에 연결과 실행 식별자, DB, SQL 지문을 다시 대조합니다. MySQL에서는 Performance Schema의 `threads`와 `events_statements_current` 조회 권한 및 해당 실행의 계측이 필요합니다. [MySQL KILL QUERY](https://dev.mysql.com/doc/refman/8.4/en/kill.html)는 연결 ID를 받으므로 재확인 직후 문장이 바뀌면 다음 쿼리가 중단될 수 있습니다. [MariaDB KILL QUERY ID](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/kill)는 쿼리 ID를 사용합니다. 두 엔진 모두 세션 종료는 요청하지 않습니다.

요청이 접수돼도 실제 종료는 보장되지 않습니다. 후속 조회에서 기존 실행이 사라졌는지 표시하고, 응답을 받지 못하면 결과 미확인으로 안내합니다. 쿼리가 스스로 끝났을 수도 있습니다. 감사 기록에는 SQL 내용과 지문을 남기지 않습니다.

차단 세션은 MySQL의 Performance Schema 데이터 잠금 또는 MariaDB의 InnoDB 잠금 대기 정보에서 읽습니다. 두 엔진 모두 계정에 보이는 세션만 표시합니다. MySQL에서 잠금 테이블을 읽을 수 있어도 계정의 세션 목록에 없는 차단 세션은 식별 정보를 표시하지 않습니다. 잠금 메타데이터를 사용할 수 없으면 그 사유와 세션 상태에 나타나는 잠금 대기를 표시합니다. 한 번에 잠금 관계 1,000개와 세션별 차단 ID 16개까지 읽습니다. [MySQL 데이터 잠금 대기](https://dev.mysql.com/doc/refman/8.4/en/performance-schema-data-lock-waits-table.html) · [MariaDB InnoDB 잠금 대기](https://mariadb.com/docs/server/reference/system-tables/information-schema/information-schema-tables/information-schema-innodb-tables/information-schema-innodb_lock_waits-table)

**필터 및 정렬**은 화면에 표시되지 않는 열에도 적용합니다. 비교·범위·포함·NULL 조건을 최대 16개까지 AND 또는 OR로 결합하고, 정렬은 최대 8개 열의 방향과 NULL 순서를 지정합니다. 서버가 필터와 정렬을 적용한 뒤 페이지를 반환합니다. 기본 키가 있으면 정렬에 포함되지 않은 키 열을 마지막에 적용합니다. 기본 키가 없는 결과는 동률 행의 순서가 달라질 수 있으며, 조회 사이에 데이터가 변경되면 페이지 구성이 달라질 수 있습니다. 날짜만 입력해 DATETIME 또는 TIMESTAMP와 비교하면 해당 날짜의 자정을 사용합니다. 큰 정수와 고정 소수 비교는 정밀도를 유지합니다. [MySQL 비교 시 자료형 변환](https://dev.mysql.com/doc/refman/8.4/en/type-conversion.html) · [MariaDB 비교 시 자료형 변환](https://mariadb.com/docs/server/reference/sql-functions/string-functions/type-conversion)

**조회 SQL**에는 입력값 대신 실제 바인딩에 사용한 매개변수를 표시합니다. **저장된 조건**에서 현재 필터 값과 정렬을 로컬 작업 공간에 보관하고 다시 적용할 수 있습니다. 메타데이터 v16은 기존 SQLite·PostgreSQL 조건의 이름, 범위와 개정 번호를 유지하면서 MySQL 계열 연결을 지원합니다.

MySQL·MariaDB 직접 연결에서 **DB 백업** 또는 **테이블 백업**으로 구조, 데이터, 또는 둘 다를 새 로컬 SQL 파일에 저장합니다. 서버와 주·부 버전이 같은 `mysqldump` 또는 `mariadb-dump`가 필요합니다. 테이블이나 뷰의 조회 권한과 함께 전체 DB의 트리거·루틴·이벤트를 읽을 권한이 필요할 수 있습니다. 연결 설정의 TLS 호스트·CA·클라이언트 인증서를 적용하고 백업 암호는 실행할 때 입력합니다. 운영 연결은 `PROD`를 확인합니다. [MySQL mysqldump](https://dev.mysql.com/doc/refman/8.4/en/mysqldump.html) · [MariaDB mariadb-dump](https://mariadb.com/docs/server/clients-and-utilities/backup-restore-and-import-clients/mariadb-dump)

데이터 백업은 InnoDB의 단일 트랜잭션에서 `utf8mb4`와 바이너리의 16진수 표현을 사용합니다. 다른 스토리지 엔진의 일반 테이블은 구조만 백업할 수 있습니다. 스냅샷 도중 테이블의 DDL 변경은 피해야 합니다. 전체 DB 구조에는 원본 DB 이름과 기본 문자셋·콜레이션이 포함됩니다. SQL을 복원할 환경에는 원본 정의가 참조하는 객체와 `DEFINER` 계정이 필요할 수 있습니다. 결과에는 파일 크기, SHA-256, 서버와 도구 버전을 표시합니다. 중단하거나 실패하면 임시 파일을 정리합니다. 감사는 연결·환경과 작업 결과를 기록합니다.

**DB 복원**에서 연결한 직접 접속 서버에 새 DB를 만듭니다. 표준 머리글과 완료 기록이 있는 단일 DB SQL, 같은 제품 및 주·부 버전의 서버와 `mysql` 또는 `mariadb` 도구가 필요합니다. 전체 DB 구조에 이름이 선언된 백업은 대상 서버에서 그 이름을 사용하며 문자셋과 콜레이션을 적용합니다. DB 선언이 없는 테이블 백업은 새 이름을 선택할 수 있습니다. 데이터 전용 백업에는 같은 원본 DB의 구조 전용 SQL을 함께 선택하면 구조부터 읽습니다. [MySQL SQL 덤프 복원](https://dev.mysql.com/doc/refman/8.4/en/reloading-sql-format-dumps.html) · [MariaDB 덤프 복원](https://mariadb.com/docs/server/clients-and-utilities/backup-restore-and-import-clients/mariadb-dump)

미리보기에서 원본과 대상 DB, 서버·도구 버전, 테이블·뷰 목록과 파일별 SHA-256을 확인합니다. 확인한 사본은 해당 세션에서 5분간 한 번 사용할 수 있습니다. 백업 출처와 새 DB 이름을 확인하고 `PROD`에서는 운영 확인을 추가합니다. SQL은 대상 서버에서 계정 권한으로 실행되며 참조 객체와 `DEFINER` 계정이 필요할 수 있습니다. 클라이언트는 배치 바이너리 모드로 실행하고 로컬 파일 읽기 기능을 끕니다. [MySQL 클라이언트 옵션](https://dev.mysql.com/doc/refman/8.4/en/mysql-command-options.html) · [MariaDB 클라이언트 옵션](https://mariadb.com/docs/server/clients-and-utilities/mariadb-client/mariadb-command-line-client)

미리보기와 실행 때 대상 이름을 재확인하며, 실제 SQL 실행 세션에서 새 DB 생성을 먼저 요청합니다. 이름 충돌이면 복원을 중단합니다. 복원 뒤 서버에서 테이블·뷰 목록을 다시 읽어 백업 목록과 대조하고 전체 행 수를 집계합니다. 실행 도중 실패하거나 중단되면 새 DB에 남은 변경을 확인할 수 있도록 부분 복원 또는 생성 상태 미확인을 표시합니다. 실행과 검증의 상태를 구분하고 감사 기록에는 연결·환경·결과를 기록합니다.

연결할 때 **이 연결에서 데이터 그리드 편집 허용**을 선택하면, 표시 가능한 기본 키가 있는 InnoDB 테이블의 **데이터 미리보기**에서 한 행의 여러 셀을 편집할 수 있습니다. 복합 기본 키는 위치를 찾는 데 사용합니다. 일반 텍스트·수치·날짜·시간 값, 빈 문자열, NULL, 서버 기본값을 구분하며 기본 키와 생성 열은 읽기 전용입니다. **변경 미리보기**에서 현재 값과 입력값을 비교하고, 운영 환경에서는 `PROD`를 다시 입력해 적용합니다.

적용 시 별도 쓰기 트랜잭션에서 대상을 잠그고, 조회 가능한 열 전체의 지문과 테이블 구조를 다시 확인합니다. 제약 위반, 값 변환 경고, 동시 변경이 있으면 적용을 중단합니다. 감사 기록에는 대상과 결과를 남기며, 커밋 결과를 확인할 수 없으면 데이터 그리드를 갱신합니다. [MySQL 트랜잭션](https://dev.mysql.com/doc/refman/8.4/en/commit.html) · [MariaDB 행 잠금](https://mariadb.com/docs/server/reference/sql-statements/data-manipulation/selecting-data/for-update)

**MySQL SQL 편집기**의 기본 **읽기 전용 조회**는 현재 데이터베이스에서 문서 또는 선택 영역의 조회 문장 하나를 실행합니다. 줄 번호, MySQL 구문 강조와 찾기·바꾸기를 사용합니다. `SELECT`, `WITH` 조회, `SHOW`, `DESCRIBE`, `EXPLAIN`을 허용하며 파일 입출력, 잠금 변경과 실행 주석은 차단합니다. 문자열·식별자·주석 밖의 `?`에는 문자열, 64비트 정수, 실수 또는 NULL을 바인딩합니다. 입력값을 숨길 수 있으며 실행 전 매개변수는 메모리에만 보관합니다. 서버 SQL 모드로 문장을 다시 확인하고 읽기 전용 트랜잭션에서 준비된 문장으로 실행합니다. [MySQL 준비된 문장](https://dev.mysql.com/doc/refman/8.4/en/sql-prepared-statements.html) · [MySQL 주석 규칙](https://dev.mysql.com/doc/refman/8.4/en/comments.html)

**SQL 스크립트**는 전체 문서, 현재 문장 또는 선택 영역을 로그인 계정 권한으로 실행합니다. 세미콜론과 `DELIMITER` 줄을 구분하고 프로시저 본문을 한 문장으로 전달합니다. 실행 범위에 있는 `?`는 문장 순서대로 바인딩하며 문서 최대 128 KiB에서 문장 100개, 매개변수 64개까지 실행합니다. SQL 모드에 따라 문장을 구분하고 실행 연결의 시작 SQL 모드로 범위를 다시 확인합니다. 운영 연결에서는 스크립트를 실행할 때마다 `PROD`를 입력합니다. [MySQL 프로시저 구분](https://dev.mysql.com/doc/refman/8.4/en/stored-programs-defining.html)

한 실행의 문장은 같은 실행용 연결을 공유합니다. 자동 커밋을 선택할 수 있고 `START TRANSACTION`, `SAVEPOINT`, `COMMIT`, `ROLLBACK`을 사용할 수 있습니다. 실행이 종료되면 열린 트랜잭션을 롤백하고 서버 응답을 표시합니다. DDL의 암시적 커밋과 이미 커밋된 작업은 서버 규칙대로 유지됩니다. 문장 실패나 중단 이후에는 다음 문장을 실행하지 않습니다. 실행 한도는 45초입니다. 중단 시 같은 계정의 별도 연결에서 서버 연결 번호와 이번 실행의 식별자를 확인합니다. 서버가 실행 중단 오류를 반환하면 확인 상태를 표시합니다. 감사 기록에는 연결·환경·결과를 기록하며 SQL과 값은 제외합니다. [MySQL 암시적 커밋](https://dev.mysql.com/doc/refman/8.4/en/implicit-commit.html) · [MariaDB KILL QUERY](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/kill)

스크립트 결과는 문장 시작 줄·시간·결과 집합·영향받은 행·경고 개수·오류 코드·SQLSTATE를 표시합니다. 결과 집합당 최대 50행·128열, 문장당 32개 결과 집합과 공통 미리보기 저장 한도를 적용합니다. SQL과 실행 결과는 같은 연결의 편집기에서 다시 볼 수 있습니다.

**SQL 편집기 → SQL 파일 실행**에서 선택한 MySQL·MariaDB 연결과 시작 DB에 UTF-8 파일을 순서대로 실행합니다. 최대 32 MiB의 실행 단위를 디스크에서 읽으며 프로시저용 구분자, 덤프의 버전 조건부 주석과 MariaDB 덤프의 시작 표시를 처리합니다. 초기 자동 커밋은 켜져 있고, 파일의 트랜잭션 명령과 `USE`를 적용합니다. 서버 세션의 SQL 모드가 바뀌면 이후 구문에 적용하며 UTF-8 이외의 입력 문자셋으로 바뀌면 중단합니다. 파일 입력은 서버 쿼리와 `DELIMITER` 지시문을 지원합니다. 상태 창에 파일 읽기 진행률·완료된 실행 단위·오류 행을 표시합니다. 실행 한도는 30분입니다. 작업이 끝나면 열린 트랜잭션을 정리하고 결과를 기록합니다. 이전에 커밋된 문장과 비트랜잭션 테이블의 변경은 남을 수 있습니다. SQL을 보내기 전에 중단된 경우 같은 창에서 확인을 거쳐 처음부터 다시 실행할 수 있습니다. [MySQL 클라이언트 명령](https://dev.mysql.com/doc/refman/8.4/en/mysql-commands.html) · [MariaDB 덤프 형식](https://mariadb.com/docs/server/clients-and-utilities/backup-restore-and-import-clients/mariadb-dump)

MySQL과 MariaDB에 접속하면 서버 버전 옆의 **실행 계획 지원 정보**에서 SQL 방언과 버전, 예상 계획과 실행 분석에 사용할 구문을 확인할 수 있습니다. 연결 시 고정된 `SELECT 1`의 계획 문장을 준비하고 실행 없이 해제합니다. MySQL은 TREE를 우선하며 TREE 준비가 거부되면 예상 계획에 한해 JSON도 확인합니다. JSON 해석은 `query_block`이 있는 MySQL 형식과 MariaDB 형식을 구분합니다. 문장 준비 성공은 개별 테이블에 대한 접근 권한이나 쿼리의 실행 성공을 보장하지 않습니다.

확인하지 못한 기능은 해당 연결에서 비활성화되며 네이티브 계층에서도 요청을 거절합니다. 서버의 준비 문장 한도나 권한을 조정했다면 다시 연결하세요. 실행 계획용 별도 연결에서 서버 버전이 처음 확인한 버전과 다르면 사용자 SQL을 보내기 전에 중단합니다.

**실행 계획**은 선택 영역이나 전체 편집기의 단일 SELECT 또는 WITH 조회에 대한 예상 계획을 표시합니다. **실행 분석**은 확인을 받은 뒤 읽기 전용 트랜잭션에서 문장을 실제 실행합니다. MySQL의 TREE·JSON과 MariaDB의 JSON 결과에서 단계, 테이블·인덱스, 서버가 제공하는 비용과 예상 행, 실제 행·루프·시간을 읽어 단계 트리와 텍스트로 표시합니다. MySQL은 회당 시간, MariaDB는 누적 시간을 표시하며 가장 오래 걸린 리프 단계에 표시를 붙입니다. 계획 결과와 데이터 결과를 오갈 수 있습니다. 서버 식은 바인딩 값 노출을 막기 위해 계획 표시에서 제외합니다. 요청을 중단해도 서버 실행이 끝났는지는 확인되지 않을 수 있습니다. [MySQL EXPLAIN](https://dev.mysql.com/doc/refman/8.4/en/explain.html) · [MariaDB ANALYZE FORMAT=JSON](https://mariadb.com/docs/server/reference/sql-statements/administrative-sql-statements/analyze-and-explain-statements/analyze-format-json)

읽기 전용 조회 결과는 타입과 값, 조회 시간, 행·열 표시 한도를 보여줍니다. 실행에는 탐색과 별도의 연결을 사용합니다. 이 모드에서 중단하거나 20초가 지나면 실행용 연결을 닫고, 서버에서 중단됐는지는 미확인으로 표시합니다. 결과는 최대 50행과 128열을 표시하며, 화면을 전환해도 같은 연결 안에서는 SQL 초안과 마지막 결과를 다시 볼 수 있습니다.

테이블·뷰 또는 읽기 전용 SQL 실행 결과의 **결과 내보내기**는 전체를 UTF-8 CSV·JSON으로 저장합니다. 그리드에서는 적용된 필터와 정렬로 모든 열과 행을 다시 조회합니다. 읽기 전용 편집기에서는 마지막으로 실행한 문장 또는 선택 영역을 조회하고, 매개변수는 다시 입력합니다. JSON은 `stackport.mysql-results` 형식 버전 1로 열과 값을 순서대로 기록합니다. 수치는 정밀도를 유지하는 문자열로 저장하고, NULL은 JSON `null`, 바이너리는 `encoding: "hex"`로 표시한 열의 대문자 HEX 문자열로 보존합니다. CSV에서 NULL은 인용되지 않은 `\N`, 바이너리는 인용된 `X'…'` 형식을 사용합니다. 열 이름과 스프레드시트 수식 보호는 선택할 수 있습니다.

파일은 별도의 읽기 전용 연결에서 행 단위로 기록하며 진행 행 수를 표시합니다. 한 행의 최대 크기는 32 MiB이며 서버 설정에 따라 더 낮을 수 있습니다. 조회와 임시 파일 쓰기는 5분 이내에 완료해야 합니다. 중단 또는 오류 시 임시 파일을 정리하고, 완료한 파일만 새 경로에 저장합니다. 화면에서 행 수와 파일 크기를 확인할 수 있습니다. 성공 작업 기록에는 연결·환경·형식·행 수를 남깁니다. [MySQL 비동기 결과 읽기](https://docs.rs/mysql_async/0.37.1/mysql_async/struct.QueryResult.html)

탐색기의 **Redis 연결 추가**에서 Redis 6.2 이상과 호환되는 단독 서버의 호스트·포트, DB 번호, ACL 사용자와 환경을 프로젝트에 저장합니다. TLS는 시스템 신뢰 저장소와 선택한 PEM CA를 사용해 TLS 1.2 이상에서 호스트 이름과 인증서를 검증합니다. 일반 TCP도 연결 설정에서 명시적으로 선택할 수 있습니다. `PROD` 연결에는 운영 환경 확인이 필요합니다. `INFO server`와 `INFO cluster`로 접속한 서버의 버전과 단독 구성을 확인합니다. DB 0 이외의 번호는 `SELECT` 권한이 필요합니다. 메타데이터 v14에서 Redis 프로필을 보관하며 프로젝트 복제 시 연결 설정을 복사합니다. [Redis 프로토콜](https://redis.io/docs/latest/develop/reference/protocol-spec/)

Windows의 Redis 연결 창에서 **연결 성공 후 Windows에 암호 저장**을 선택할 수 있습니다. 저장한 암호는 다음 연결이나 Pub/Sub 구독에 사용할 수 있으며, `PROD`에서는 각 연결의 운영 환경 확인을 거칩니다. 프로필, 연결 교환 파일과 작업 기록에는 암호를 넣지 않습니다.

**키 탐색**은 `SCAN`으로 서버 패턴과 타입 필터를 실행합니다. `COUNT 100`은 서버에 전달하는 탐색 힌트입니다. 비어 있는 페이지에도 다음 커서가 있을 수 있고, 조회 중 키가 바뀌면 결과에 반영될 수 있습니다. 역할에 해당 권한이 있으면 `DBSIZE`, `PTTL`, `MEMORY USAGE`로 DB 전체 키 수와 선택한 키의 만료 시간 및 메모리를 표시합니다. String은 512바이트 구간, List와 Sorted Set은 순서 범위, Hash와 Set은 커서, Stream은 메시지 ID로 값을 탐색합니다. 바이너리 키와 값은 HEX로 표시합니다. 응답 하나가 4 MiB 또는 8,192개 항목을 초과하면 연결을 닫습니다. Windows 통합 테스트는 실제 Redis 서버와 로컬 TLS 연결로 인증·DB 번호·타입별 읽기 및 단절 감지를 확인합니다. [Redis SCAN](https://redis.io/docs/latest/commands/scan/)

연결할 때 `COMMAND INFO`로 Redis JSON의 `JSON.GET`과 `JSON.SET` 등록 여부를 확인합니다. 조회 명령이 확인되면 키 탐색의 타입 필터에 **JSON**이 표시됩니다. 서버가 명령 조회를 제한하면 지원 상태는 미확인으로 표시되며, 탐색 중 JSON 키를 열면 현재 권한으로 조회를 시도합니다. [Redis COMMAND INFO](https://redis.io/docs/latest/commands/command-info/)

편집을 허용한 연결에서 64 KiB 이하의 JSON 문서를 열고 **값 편집**을 선택하면 현재 문서에서 수정을 시작합니다. 검토 화면에서 원본과 입력값 전체를 비교합니다. JSON 숫자를 브라우저에서 변환하지 않고 서버에 입력 텍스트 그대로 전달합니다. 검토 시 처음 불러온 문서와 다시 조회한 값을 비교하고, `WATCH` 이후 키가 바뀌면 적용을 중단합니다. `JSON.SET`은 기존 키의 문서 전체에 적용합니다. 64 KiB를 넘는 문서는 앞부분만 표시합니다. [Redis JSON.GET](https://redis.io/docs/latest/commands/json.get/) · [Redis JSON.SET](https://redis.io/docs/latest/commands/json.set/)

연결할 때 **이 연결에서 키 편집 허용**을 켜면 기존 키의 String 값 교체, Hash 필드 저장, List 항목 교체, Set 멤버 추가, Sorted Set 점수 저장, Stream 메시지 추가를 할 수 있습니다. 텍스트와 HEX 입력을 지원하며 한 번에 최대 1 MiB의 변경을 검토합니다. List는 0부터 시작하거나 음수로 끝에서 지정합니다. Set과 Sorted Set은 멤버를 선택하고, Stream은 한 메시지에 최대 64개의 필드를 추가합니다. 키의 TTL을 유지합니다. 필드별 만료를 지원하는 Redis에서 `HSET`으로 값을 저장하면 해당 필드의 만료가 해제됩니다. [Redis SET](https://redis.io/docs/latest/commands/set/) · [Redis HEXPIRE](https://redis.io/docs/latest/commands/hexpire/) · [Redis XADD](https://redis.io/docs/latest/commands/xadd/)

**변경 미리보기**는 `WATCH` 후 현재 값과 입력값을 표시합니다. 운영 연결은 적용할 때 `PROD`를 다시 입력하고, 5분 이내의 미리보기를 한 번 사용합니다. 앱은 `MULTI`와 `EXEC` 사이에 타입별 명령 하나만 넣습니다. 다른 클라이언트가 대상 키를 변경하거나 서버가 키를 만료시키면 Redis가 트랜잭션을 중단합니다. 적용 응답을 받기 전에 연결이 끊기면 재접속해 현재 값을 확인하도록 안내합니다. 기록에는 연결과 환경, 결과를 남깁니다. 값과 키 원문은 세션에서 사용합니다. [Redis 트랜잭션](https://redis.io/docs/latest/develop/using-commands/transactions/)

**만료 설정**은 키의 현재 TTL과 적용 시점부터 남을 시간을 보여줍니다. 화면에서 초 단위로 입력하며 `PEXPIRE`로 설정하고 `PERSIST`로 해제합니다. 값은 변경하지 않습니다. [Redis PEXPIRE](https://redis.io/docs/latest/commands/pexpire/) · [Redis PERSIST](https://redis.io/docs/latest/commands/persist/)

**키 삭제**는 개별 키나 현재 페이지에서 고른 최대 50개의 키를 검토합니다. 키 이름 합계는 64 KiB까지 지원하며, 바이너리 키를 포함한 이름 전체와 대상 서버·논리 DB·건수를 표시합니다. `DELETE`를 입력해 승인하고, 운영 환경에서는 `PROD`도 입력합니다. 모든 대상을 `WATCH`한 뒤 단일 `UNLINK`로 적용합니다. 하나라도 검토 뒤 변경되거나 만료되면 트랜잭션 전체가 중단됩니다. 삭제 시도와 결과는 키 이름 없이 감사 기록에 남깁니다. [Redis UNLINK](https://redis.io/docs/latest/commands/unlink/) · [Redis 트랜잭션](https://redis.io/docs/latest/develop/using-commands/transactions/)

**서버 모니터**는 연결된 단독 서버의 `INFO`로 메모리·클라이언트·초당 작업·복제 상태와 DB별 키 수·만료 설정·평균 TTL을 읽습니다. `SLOWLOG GET` 권한이 있으면 최근 20건의 명령 이름, 시각, 실행 시간을 볼 수 있습니다. 명령 인수, 클라이언트 주소와 이름은 화면이나 작업 기록에 전달하지 않습니다. 슬로로그 권한이 제한된 계정도 다른 서버 통계를 계속 볼 수 있습니다. [Redis INFO](https://redis.io/docs/latest/commands/info/) · [Redis SLOWLOG GET](https://redis.io/docs/latest/commands/slowlog-get/)

**서버 모니터 → 백업 관리**에서 RDB의 최근 저장 상태와 AOF의 활성화·재작성 상태를 확인합니다. `CONFIG GET`을 허용한 연결에서는 서버 데이터 폴더와 파일 또는 AOF 폴더 이름도 표시합니다. 연결할 때 **백업 관리 허용**을 선택한 경우에만 모든 논리 DB에 적용되는 `BGSAVE` 또는 `BGREWRITEAOF`를 요청할 수 있습니다. 서버 명령 권한과 범위 확인이 필요하며 `PROD`는 실행할 때 다시 입력합니다. 작업이 겹치면 재확인을 안내하고, 요청 접수와 서버의 작업 완료를 구분합니다. 서버의 작업 횟수나 상태로 완료를 확인하지 못하면 결과 미확인으로 표시합니다. 감사에는 연결과 요청·결과를 기록합니다. [Redis BGSAVE](https://redis.io/docs/latest/commands/bgsave/) · [Redis BGREWRITEAOF](https://redis.io/docs/latest/commands/bgrewriteaof/)

RDB 복사에는 서버 파일 읽기 권한과 SFTP 등 별도 전송 수단이 필요합니다. 완료된 RDB는 호환 버전의 격리된 검증 서버에 복사해 `dir`과 `dbfilename`을 맞추고 AOF를 끈 상태에서 시작합니다. AOF 재작성은 실행 서버의 로그를 정리합니다. Redis 7 이상에서 AOF를 확보하려면 재작성과 쓰기가 중지된 시점의 AOF 폴더를 매니페스트와 함께 복사합니다. 이전 버전은 해당 시점의 단일 AOF 파일을 복사합니다. 호환되는 검증 서버의 파일 설정을 맞춰 AOF를 켠 상태에서 시작한 뒤 키와 만료 상태를 확인합니다. [Redis 영속성과 복구](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)

Windows 앱과 TLS·ACL을 적용한 Redis 8.4.7 테스트 연결에서 RDB·AOF 완료, 읽기 전용과 서버 ACL의 실행 차단, `PROD` 확인, 요청 응답 유실의 결과 미확인을 검증했습니다. 생성된 RDB와 재작성된 AOF 폴더를 각각 격리된 Redis에 읽혀 논리 DB 0·3의 키와 만료 시간이 복원되는지 확인했습니다.

**RDB 다운로드**는 선택한 Redis 단독 서버의 모든 논리 DB를 로컬 `.rdb`로 받습니다. 프로필의 TLS·ACL 설정과 입력하거나 Windows에 저장한 암호를 사용합니다. Redis에 `INFO`, `REPLCONF`, `PSYNC` 권한이 필요하며 운영 환경에서는 `PROD`를 확인합니다. 다운로드한 임시 파일을 `redis-check-rdb`로 검사한 뒤 새 경로에 저장하고, 크기·버전·내장 체크섬·SHA-256을 표시합니다. 다른 파일과 같은 이름이면 새 경로를 선택해야 합니다. [Redis 원격 RDB 백업](https://redis.io/docs/latest/develop/tools/cli/#remote-backups-of-rdb-files)

`tests/redis-smoke.cjs`의 `STACKPORT_REDIS_RDB_DOWNLOAD_ONLY=1` 모드는 길이 기반·디스크리스 전송, TLS·ACL, 다운로드 중단과 DB 0·3·31 격리 복원을 검사합니다.

Redis 연결의 **백업 계획**에서 모든 논리 DB를 RDB로 저장할 시각, 파일 이름 규칙과 보존 기간을 정합니다. 앱이 실행 중일 때 예약을 처리하고, 계획 화면에서 즉시 실행·취소·예약 중지·무결성 재확인과 만료 파일 삭제를 할 수 있습니다. 계획은 연결 설정의 버전과 검사 도구 폴더에 연결됩니다. 연결 설정이 달라지면 계획을 검토해 다시 저장해야 합니다.

인증이 필요한 서버는 Windows에 저장한 암호를 사용합니다. 사용자 이름이 없는 연결은 **인증 없는 서버**를 선택할 수도 있습니다. 계획 검증은 TLS·ACL 접속, `REPLCONF`, 도구 버전과 저장 공간을 검사합니다. 크기는 Redis 메모리 사용량을 기준으로 추정하며, `PSYNC` 권한과 RDB 무결성은 실제 백업에서 확인합니다. `STACKPORT_REDIS_PLAN_ONLY=1`은 실제 예약 실행, 상태 알림, DB 0·3·31 격리 복원, 취소 후 수동 실행, 작업 기록의 계획 다시 열기, 프로필·암호 변경과 인증 없는 연결을 검사합니다.

**백업 파일 검사**에서는 로컬의 RDB·단일 AOF 파일이나 다중 파일 AOF 매니페스트를 선택합니다. 실행 파일이 설치된 폴더를 지정하면 `redis-check-rdb` 또는 `redis-check-aof`를 임시 사본에 검사 모드로 실행합니다. 다중 파일 AOF에서는 매니페스트와 같은 폴더의 활성 기본·증분 파일을 검사합니다. 구성 파일의 외부 경로와 링크는 거절합니다. 파일마다 크기와 SHA-256을 표시하고, RDB는 형식 버전, 내장 체크섬 검증 여부, 검사 도구가 읽은 키와 이미 만료된 키 수를 표시합니다. [Redis RDB 검사 도구](https://github.com/redis/redis/blob/8.4/src/redis-check-rdb.c) · [Redis AOF 검사 도구](https://github.com/redis/redis/blob/8.4/src/redis-check-aof.c)

Windows 앱과 Redis 8.4.7 도구에서 실제로 만든 RDB와 다중 파일 AOF, 단일 RESP AOF와 RDB 선두부가 있는 단일 AOF를 검사했습니다. RDB 체크섬 손상·생략과 끝 위치 불일치, 잘린 AOF, 매니페스트 구성 파일 누락과 외부 경로, 한글·공백 파일 이름을 확인했습니다. 파일의 SHA-256을 별도로 계산한 값과 비교했고, Redis 연결을 끊은 상태의 RDB·AOF 검사 화면도 통과했습니다.

RDB 검사가 끝나면 **격리 복원 검증**을 실행할 수 있습니다. 앱은 임시 복사본의 SHA-256을 검사 결과와 다시 비교하고, 같은 도구 폴더의 Redis 7 이상을 로컬 루프백에서 실행해 복사본을 불러옵니다. Redis 버전, 로딩한 키와 로딩 때 만료로 건너뛴 키, 논리 DB별 키 수와 만료 설정 수를 표시합니다. 검증이 성공하거나 실패하거나 취소되면 임시 Redis 프로세스와 파일을 정리합니다. AOF의 실제 로딩은 호환 버전의 별도 격리 서버에서 확인할 수 있습니다. [Redis INFO](https://redis.io/docs/latest/commands/info/)

Windows 앱과 Redis 8.4.7로 DB 0·3·31의 복원 결과, 로딩 시점에 만료된 키의 집계, 검사 이후 SHA-256이 달라진 파일의 실행 차단을 확인했습니다.

**Pub/Sub**는 별도 연결에서 채널 이름 하나 또는 패턴 하나를 구독합니다. Redis 논리 DB와 관계없이 서버 전체의 채널에 연결합니다. 연결이 끊기면 재접속을 시도하며, 실패할 때마다 다음 연결까지 대기 시간을 1초에서 늘려 최대 15초까지 기다립니다. 중단된 동안의 메시지는 다시 받지 못합니다. 구독 암호와 최근 100개의 수신 기록은 구독 세션 동안 메모리에 보관합니다. 메시지의 첫 512바이트를 텍스트 또는 HEX로 표시하고, 기록을 비우거나 구독을 종료할 수 있습니다. [Redis Pub/Sub](https://redis.io/docs/latest/develop/pubsub/)

**메시지 발행**은 연결할 때 별도로 허용합니다. 채널과 UTF-8 메시지(최대 64 KiB)를 검토하고, 운영 환경에서는 `PROD`를 다시 입력한 뒤 한 번 보냅니다. 작업 기록에는 연결·환경·결과와 서버가 보고한 수신자 수를 남깁니다. 채널·메시지·암호는 기록에 저장하지 않습니다. 발행 응답 전에 연결이 끊기면 결과 미확인 상태를 표시합니다. [Redis PUBLISH](https://redis.io/docs/latest/commands/publish/)

**명령 콘솔**은 현재 논리 DB에서 지원 목록의 읽기 전용 명령을 한 번에 하나씩 실행합니다. Tab이나 제안 버튼으로 명령 이름을 완성하고, 방향키로 이전 입력을 불러옵니다. 공백을 포함한 인수는 따옴표로 감싸고, 큰따옴표 안의 `\xNN`으로 바이너리 바이트를 지정할 수 있습니다. 단순 문자열·바이트 문자열·정수·배열·NULL을 구분해 표시합니다. 바이트 문자열당 512바이트, 중첩 응답 전체 256개 항목으로 화면 미리보기를 제한합니다. 코어의 RESP 응답 한도를 넘으면 연결을 닫습니다. 실행한 명령과 결과는 연결별로 최근 30건까지 메모리에 남고, 기록을 비우거나 연결을 종료하면 삭제됩니다. `FLUSHDB`, `DEL`, 스크립트, 서버 설정 변경 등은 콘솔에서 차단하고 사유를 표시합니다. [Redis CLI](https://redis.io/docs/latest/develop/tools/cli/) · [RESP](https://redis.io/docs/latest/develop/reference/protocol-spec/)

탐색기의 **PostgreSQL 연결 추가**에서 호스트·포트, 데이터베이스, 사용자 이름과 환경을 프로젝트에 저장합니다. 운영 환경은 `PROD` 확인을 거칩니다. 시스템 신뢰 저장소를 사용하며 사설 CA가 필요하면 PEM 인증서 파일을 함께 지정할 수 있습니다. TLS 1.2 이상에서 서버 인증서의 신뢰 체인과 호스트 이름을 검사합니다. 같은 프로젝트에서 등록한 PostgreSQL 호스트·포트로 전달하는 로컬 SSH 터널이 실행 중이면 **연결 경로**에서 선택할 수 있습니다. SSH 터널을 경유해도 저장된 PostgreSQL 호스트 이름으로 인증서를 검증합니다. [PostgreSQL TLS](https://www.postgresql.org/docs/current/libpq-ssl.html) · [tokio-postgres 연결 옵션](https://docs.rs/tokio-postgres/latest/tokio_postgres/config/struct.Config.html)

Windows에서는 연결 창에서 **연결 성공 후 Windows에 암호 저장**을 선택할 수 있습니다. 성공한 연결의 암호는 현재 Windows 사용자의 자격 증명 관리자에 보관합니다. **저장한 암호 사용**을 선택하면 연결, 서버 모니터, 백업, 복원에 네이티브 코드가 자격 증명을 전달합니다. 백업과 복원에서 `pg_dump`와 `pg_restore`에는 해당 프로세스의 환경으로 전달합니다. 각 작업에서 TLS와 운영 확인을 적용합니다.

PostgreSQL, MySQL·MariaDB, Redis, MongoDB, SQL Server 로그인, Oracle의 저장 암호는 작업 공간의 위치, 연결 ID, 설정과 버전을 확인한 뒤 사용합니다. 연결 창의 **연결 성공 후 Windows에 암호 저장**을 선택하면 서버 접속에 성공한 뒤 암호를 보관합니다. 이름을 포함한 연결 설정을 바꾼 경우 새 설정으로 연결해 다시 저장할 수 있습니다. 연결 창의 **저장한 암호 삭제**나 연결·프로젝트 삭제로 해당 Windows 항목을 지웁니다. SQL Server에서 Windows 통합 인증으로 전환한 뒤에도 이전에 저장한 암호를 삭제할 수 있습니다. 작업 공간 복사, 연결 복제, 연결 교환 파일과 감사 이력에는 암호가 포함되지 않습니다. [Windows 자격 증명 저장](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credwritew) · [Windows 자격 증명 범위](https://learn.microsoft.com/en-us/windows/win32/api/wincred/ns-wincred-credentialw)

로컬 SSH 터널은 점프 호스트를 거쳐 시작할 수 있습니다. 경유 중인 터널이 중단되면 PostgreSQL 세션을 닫고 연결 화면에 터널 이름과 복구 경로를 표시합니다. **SSH 터널 열기**에서 같은 터널을 다시 시작한 뒤 **PostgreSQL 다시 연결**을 누르면 해당 터널이 연결 경로에 선택되어 있습니다. 데이터베이스 작업 공간을 열어 두는 동안 SQL 탭과 초안을 유지합니다.

PostgreSQL 14 이상에서 시스템 스키마를 제외한 스키마와 테이블·파티션 테이블·뷰·구체화 뷰를 조회합니다. 연결과 조회 트랜잭션에 읽기 전용 정책을 적용하고 스키마 접근 권한과 테이블·뷰의 SELECT 권한을 표시합니다. 데이터는 한 번에 100행과 24열, 값 하나를 512자까지 표시합니다. 숫자는 서버가 반환한 문자열을 유지하며 NULL과 빈 문자열을 구분합니다. 기본 키가 있는 객체는 키 순서로 읽습니다. 다른 객체의 페이지 순서는 서버 실행 계획에 따라 달라질 수 있습니다. [PostgreSQL 세션 제한](https://www.postgresql.org/docs/current/runtime-config-client.html) · [PostgreSQL 트랜잭션 모드](https://www.postgresql.org/docs/current/sql-set-transaction.html)

**필터 및 정렬**은 현재 열 페이지 밖의 열도 사용할 수 있습니다. 비교·범위·문자열 포함·NULL 조건을 최대 16개까지 AND 또는 OR로 결합합니다. 입력값은 PostgreSQL이 추론한 타입으로 바인딩합니다. 날짜 범위를 입력할 때는 날짜 선택기를 사용할 수 있습니다. 최대 8개 열에 방향과 NULL 순서를 지정할 수 있으며, 기본 키가 있으면 정렬 목록에 없는 키 열을 마지막에 적용해 동률을 구분합니다. 조건을 적용하거나 초기화하면 첫 행 페이지로 이동합니다. **조회 SQL**과 **SQL로 열기**는 필터 값 대신 `$1` 같은 매개변수를 표시합니다. SQL 편집기에서 문장을 별도로 실행할 때는 값을 입력합니다. [PostgreSQL 매개변수 타입 추론](https://www.postgresql.org/docs/18/sql-prepare.html) · [PostgreSQL 정렬](https://www.postgresql.org/docs/18/queries-order.html)

**참조 행 선택**(SP-DT-009)은 행을 편집할 때 외래 키 값을 찾는 기능입니다. SQLite와 PostgreSQL에서는 행을 추가하거나 여러 행을 편집할 때도 사용할 수 있습니다. MySQL과 MariaDB에서는 한 행을 편집할 때 사용합니다.

1. 편집할 외래 키 열에서 **참조 행 선택**을 누릅니다. 같은 열에 외래 키가 여러 개면 먼저 참조 관계를 고릅니다. 화살표 왼쪽은 참조 테이블의 열이고 오른쪽은 값을 받을 열입니다.
2. 키나 목록에 표시되는 설명 열의 일부를 입력한 뒤 Enter를 누릅니다. 검색어는 최대 128자이며 `%`와 `_`도 문자 그대로 찾습니다. 한 번에 30행씩 조회합니다. **중단**으로 조회를 멈추거나 Esc로 선택 창만 닫을 수 있습니다.
3. **선택**을 누르면 현재 행의 초안에 키가 들어갑니다. 복합 키는 구성 열을 모두 함께 채웁니다. 다른 행의 초안은 유지됩니다. 미리보기에서 변경 내용을 확인한 뒤 적용하세요. 운영 환경에서는 `PROD` 확인이 필요합니다.

편집 가능한 열과 DB에 선언된 외래 키를 대조하고, 페이지를 읽을 때마다 참조 관계를 다시 확인합니다. 구성 열은 최대 16개입니다. 키 한 부분이 4,096바이트를 넘거나 손실 없이 옮길 수 없는 경우 해당 행을 건너뜁니다. 설명 열은 이름·코드 등을 우선해 최대 3개를 보여줍니다. 비밀번호나 토큰처럼 보이는 열 이름은 설명 후보에서 제외합니다. 열 이름만으로 민감한 데이터를 모두 식별할 수는 없습니다.

SQLite는 일반 테이블을 지원합니다. PostgreSQL에서는 편집 가능한 일반 힙 테이블에서 읽기 권한이 있는 일반 테이블 또는 지원되는 파티션 테이블을 참조할 수 있습니다. 행 수준 보안이나 규칙이 설정된 참조 테이블은 제외합니다. MySQL·MariaDB는 지원되는 키 타입을 사용하는 InnoDB 테이블에 한합니다. SQL Server·Oracle·Snowflake에는 이 편집 기능을 제공하지 않습니다.

**행 보기**(SP-DT-002·017)는 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake의 테이블과 뷰에서 한 행의 열 이름, 형식, 값을 세로로 보여 줍니다. SQLite·PostgreSQL에서 선택한 행이 있으면 그중 첫 행부터, 그 외에는 현재 페이지의 첫 행부터 엽니다. 창을 닫아도 뒤에 있는 표의 페이지와 입력 중인 필터가 유지됩니다.

- **행 번호**에 적용한 필터와 정렬 기준의 행 번호를 1부터 입력하고 Enter를 누릅니다. **열 이름으로 찾기**로 표시할 필드를 좁힐 수 있습니다. 미리보기와 같은 열 및 값 길이 제한을 적용합니다. 수정 작업은 원래 표에서 진행하세요.
- `Alt+←`와 `Alt+→`는 이전·다음 행, `Ctrl+Home`과 `Ctrl+End`는 첫 행·마지막 행으로 이동합니다. 마지막 행이 현재 페이지에 없을 때만 **마지막 행**이 필터 조건으로 전체 행 수를 조회합니다. 이 조회는 중단할 수 있습니다. 미리보기만 지원하는 객체에서는 그 범위 안에서 이동합니다.
- 북마크 아이콘을 눌러 현재 행을 저장합니다. 같은 연결·표·필터·정렬에서 다시 열 수 있습니다. SQLite·PostgreSQL은 표시 열 구성도 일치해야 합니다. 연결 설정이 바뀌면 목록이 달라질 수 있습니다. 로컬 저장소에는 행 번호와 저장 시각, 조회 조건과 미리보기 값의 SHA-256 해시를 저장합니다. 전체 한도는 500개입니다. 한도에 도달하면 가장 오래된 북마크의 조회 구분과 행 번호, 저장 시각을 확인하고 교체하거나 취소할 수 있습니다.
- 북마크를 열 때 해당 위치를 다시 읽어 미리보기가 달라졌으면 이동을 중지합니다. 북마크는 저장한 위치를 가리킵니다. 정렬이나 행이 바뀌어 위치가 이동하면 북마크를 새로 지정해야 합니다. 미리보기가 같은 두 행이나 잘린 부분만 달라진 값은 구분할 수 없습니다.

**참조 탐색**(SP-DT-016)은 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 테이블의 행에서 연결된 데이터를 읽기 전용으로 확인하는 기능입니다. 예를 들어 주문 표에서 거래처를 연 다음, 그 거래처에 속한 주문 전체를 별도 탭에 표시할 수 있습니다. 원본 필터는 관련 행에 적용되지 않습니다.

1. **작업** 열의 **부모·자식 행 탐색** 아이콘을 누릅니다. **관계 목록**에서 현재 행이 참조하는 부모 또는 현재 행을 참조하는 자식 테이블을 고릅니다. 화살표는 원본 열에서 조회할 열을 가리킵니다.
2. 새 탭에서 실제 키 조건과 해당하는 행을 확인합니다. 관련 행의 번호 옆 아이콘으로 탐색을 이어갈 수 있습니다. **관계 목록**에서 **원본 행**을 누르면 처음 선택한 행으로 돌아갑니다. 창을 닫으면 탭은 사라지고 원본 표의 필터와 페이지는 유지됩니다.
3. 같은 관계와 키는 이미 열린 탭을 사용합니다. 같은 표를 여러 탭에서 열면 탭 이름 앞에 번호가 붙습니다. 탭에 마우스를 올리면 출발 행과 양쪽 열 이름이 표시됩니다. 결과 탭은 최대 8개이며 탭 제목에 포커스를 두고 방향키·Home·End로 전환하거나 Delete로 닫을 수 있습니다. **찾기**는 현재 페이지를 검색합니다. 탭 전환 시 최근 조회 결과가 유지되므로 최신 데이터는 **새로 고침**으로 확인하세요.

한 페이지에 최대 50행과 64열을 표시합니다. 조회할 때마다 DB의 관계 정의를 다시 확인합니다. 복합 키의 일부가 없거나 NULL인 경우, 값이 잘리거나 원문을 잃은 경우, 키 한 부분이 4,096바이트를 넘는 경우에는 탐색할 수 없습니다. 관련 행 미리보기에서는 키 외에 비밀번호·토큰 같은 이름을 가진 열을 제외합니다. 열 이름만으로 민감한 데이터를 모두 식별할 수는 없습니다.

DB에 선언된 관계와 조회 권한이 필요합니다. SQL 실행 결과와 뷰, 지원하지 않는 키 형식은 제외합니다. 페이지마다 별도 읽기 요청을 보내므로 조회 중 데이터가 바뀌면 행 순서와 결과도 달라질 수 있습니다.

- SQLite 일반 테이블, PostgreSQL의 지원되는 힙·파티션 테이블과 MySQL·MariaDB의 InnoDB 테이블을 대상으로 합니다. PostgreSQL에서 행 수준 보안이나 규칙이 설정된 표는 제외합니다.
- SQL Server에서는 양쪽 테이블과 키 열을 모두 조회할 수 있어야 합니다. 비활성화된 외래 키, 숨김·계산·마스킹·암호화 열을 사용한 키는 제외합니다.
- Oracle에서는 읽을 수 있는 로컬 테이블과 활성화된 외래 키를 사용합니다. 숫자·문자·날짜 및 일부 타임스탬프 키를 지원하며 가상 열, 바이너리·LOB 키와 기원전 날짜는 제외합니다.
- Snowflake에서는 현재 데이터베이스의 일반 테이블을 대상으로 합니다. 동적 테이블, Iceberg 테이블, 바이너리·부동소수점 키는 제외합니다. 외래 키 제약을 강제하지 않는 테이블에서는 선언된 관계와 실제 행이 맞지 않을 수 있습니다.

**결과 찾기**(SP-DT-012)는 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 결과 표의 **찾기** 버튼 또는 표 안에서 `Ctrl+F`로 엽니다. SQL 편집기 안에서 같은 키를 누르면 SQL 본문을 검색합니다.

- 현재 페이지에서 표시 중인 모든 열 또는 한 열을 고릅니다. 열 이름이 같아도 순서로 구분합니다. SQLite와 PostgreSQL에서는 **선택 행**으로 범위를 좁힐 수 있습니다. 숫자와 날짜는 표시 형식을 적용하기 전의 값, 잘린 값은 불러온 부분만 검색합니다. SQL NULL과 크기만 표시하는 SQLite BLOB은 제외합니다.
- 일치하는 셀마다 한 번씩 표시합니다. `Enter`나 `F3`로 다음 셀로 이동하며 `Shift`를 함께 누르면 반대로 이동합니다. `Esc`로 닫으면 표로 돌아갑니다. 페이지가 바뀌거나 결과가 교체되면 검색을 초기화합니다.
- 대소문자 구분, 셀 전체 일치, 정규식을 조합할 수 있습니다. 검색어는 UTF-16 기준 512자, 범위는 1,000행·65,536셀·8,388,608자까지입니다. 정규식은 별도 워커에서 실행하고 1.5초가 지나면 중단합니다. 현재 페이지에서 찾을 때는 서버로 요청을 보내지 않습니다.
- SQLite·PostgreSQL에서 **선택한 행 편집 → 변경할 열 → 찾기 및 바꾸기**를 엽니다. 현재 초안에서 대소문자가 같은 문자열을 모두 바꿉니다. 정규식과 치환 기호는 해석하지 않으며 바꿀 문자열을 비우면 일치한 부분을 지웁니다. NULL, 기본값, 읽기 전용 셀은 건너뜁니다. PostgreSQL에서는 문자형 열만 지원합니다. 바뀐 셀 하나라도 4,096자를 넘으면 전체 변경을 보류합니다. **초안에 반영** 후 변경 미리보기와 적용을 거쳐야 저장되며 기존 운영 환경 확인과 동시 수정 검사가 적용됩니다.

**데이터 검색**(SP-DT-012)은 현재 페이지 밖의 값도 찾습니다. SQLite는 연결 상단에서, PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake는 객체 탐색기에서 엽니다.

- SQLite는 현재 파일을 검색합니다. MySQL·MariaDB는 선택한 데이터베이스 또는 연결에서 볼 수 있는 모든 데이터베이스를 검색합니다. 나머지 엔진은 현재 데이터베이스의 선택한 스키마 또는 모든 스키마에서 검색합니다.
- 찾을 값은 1~128자입니다. 대소문자 구분과 셀 전체 일치를 선택할 수 있습니다. `%`와 `_`도 문자 그대로 찾습니다. 테이블 이름과 열 이름은 대소문자 구분 없이 일부만 입력해도 됩니다.
- **검색**을 누르면 일반 테이블만 읽습니다. 큰 테이블은 읽기 부하가 높을 수 있습니다. **검색 중단**을 누르거나 창을 닫으면 중단을 요청합니다. 최대 256개 테이블, 테이블당 128개 열, 일치한 셀 200개까지 표시합니다. 한 셀에서 여러 번 일치해도 결과는 한 건입니다.
- 뷰, 시스템 테이블, 생성 열, NULL, 바이너리 값은 제외합니다. **행 열기**는 최대 16개로 구성된 기본 키 전체를 필터로 다시 조회합니다. 키 값이 128자를 넘거나 일부 키를 사용할 수 없으면 **테이블 열기**로 표시합니다. 원래 목록은 **필터 및 정렬 → 초기화**로 돌아갑니다.
- SQLite는 10초 안에 검색합니다. 텍스트 한 셀은 최대 1 MiB이며 기본 키를 포함한 조회 열 수로 16 MiB를 나눈 크기가 더 작으면 그 값을 적용합니다. 한도를 넘은 텍스트는 제외 개수를 표시하고 같은 행의 다른 셀을 계속 검색합니다.
- PostgreSQL은 읽기 권한이 있는 일반 힙 테이블을 대상으로 검색합니다. 행 수준 보안 또는 규칙이 적용되거나 잠금을 즉시 얻지 못한 테이블은 제외합니다. 상속 자식이 있는 부모는 테이블로만 엽니다. 검색 단계에 30초, 각 SQL 문에 2초 제한을 둡니다. MySQL·MariaDB는 별도 읽기 전용 연결에서 검색하고 원격 프록시 테이블과 숨김 열은 제외합니다.
- SQL Server는 별도 연결에서 30초 동안 검색하고 잠금 대기는 0.5초로 제한합니다. 마스킹·암호화·계산 열과 외부 테이블은 제외합니다. Oracle 검색은 12.2부터 사용할 수 있는 COLLATE 연산자를 사용하며, 읽기 전용 트랜잭션에서 일반 열과 CLOB·NCLOB를 검색합니다. 30초 제한이 있고 실행 중인 드라이버 호출이 끝날 때까지 중단이 지연될 수 있습니다. 두 엔진 모두 기본 키 전체가 그리드의 첫 64개 열에 있고 필터로 표현할 수 있을 때만 **행 열기**를 제공합니다.
- Snowflake는 현재 웨어하우스에서 최대 8개 테이블을 묶어 조회합니다. 전체 검색 제한은 45초입니다. 동적 테이블과 Iceberg 테이블, 바이너리와 복합 자료형은 제외합니다. 결과에서 **테이블 열기**를 누르면 해당 스키마에 있는 테이블의 첫 페이지로 이동합니다. 찾은 행이 첫 페이지에 없을 수 있습니다.

엔진별 구현은 [SQL Server의 테이블 속성](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-tables-transact-sql), [Oracle의 테이블 유형](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_TABLES.html), [Oracle 12.2의 COLLATE 연산자](https://docs.oracle.com/en/database/oracle/oracle-database/12.2/nlspg/linguistic-sorting-and-matching.html), [Snowflake의 테이블 속성](https://docs.snowflake.com/en/sql-reference/info-schema/tables)과 [기본 키 적용 범위](https://docs.snowflake.com/en/sql-reference/constraints-overview)를 참고했습니다.

**결과 대시보드**(SP-BI-001–010, 012–016)는 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 결과 표에서 **대시보드**를 누르면 열립니다. 선택한 행이 있으면 해당 행으로 시작합니다. 상단에서 분석 범위, 행 수, 데이터를 복사하거나 조회한 시각과 로컬 시간대를 확인할 수 있습니다.

- **현재 페이지**와 **선택한 행**은 화면에 불러온 값을 사용합니다. 고정하지 않은 SQLite 결과에 한해 **전체 조회**로 원본을 다시 읽을 수 있습니다. 마지막으로 실행한 테이블·뷰 조건이나 SQL과 바인딩 값을 그대로 사용합니다. SQL에 쓴 `LIMIT`도 그대로 적용합니다.
- 전체 조회의 한도는 10초, 10,000행, 128열, 결과 예산 8 MiB입니다. 한도를 넘기거나 열 구성이 달라지면 직전 결과와 오류를 함께 표시합니다. **자동 갱신**은 기본으로 꺼져 있고 15초·1분·5분 중에서 고릅니다. 창이 숨겨지거나 진단·내보내기 창을 열면 자동 갱신을 보류합니다. 돌아올 때 주기가 지났으면 한 번만 조회합니다. 조회가 실패하거나 중단되면 자동 갱신을 끕니다.
- **차트 설정**에서 제목, 종류, 그룹, 집계 방식과 측정값, 정렬, 표시할 그룹 수, 단위, 색상과 레이블 표시를 바꿉니다. 한 페이지에 차트 1~6개를 둡니다. 왼쪽 손잡이를 끌거나 손잡이에 초점을 맞추고 좌우 방향키로 옮깁니다. 차트를 끌면 삽입할 위치에 선이 나타납니다.
- **툴팁**은 마우스를 올리거나 Tab으로 차트 항목에 이동하면 표시됩니다. **행 수 포함**은 해당 값에 집계한 행 수도 보여 줍니다. Esc를 한 번 누르면 툴팁만 닫힙니다. **표시 안 함**을 선택해도 키보드 선택과 스크린리더 이름은 유지됩니다. 저장한 SVG의 각 항목에도 같은 툴팁 설정을 적용합니다. 축 눈금과 잘린 축 이름의 원문은 별도로 확인할 수 있습니다.
- **범례**는 원형·도넛·트리맵에서 좌우로 옮기거나 숨길 수 있습니다. 숨기면 원형·도넛에는 조각 바깥에 이름을 표시하고 트리맵의 작은 항목은 하단에 따로 표시합니다. 폭포·파레토·상자그림·범위·히트맵에서는 색상과 기호 설명을 숨길 수 있습니다. **격자선 표시**를 끄면 보조선을 숨기고 축과 눈금은 유지합니다. 차트 종류를 바꿀 때 호환되지 않는 설정은 초기화됩니다.
- **페이지 추가**로 최대 8페이지까지 만들 수 있습니다. **페이지 관리**에서 이름과 순서를 바꾸고 복제하거나 삭제합니다. 탭에서 좌우 방향키로 이동하고 Home과 End로 처음과 끝을 선택합니다. 차트를 다른 탭에 끌어 놓거나 **차트 설정 → 다른 페이지로 이동**에서 목적지를 선택하세요. 옮기려는 페이지에 빈자리가 있고 원래 페이지에 차트가 하나 이상 남아야 합니다.
- **보기 모드**에서는 편집 도구를 숨깁니다. F11로 전체 화면을 전환하고 Esc로 편집 화면에 돌아갑니다. 여러 페이지가 있으면 이전·다음 버튼과 Page Up·Page Down으로 이동하거나, 5초·10초·30초·1분 간격으로 **자동 전환**을 시작합니다. 마지막 페이지 다음은 첫 페이지입니다. 창이 숨겨졌거나 필터를 편집하는 동안, 그룹 선택·검증·내보내기 중 또는 조회 오류가 있을 때는 자동 전환이 잠시 멈춥니다. 이 설정은 저장되지 않습니다. 보기 모드에서도 공통 필터와 데이터 검증을 사용할 수 있으므로 접근 권한을 제한하는 기능으로 쓸 수 없습니다.
- **차트에서 선택**할 때 Ctrl은 그룹 하나를 추가하거나 해제하고, Shift는 기준점부터 현재 그룹까지 표시 순서대로 선택합니다. Ctrl+Shift로 기존 선택에 구간을 더합니다. 키보드로는 Tab으로 그룹에 이동한 뒤 Enter나 스페이스바를 같은 조합으로 사용합니다. **공통 필터로 적용**을 누르면 모든 차트가 바뀝니다. 좌표는 두 열의 조합으로 비교합니다. **데이터 검증**에서 집계에 사용된 원본 행을 50개씩 확인합니다.
- **공통 필터**에서 열과 방식을 선택합니다. **값 선택**은 검색한 값 하나를 바로 적용하거나 **목록에 추가**로 여러 값을 고를 수 있습니다. 예를 들어 서버 두 곳을 고르고 주문일과 금액을 추가하면 두 서버 중 하나에 속하면서 날짜와 금액 조건을 모두 만족하는 행이 남습니다. **적용 시** 행 수를 확인한 뒤 적용하세요. 필터 이름을 누르면 다시 편집할 수 있고, Esc는 편집을 취소합니다.
- **숫자 범위**와 **날짜 범위**는 양 끝을 포함합니다. 한쪽만 입력하면 반대쪽은 제한하지 않습니다. 슬라이더는 전체 데이터에서 실제로 확인한 서로 다른 값을 차례로 가리킵니다. 직접 입력한 경계는 데이터에 없는 값이라도 새로고침 후 유지됩니다. 숫자로 보이는 텍스트는 계산 필드로 변환하세요. 날짜는 원본의 YYYY-MM-DD 부분을 기준으로 하며 시간대 변환으로 날짜를 옮기지 않습니다. NULL과 잘못된 날짜 등 비교할 수 없는 값은 제외합니다.
- 숫자 집계에는 원래의 십진수 자릿수를 사용하고 평균을 반올림하면 ≈로 표시합니다. 전체 집계값에는 표시 개수로 생략한 그룹도 포함합니다. 원형·도넛 차트의 비율은 표시한 값의 합계를 기준으로 계산합니다. 마스킹한 열은 제외하고 잘린 값과 바이너리는 해당 값이 필요한 집계에서 제외합니다.
- **차트 내보내기**에서 PNG 이미지, SVG 벡터 이미지 또는 표시된 그룹의 CSV·XLSX 집계표를 선택합니다. **대시보드 내보내기**의 PNG는 현재 탭을 한 장에 담습니다. 저장 창을 열 때의 데이터와 필터를 사용하며 원본을 다시 조회하지 않습니다. 파일은 새 경로에만 저장합니다.
- **PDF 문서**를 선택하면 기본으로 현재 탭만 출력합니다. 탭이 여러 개면 **페이지 범위**에서 **전체 페이지**를 선택하거나 **페이지 선택**으로 필요한 탭을 체크합니다. 출력 순서는 탭 순서와 같습니다. 각 탭의 시작 쪽과 끝 쪽을 확인한 뒤 저장하세요. Windows에서는 각 탭이 새 쪽에서 시작합니다. A4 가로 한 쪽에 최대 4개를 배치하고, 차트가 5개 이상인 탭은 두 쪽으로 나눕니다. 한 파일에 최대 16쪽을 담습니다. 차트가 2개면 각각 한 행을 사용하고 3개면 마지막 차트가 아래 행을 채웁니다. 이때 왼쪽에 제목과 합계 또는 평균을 표시합니다.
- 차트를 준비하는 동안 **준비 취소**를 누르면 파일을 만들지 않습니다. 그릴 수 없는 차트가 있으면 해당 탭과 차트 이름을 확인한 뒤 범위를 바꿔 다시 저장할 수 있습니다. 인쇄용 문서가 16 MiB를 넘으면 페이지를 나눠 출력하세요. Windows PDF 생성 제한 시간은 60초입니다.
- **집계표**에는 히스토그램의 빈 구간도 포함합니다. 상자그림과 범위 차트에는 평균·최솟값·사분위수·최댓값·수염·이상치 수를, 좌표 차트에는 두 축을 별도 열로 기록합니다. CSV에서 수식으로 해석될 수 있는 텍스트는 작은따옴표로 보호합니다. XLSX는 첫 행을 고정하고 필터를 켜며, 수식으로 읽힐 수 있는 문자열과 숫자 자릿수가 15개를 넘는 값은 텍스트 셀에 저장합니다.
- **표시값 보호**를 위해 내보내기 전에 그룹 이름과 제목에 민감한 정보가 없는지 확인하세요. SVG와 PDF는 열 마스킹 설정을 확인하고, 허용된 차트 도형과 텍스트로 문서를 구성합니다. 긴 제목은 지면에 맞춰 줄여 표시하며 SVG에는 제목 원문도 포함됩니다.

**조회 진단과 캐시**

1. SQLite **전체 조회** 후 상단의 **조회 진단**을 엽니다. 실행 방식과 조회 시각, 시간대, 경과 시간, 최근 8회 기록을 확인합니다. **전체 시간**은 조회 요청 준비부터 분석용 행을 구성할 때까지이며 **SQLite 실행**에는 SQL 준비, 결과 읽기, 마스킹이 포함됩니다. **결과 예산**은 열 이름, 행과 셀, 표시 문자열을 마스킹·잘림 처리한 뒤 계산하며 앱 전체의 메모리 사용량과는 다릅니다.
2. 2초 이상 걸리면 실행 통계에 따라 조회 범위와 실행 계획 등 확인할 항목을 안내합니다. 결과 행 수나 예산 사용량이 한도의 80% 이상이면 범위 조정 안내를 우선 표시합니다. 이 창의 기록에는 SQL, 매개변수, 경로, 행 내용, 오류 원문을 남기지 않습니다.
3. SQLite 결과 표에서 연 경우 **조회 결과 캐시**를 1분·5분·15분으로 설정할 수 있습니다. 기본값은 **사용 안 함**입니다. **현재 페이지**나 **선택한 행**으로 전환한 뒤 **캐시 사용**을 누르면 같은 창에서 마지막으로 조회한 전체 결과에 현재 필터와 계산 규칙을 적용합니다. 마스킹 열을 제외한 원본 조회 시점의 값만 재사용합니다. **전체 조회**, **새로고침**과 자동 갱신은 항상 원본을 읽습니다. 같은 창에서 진행 중인 조회에 요청이 겹치면 결과를 함께 사용합니다.
4. 캐시를 다시 사용해도 최초 조회 시각은 바뀌지 않습니다. 기한 만료, 중단, 실패, 캐시 해제, 창 닫기 후에는 보관한 결과를 불러올 수 없습니다. 저장한 대시보드를 프로젝트에서 직접 열면 캐시를 사용하지 않고 원본 연결과 버전을 확인합니다. 캐시 설정과 진단 기록은 저장하지 않습니다.
5. **오래된 결과**가 표시되면 원본을 다시 조회하세요. 현재 보는 차트는 기한이 지나도 유지됩니다. 기본 기준은 5분이며, 캐시를 켠 전체 조회에는 선택한 기한을 사용합니다. 자동 갱신 예정 시각을 10초 넘겨도 오래된 결과로 표시합니다. 발표 모드에서도 안내를 볼 수 있습니다. 조회를 중단하면 SQLite가 중단을 확인한 경우와 이미 끝난 결과를 앱이 폐기한 경우를 구분합니다.

**차트 종류 21종**

| 목적 | 차트 종류 | 설정과 해석 |
| --- | --- | --- |
| 비교와 요약 | 세로 막대, 가로 막대, 롤리팝, 표, KPI | 그룹별 행 수·합계·평균·최솟값·최댓값·고유값 수를 비교합니다. |
| 추세와 단계 | 선, 영역, 폭포, 파레토, 깔때기 | 폭포는 표시 순서대로 누적합니다. 파레토는 내림차순으로 정렬해 표시한 그룹의 누적 비율을 그립니다. 깔때기는 첫 단계가 기준입니다. |
| 구성과 비율 | 원형, 도넛, 트리맵, 레이더 | 음수가 없는 값을 사용합니다. 레이더는 그룹이 3개 이상 필요합니다. |
| 분포 | 히스토그램, 상자그림, 범위 | 숫자 열을 선택합니다. 상자그림과 범위에는 그룹을 지정할 수 있습니다. |
| 관계와 위치 | 산점도, 버블, 히트맵, 지도 | 두 축의 값이 같은 행을 묶습니다. 산점도는 행 수를, 버블과 지도는 행 수 또는 음수가 없는 합계를 표시합니다. |

히스토그램은 3·5·8·10·12개 구간 중에서 고릅니다. 값이 모두 같으면 한 구간에 표시합니다. 각 구간은 왼쪽 경계를 포함하고 마지막 구간만 오른쪽 경계도 포함합니다. 필터는 갱신 후에도 선택 당시의 경계를 유지합니다. 상자그림은 오름차순으로 정렬한 값의 `(n − 1) × p` 위치를 선형 보간합니다. 수염은 제1사분위수 아래와 제3사분위수 위로 사분위 범위의 1.5배 이내에 있는 가장 바깥 관측값입니다. 그 밖의 값은 이상치로 표시합니다.

산점도·버블·지도는 숫자 열 두 개가 필요하며 조회 순서로 최대 500개 좌표를 표시합니다. 히트맵은 각 축에서 최대 12개 값을 골라 실제로 관측된 조합을 표시합니다. 지도는 경도 −180~180도와 위도 −90~90도 범위를 벗어난 행을 제외합니다. [Natural Earth의 1:110m 육지 데이터](https://www.naturalearthdata.com/downloads/110m-physical-vectors/110m-land/)를 앱에 포함해 외부 지도 서비스에 좌표를 전송하지 않습니다. 재생성할 때는 [v5.1.2 GeoJSON](https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_110m_land.geojson)을 받아 `python tools/build_bi_land.py ne_110m_land.geojson`을 실행합니다. 스크립트가 원본의 SHA-256을 확인하고 `src/biWorld.ts`를 생성합니다.

**계산 필드**

1. **계산 필드**를 열고 이름과 계산 유형을 지정합니다. 이미 만든 필드가 있으면 **필드 추가**를 누릅니다. 마스킹 후 남은 원본 열과 먼저 만든 계산 필드를 사용할 수 있습니다. 필드 이름은 48자까지, 대시보드당 12개까지 지원합니다.
2. 미리보기에서 필터를 적용하기 전의 첫 네 행과 전체 범위의 NULL·반올림·계산 불가 건수를 확인하고 **추가**를 누릅니다. 차트 설정, 공통 필터, 데이터 검증에서 새 열을 사용할 수 있습니다.
3. 기존 필드를 수정하면 해당 값을 사용하는 필드와 차트를 다시 계산합니다. 숫자가 필요한 계산과 차트에 연결된 필드는 텍스트로 바꿀 수 없습니다. 조건에 따른 문구나 날짜 단위가 바뀌면 그 필터의 값을 다시 고릅니다. 삭제하려면 먼저 연결된 계산과 차트, 필터를 해제합니다.

| 계산 유형 | 처리 방식 |
| --- | --- |
| 사칙연산 | 숫자 열에 다른 숫자 열이나 상수를 더하고 빼고 곱하고 나눕니다. 0으로 나누는 행은 계산에서 제외합니다. |
| 조건 분류 | 숫자 열을 다른 숫자 열 또는 상수와 비교합니다. 참과 거짓에 각각 지정한 문구를 반환합니다. |
| 날짜 묶기 | 날짜나 타임스탬프의 달력 날짜를 연도·분기·연월·일자·요일로 표시합니다. 시간대에 따라 날짜를 옮기지 않습니다. |
| 형식 변환 | 숫자 또는 텍스트로 바꿉니다. 천 단위 쉼표나 단위를 포함한 문자열은 숫자로 해석하지 않습니다. |
| 그룹별 집계 | 필터 적용 전의 전체 범위나 지정한 열의 그룹별로 합계·평균·최솟값·최댓값·값 개수·고유값 수를 계산합니다. |

그룹별 집계는 같은 그룹의 각 행에 같은 결과를 표시합니다. 예를 들어 서울의 주문이 두 건이고 금액이 10과 20이라면 ‘지점 매출’은 각 행에 30으로 표시됩니다. 지점별 차트에서는 **최댓값**을 선택하면 30을 한 번만 사용합니다. 필터로 주문 한 건을 제외해도 지점 매출은 30입니다. 필터를 적용한 매출은 각 주문 금액을 차트에서 직접 합산하세요.

행 단위 계산은 SQL NULL을 유지합니다. 그룹별 집계에서 NULL은 제외하며, 해당 그룹의 입력값을 읽거나 요구한 형식으로 계산할 수 없으면 그 그룹의 결과를 계산 불가로 표시합니다. 1,024자를 넘는 계산 결과도 제외합니다. 나눗셈과 그룹별 평균은 소수점 아래 12자리까지 표시하며, 13번째 자리에서 반올림합니다. 반올림한 측정값이 포함된 합계와 평균, 그 값이 선택된 최솟값·최댓값에는 ≈가 표시되며 CSV의 반올림 열에 ‘예’가 기록됩니다.

계산은 현재 범위의 행을 이용해 앱에서 수행합니다. 새로고침하거나 저장한 대시보드를 열 때 다시 계산합니다. 저장되는 계산 규칙에는 사용자가 직접 입력한 필드 이름, 숫자 상수, 조건별 문구가 포함되므로 민감한 값을 입력하지 마세요.

**대시보드 저장과 다시 열기**

1. 결과 표에서 **대시보드**를 열고 차트와 공통 필터를 설정합니다. **저장**에서 이름과 다시 여는 방식을 지정합니다. 현재 프로젝트에 최대 128개를 저장할 수 있습니다.
2. **결과 표에서 구성만 적용**은 모든 지원 결과에 사용할 수 있습니다. 다른 표의 **대시보드 → 불러오기 → 현재 결과에 적용**을 누르면 차트를 교체하고 필터 값을 지웁니다. 이미 읽은 행을 그대로 사용합니다. 열 순서가 달라도 이름으로 위치를 찾습니다. 필요한 열이 없거나 마스킹됐거나 이름이 중복되면 적용하지 않습니다.
3. 원본을 다시 조회하려면 SQLite 테이블이나 뷰에 적용한 필터와 정렬을 먼저 해제하세요. SQL은 현재 프로젝트에 같은 문장을 저장한 SQLite 또는 공통 SQL 템플릿이 필요합니다. **다시 열 때**에서 원본을 선택합니다. 고정 결과는 구성만 저장합니다.
4. 프로젝트 탐색기나 명령 팔레트의 **저장한 대시보드**에서 이름을 검색하고 버전별 설정을 확인합니다. **원본 확인**에서 현재 연결·환경·파일 경로를 확인한 후 **조회 후 열기**를 누릅니다. 매개변수는 다시 입력합니다. 연결과 저장된 템플릿 버전은 갱신할 때도 확인합니다. 프로젝트 즐겨찾기 변경만으로도 SQL 템플릿 버전이 올라가면 연결을 갱신해야 합니다. 원본에 접근할 수 없거나 템플릿이 변경되었다면 새 결과 표에서 구성을 적용할 수 있습니다.
5. 변경 사항은 최신 버전 다음에 추가됩니다. 이전 버전을 불러와 저장해도 중간 버전은 유지합니다. 다른 창에서 먼저 바꿨다면 목록을 새로고침하세요. 100개 버전에 도달하면 새 이름으로 저장합니다. 삭제를 확인하면 해당 대시보드의 모든 버전이 삭제되며, 원본 연결·템플릿과 데이터는 유지됩니다. **새 대시보드로 저장**은 별도 이력을 시작합니다. 같은 원본을 연결한 사본은 기존 대시보드를 삭제한 뒤에도 다시 조회할 수 있습니다.

저장 내용은 대시보드 이름, 페이지별 이름과 차트 배치, 직접 입력한 차트 제목과 단위, 표시 설정과 순서, 계산 규칙, 공통 필터에 직접 붙인 이름과 입력 방식, 사용한 원본 열 이름의 SHA-256 지문, 선택한 원본 참조입니다. 열 이름의 지문은 같은 열을 찾는 데 사용하며 비밀값을 보호하는 암호화 수단이 아닙니다. 연결한 테이블·뷰의 이름은 저장합니다. 제목과 이름에 민감한 정보를 넣지 마세요. 조회 행, SQL 원문, 파일 경로, 매개변수와 필터 값·범위, 자동 갱신 설정은 대시보드에 저장하지 않습니다. 복원한 공통 필터 열의 **값 선택**으로 다시 적용합니다. 프로젝트 복제 시 대시보드는 제외됩니다. 예약 스냅샷과 역할별 공유는 지원하지 않습니다.

**원본 접근과 공유**

저장한 대시보드 목록에서는 작업 공간에 저장된 차트 구성을 봅니다. **원본 확인**을 누르면 현재 프로젝트의 연결, 조회할 테이블·뷰 또는 SQL 템플릿 버전, SQLite 파일이 표시됩니다. **조회 후 열기**는 현재 Windows 계정의 권한으로 파일을 읽기 전용으로 엽니다. 작성자의 권한을 넘겨받거나 별도 서비스 계정으로 조회할 수 없습니다.

- 원본에 접근할 수 없는 사람에게는 데이터 담당자가 공유를 승인한 범위만 PDF나 PNG로 전달하세요. 파일을 받은 사람은 원본 권한 없이도 파일 내용을 읽고 복사할 수 있습니다. 내보내기 전에 필터와 선택한 페이지, 제목, 그룹명, 집계값을 확인하세요. 파일은 원본 변경에 따라 갱신되지 않습니다.
- 파일을 옮겼다면 원래 위치에 복원한 뒤 다시 조회하세요. 앱은 누락된 DB를 새로 만들지 않습니다. 연결 설정이 바뀌었다면 창을 닫고 새 원본을 확인하세요. 조회할 때마다 프로젝트와 연결 설정을 검사하지만 동일 경로에 놓인 다른 파일까지 구별하지는 않습니다.
- `tests/bi-access.cjs`는 Windows 예제 DB를 옮긴 상태에서 구성 미리보기, 읽기 권한 안내, 오류와 재시도를 확인합니다. 복원 후에는 추가된 행을 포함한 집계와 마스킹을 확인합니다. `crates/stackport-core/tests/dashboard_sources.rs`는 경로 변경 후 재확인, 파일 누락, 파일 자리에 폴더가 있는 경우와 원본 복구를 검사합니다.

이 버전은 작업 공간 스키마 81을 사용합니다. 이전 작업 공간을 처음 열면 무결성을 확인한 백업을 같은 폴더에 만들고 대시보드 버전 이력을 유지한 채 저장 형식을 변경합니다. 이전 대시보드는 ‘페이지 1’에서 열립니다. v0.57.0은 스키마 81 작업 공간을 읽지 못합니다. 구버전으로 돌아갈 때는 변경 전 백업의 복사본을 사용하세요. 백업 이후 변경 사항은 복사본에 포함되지 않습니다.

`tests/bi-dashboard.cjs`는 격리한 Windows 앱에서 `STACKPORT_MASK_COLUMNS=["protected"]`로 SQLite 160행을 조회하고, 두 차트의 합계와 그룹별 원본 행·CSV를 SQL 결과에 대조합니다. 매개변수 재사용, 자동 갱신과 실패 시 이전 결과 유지, PNG 출력, 좁은 창과 다크 모드도 확인합니다. `tests/column-mask-native.cjs`는 PostgreSQL·MySQL·MariaDB에서 마스킹한 열이 대시보드에 나타나지 않는지 검사합니다. 이전 버전 복원, 저장 전 닫기 경고, 결과 표에 구성 적용, 사본 저장과 원본 대시보드 삭제 후 사본의 갱신도 확인합니다. `tests/bi-template.cjs`는 앱 화면을 다시 불러와 새 매개변수를 바인딩하고 원본 SQL 템플릿 변경 후 갱신과 재열기가 차단되는지 확인합니다.

`tests/bi-refresh.cjs`는 별도 작업 공간에서 원본을 바꿔 캐시 재사용과 새로고침의 차이를 SQL 합계로 검증합니다. 내보내기 창을 열어 둔 사이의 기한 만료, 선택한 행과 페이지 전환, 8,000행 안내와 10,001행 거부, 중단과 10초 시간 초과 뒤의 수동·자동 갱신도 확인합니다. `tests/bi-refresh.test.mjs`는 시계 변경, 같은 창에서 겹친 요청, 준비 중인 조회 취소와 늦게 도착한 응답을 검사합니다. `tests/bi-template.cjs`는 저장한 템플릿을 처음 열 때 SQLite가 읽기 잠금을 획득한 뒤 중단을 요청하고, 중단 확인과 같은 매개변수로 재시도하는 과정까지 검사합니다. `crates/stackport-core/tests/sqlite_dataset.rs`는 마스킹한 값의 원래 길이가 달라도 결과 예산이 같은지 확인합니다.

`tests/bi-visuals.cjs`는 같은 마스킹 설정의 Windows 앱에서 SQLite 매출 32행을 21종으로 표시합니다. 원본 SQL 집계와 좌표·구간별 CSV, 사분위수와 이상치, 키보드 다중 선택과 Shift 구간 확장·축소, 공통 필터 교집합, 빈 구간의 원본 0행, 지도와 트리맵의 PNG 및 저장 후 다시 열기를 검사합니다.

`tests/bi-style.cjs`는 마스킹을 적용한 Windows 앱에서 차트 21종의 범례와 격자선을 바꿔도 그룹과 집계가 같은지 검사합니다. 키보드와 마우스로 확인한 툴팁, 집계 행 수, SVG 안의 항목별 제목을 SQLite 집계와 비교하고, 대시보드를 다시 열어 설정 복원을 확인합니다. `tests/bi-chart-geometry.test.mjs`에서는 값이 0이거나 좁은 조각이 연속된 경우의 이름 배치를 검사합니다.

`tests/bi-ranges.cjs`는 큰 정수의 인접한 값, 윤일과 시간대가 다른 날짜, 서버 여러 곳의 조건을 조합합니다. SQLite에서 따로 계산한 합계·행 수·원본 행과 갱신 전후 CSV를 대조하고, 다시 열 때 필터 이름과 방식만 복원되는지 검사합니다.

`tests/bi-pages.cjs`는 페이지 4개와 차트 7개의 순서와 이름, 이동과 복제, 필터 적용 및 새로고침 후 SQL 합계, 현재 페이지 PNG, 저장한 두 버전, F11과 발표 중 자동 전환과 대기를 검사합니다. `tests/bi-fields.cjs`는 숨겨진 페이지의 차트에서 사용하는 계산 필드의 삭제를 막고, 다른 필드를 지워도 기존 차트의 집계가 유지되는지 확인합니다. `crates/stackport-core/tests/dashboards.rs`에서는 스키마 80에서 81로 이관하기 전후의 모든 버전과 백업을 비교하고 차트 48개 저장 및 복원을 확인합니다.

`tests/bi-export.cjs`는 21종 차트의 SVG를 파싱해 도형과 제목, 외부 참조 여부를 확인합니다. 차트 6개가 들어간 대시보드의 A4 가로 PDF 2쪽과 PNG, 지도·상자그림의 XLSX, 서울 지점 필터를 적용한 CSV·XLSX·다크 모드 SVG를 검사합니다. 지점별 합계와 필터 결과는 SQLite에서 별도로 집계해 비교합니다.

`tests/bi-report.cjs`는 같은 마스킹 설정의 Windows 앱에서 3개 탭에 각각 차트 2개, 1개, 5개를 배치합니다. 현재 탭, 전체, 떨어진 두 탭, 오류 후 다시 선택한 범위를 PDF로 저장합니다. 40자짜리 한글 탭 이름을 포함한 1쪽과 최대 구성인 8개 탭·48개 차트의 16쪽도 출력합니다. 준비 취소와 숨겨진 차트 오류 때 파일이 생기지 않는지도 확인합니다. pypdf를 설치한 환경에서 `python tests/verify-bi-report.py <테스트 폴더>`를 실행하면 PDF 6개(총 27쪽)의 용지 크기와 제목, 차트 순서를 확인하고 차트 합계 70개와 필터 적용 후 행 수를 원본 SQLite에서 계산한 값과 비교합니다.

`tests/bi-fields.cjs`는 단가와 수량으로 주문 금액을 계산하고 월별 매출과 지점별 매출을 SQLite의 `SUM`, `CASE`, `strftime`, `SUM(...) OVER (PARTITION BY ...)` 결과와 비교합니다. 이전 필드 삭제, 새로고침, 공통 필터, 계산 불가 입력, 마스킹, 집계 원본 행, CSV와 저장한 설정도 검사합니다.

**열 통계**(SP-DT-014, SP-DT-015)는 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 결과 표에서 사용할 수 있습니다. 기본 범위는 **현재 페이지**입니다. SQLite와 PostgreSQL에서 행을 선택했다면 **선택한 행**으로 열리고, 페이지 전체와 전환할 수 있습니다. SQL을 다시 실행하지 않고 불러온 값으로 계산합니다.

- **분석할 열**에서 표시 중인 열을 고릅니다. 같은 이름의 열은 위치로 구분합니다. 합계·평균·최솟값·최댓값과 구간별 분포에는 숫자 타입만 사용합니다. 페이지 안에서는 숫자의 원래 십진수 표기를 기준으로 계산하고, 나누어떨어지지 않는 평균은 입력 자릿수보다 소수점 아래 8자리 더 계산한 뒤 반올림합니다. 표시용 자릿수 설정은 계산에 영향을 주지 않습니다.
- NULL과 빈 문자열 비율의 분모는 범위 안의 전체 행 수입니다. 고유값 수와 빈도에서 NULL을 제외하고 빈 문자열과 공백을 구분합니다. 원문이 잘리거나 손실된 값, 크기만 표시되는 SQLite BLOB, 숫자 표기 또는 지수 한도를 넘은 값은 제외 개수를 표시합니다. 문자값은 DB 정렬 규칙을 적용하지 않고 원문으로 구분합니다.
- **값 특성**을 펼치면 중복 값, 문자열 패턴과 숫자 이상치 후보를 확인할 수 있습니다. 숫자가 4개 이상이면 선형 보간으로 구한 사분위수와 사분위 범위의 1.5배를 사용합니다. **비교할 열**을 고르면 두 열을 모두 읽을 수 있는 행에서 관찰한 대응 관계를 표시합니다. 표본에서 일대일로 보이더라도 테이블의 고유 제약 여부는 별도 확인이 필요합니다.
- SQLite 테이블·뷰에서 **조회 조건 전체**를 누르면 마지막으로 적용한 필터를 사용해 해당 열만 새 읽기 전용 트랜잭션에서 집계합니다. 모든 페이지를 포함하며 정렬과 편집 중인 필터는 무시합니다. 다른 연결에서 저장한 변경이 반영될 수 있습니다. 정수 합계는 128비트로 계산하며 실수가 포함되면 근삿값임을 표시합니다. 열 전환과 새로고침은 다시 조회하고, 범위를 바꾸거나 창을 닫으면 기존 요청을 취소합니다. 제한 시간은 10초이며 고유값 수는 25만 개, 고유한 문자열·바이너리의 합계는 16 MiB까지입니다. 한도를 넘으면 필터로 범위를 줄여야 합니다.

SQLite와 PostgreSQL 테이블·뷰의 **열 설정**에서 표시 여부, 왼쪽 고정, 위아래 순서와 64~720px 폭을 조정합니다. 적용한 배치와 이름을 붙인 보기 프로필은 연결·스키마·객체별로 현재 WebView2 프로필에 저장합니다. 다시 열면 배치가 복원되며, 새 열은 기존 설정 뒤에 표시합니다. PostgreSQL은 한 번에 최대 24열을 요청하고 고정 열을 각 열 페이지 앞에 표시합니다. 숨긴 열도 행 식별과 조회 조건에 사용할 수 있고 전체 결과를 내보낼 때는 필터·정렬이 적용된 모든 열을 저장합니다.

보기 프로필에는 타입별 색상과 열별 숫자·날짜 표시 형식도 저장합니다. PostgreSQL은 서버가 보고한 타입을 사용하고 SQLite는 값의 저장 타입과 선언된 열 타입을 함께 참고합니다. 숫자 표시는 천 단위로 구분하고, 소수 자릿수를 0~20으로 지정하면 절댓값 기준으로 반올림합니다. 자릿수를 비우면 소수 자릿수를 유지합니다. 날짜 형식은 ISO 날짜 부분의 순서와 구분자를 바꾸고 시간·소수 초·오프셋을 보존합니다. 다른 날짜 표현은 원래 문자열을 표시합니다. 행 식별, 편집과 내보내기는 원래 값을 사용합니다. [SQLite 날짜 저장 형식](https://sqlite.org/datatype3.html#date_and_time_datatype) [PostgreSQL 날짜 출력](https://www.postgresql.org/docs/18/datatype-datetime.html#DATATYPE-DATETIME-OUTPUT)

SQLite와 PostgreSQL의 테이블·뷰·SQL 결과에서 **행 선택**을 켜면 현재 페이지의 개별 행이나 전체 행을 선택할 수 있습니다. **복사 형식**에서 TSV, CSV, JSON, SQL INSERT 중 하나를 선택하고 **선택한 행 복사**를 누르면 보이는 열만 화면 순서대로 복사합니다. 다시 조회하거나 페이지를 바꾸면 선택이 초기화됩니다. 숫자·날짜의 표시 서식은 제거하고 현재 조회 결과가 보관한 값을 사용합니다. 선택 범위에 잘린 값, 원문을 보존하지 못한 SQLite 값, SQLite BLOB 또는 NUL 문자가 있으면 해당 행과 열을 알리고 복사를 중단합니다. [Clipboard API](https://www.w3.org/TR/clipboard-apis/#dom-clipboard-writetext)

TSV와 CSV는 열 이름 포함과 스프레드시트 수식 보호가 기본으로 켜져 있습니다. 수식처럼 보이는 열 이름이나 텍스트에는 작은따옴표를 덧붙입니다. 원래 텍스트를 StackPort에 다시 붙여넣을 때는 복사 전에 수식 보호를 끌 수 있습니다. 복사한 범위에서 NULL은 따옴표 없는 `\N`, 빈 문자열은 `""`, 실제 문자열 `\N`은 큰따옴표로 감싼 형태입니다. **행 붙여넣기**에서 **StackPort의 NULL과 빈 문자열 복원**을 켜면 두 값을 구분해 미리 볼 수 있습니다. 탭 구분이 기본이며 CSV를 붙여넣을 때는 **붙여넣기 형식**을 CSV로 맞추고 **첫 행에 열 이름이 있음**을 선택합니다.

**JSON · StackPort**는 열 이름, 숫자 표기와 타입을 SQLite 또는 PostgreSQL의 결과 JSON v1 형식으로 보존합니다. **행 붙여넣기**에서 JSON을 선택하면 StackPort 결과와 일반 객체 배열을 읽을 수 있습니다. JSON의 `null`은 SQL NULL로, `""`는 빈 문자열로 저장합니다. 객체에서 속성을 생략하면 DB 기본값이 들어갑니다. TSV·CSV 입력란에서 줄바꿈이 바뀔 수 있으므로 원래 줄바꿈까지 유지하려면 JSON을 사용하세요. SQLite에 정밀 소수를 저장할 때는 문자열 열에 옮기거나 미리보기에서 실수 변환을 검토합니다. SQLite가 선택한 입력 타입을 바꾸면 JSON 붙여넣기 전체를 롤백합니다.

**SQL INSERT**는 원본 DB의 문법으로 작성한 SQL을 클립보드에 복사합니다. 대상 테이블 이름과 PostgreSQL의 스키마 이름은 따로 입력합니다. SQL 결과에서 복사할 때는 대상 테이블을 지정하세요. 앱에서 자동 실행하지 않습니다. 이름이 중복된 열은 별칭을 지정한 뒤 복사할 수 있습니다. 큰 정수와 실수를 보존하기 위해 SQLite 실수는 계산식으로 표현될 수 있습니다. SQL과 JSON 복사 결과는 UTF-8 기준 4 MiB까지 허용하며, 붙여넣기는 100행·64열·256 KiB 이내로 제한됩니다.

SQLite와 PostgreSQL의 **저장된 조건**에서 현재 편집 중인 필터 입력값과 정렬을 로컬 작업 공간에 이름을 붙여 저장합니다. 연결과 스키마·테이블 또는 뷰별로 최대 50개를 보관합니다. PostgreSQL에서는 연결의 호스트·포트·데이터베이스·사용자도 저장 범위에 포함합니다. 조건을 선택해 적용하면 첫 행 페이지로 이동하고 날짜 입력 형식과 정렬 우선순위까지 복원합니다. 객체에 필요한 열이 사라진 경우 적용할 때 해당 열을 표시합니다. 저장된 조건은 확인을 거쳐 갱신하거나 삭제할 수 있고, 연결을 삭제하면 그 연결의 조건도 함께 삭제됩니다. 작업 기록에는 작업 종류, 연결, 프로젝트와 환경을 남깁니다. [SQLite 외래 키의 삭제 처리](https://www.sqlite.org/foreignkeys.html)

PostgreSQL 연결 창의 **이 연결에서 데이터 그리드 편집 허용**을 선택하면 지원되는 셀에 편집 버튼이 표시됩니다. 이 선택은 현재 접속에만 적용됩니다. 테이블의 SELECT 및 UPDATE 권한과 즉시 검증되는 기본 키가 필요합니다. 일반 힙 테이블에서 사용자 트리거, 규칙, 생성 열, 상속·파티션 여부를 확인합니다. 기본 키·고유 키·IDENTITY 열은 조회할 수 있습니다. **열 추가**로 같은 행의 최대 16개 셀을 편집하고, 변경된 열의 이전 값과 새 값을 비교합니다. 편집기는 일반 문자열·숫자·날짜·시간·UUID·JSON·XML 등 지원 타입에서 최대 4,096자의 값을 다루고, 빈 문자열과 NULL을 구분합니다. 기본값을 선택하면 기본값 식을 표시하고 실제 값은 변경을 적용할 때 계산합니다. 편집 창이나 앱을 닫을 때 미적용 변경을 버릴지 확인합니다. SQL 편집기의 읽기 전용 조회 모드는 읽기 전용 트랜잭션에서 실행합니다. [PostgreSQL UPDATE](https://www.postgresql.org/docs/18/sql-update.html)

PostgreSQL의 **선택한 행 편집**은 같은 편집 허용 연결에서 현재 페이지의 2~100행을 다룹니다. 행당 16개, 전체 256개 셀까지 각각 값을 바꾸거나 같은 열을 한 값으로 채울 수 있습니다. 편집할 열을 열 때 현재 값을 읽고, 4,096자를 넘는 셀은 읽기 전용으로 표시합니다. 변경 전후를 행별로 확인한 뒤 기본 키와 `ctid`·`xmin`이 일치하는 행에 한 트랜잭션으로 반영합니다. PostgreSQL이 미리보기에서 변환한 값이 저장되므로 `now` 같은 상대 입력은 미리보기의 시각으로 확정됩니다. 서버 기본값은 적용 시 계산합니다. 다른 연결의 수정, 권한·행 수준 보안 또는 제약조건 위반이 있으면 전체를 롤백합니다. 커밋 결과가 불명확하면 다시 연결해 현재 데이터를 확인하도록 표시합니다. [PostgreSQL 시스템 열](https://www.postgresql.org/docs/18/ddl-system-columns.html) [PostgreSQL 잠금](https://www.postgresql.org/docs/18/explicit-locking.html)

같은 연결에서 **행 추가**와 **행 삭제**도 사용할 수 있습니다. 테이블의 SELECT 권한과 해당 작업의 INSERT 또는 DELETE 권한을 확인합니다. 행 추가는 서버에서 입력 타입을 검증한 뒤 명시적 NULL, 빈 문자열, 숫자, 생략한 열의 기본값을 미리 보여줍니다. 기본값과 IDENTITY 값은 적용할 때 서버가 계산합니다. 저장 후 그리드에서 실제 값을 펼쳐 볼 수 있습니다. 삭제는 기본 키와 `ctid`·`xmin`을 함께 확인하므로 미리보기 뒤 갱신된 행은 삭제하지 않습니다. 연쇄 변경을 일으키는 외래 키가 있는 테이블은 그리드 삭제를 차단하며, 서버의 행 수준 보안과 제약조건도 적용됩니다. 운영 환경은 별도 `PROD` 입력이 필요합니다. [PostgreSQL INSERT](https://www.postgresql.org/docs/18/sql-insert.html) [PostgreSQL 트랜잭션 격리](https://www.postgresql.org/docs/18/transaction-iso.html)

**행 붙여넣기**는 같은 편집 허용 연결에서 SELECT와 INSERT 권한이 있는 지원 테이블에 여러 행을 추가합니다. SQLite와 같이 TSV·CSV 범위나 JSON 데이터를 최대 100행·64열·256 KiB까지 붙여넣고 제목 또는 직접 선택한 대상 열로 매핑합니다. 빈 문자열, NULL, 생략한 값을 구분합니다. PostgreSQL이 대상 열의 타입으로 입력값을 변환하고, 미리보기에서 확인한 값을 서버 형식으로 보관해 한 번의 다중 행 `INSERT`에 전달합니다. `now` 같은 상대 입력도 미리보기에서 확정한 시각을 저장하고, 생략한 열의 기본값과 IDENTITY 값은 적용할 때 계산합니다. 권한·행 수준 보안·제약조건에 걸리면 그 트랜잭션의 행 전체가 롤백됩니다. 커밋 결과가 불명확하면 다시 연결해 실제 데이터를 확인하도록 안내합니다. [PostgreSQL INSERT](https://www.postgresql.org/docs/18/sql-insert.html) [PostgreSQL 행 수준 보안](https://www.postgresql.org/docs/18/ddl-rowsecurity.html)

SQLite와 PostgreSQL에서 여러 행을 추가할 수 있는 테이블의 **파일 가져오기**로 CSV·TSV·TXT를 읽습니다. 자동 인코딩은 UTF-8 또는 BOM이 있는 UTF-16을 사용합니다. UTF-16 LE·BE, 한국어 Windows-949와 Windows-1252도 선택할 수 있습니다. 쉼표·탭·세미콜론·세로줄 중 파일에 맞는 구분자를 제안하고, 여러 방식으로 읽을 수 있으면 직접 선택하도록 요청합니다. 따옴표 안의 구분자·줄바꿈·겹따옴표를 처리하며, 같은 열 수를 가진 레코드를 요구합니다. 가져올 파일과 디코딩한 텍스트는 각각 최대 4 MiB이며 데이터 1,000행·64열까지 읽습니다. [RFC 4180](https://www.rfc-editor.org/rfc/rfc4180) [WHATWG 인코딩](https://encoding.spec.whatwg.org/#names-and-labels)

첫 레코드를 열 이름으로 쓰거나 열의 위치로 대상 열을 제안합니다. 매핑 화면에 값에서 추정한 원본 형식과 예시를 표시합니다. 이 추정은 참고용이며 사용자가 대상과 빈 셀 정책을 정합니다. **StackPort의 NULL과 빈 문자열 복원**을 켜면 따옴표 없는 `\N`을 NULL로, 따옴표로 감싼 빈 값을 빈 문자열로 읽습니다. 파일 미리보기에는 처음 25행과 전체 추가 예정 건수를 표시합니다. 승인 전에 전체 행의 형식을 검증하고, PostgreSQL의 서버 변환은 같은 읽기 트랜잭션에서 나눠 실행합니다. 적용은 선택한 기존 테이블에 한 트랜잭션으로 추가합니다. 제약조건, 중복 키, 행 수준 보안에서 거절되면 모두 롤백합니다. 운영 환경은 `PROD` 입력을 요구합니다. 작업 기록에는 대상 테이블·결과·추가 행 수를 남기며 파일 이름·경로와 원본 값은 기록에서 제외합니다. [PostgreSQL 매개변수 상한](https://www.postgresql.org/docs/18/limits.html)

**SQLite에서 전송**은 그리드 편집을 허용한 PostgreSQL 연결의 일반 테이블에서 엽니다. 등록된 SQLite 연결의 일반 테이블이나 뷰를 원본으로 선택하고, 열을 매핑하며 **SQLite 행 범위**에서 조건을 적용합니다. 미리보기는 SQLite 읽기 스냅샷에서 조건에 맞는 최대 1,000행, 매핑 열 최대 64개, 키·값 최대 4 MiB를 읽습니다. 전체 행을 검사하며 처음 25행의 변환된 값을 표시합니다.

**전송 프로필 저장**은 기존 테이블에 추가하거나 새 테이블을 만드는 설정을 작업 공간에 보관합니다. 원본 연결과 객체 이름, 행 범위, 열 매핑, 대상 이름, 새 열 타입과 기본 키 선택, 충돌 시 전체 취소 정책이 포함됩니다. 대상 PostgreSQL 스키마의 **저장된 SQLite 전송**에서 설정을 열거나 삭제할 수 있습니다. 저장한 필터의 입력값은 함께 보관되며, 암호와 미리보기 데이터 및 승인은 저장하지 않습니다. 설정을 열면 현재 연결과 열을 확인한 후 새 미리보기를 만들어야 하며 운영 대상에는 다시 `PROD`를 입력합니다. 이미 생성한 테이블 이름은 같은 스키마에서 새 테이블로 사용할 수 없으므로 다른 이름을 입력해야 합니다. 저장한 프로필은 수동으로 실행합니다.

SQLite 저장 타입을 기준으로 PostgreSQL 정수·유한 실수·숫자·문자열·바이너리와 0/1의 불리언, 십진수 문자열, YYYY-MM-DD 날짜, UUID 및 원문 JSON 매핑을 지원합니다. 정수 범위, 숫자 반올림, 문자열 길이, 인코딩, NULL 제한과 지원하지 않는 형식은 승인 전에 문제로 표시합니다. 열의 값은 최대 4,096자이며 바이너리는 HEX 표현 기준 최대 2,047바이트입니다. 대상에서 생성하는 ID와 일반적인 시퀀스 기본값 열은 서버가 발급합니다. 매핑하지 않은 열에는 대상 기본값을 사용합니다. [SQLite 저장 타입](https://www.sqlite.org/datatype3.html) · [PostgreSQL 숫자 타입](https://www.postgresql.org/docs/18/datatype-numeric.html) · [PostgreSQL JSON 타입](https://www.postgresql.org/docs/18/datatype-json.html)

사용자가 승인한 스냅샷의 값만 기존 테이블에 추가합니다. 운영 대상에는 PROD 확인이 필요합니다. PostgreSQL 트랜잭션에서 적용 건수와 반환된 매핑 값의 타입 및 바이너리 내용을 미리보기와 대조한 뒤 커밋합니다. 제약 오류나 검증 실패가 발생하면 해당 작업의 삽입을 롤백합니다. 서버가 발급한 시퀀스 값은 롤백 후에도 건너뛸 수 있습니다. 작업 기록에는 대상 테이블과 처리 건수를 남깁니다. [PostgreSQL RETURNING](https://www.postgresql.org/docs/18/dml-returning.html) · [PostgreSQL 시퀀스와 숫자 타입](https://www.postgresql.org/docs/18/datatype-numeric.html)

**SQLite에서 테이블 만들기**는 그리드 편집을 허용한 PostgreSQL 연결에서 대상 스키마를 선택한 뒤 사용합니다. 새 테이블 이름과 포함할 열, 대상 열 이름과 타입을 지정하면 **전송 미리보기**에 생성 SQL과 변환 값이 표시됩니다. 타입 자동 선택은 조건에 맞는 SQLite 행의 실제 저장 타입을 기준으로 하며, NULL만 있거나 결과가 비어 있으면 선언된 타입을 참고합니다. 타입이 섞여 호환되지 않으면 열이나 범위를 다시 선택할 수 있습니다. 포함한 열의 NOT NULL과 선택한 원본 기본 키의 열·순서를 반영합니다. 결과가 0행일 때는 구조만 생성할 수 있습니다. [PostgreSQL CREATE TABLE](https://www.postgresql.org/docs/18/sql-createtable.html)

**수동 이전에 참고할 SQLite 원본 SQL**에서 원본 테이블 또는 뷰 정의와 인덱스·트리거의 SQL을 확인합니다. 원본의 외래 키, UNIQUE·CHECK, 기본값, 정렬 규칙, 인덱스, 자동 번호 및 생성식은 이 정의를 참고해 별도로 적용합니다. 생성 열을 선택하면 현재 값이 일반 열로 복사되며, 뷰는 현재 조회 결과를 일반 테이블로 복사합니다.

PostgreSQL 대상 스키마의 USAGE·CREATE 권한과 객체 이름 충돌을 미리보기와 적용 시점에 검사합니다. 테이블 생성, 열·기본 키 대조, 삽입, 저장된 값과 행 수 검증을 한 트랜잭션에서 수행하고, 적용 실패 시 생성과 삽입을 함께 롤백합니다. PostgreSQL 식별자 길이 한도는 서버에서 읽습니다. [PostgreSQL 트랜잭션](https://www.postgresql.org/docs/18/tutorial-transactions.html) · [PostgreSQL 식별자](https://www.postgresql.org/docs/18/sql-syntax-lexical.html)

JSON 가져오기는 일반 객체 배열과 StackPort의 SQLite·PostgreSQL 결과 JSON 버전 1을 지원합니다. 같은 1,000행·64열·4 MiB 한도를 적용합니다. 객체 배열의 속성 이름으로 열을 제안하고, 중복 속성 이름을 발견하면 해당 레코드를 표시합니다. 결과 JSON의 열 이름과 순서를 그대로 두므로 이름이 겹치는 열도 위치별로 매핑할 수 있습니다. 속성이 빠진 값은 대상의 기본값을 사용하고, 명시적 `null`과 빈 문자열을 구분합니다. 숫자 토큰과 중첩 객체·배열의 원문을 JavaScript 숫자로 변환하지 않고 전달합니다. PostgreSQL 열은 서버의 대상 타입으로 검증합니다. [RFC 8259](https://www.rfc-editor.org/rfc/rfc8259)

SQLite의 **원본 형식 유지**는 64비트 정수, 내보낸 실수, 불리언의 정수 표현과 BLOB을 각각의 저장 타입으로 넘깁니다. 일반 JSON의 소수와 64비트 범위를 넘는 정수는 원문을 문자열로 보존하며, 필요한 열은 직접 실수나 정수 입력으로 바꿀 수 있습니다. SQLite가 선택한 타입이나 값을 바꾸면 전체를 롤백합니다. StackPort 결과 JSON의 BLOB·`bytea`는 바이트로 복원할 수 있습니다. SQLite BLOB은 셀당 2,048바이트까지 지원하며 PostgreSQL은 서버에서 표시한 값의 미리보기 길이 제한을 적용합니다. [PostgreSQL 바이너리 타입](https://www.postgresql.org/docs/18/datatype-binary.html)

XML 가져오기는 선택한 레코드 경로의 요소를 행으로 읽고, 속성(`@`)과 바로 아래 요소를 열에 매핑합니다. 이름은 네임스페이스 URI와 로컬 이름으로 구분합니다. 빠진 요소는 DB 기본값, 빈 요소는 빈 문자열, 참 값의 `xsi:nil`은 SQL NULL로 처리합니다. 하위 요소나 데이터 속성을 가진 셀은 XML로 직렬화해 전달합니다. 같은 이름의 하위 요소가 한 레코드에서 반복되면 행과 요소를 표시하고 경로를 다시 선택할 수 있습니다. DTD와 처리 지시문은 파싱 전에 거절합니다. XML도 1,000행·64열·4 MiB 한도와 대상 타입 검증을 적용하며, 문자 인코딩은 파일 설정에서 선택합니다. [XML 1.0](https://www.w3.org/TR/xml/) · [XML 네임스페이스](https://www.w3.org/TR/xml-names/) · [`xsi:nil`](https://www.w3.org/TR/xmlschema11-1/#xsi_nil)

PostgreSQL 그리드 **원본 열기**는 상속 자식이 없는 일반 힙 테이블의 긴 텍스트·가변 길이 문자·JSON·JSONB·XML과 `bytea` 셀에서 사용할 수 있습니다. 텍스트는 4,096자, 바이너리는 4,096바이트씩 텍스트 또는 HEX로 확인합니다. **전체 값 저장**은 하나의 읽기 전용 스냅샷에서 순차 조회해 텍스트는 UTF-8, `bytea`는 원본 바이트로 기록합니다. 행 버전과 SELECT 및 행 수준 보안 정책을 다시 확인하며 행이 바뀌면 그리드 재조회를 안내합니다. 읽기가 끝난 뒤 새 파일을 게시하고 작업 기록에는 셀 내용과 파일 경로를 포함하지 않습니다. [PostgreSQL 행 버전 시스템 열](https://www.postgresql.org/docs/18/ddl-system-columns.html) · [바이너리 부분 조회](https://www.postgresql.org/docs/18/functions-binarystring.html)

원본 창에서 JSON·JSONB 들여쓰기와 XML 구조는 요청할 때 최대 256 KiB를 읽습니다. JSON 보기에는 PostgreSQL이 반환한 숫자 토큰과 키를 그대로 표시합니다. XML은 노드와 속성을 텍스트로 렌더링합니다. DTD·처리 지시문이 있거나 구조 한도를 넘으면 원문으로 돌아갑니다. `bytea`는 1 MiB 이하이고 폭과 높이가 각각 2,048픽셀 이하인 정적 PNG를 미리 볼 수 있습니다. 미리보기에서 메타데이터를 제외하고 **전체 값 저장**에서는 실제 셀 바이트를 그대로 기록합니다. [PostgreSQL JSON·JSONB 타입](https://www.postgresql.org/docs/18/datatype-json.html) · [PNG 형식](https://www.w3.org/TR/png-3/)

**변경 적용**은 5분 이내의 미리보기를 한 번 사용합니다. 운영 연결에서는 `PROD`를 입력해야 합니다. 쓰기 트랜잭션은 테이블 구조와 권한을 확인하고 기본 키로 행을 고정한 뒤 행 버전을 확인합니다. 선택한 셀을 한 UPDATE로 적용하고 반환된 값들을 확인한 뒤 커밋합니다. 다른 연결이 선택한 행을 수정했거나 서버가 타입·제약조건·권한을 거부하면 행의 변경 전체가 롤백됩니다. 커밋 확인 응답이 돌아오지 않으면 재접속해 현재 값을 확인하도록 표시합니다. 작업 기록에는 연결·환경·변경 결과를 남깁니다. [PostgreSQL 시스템 열](https://www.postgresql.org/docs/18/ddl-system-columns.html) · [트랜잭션](https://www.postgresql.org/docs/18/tutorial-transactions.html)

객체의 **데이터**와 **구조**를 오갈 수 있습니다. 구조에서 현재 역할의 객체 권한과 행 수준 보안 상태를 확인하고, 열의 기본값·생성 식·정렬 규칙, 제약조건, 인덱스, 트리거, 파티션을 열어 봅니다. 선택한 항목만 읽기 전용 스냅샷으로 조회하며 목록은 32개씩 표시합니다. 현재 역할에 스키마 `USAGE`와 대상 `SELECT` 권한이 있으면 외래 키의 참조 대상이나 하위 파티션의 구조로 이동할 수 있습니다. [PostgreSQL 권한 검사 함수](https://www.postgresql.org/docs/18/functions-info.html) · [PostgreSQL 열 카탈로그](https://www.postgresql.org/docs/16/catalog-pg-attribute.html)

**객체 검색**은 연결한 데이터베이스의 사용자 스키마 전체 또는 선택한 스키마에서 테이블·파티션 테이블·뷰·구체화 뷰를 찾습니다. 이름·열 이름·객체와 열의 주석·SQL 정의를 대소문자 구분 없이 검색하고, 검색어 없이 객체 종류만 선택할 수도 있습니다. SQL 정의 검색에는 뷰 본문, 열의 기본값과 생성 식, 제약조건·인덱스·트리거·파티션 정의가 포함됩니다. 결과는 현재 역할에 `USAGE`와 `SELECT`가 있는 객체를 40개씩 표시하며, 일치한 항목의 구조로 이동합니다. [PostgreSQL 객체 카탈로그](https://www.postgresql.org/docs/18/catalog-pg-class.html) · [PostgreSQL 시스템 정보 함수](https://www.postgresql.org/docs/18/functions-info.html)

객체 탐색에서 스키마를 선택하고 **관계도**를 열면 읽기 전용 스냅샷에서 해당 스키마의 테이블과 외래 키로 직접 연결된 다른 스키마의 테이블을 가져옵니다. 양쪽 끝에 스키마 `USAGE`와 테이블 `SELECT`가 있는 관계를 표시합니다. 복합 키는 선언 순서대로 열을 대응시키고, 자기 참조도 표시합니다. 다른 스키마의 테이블에 표시되는 관계는 처음 선택한 스키마에 닿는 관계입니다. 목록을 검색하거나 캔버스에서 테이블을 선택하고 **테이블 열기**로 기존 데이터 그리드에 이동합니다. 테이블 150개, 열 16,000개, 외래 키 열 대응 4,000개까지 읽으며, 한도를 넘으면 관계도에 오류를 표시합니다. [PostgreSQL 제약조건 카탈로그](https://www.postgresql.org/docs/18/catalog-pg-constraint.html)

**DB 백업**, **스키마 백업**, **테이블 백업**에서 전체 DB·선택한 스키마·일반 테이블과 구조만·데이터만·둘 다를 지정합니다. 파티션 테이블과 하위 테이블을 함께 백업하려면 해당 스키마 또는 전체 DB를 선택합니다. 개별 스키마와 테이블의 아카이브를 복원할 때 대상에 참조 객체가 필요할 수 있습니다. 원본 역할에 해당 범위를 덤프할 권한이 필요하며 운영 연결에서는 암호와 함께 `PROD`를 입력합니다. [pg_dump 옵션과 선택 범위](https://www.postgresql.org/docs/18/app-pgdump.html)

Windows의 PostgreSQL 설치 폴더에서 서버 주 버전 이상인 같은 버전의 `pg_dump.exe`와 `pg_restore.exe`를 찾습니다. 별도로 설치한 도구는 앱을 시작하기 전에 `STACKPORT_POSTGRES_TOOLS_DIR`에 신뢰할 수 있는 절대 `bin` 경로를 지정할 수 있습니다. 연결 프로필의 서버 이름으로 TLS 인증서를 검증하고 실행 중인 SSH 터널 경로를 유지합니다. 프로필에 PEM CA를 지정하면 해당 파일을 사용하고, 그 밖에는 16 이상 도구의 TLS 라이브러리 신뢰 저장소를 사용합니다. 새로 입력한 암호는 자식 프로세스의 메모리에 전달합니다. [libpq TLS 연결 옵션](https://www.postgresql.org/docs/18/libpq-connect.html) · [libpq 환경 변수](https://www.postgresql.org/docs/18/libpq-envars.html)

압축 `.backup` 파일은 지정 폴더의 임시 파일에 생성합니다. `pg_restore`로 아카이브를 SQL로 읽고 SHA-256을 계산한 경우에만 새 이름으로 게시합니다. 연결이 끊기거나 작업을 취소하거나 30분을 넘기면 도구 실행을 중단합니다. 화면의 **아카이브 검사 통과**는 아카이브를 읽어 SQL로 변환한 결과입니다. [pg_restore](https://www.postgresql.org/docs/18/app-pgrestore.html)

**작업 기록 → 백업 실행**에서 성공한 PostgreSQL 기록의 **SQL로 변환**을 누르거나 **백업 SQL 변환**에서 PostgreSQL 커스텀 아카이브를 선택합니다. 구조와 데이터, 구조만, 데이터만 중 변환 범위를 지정합니다. 설치된 `pg_restore`로 로컬에서 `psql`용 `.sql`을 생성합니다. 변환은 DB 연결 없이 진행하며, 이력에서 선택한 파일은 기록의 SHA-256과 먼저 대조합니다. 스크립트에는 선택 범위의 원래 소유자와 권한 명령도 포함될 수 있습니다. [pg_restore 옵션](https://www.postgresql.org/docs/18/app-pgrestore.html)

생성한 바이트 수를 표시하며 저장을 시작하기 전까지 변환을 중단할 수 있습니다. 동일 폴더의 임시 파일에 SQL을 작성한 뒤 새 이름으로 저장하며, 기존 경로가 있으면 덮어쓰기 없이 실패합니다. 결과에서 원본과 SQL 파일의 SHA-256 및 사용한 도구 버전을 확인합니다.

PostgreSQL **SQL 편집기 → SQL 파일 실행**은 UTF-8 `.sql`을 디스크에서 읽어 대상 DB의 실행 전용 TLS 연결로 보냅니다. 열려 있는 작업 공간의 SSH 터널을 사용하며 암호 또는 저장한 암호로 다시 인증합니다. 파일 전체를 편집기에 올리지 않고 문장당 주석을 포함한 8 MiB까지 읽으며, PostgreSQL 덤프의 텍스트 `COPY … FROM stdin` 데이터는 행이 여러 버퍼에 걸쳐 있어도 이어서 전송합니다. 문장을 전송하기 전에 연결의 UTF-8과 표준 문자열 설정을 확인합니다. 변환된 덤프의 `\restrict`·`\unrestrict`는 경계 키를 검사하며, 다른 psql 메타 명령과 파일 안에서 트랜잭션을 제어하는 문장은 실행 오류로 표시합니다. [PostgreSQL COPY 텍스트 형식](https://www.postgresql.org/docs/18/sql-copy.html) · [psql 덤프의 restrict 경계](https://www.postgresql.org/docs/18/app-psql.html)

읽은 바이트 기준 진행률과 처리한 문장 수를 표시합니다. 파일 전체를 하나의 트랜잭션에서 실행하고, 오류나 중단 뒤 서버에서 `ROLLBACK`을 확인하면 대상과 파일을 다시 확인해 처음부터 실행할 수 있습니다. `COMMIT`이나 `ROLLBACK` 응답이 유실되면 결과 확인이 필요하다고 표시합니다. 시퀀스 값과 외부 시스템에 대한 함수의 효과는 PostgreSQL 트랜잭션과 별개로 확인하세요. 실행 기록에는 대상 프로젝트·연결과 상태를 남깁니다. [PostgreSQL ROLLBACK](https://www.postgresql.org/docs/18/sql-rollback.html)

연결 화면의 **백업 복원**에서 `pg_dump` 커스텀 아카이브와 현재 서버에 새로 만들 DB 이름을 지정합니다. 미리보기는 현재 역할의 `CREATEDB` 권한, 이름 충돌과 서버 버전을 확인한 뒤 백업의 출처 DB, 도구 버전, 목차와 SHA-256을 표시합니다. 대상 서버 주 버전은 원본 서버와 덤프 도구의 주 버전 이상이어야 합니다. 미리보기 때 로컬 임시 사본을 만들어 복원에 사용하고, 5분이 지나거나 확인을 취소하면 사본을 닫습니다. 아카이브의 SQL은 현재 역할의 권한으로 실행되므로 출처 확인과 새 DB 이름을 입력해야 합니다. 운영 연결에서는 암호와 `PROD`도 다시 입력합니다. [pg_dump 버전 호환성](https://www.postgresql.org/docs/18/app-pgdump.html) · [pg_restore의 신뢰 경계](https://www.postgresql.org/docs/18/app-pgrestore.html)

앱은 `template0`에서 고유한 이름의 임시 DB를 만들고 `PUBLIC`의 `CONNECT` 권한을 회수합니다. `pg_restore`가 객체와 데이터를 단일 트랜잭션으로 복원한 뒤에만 확인한 최종 이름을 부여합니다. 이때 PostgreSQL이 이름 충돌을 검사합니다. 복원 역할이 객체를 소유하고 대상의 권한과 기본 테이블스페이스를 사용합니다. 의존성 오류로 트랜잭션이 실패하면 롤백된 임시 DB의 이름을 알려 주며, 연결이 끊기거나 중단 요청과 커밋이 겹친 경우 대상 상태를 다시 확인하도록 안내합니다. 성공 후 TLS로 다시 연결해 사용자 테이블 수를 읽고, 작업 기록에 새 DB 이름과 결과를 남깁니다. Windows 테스트는 앱이 만든 백업을 새 DB에 복원하고 행 값·복합 외래 키·롤백을 확인합니다. 테스트 도구 경로는 `STACKPORT_POSTGRES_TOOLS_DIR`로 지정합니다. [CREATE DATABASE](https://www.postgresql.org/docs/18/sql-createdatabase.html) · [pg_restore 트랜잭션과 옵션](https://www.postgresql.org/docs/18/app-pgrestore.html)

**서버 모니터**는 현재 데이터베이스에 독립적인 TLS 연결을 엽니다. 기본값은 읽기 전용입니다. 암호와 운영 환경 확인을 다시 입력하며 작업 공간이 사용 중인 SSH 터널을 그대로 경유합니다. 작업 공간 연결이 종료되면 모니터 연결도 닫힙니다. 현재 DB 세션을 50개씩 읽고, 실행 중·잠금 대기·느린 실행·열린 트랜잭션 대기로 필터링합니다. 잠금 대기에는 차단 PID가 표시되며 느린 실행의 기준 시간은 1~3600초에서 설정합니다. 현재 역할이 볼 수 있는 실행 SQL을 펼쳐 확인할 수 있습니다. 서버 가동 시간, DB 백엔드 수, 서버 연결 한도, 커밋·롤백, 블록 읽기·버퍼 캐시 적중, 임시 파일 기록, 교착 상태와 통계 초기화 시각을 표시합니다. 수동으로 새로 고치거나 모니터가 표시되는 동안 5초 간격으로 조회할 수 있습니다. [PostgreSQL 활동·통계 조회](https://www.postgresql.org/docs/14/monitoring-stats.html) · [PostgreSQL 잠금 차단 PID](https://www.postgresql.org/docs/14/functions-info.html)

연결 창의 **명령 제어 허용**을 켜면 같은 데이터베이스에 같은 일반 역할로 로그인한 외부 클라이언트 세션을 제어할 수 있습니다. 작업 공간과 모니터 자체, 앱 이름이 StackPort로 시작하는 세션, 슈퍼유저는 제외합니다. 서버의 역할 및 함수 실행 권한을 확인하며 실행 중인 문장에는 **쿼리 취소**, 연결을 끊을 수 있는 세션에는 **세션 종료**를 표시합니다. 세션을 종료하면 커밋하지 않은 변경은 롤백됩니다.

대상 PID를 입력하세요. 운영 환경에서는 `PROD`도 입력합니다. 확인하는 동안 자동 갱신을 멈춥니다. 확인은 한 번만 유효하며 60초가 지나거나 목록을 다시 읽으면 만료됩니다. [서버에 신호를 보내기](https://www.postgresql.org/docs/current/functions-admin.html#FUNCTIONS-ADMIN-SIGNAL) 직전 백엔드 시작 시각, 쿼리 및 트랜잭션 시작 시각, 상태 변경 시각과 역할을 다시 확인합니다. 신호 전송 후 세션 또는 원래 쿼리가 여전히 보이는지 확인하며 응답 유실과 종료 미확인을 따로 안내합니다. 감사 기록에 실행 SQL은 저장하지 않습니다.

모니터의 **누적 쿼리**는 `pg_stat_statements`가 설치되고 사전 로드된 현재 DB의 통계를 40개씩 조회합니다. 최대 실행 시간 하한을 적용하거나 현재 역할로 한정할 수 있고, 호출 횟수·평균·최대·누적 실행 시간으로 정렬합니다. 처리 행 수, 공유·임시 블록과 전체 통계 초기화 시각을 함께 표시합니다. 확장 소유 뷰가 다른 스키마에 설치되어 있어도 해당 위치를 찾아 읽습니다. 다른 역할의 SQL이나 쿼리 ID는 PostgreSQL이 현재 역할에 허용한 경우에만 반환합니다. 확장 설치, 사전 로드, 권한과 뷰 호환성 상태는 누적 쿼리 화면에 표시합니다. [PostgreSQL 누적 쿼리 통계](https://www.postgresql.org/docs/18/pgstatstatements.html)

서버에서 가져온 뷰의 조회 정의, 인덱스와 트리거의 생성 SQL, 열·제약조건·파티션의 정의 일부를 복사하거나 새 UTF-8 SQL 파일로 저장합니다. 정의가 16,384자를 넘으면 앞부분을 표시합니다. 복사와 저장은 화면에서 전체를 확인할 수 있는 정의에 제공됩니다. [PostgreSQL 정의 조회 함수](https://www.postgresql.org/docs/18/functions-info.html)

PostgreSQL에서 **SQL 편집기**를 선택하거나 객체의 **SQL로 열기**를 눌러 SQL을 작성합니다. 연결별 탭과 UTF-8 파일을 지원하며 파일을 저장할 때 BOM과 LF·CRLF를 유지합니다. **읽기 전용 조회**에서는 `Ctrl+Enter`로 선택한 SQL 또는 문서의 단일 문장을 실행하고, **SQL 스크립트**에서는 같은 단축키로 선택 영역 또는 문서 전체를 실행합니다. `Ctrl+Shift+Enter`는 두 모드에서 커서가 속한 문장을 실행합니다. 달러 인용 문자열, 이스케이프 문자열, 중첩 블록 주석과 SQL 루틴의 `BEGIN ATOMIC` 본문 안의 세미콜론을 문장 경계에서 제외합니다. 서버 오류에 위치가 있으면 편집기에서 이동할 수 있습니다. [PostgreSQL SQL 문법](https://www.postgresql.org/docs/18/sql-syntax-lexical.html) · [PostgreSQL SQL 함수 본문](https://www.postgresql.org/docs/18/sql-createfunction.html)

**읽기 전용 조회**는 단일 조회를 읽기 전용 트랜잭션에서 실행한 뒤 롤백하고 세션 상태를 정리합니다. 연결당 한 실행이 진행되며 서버의 기본 문장 제한은 8초입니다. 취소는 기존 연결과 같은 검증 TLS 경로를 사용하고 실행 중인 쿼리가 서버 중단을 반환하면 확인 상태를 표시합니다. 연결을 다시 열어야 하는 경우에도 작성 중인 SQL 탭은 메모리에 유지합니다. 조회 결과는 최대 100행·24열로 가져오고, 25행씩 다시 실행 없이 표시합니다. 마지막으로 실행한 최대 네 탭의 결과를 현재 작업 공간에서 유지합니다. [PostgreSQL 확장 프로토콜과 취소](https://www.postgresql.org/docs/18/protocol-flow.html) · [PostgreSQL 트랜잭션 모드](https://www.postgresql.org/docs/18/sql-set-transaction.html)

**SQL 스크립트**는 현재 연결 계정의 권한으로 최대 100개 문장을 순서대로 실행합니다. 자동 커밋을 켜면 명시적 트랜잭션 밖에서 성공한 문장마다 커밋합니다. 끄면 첫 문장 앞에 트랜잭션을 열고, 스크립트의 `COMMIT`으로 작성한 변경을 저장합니다. `BEGIN`, `ROLLBACK`과 저장점을 스크립트 안에서 사용할 수 있습니다. 오류가 발생하면 이후 문장의 실행을 중단하고 앞선 문장의 결과를 유지합니다. 한 번의 실행은 최대 45초이며, 종료 시 열린 트랜잭션을 롤백하고 임시 객체와 세션 설정을 정리합니다. 정리 여부가 불확실하면 연결을 닫고 결과에 표시합니다. 운영 연결에서 실행할 때마다 `PROD`를 입력해야 합니다. 감사 로그에는 실행 결과와 대상 연결만 기록하고 스크립트와 조회 값은 저장하지 않습니다. [PostgreSQL 쿼리 프로토콜](https://www.postgresql.org/docs/18/protocol-flow.html) · [PostgreSQL 세션 정리](https://www.postgresql.org/docs/18/sql-discard.html)

스크립트 결과에서 문장별 시작 줄, 실행 시간, 영향을 받은 행, 조회 결과와 서버 알림을 확인합니다. 조회 미리보기는 문장당 100행·24열과 값당 512자, 전체 그리드 1 MiB를 한도로 표시하며 결과는 끝까지 읽습니다.

**실행 및 저장**에서 새 JSON 경로를 지정하면 선택 영역 또는 문서 전체의 반환 행을 실행 중 임시 파일에 기록합니다. 화면의 미리보기 한도와 별개로 각 문장의 시작 줄, 전체 열과 행, 영향을 받은 행 수를 순서대로 저장합니다. 값은 정확한 문자열 또는 JSON `null`로 기록하고, 매개변수 실행에서 바이너리로 반환된 값은 `binary_hex` 객체로 보존합니다. 행당 파일 입력은 최대 32 MiB이며 실행 제한은 5분입니다. 완료 파일만 원래 경로에 게시합니다. 경로에 기존 파일이 있으면 실행 전에 알리고, 저장 직전에 다른 파일이 생긴 경우에도 그 파일을 보존합니다. 오류나 취소로 파일 저장을 마치지 못한 경우에는 먼저 커밋한 변경이 DB에 남을 수 있습니다. 감사 기록에는 저장 여부와 행 수를 남깁니다.

스크립트의 `$1` 같은 위치 매개변수는 실행 범위에서 먼저 찾아 한 번에 입력받습니다. 같은 번호는 범위 안에서 값을 공유하며, 실제로 사용한 번호의 값만 입력합니다. 값과 NULL을 PostgreSQL의 Bind 메시지로 전달하고 각 문장의 타입은 앞선 문장이 실행된 뒤 서버가 추론합니다. 타입이 모호할 때는 `$1::numeric`처럼 지정할 수 있습니다. 입력 오류가 발생하면 이후 문장을 중단하며, 이미 커밋한 문장을 다시 실행하지 않습니다. 입력값이 서버의 오류나 알림에 포함될 수 있어 매개변수가 있는 실행에서는 오류 코드와 위치를 표시하고 상세 메시지와 알림은 숨깁니다. 쿼리 결과로 반환된 값은 미리보기에 표시됩니다. [PostgreSQL 매개변수 타입 추론](https://www.postgresql.org/docs/18/sql-prepare.html) · [PostgreSQL Bind 메시지](https://www.postgresql.org/docs/18/protocol-message-formats.html)

매개변수를 사용하는 문장의 미리보기는 정수·정밀 소수·날짜·텍스트·JSON 등의 값을 읽으며, 시간대가 있는 타임스탬프는 UTC로 표시합니다. 바이트 배열과 텍스트 변환을 구현하지 않은 결과 타입은 앞부분을 HEX로 표시합니다. 서버에서 문자열로 보고 싶은 값은 조회 열을 `::text`로 지정할 수 있습니다. [PostgreSQL 결과 형식](https://www.postgresql.org/docs/18/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY)

SQLite와 PostgreSQL의 **매개변수 세트**에 이름을 붙여 값을 저장하고, 세트를 불러오거나 갱신·삭제할 수 있습니다. 같은 프로젝트의 같은 엔진과 SQL 실행 범위에서 세트를 표시합니다. PostgreSQL의 읽기 전용 조회에서는 서버가 유추한 매개변수 타입도 확인하며, 스크립트는 별도의 세트 목록을 사용합니다. 기본 세트를 지정하면 다음 입력 창에 일반 값과 NULL을 채웁니다. 숨김 값은 종류와 재입력 표시만 남으며, 값을 다시 입력해야 실행할 수 있습니다. 작업 공간 메타데이터 v19에서 SQL 본문의 식별 해시와 세트를 관리합니다. 프로젝트 복제는 세트를 새 프로젝트에 복사합니다.

MySQL·MariaDB의 읽기 전용 조회와 스크립트, SQL Server의 선택 배치, Oracle의 SQL·PL/SQL, Snowflake의 단일 문장 매개변수 실행에도 세트를 사용할 수 있습니다. 세트는 실행할 문장과 매개변수 목록을 기준으로 찾습니다. MySQL 계열은 인용 구문에 영향을 주는 세션 SQL 모드도 반영하며, 읽기 전용 조회와 스크립트는 각각 세트를 관리합니다. SQL Server·Oracle·Snowflake에서 저장한 정밀 소수는 문자열로 보관해 원래 자릿수를 유지합니다.

조회 SQL에 `$1` 같은 변수가 있으면 PostgreSQL이 추론한 타입을 표시합니다. 타입이 모호한 경우 `$1::numeric`처럼 캐스트를 지정할 수 있습니다. 값은 UTF-8 바인딩으로 전달하므로 숫자의 정밀도를 유지하고, 빈 문자열과 NULL을 구분합니다. 최대 32개 변수에 값당 16 KiB까지 입력할 수 있습니다. 잘못된 값을 서버가 거부하면 입력한 값을 유지해 수정할 수 있으며 앱의 오류 메시지는 원본 값을 표시하지 않습니다. **숨기기**는 입력 필드를 가립니다. 서버가 조회 결과로 반환한 값은 그리드에 표시됩니다. 실행 입력값은 로컬 기록이나 파일에 저장하지 않습니다. [PostgreSQL 매개변수 타입 추론](https://www.postgresql.org/docs/18/sql-prepare.html) · [Parse·Bind 메시지](https://www.postgresql.org/docs/18/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY)

PostgreSQL 편집기의 **실행 계획**은 선택 영역 또는 문서의 단일 조회를 `EXPLAIN`으로 분석해 예상 행과 비용, 계획 수립 시간, 스캔·조인·인덱스 단계를 표시합니다. **실행 분석**을 확인하면 같은 문장을 읽기 전용 트랜잭션에서 실제로 실행해 서버 시간, 루프당 실제 행과 시간, 공유·임시 버퍼 블록 및 정렬 방식을 측정합니다. 분석은 조회 미리보기의 100행 제한을 적용하지 않고, 서버의 8초 문장 제한과 취소 경로를 사용합니다. 루프 합산 시간이 가장 긴 리프와 예상·실제 행 수가 크게 다른 단계에 표시를 붙입니다. 같은 탭에서 단계·텍스트 계획과 이전 조회 결과를 오갈 수 있습니다. 표시 데이터는 계획의 객체 이름과 지표로 한정하며, 최대 2 MiB에서 200단계까지 읽습니다. [PostgreSQL EXPLAIN 옵션](https://www.postgresql.org/docs/18/sql-explain.html) · [PostgreSQL 실행 계획 해석](https://www.postgresql.org/docs/18/using-explain.html)

테이블·뷰 또는 SQL 조회 결과에서 **결과 내보내기**를 눌러 전체 결과를 UTF-8 CSV·JSON으로 저장합니다. 그리드에서 내보낼 때는 적용한 필터 값과 정렬을 그대로 사용해 전체 열과 행을 다시 조회합니다. SQL 편집기는 마지막 실행의 문장 범위를 사용하며, 매개변수 값은 다시 입력합니다. JSON은 열 이름과 PostgreSQL 타입을 순서대로 기록하고 셀을 서버의 전체 텍스트 표현 또는 JSON `null`로 저장합니다. 숫자의 정밀도, 중복 열 이름, NULL과 빈 문자열을 유지합니다. CSV에는 열 이름과 수식 접두사 보호 옵션이 있습니다. CSV의 NULL은 인용되지 않은 `\N`으로 기록합니다. [PostgreSQL 포털과 결과 형식](https://www.postgresql.org/docs/18/protocol-flow.html#PROTOCOL-FLOW-EXT-QUERY)

읽기 전용 조회를 스트리밍하며 기록한 행 수를 표시합니다. 조회와 임시 파일 완료 제한은 5분이며, 한 행에 32 MiB를 초과하는 텍스트가 있으면 오류를 표시합니다. 취소나 조회 오류 시 임시 파일을 정리합니다. 조회가 완료되면 임시 파일을 동기화한 뒤 기존 파일이 없는 경로에만 게시합니다. 성공 기록에는 연결과 작업 종류, 행 수를 남깁니다.

SQLite 연결 헤더의 **객체 검색**에서 현재 파일의 `main` 스키마에 있는 테이블과 뷰를 검색합니다. 객체 이름, 열 이름, 저장된 생성 SQL, 생성 SQL에 남아 있는 줄·블록 주석을 대상으로 하며 테이블이나 뷰만 선택할 수 있습니다. 열 검색은 생성 열과 가상 테이블의 숨김 열을 포함합니다. 참조가 끊어진 뷰 등에서 열 정보를 가져올 수 없으면 나머지 결과와 함께 안내를 표시합니다. 결과는 100개씩 표시하며 데이터, 열 구조 또는 생성 SQL로 이동합니다. [SQLite 스키마 테이블](https://www.sqlite.org/schematab.html) · [SQLite 열 정보](https://www.sqlite.org/pragma.html#pragma_table_xinfo)

SQLite **쿼리 빌더**에서 테이블·뷰와 조인, 조건, 그룹과 정렬을 구성한 뒤 **뷰로 저장**을 선택합니다. 새 뷰를 만들거나 구성한 조회로 기존 뷰를 변경할 수 있습니다. 기존 뷰의 생성 SQL을 참고하면서 새 조회를 구성합니다. `WHERE`와 `HAVING` 조건 값은 지정한 타입으로 뷰 정의에 저장되며 적용 전에 SQL 전체를 보여 줍니다. [SQLite 뷰 생성 구문](https://www.sqlite.org/lang_createview.html)

기존 뷰를 변경할 때는 결과 열의 이름과 순서를 확인하고 기존 트리거를 선언 순서대로 복원합니다. 적용 전에 새 경로로 백업을 만든 뒤 트랜잭션에서 뷰를 적용합니다. 구조가 미리보기 이후 바뀌면 다시 검토해야 하며, 적용한 뷰의 열이나 트리거 검증이 실패하면 변경을 되돌립니다. 운영 연결은 `PROD` 확인을 받습니다. 작업 기록에는 조건 값과 SQL 본문을 저장하지 않습니다.

SQLite 연결 헤더의 **관계도** 또는 명령 팔레트에서 읽기 전용 ERD를 엽니다. 한 번의 SQLite 읽기 스냅샷으로 기본 스키마의 테이블·열·외래 키를 가져옵니다. 캔버스에서 선택한 테이블과 직접 연결된 테이블을 표시하고, 화살표는 외래 키를 선언한 테이블에서 참조 대상으로 향합니다. 복합 외래 키는 하나로 묶고 암시 참조는 대상 기본 키 순서로 해석합니다. 참조 테이블·열을 찾을 수 없거나 암시 참조의 열 수가 맞지 않으면 표시합니다. 테이블 이름 및 관계 유형으로 목록을 좁히고, 확대/축소하거나 **테이블 열기**로 열·인덱스·생성 SQL을 확인합니다. 테이블 512개와 열·외래 키 열 대응 30,000개까지 읽으며 한 페이지에 외래 키 16개를 표시합니다. [SQLite 외래 키](https://www.sqlite.org/foreignkeys.html)

관계도나 명령 팔레트의 **SQLite 데이터 사전**에서 선택한 스키마 객체 또는 기본 스키마의 전체 테이블·뷰를 UTF-8 Markdown, 단일 HTML, Windows PDF 또는 CSV로 저장합니다. 열 유형·기본값·생성 열 특성, 선언된 키와 외래 키 대응, 인덱스와 트리거를 문서화합니다. SQLite에 저장된 생성 SQL을 함께 실으므로 해당 정의의 제약식과 주석을 읽을 수 있습니다. 한 읽기 스냅샷에서 최대 512개 객체의 스키마 메타데이터를 가져와 최대 16 MiB의 새 파일로 저장합니다. 작업 기록에는 연결과 객체 수가 남습니다. [SQLite 스키마](https://www.sqlite.org/fileformat2.html) · [SQLite 메타데이터 PRAGMA](https://www.sqlite.org/pragma.html)

관계도나 명령 팔레트의 **SQLite 스키마 비교**에서 보관되지 않은 프로젝트의 기준·대상 연결을 선택합니다. 각 파일의 독립 읽기 스냅샷에서 기본 스키마의 최대 512개 객체를 읽고, 한쪽에만 있는 객체와 달라진 정의를 보여줍니다. 열·키·인덱스·트리거와 저장된 정의 SQL을 비교합니다. 정의 SQL의 주석과 내부 공백 차이도 표시 범위에 포함됩니다. 기준에만 있는 일반 테이블·뷰의 생성, 대상에만 있는 객체의 삭제, 양쪽에 있는 뷰의 재정의는 복사할 수 있는 SQL 초안으로 제공합니다. [SQLite ALTER TABLE](https://sqlite.org/lang_altertable.html)

**선택한 변경 검토**에서 한 번에 최대 32개의 새 일반 테이블·뷰와 출력 열이 같은 뷰 재정의를 검토합니다. `PROD` 대상에는 직접 확인 입력이 필요합니다. 적용할 때 양쪽 파일과 스키마가 검토와 일치하는지 확인하고, 대상 쓰기 잠금을 얻은 상태에서 새 백업 파일을 생성하고 무결성을 검사합니다. 이어 한 트랜잭션에서 적용한 뒤 선택한 정의·뷰 열·외래 키를 검사합니다. 적용이나 검증에 실패하면 대상 구조를 되돌리고 사전 백업 파일을 보존합니다. 테이블 행 복사와 기존 테이블 변경·삭제는 미리보기의 적용 범위에서 제외됩니다. [SQLite Online Backup API](https://sqlite.org/c3ref/backup_finish.html) · [SQLite PRAGMA](https://sqlite.org/pragma.html)

**데이터 비교**는 SQLite 연결 화면과 명령 팔레트에서 엽니다. 서로 다른 두 SQLite 파일의 일반 테이블을 하나씩 선택합니다. 양쪽에 같은 기본 키가 있으면 자동 선택하며, 이름이 같은 일반 열에서 사용자가 복합 키와 비교할 값 열을 지정할 수 있습니다. 키는 최대 8개이며 각 파일에서 중복과 NULL이 없어야 합니다. SQLite 저장 타입과 값을 함께 비교합니다. 기준·대상 행 범위는 각각 필터를 설정하고 **범위 조건 적용**으로 확정합니다. 한쪽의 필터 범위 밖에 같은 키가 있으면 범위 충돌로 표시하고 변경에서 제외합니다. 테이블마다 최대 20,000행과 비교 키·값 16 MiB, 키를 포함해 최대 64열을 읽습니다. 차이 유형별로 모든 행의 양쪽 값을 탐색할 수 있으며, 화면에는 한 번에 12행의 값이 전달됩니다.

**기준 → 대상**은 추가·수정·삭제 유형을 일괄 선택하거나 행마다 적용과 건너뛰기를 지정합니다. **양방향**은 한쪽에만 있는 행을 반대쪽에 추가하고, 값이 다른 행에 기준 우선·대상 우선 또는 행별 선택을 적용할 수 있습니다. 행별 선택이 일괄 설정에 우선합니다. 양방향 삭제는 행마다 직접 선택합니다. 트리거가 있는 쪽은 값을 비교할 수 있으며 해당 테이블 쓰기는 제한됩니다. 비교에서 제외한 열은 새 행에서 받는 테이블의 기본값을 사용합니다.

변경할 파일마다 추가·수정·삭제 건수, 매개변수 SQL과 백업 경로를 검토합니다. 변경 파일 중 하나가 **PROD**이면 운영 확인이 필요합니다. 비교는 10분간 유효하며 승인한 계획은 한 번 적용할 수 있습니다. 양쪽 파일을 한 작업에서 변경하려면 둘 다 디스크 롤백 저널을 사용해야 합니다. 한 파일만 변경하는 작업은 WAL에서도 실행할 수 있습니다. 쓰기 잠금 아래에서 스냅샷과 파일을 확인하고, 각 파일의 사전 백업을 만든 뒤 한 트랜잭션에서 적용합니다. 제약 위반, 연쇄 변경, 예상과 다른 타입·값·범위를 감지하면 전체 트랜잭션을 되돌립니다. 변경 파일마다 새로 읽은 검증 건수, 비교 열과 범위 여부의 SHA-256, 사전 백업 경로를 표시하고 작업 기록을 남깁니다. [SQLite ATTACH](https://www.sqlite.org/lang_attach.html) · [SQLite 다중 파일 커밋](https://www.sqlite.org/atomiccommit.html#multi_file_commit) · [SQLite 변경 행 수](https://sqlite.org/c3ref/total_changes.html)

공통 작업 공간의 상단에는 현재 프로젝트와 작업 기록, 도구 전환을 배치합니다. 어느 도구에서든 프로젝트 탐색기를 펼치거나 접을 수 있습니다. 탐색기에서 SQLite 연결·객체를 선택하면 데이터베이스 화면이 열리고, 저장된 SSH 연결을 선택하면 해당 연결 설정과 터미널로 이동합니다. 도구 버튼에 초점이 있을 때 좌우 화살표와 Home·End로 이동하고 Enter로 엽니다. 열려 있는 터미널과 RDP 작업 수는 다른 도구에서도 표시합니다. 원격 파일 화면의 연결 표시는 연결할 때의 프로젝트와 서버를 계속 보여줍니다. [PuTTY의 저장된 세션](https://the.earth.li/~sgtatham/putty/latest/htmldoc/Chapter4.html#config-saving) · [Navicat의 객체 탐색](https://www.navicat.com/manual/online_manual/en/navicat_18/win_manual/main_window.html) · [MobaXterm의 세션 관리](https://mobaxterm.mobatek.net/documentation.html)

Windows 상단의 **빠른 연결**은 `Ctrl+Shift+Q`와 명령 팔레트에서도 열립니다. SSH·SFTP·FTP·FTPS·RDP 주소, SQLite 파일의 절대 경로, 지원 DB의 연결 주소를 인식합니다. 주소의 프로토콜이 우선하며, 프로토콜이 없으면 알려진 DB·RDP 포트와 Snowflake 계정 호스트를 판별합니다. 그 밖의 호스트는 SSH로 표시합니다. 현재 프로젝트에 대상과 일치하는 저장 연결이 있으면 이름과 환경을 표시하고 기존 설정으로 엽니다. 새 대상은 도구나 등록 양식에 주소를 채웁니다. DB를 등록하기 위해 새 프로젝트를 만들어도 입력한 주소가 남습니다.

`sftp://user@host:22/remote/folder` 주소로 파일 전용 연결을 준비할 수 있습니다. 호스트 키와 사용자 인증을 확인한 뒤 지정한 원격 폴더를 엽니다. 요청한 폴더를 읽지 못하면 서버의 시작 폴더를 표시한다는 안내가 나옵니다. 두 폴더 모두 열리지 않으면 목록을 비우고 요청한 경로를 주소창에 남겨 수정할 수 있게 합니다. 기존 SSH 터미널은 유지되고, 이전 파일 전용 연결은 새 연결에 성공한 뒤 닫습니다. SSH·SFTP 호스트 이름의 기본 조회에서 키를 받지 못하면 같은 시간 한도 안에서 IPv4와 IPv6를 따로 조회합니다.

`ftp://`, `ftpes://`, `ftps://` 주소는 각각 FTP, 명시적 FTPS, 암시적 FTPS로 연결 창을 엽니다. 주소의 사용자 이름과 시작 폴더를 채우며, 암호와 평문 전송 확인은 연결 창에서 받습니다. 요청한 폴더를 읽지 못하면 연결 메시지를 표시하고 서버의 기본 폴더를 엽니다. [FileZilla의 FTP 주소 형식](https://filezillapro.com/docs/v3/filezilla-pro-cli/how-to-connect-a-server-with-cli/)

DB 주소는 `postgresql://user@host/database`, `mysql://` 또는 `mariadb://`, `sqlserver://`, `oracle://`, `snowflake://account/database`, `redis://host/0` 또는 `rediss://`, `mongodb://host1,host2/database` 또는 `mongodb+srv://`, `sqlite:///`를 지원합니다. Oracle은 `oracle+tcp://`와 `oracle+tcps://`로 전송 방식을 지정할 수 있습니다. MongoDB 사용자 이름은 등록 창의 인증 입력란으로 옮깁니다. 암호, 토큰, URL 옵션은 빠른 연결 주소에서 거절합니다. [PuTTY의 저장 세션 열기](https://the.earth.li/~sgtatham/putty/0.83/htmldoc/Chapter3.html#using-cmdline-load) · [MobaXterm의 빠른 연결](https://mobaxterm.mobatek.net/documentation.html)

지원 DBMS의 등록·수정·복제 창에서 **연결 테스트**를 누르면 입력 중인 설정으로 접속과 기본 읽기를 확인합니다. SQLite는 기존 파일을 읽기 전용으로 열고 스키마를 조회합니다. 원격 DB는 해당 드라이버와 인증서 설정을 사용합니다. 단일 호스트로 접속하는 엔진은 DNS·TCP 결과를 별도로 표시하며, MongoDB는 등록한 URI의 서버 검색을 드라이버에서 진행합니다. 드라이버에서 함께 확인하는 프로토콜·TLS·로그인은 한 단계로 표시합니다. Snowflake는 SQL API로 DB·역할·웨어하우스 설정을 확인합니다. 테스트는 입력한 암호나 토큰을 해당 임시 연결에만 사용하며, SQL Server의 Windows 통합 인증은 현재 계정을 사용합니다. `PROD` 초안에는 운영 환경 확인을 적용합니다. 결과에는 실패 단계와 기술 코드가 표시되고, 연결 프로필은 **저장**을 누를 때 등록됩니다.

탐색기에서는 프로젝트 선택과 검색창을 상단에 고정하고 **데이터베이스**와 **SSH** 그룹을 각각 접을 수 있습니다. 데이터베이스 목록은 저장된 연결을 엔진에 관계없이 이름순으로 표시합니다. 각 연결에서 엔진과 주소를 확인하고, 탐색기나 빈 데이터베이스 화면의 **데이터베이스 연결 추가**에서 엔진을 고릅니다. 연결 이름·엔진·파일 경로·호스트와 포트·환경, 그리고 열린 SQLite 연결의 테이블과 뷰를 공백으로 구분한 검색어로 찾습니다. 일치한 객체는 연결 아래에 표시하며, 필터를 지우면 접기 상태가 복원됩니다. 프로젝트를 바꾸면 검색을 초기화합니다. 프로젝트 이름 변경·복제·보관·삭제와 작업 공간 복사는 **프로젝트 관리**에서 실행합니다. [Navicat의 탐색기 필터](https://www.navicat.com/manual/online_manual/en/navicat_18/win_manual/main_window.html)

프로젝트에 두 종류 이상의 엔진이나 환경이 있으면 **데이터베이스** 목록 위에 해당 필터가 나타납니다. 예를 들어 폴더를 옮기지 않고도 PostgreSQL과 PROD를 함께 선택해 운영 연결만 남길 수 있습니다. **데이터베이스 필터 지우기**로 원래 폴더 상태로 돌아가며 탐색기 검색어는 유지됩니다. 프로젝트를 바꾸거나 즐겨찾기에서 연결 폴더를 열면 두 필터가 모두 해제됩니다.

여러 연결을 선택할 때 **DB 결과 선택**은 DB 조건에 맞는 연결을 기존 선택에 더합니다. 앞서 선택한 SSH 연결과 검색이나 필터로 가려진 연결도 계속 작업 대상입니다. 선택 요약에 숨긴 연결 수가 표시되면 **제외**로 가려진 항목만 선택 해제할 수 있습니다.

**데이터베이스 연결 추가**에서 이름과 기본 포트로 등록 양식을 찾습니다. `마리아 3306`, `pg`, `MSSQL`, `레디스`처럼 검색할 수 있습니다. MySQL과 MariaDB는 하나의 양식을 공유합니다. Oracle Database는 1521로도 검색할 수 있고 새 양식의 기본값은 TCPS 2484입니다. 검색창에서 Enter를 누르면 첫 검색 결과가 열립니다. 방향키로 다른 항목을 선택하거나 Esc로 검색어를 지울 수 있습니다. 주소를 알고 있다면 **주소로 빠른 연결**에서 기존 프로필과 일치하는지 확인하세요. 검색이나 양식 열기만으로 서버에 접속하지 않습니다.

현재 프로젝트에 데이터 모델, 대시보드, SQL 템플릿 또는 백업 계획이 있으면 **프로젝트 항목**이 나타납니다. 이름순으로 처음 10개를 표시하고, 검색은 접힌 항목까지 포함합니다. 탐색기나 `Ctrl+Shift+P`에서 `모델 초안`, `SQL 정산`, `백업 MariaDB DEV`처럼 종류와 이름, 폴더, DB 종류, 환경을 함께 입력할 수 있습니다. 이 목록의 검색 대상에는 SQL 본문, 모델 내용, 대시보드 원본 테이블, 백업 경로가 들어가지 않습니다.

모델은 편집기에서, 대시보드와 SQL 템플릿은 미리보기에서 열립니다. 백업 계획은 프로젝트와 연결, 계획 버전을 다시 확인하고 설정 창을 엽니다. 검색과 미리보기만으로 원본 데이터를 조회하거나 백업을 시작하지 않습니다. 다른 창에서 저장한 항목은 앱으로 돌아오거나 **프로젝트 항목 새로고침**을 누르면 반영됩니다.

`tests/explorer-project-items.cjs`는 별도의 Windows 작업 공간에서 네 종류의 항목을 열고, 접힌 목록 검색과 프로젝트 전환, 모델 초안 표시, 백업 계획 변경 감지를 확인합니다. 두 테마와 720×540 창에서 목록을 검사하고 쿼리와 백업이 실행되지 않았는지도 확인합니다.

**열린 세션**은 창에서 관리하는 터미널 탭과 실제로 열린 파일 세션, 다시 연결을 기다리는 파일 전용 SFTP 항목을 표시합니다. 탐색기와 명령 팔레트에서 같은 탭 번호와 상태로 검색합니다. 저장된 연결은 원래 프로젝트에만 표시하고 로컬 셸과 임시 연결은 창 전체에서 볼 수 있습니다. 세션 검색에는 계정, 접속 주소, 경유지, 터미널 출력, 파일 이름과 경로를 넣지 않습니다. 현재 화면에 표시 중인 항목에는 강조색을 적용합니다.

SSH 탭과 그 탭에서 연 SFTP는 번호가 같습니다. 서버가 같은 연결에 파일 채널을 허용하지 않아 따로 연결했다면 **터미널과 별도 연결**로 구분합니다. 파일 전용 SFTP와 FTP·FTPS도 각각 열어 둔 폴더로 돌아갑니다. 닫힌 탭이나 끊은 SFTP를 임의로 다시 열지 않습니다. 원격 편집, 전송, 연결 확인 등 진행 중인 작업이 있으면 파일 세션 전환을 보류합니다.

`tests/explorer-sessions.cjs`는 저장한 탭과 파일 전용 SFTP를 열 때 셸 실행이나 로그인이 없음을 확인합니다. `STACKPORT_SFTP_LINK_ONLY=1`로 실행한 `tests/sftp-smoke.cjs`는 SSH와 연동한 SFTP, 별도로 연 SFTP 사이를 오갈 때 로컬 테스트 서버의 로그인·채널 수가 유지되는지 검사합니다. `STACKPORT_FTP_SESSION_ONLY=1`로 실행한 `tests/ftp-smoke.cjs`는 FTP와 명시적·암시적 FTPS 세션의 폴더 유지와 연결 재사용을 확인합니다.

Windows 탐색기의 **연결 폴더 만들기**로 프로젝트 안에 폴더와 하위 폴더를 만듭니다. 연결 옆 **연결 작업 → 폴더로 이동**에서 서로 다른 DBMS 연결을 같은 폴더로 옮길 수 있습니다. 검색어에 폴더 이름을 넣으면 해당 경로의 연결을 찾고, 프로젝트 복제 시 폴더 구조와 연결 배치도 복제합니다. 폴더를 삭제하면 그 안의 연결이 상위 폴더 또는 데이터베이스 최상위로 이동합니다. 폴더 배치와 연결 설정은 별도로 저장하며, 작업 공간 v34 이관 시 기존 연결은 최상위에 표시됩니다.

탐색기 상단의 **여러 연결 선택**을 켜면 현재 프로젝트의 DB와 SSH 연결을 함께 선택할 수 있습니다. 검색어를 바꿔도 선택은 유지됩니다. **검색 결과 선택**은 검색어와 일치하는 연결을 기존 선택에 추가합니다. **DB 폴더 이동**에서 각 연결의 현재 폴더와 이동할 위치를 확인합니다. 미리보기 이후 위치가 변경된 연결이 있으면 이동 전체를 취소합니다. **DB 내보내기**와 **SSH 내보내기**는 각각 선택한 연결을 검토한 뒤 해당 형식의 JSON으로 저장합니다.

**이름 변경…**에서 선택한 DB·SSH 연결의 현재 이름과 새 이름을 확인하면서 편집합니다. 저장은 한 번에 적용하며, 다른 창에서 연결을 변경했거나 새 이름이 연결 유형의 중복 규칙에 걸리면 전체를 취소합니다. 같은 유형의 연결끼리 이름을 교환할 수 있습니다. 폴더, 즐겨찾기와 저장 작업은 연결 ID를 계속 참조합니다. 실행 중인 작업이나 저장하지 않은 데이터 수정이 있는 원격 DB 탭은 작업을 마친 뒤 이름을 바꿀 수 있습니다. 이름을 바꾼 원격 DB 탭은 사용자가 다시 연결합니다.

SSH 연결을 두 개 이상 고른 뒤 **SSH 그룹 접속**을 누르거나, 가상 그룹 옆의 **SSH 그룹 접속**을 누르면 서버별 연결 창을 순서대로 엽니다. 서버마다 호스트 키와 인증을 확인하고, 운영 환경이면 `PROD`를 입력합니다. 파일 탐색은 각 연결 창에서 선택할 수 있고 기본값은 켜짐입니다. **이 연결 건너뛰기**로 다음 서버로 넘어가고, **그룹 접속 중단**으로 남은 연결을 중단합니다. 터미널에서 서버별 결과와 열린 탭을 확인할 수 있습니다.

첫 서버의 지문을 확인하기 전에 **접속 순서**에서 화살표로 서버를 옮기고 앞선 서버 중 하나를 **선행 연결**로 지정할 수 있습니다. 선행 연결을 건너뛰거나 연결 정의가 바뀌어 탭을 열 수 없으면 해당 연결에 의존하는 서버도 차례로 건너뜁니다. 관계없는 서버는 계속 진행합니다. 선행 조건은 이번 그룹에서 해당 탭이 열렸는지를 기준으로 판단합니다. 터미널 안에서 실행 중인 프로그램이나 원격 서비스의 준비 상태를 검사하지 않습니다.

**이 조합의 순서 기억**을 선택하면 이 기기에 프로젝트와 연결 식별자, 연결 버전, 순서와 선행 관계만 저장합니다. 같은 프로젝트에서 같은 연결들을 다시 고르면 저장한 순서를 사용합니다. 연결 버전이 달라지면 기본 순서로 시작합니다. 저장한 순서를 지우려면 **기본 순서**를 누르고 기억 옵션을 해제한 뒤 **적용**을 누르세요.

탐색기와 명령 팔레트, 빠른 연결에서 저장된 DB를 열면 연결마다 탭이 생깁니다. 이미 열린 연결을 선택하면 해당 탭으로 이동합니다. 로컬 SQLite는 바로 작업할 수 있고, 원격 DB에서 **연결**을 누르면 인증을 확인합니다. 두 개 이상 선택하거나 가상 그룹에서 **DB 그룹 접속**을 누르면 탭을 함께 열고, 선택한 원격 탭에서 순서대로 인증할 수 있습니다. 탭을 전환해도 다른 탭의 원격 세션과 연결별 SQL 초안을 이어서 사용할 수 있습니다. 연결 탭을 닫으면 해당 세션이 종료되고, 프로젝트를 바꾸면 이전 프로젝트의 DB 세션을 닫습니다.

**DB 탭 관리**에서 탭을 고정하거나 이동할 수 있습니다. 탭을 끌거나 `Alt`와 좌우 방향키로 같은 고정 상태의 탭 사이에서 순서를 바꿀 수도 있습니다. 고정하지 않은 탭을 일괄 닫으려면 확인이 필요합니다. 최근 닫은 탭은 현재 프로젝트에서 다시 열 수 있습니다. SQL 초안은 남고, 연결이 필요한 DB는 접속 창을 다시 표시합니다.

원격 DB 탭의 엔진 이름 옆에 **연결 전**, **연결 중**, **연결됨**, **연결 오류**를 표시합니다. 실제 접속 요청을 보냈을 때 **연결 중**으로 바뀝니다. 접속 실패 또는 앱이 감지한 연결 끊김은 해당 탭에 표시하고, 탭의 연결 화면에서 원인을 확인하고 다시 접속할 수 있습니다.

**DB 백업 배치**를 누르면 선택한 DB 연결의 저장된 백업 계획이 새 배치에 표시됩니다. 계획이 없는 연결은 별도로 표시하고, 검토가 필요한 계획은 선택할 수 없습니다. 두 개 이상의 계획을 골라 **실행 미리보기**에서 저장 경로와 실행 조건을 확인할 수 있습니다. 배치는 **배치 실행**으로 시작하며, 운영 환경이 포함되면 `PROD` 확인을 입력합니다.

다중 선택의 **연결 삭제…**에서 연결별로 정리될 항목과 전체 건수를 확인합니다. 즐겨찾기, 가상 그룹 항목, SQL 탭과 실행 이력, 백업 계획과 실행 기록, SSH 터널 및 SFTP 동기화 설정 등을 표시합니다. 여러 연결이 공유하는 전송 설정은 전체에서 한 번 셉니다. 미리보기 이후 변경이 있으면 **영향 다시 확인**을 사용합니다. 실행 중인 백업이 있는 연결은 삭제를 보류하며, 처리 후에는 연결별 결과를 표시합니다. 삭제 범위는 StackPort의 연결 정의, 저장된 자격 증명과 관련 설정입니다.

탐색기의 **가상 그룹 만들기**로 프로젝트별 그룹을 만듭니다. 연결이나 DB 객체의 **가상 그룹 설정**에서 원하는 그룹을 여러 개 선택합니다. 원래 연결 폴더와 객체 위치를 유지한 채 그룹에서도 같은 대상을 열 수 있습니다. 탐색기에서 그룹명과 항목명을 함께 검색할 수 있습니다. 지원 대상은 저장한 DB·SSH 연결, 관계형 카탈로그 객체, MongoDB 컬렉션과 뷰입니다. 네트워크 객체를 처음 추가할 때는 활성 연결에서 이름과 권한을 확인합니다.

프로젝트를 복제하면 가상 그룹의 항목이 복제된 연결을 가리킵니다. 그룹 삭제는 선택한 그룹과 그 바로가기를 정리하고, 연결 삭제는 해당 연결의 그룹 항목을 정리합니다.

`tests/workspace-groups-smoke.cjs`는 Windows에서 SQLite·PostgreSQL·SSH 연결 분류, SQLite 객체 열기, 검색을 지운 뒤 그룹의 펼침 상태 복원, 이름 변경과 그룹 삭제 뒤의 폴더 배치를 확인합니다.

탐색기의 **즐겨찾기**에서 개인 또는 프로젝트 범위를 선택한 뒤 연결 행이나 **연결 작업** 메뉴의 별을 누릅니다. SQLite, PostgreSQL, MySQL, MariaDB, Redis, MongoDB, SQL Server, Oracle Database, Snowflake와 SSH 연결을 고정할 수 있습니다. 연결 폴더, 관계형 DB의 테이블과 뷰, MongoDB 컬렉션과 뷰도 별 버튼으로 고정할 수 있습니다. 즐겨찾기에서 폴더를 열면 상위 폴더를 펼치고 해당 폴더에 초점을 옮깁니다. 탐색기 검색에는 폴더 이름과 경로가 포함됩니다. 이름을 바꾸거나 다른 폴더로 옮기면 현재 경로를 표시합니다. 프로젝트를 복제하면 프로젝트 범위의 항목이 복제된 연결이나 폴더를 가리킵니다. 개인 범위는 원래 프로젝트에 유지됩니다. 연결이나 폴더를 삭제하면 해당 즐겨찾기도 제거됩니다. 메타데이터 v57은 기존 연결·객체·폴더의 즐겨찾기를 보존합니다.

MySQL·MariaDB와 MongoDB 객체 즐겨찾기는 저장 연결, 데이터베이스 이름과 원래 객체 이름을 기록합니다. 탐색기나 명령 팔레트에서 열 수 있습니다. 연결이 끊긴 상태에서는 평소 접속 화면에서 인증과 운영 환경 확인을 거칩니다. 서버에 연결한 뒤 저장한 전체 이름으로 객체와 접근 권한을 확인합니다. 객체를 찾을 수 없으면 오류를 표시하며, 연결하지 않은 상태에서도 즐겨찾기를 해제할 수 있습니다.

격리된 Windows 앱에서 MySQL 8.4.13, MariaDB 11.8.10과 MongoDB 8.0.38의 객체를 프로젝트에 고정했습니다. 개인 범위에서 숨겨지는지, 인증을 취소할 수 있는지, 다시 연결한 뒤 객체 상세에 초점이 이동하는지 확인했습니다. 이름이 정확히 일치하지 않거나 권한이 없는 객체 요청, 다른 저장 연결의 세션을 사용한 요청은 거절됩니다.

SQL Server, Oracle Database, Snowflake는 저장 연결과 `스키마.객체` 이름으로 다시 엽니다. Oracle Database와 Snowflake에서 카탈로그에 보이는 구체화 뷰도 고정할 수 있습니다. 현재 연결로 서버 카탈로그를 읽어 스키마와 이름을 확인하며 다른 스키마에 있는 동명 객체와 구분합니다. 연결을 끊은 상태에서 열면 해당 엔진의 연결 화면에서 인증과 환경 확인을 거칩니다.

v56 작업 공간의 이관과 세 엔진 즐겨찾기의 프로젝트 복제를 Rust 저장소 테스트로 확인했습니다. Snowflake는 Windows의 모의 IPC에서 고정·인증 취소·다시 열기·해제를 검사했고, 로컬 HTTPS 서버에서 스키마와 객체 이름의 매개변수 전달과 동명 객체의 잘못된 스키마 응답 거절을 확인했습니다. 세 엔진의 실제 서버에서 새 즐겨찾기 흐름을 검증하는 작업은 남아 있습니다.

PostgreSQL에 접속한 뒤 탐색기에 객체 이름이나 `스키마.객체`를 입력하고 **연결 이름에서 검색**을 누르면 현재 서버의 조회 가능한 객체를 페이지별로 표시합니다. 검색 결과나 객체 화면에서 즐겨찾기에 추가할 수 있습니다. 즐겨찾기는 저장 연결·스키마·객체 이름을 보존합니다. 연결을 종료한 상태에서 즐겨찾기를 열면 먼저 일반 접속 화면에서 TLS·암호·환경 확인을 거치고, 접속 후 서버에서 현재 객체와 조회 권한을 확인합니다.

관계형 DB의 **저장된 조회 조건**에서 조건을 선택하고 탐색기의 개인 또는 프로젝트 범위로 고정할 수 있습니다. 탐색기의 즐겨찾기나 명령 팔레트에서 조건을 열면 원래 연결과 객체로 이동한 뒤 조건이 선택된 창이 표시됩니다. **적용**을 눌러 저장된 필터와 정렬을 사용합니다. 네트워크 연결은 기존 인증과 대상 확인을 거칩니다. 명령 팔레트의 검색에는 조건·연결·객체 이름을 사용하며 필터 값과 접속 주소는 색인에서 제외합니다. 연결의 실제 대상이 바뀌면 원래 대상의 조건은 목록에서 숨겨지며, 조건을 삭제하면 두 범위의 즐겨찾기도 삭제됩니다.

Windows 앱에서 저장한 SQLite 조건을 검색하고, 즐겨찾기에서 다시 열어 적용하고, 삭제 뒤 즐겨찾기가 사라지는지 확인했습니다. PostgreSQL은 연결 확인 창을 취소하는 흐름까지 검사했습니다. 저장소 테스트는 이전 작업 공간의 조건 이관과 실제 접속 대상 변경 시 목록에서 제외되는 동작을 확인합니다.

로컬 SQL 파일을 열거나 문서를 SQL 파일로 저장하면 편집기에서 개인 또는 프로젝트 즐겨찾기에 고정할 수 있습니다. 탐색기와 명령 팔레트에는 검색 가능한 파일명과 연결명을 표시합니다. 다시 열 때는 원래 연결의 새 탭에 저장한 인코딩으로 디스크의 현재 내용을 읽습니다. 서버 연결이 끊겨 있어도 파일을 편집하고 새 파일로 저장할 수 있습니다. SQL 실행에는 연결과 기존 확인 절차가 필요합니다. 즐겨찾기 경로는 이 작업 공간에 저장하며, 파일이 이동하거나 삭제되면 오류를 표시하고 즐겨찾기를 해제할 수 있습니다.

`tests/sql-script-favorites-smoke.cjs`는 Windows의 SQLite·MySQL 편집기에서 두 즐겨찾기 범위, 기존 편집 탭 보존, 파일명 검색, 오프라인 편집과 새 파일 저장, Windows-1252와 CRLF 유지, 사라진 파일의 즐겨찾기 해제를 확인합니다.

Windows 하단 상태 표시줄의 **작업 현황**을 열거나 `Ctrl+Shift+P`에서 이름을 검색합니다. 다른 화면에서 작업할 때도 상태 표시줄에 실행 중인 쿼리와 취소 요청이 표시됩니다.

- 창 상단에서 실행 또는 시작 중인 터미널과 전체 탭 수, 파일 연결, RDP 창, 수신 중인 SSH 터널과 클라이언트 수를 확인합니다. 숫자를 누르면 도구로 이동합니다. **터미널·파일 세션**을 펼치면 현재 프로젝트의 세션과 이 창의 로컬·임시 세션으로 이동합니다.
- 데이터베이스는 현재 프로젝트의 열린 탭 기준입니다. SQLite 파일은 서버 연결 수에서 제외합니다. 쿼리는 동시에 여러 명령이 실행돼도 연결별로 한 번만 셉니다. SQL 편집기, MongoDB 문서·건수·집계 조회, Redis 콘솔과 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server의 SQL 파일 실행 상태를 표시합니다. 로그인과 메타데이터 조회는 제외합니다.
- SFTP·FTP(S) 전송은 대기열에서 실제로 시작한 항목부터 표시합니다. 진행 중인 항목과 최근 종료된 12건만 창의 메모리에 남습니다. **종료 항목 지우기**는 현황 목록만 비웁니다. 이 목록에는 파일명, 경로, 암호, 오류 원문을 남기지 않습니다. 파일 전송이나 SQL 파일 실행 창에서 현황을 열면 다른 도구로 전환할 수 없으며, Esc를 누르면 진행 중인 작업으로 돌아갑니다.
- 예약 백업은 작업 공간에 있는 모든 프로젝트의 계획과 최근 실행 최대 8건을 표시합니다. 실행 중인 백업을 먼저 표시하며 다음 시각은 재시도까지 고려한 현지 시각입니다. 일반 예약과 재시도가 없는 계획, 보관된 프로젝트와 서버 재검토가 필요한 계획은 비활성으로 셉니다. 현황이 열려 있을 때만 조회가 끝난 뒤 3초마다 다시 읽습니다. 조회 오류가 나면 마지막으로 확인한 시각을 표시합니다. **백업 실행 기록**에서 프로젝트, 연결 이름, 결과와 실패 원인을 확인할 수 있습니다. 데이터 사전 예약은 이 집계에서 제외합니다.

격리된 Windows 앱과 예제 데이터로 `tests/operations-overview.cjs`, `tests/ssh-tunnel-smoke.cjs`를 실행합니다. 개별 검증은 `tests/desktop-smoke.cjs`의 `STACKPORT_SQLITE_FILE_ONLY=1`, `tests/postgres-smoke.cjs`의 `STACKPORT_POSTGRES_SQL_FILE_ONLY=1`, `tests/mysql-smoke.cjs`의 `STACKPORT_MYSQL_OPERATIONS_ONLY=1`, `tests/sftp-smoke.cjs`의 `STACKPORT_SFTP_OPERATIONS_ONLY=1`로 선택합니다.

상단의 **명령 팔레트**나 `Ctrl+Shift+P`로 도구, 프로젝트, 현재 프로젝트의 저장 연결과 선택된 SQLite 연결의 테이블·뷰를 검색합니다. 개인·프로젝트 즐겨찾기의 연결, 폴더와 객체를 두 범위에서 검색할 수 있습니다. 두 범위에 같은 항목을 고정하면 두 범위를 한 결과에 표시합니다. 연결 폴더는 계층 경로로 검색하며, 선택하면 집중 모드에서도 탐색기를 펼쳐 해당 폴더에 초점을 옮깁니다. SQLite·PostgreSQL 객체는 저장 연결을 통해 열고, 필요한 경우 기존 연결 확인 화면을 거칩니다. ↑·↓로 결과를 이동하고 Enter로 엽니다. 최근에 실행한 명령 최대 12개는 현재 실행의 메모리에 두고 검색어가 없을 때 먼저 표시합니다. 검색에는 화면의 이름·유형·환경·연결 설명과 도구 키워드를 사용합니다. 로컬 DB 파일 경로, 자격 증명, SQL 본문, 쿼리 값과 터미널 출력은 검색 대상에서 제외합니다. [WAI-ARIA 콤보 상자](https://www.w3.org/WAI/ARIA/apg/patterns/combobox/) · [모달 대화 상자](https://www.w3.org/WAI/ARIA/apg/patterns/dialog-modal/)

명령 팔레트는 현재 프로젝트와 작업 공간 공통 감사 기록을 작업 이름, 결과, 환경, 날짜로 검색합니다. 예를 들어 `SQLite 전송 완료 PROD`를 입력하면 모든 조건을 충족하는 기록을 최신순으로 표시합니다. 검색 결과는 명령과 함께 최대 50개를 표시하며, 날짜나 환경을 추가해 오래된 기록도 찾을 수 있습니다. 선택하면 작업 기록에서 해당 항목의 상세를 펼치고 초점을 옮깁니다. 객체 이름, 작업·이벤트 ID, 정책 등 상세는 검색 대상에서 제외합니다.

PostgreSQL, MySQL, MariaDB, SQL Server, Oracle Database 또는 Snowflake에 접속해 있으면 명령 팔레트에서 검색어를 입력한 뒤 **연결에서 객체 검색**을 선택할 수 있습니다. 팔레트에 표시된 연결과 환경의 서버 카탈로그에 그때 검색어를 전달합니다. MySQL과 MariaDB는 현재 선택한 데이터베이스에서 검색합니다. 다른 엔진은 접속한 데이터베이스에서 권한이 있는 스키마의 객체 이름으로 검색합니다. PostgreSQL은 `스키마.객체` 형식도 지원합니다. 결과를 페이지별로 이동할 수 있으며, 선택하면 해당 객체를 열고 상세에 초점을 옮깁니다. 검색어를 수정하면 일반 명령 검색으로 돌아갑니다.

격리된 Windows 앱과 실제 PostgreSQL·MySQL·MariaDB 서버에서 권한과 검색 범위, 결과 페이지 이동, 테이블과 뷰 열기 및 키보드 초점을 검사했습니다. Snowflake 화면은 모의 IPC 응답으로 SQL 편집기에서 객체 상세로 이동하는 흐름을 확인했습니다.

MongoDB는 현재 선택한 데이터베이스의 컬렉션·뷰·시계열 이름을 같은 팔레트에서 찾습니다. Redis는 **연결에서 키 검색**을 눌렀을 때 접속한 DB 번호에서 이름의 일부를 검색합니다. `*`, `?`, `[` 등은 입력한 문자 그대로 찾습니다. 한 페이지에 일치하는 키가 없어도 서버가 다음 위치를 반환하면 검색을 계속할 수 있습니다. 바이너리 키는 HEX로 표시하고 원래 키를 상세에서 엽니다. 키 값은 결과를 열 때 읽으며, 키 이름은 팔레트의 최근 명령이나 작업 공간 검색 색인에 저장하지 않습니다.

격리된 Windows 앱과 MongoDB 8.0.38, Redis 8.4.7에서 검색 범위, MongoDB 뷰의 문서 열기, Redis의 빈 페이지와 이전·다음 이동, 바이너리 키와 값의 일치, 키보드 초점을 확인했습니다. 검색 흐름만 실행하려면 각 검사에 `STACKPORT_MONGO_PALETTE_ONLY=1` 또는 `STACKPORT_REDIS_PALETTE_ONLY=1`을 지정합니다.

데스크톱의 **화면 분할**은 현재 도구에 두 번째 도구를 더해 좌우 또는 상하로 표시합니다. **배치 설정**에서 2×2를 한 번에 적용하거나 원하는 영역을 좌우·상하로 다시 나눌 수 있습니다. 수동 분할은 네 영역까지 지원합니다. 네 영역이 이미 열려 있으면 SSH의 자동 파일 탐색은 터미널 영역을 위아래로 나눕니다. 이미 열린 도구를 다른 영역에 지정하면 두 도구의 위치를 바꿉니다. 분할선마다 마우스나 방향키로 비율을 조절할 수 있고 Home과 End는 현재 분할의 최소·최대 위치로 이동합니다. 탐색기에서 이미 표시 중인 도구의 연결이나 객체를 열면 그 위치에서 작업합니다. 영역을 이동하거나 닫아도 같은 앱 실행에서 터미널 세션, SQL 초안과 각 도구의 작업 상태가 유지됩니다. [WAI-ARIA 분할선](https://www.w3.org/WAI/ARIA/apg/patterns/windowsplitter/)

Windows 로컬 터미널은 Windows 10 1809 이상의 ConPTY와 xterm.js를 사용하며 PowerShell(`-NoProfile`)과 CMD(`/D`)를 별도 탭으로 바로 엽니다. 출력은 메모리에 유지하며 파일 저장은 사용자 요청으로 시작합니다. 셸과 실행 프로그램은 자체 기록 설정을 사용합니다. 화면을 숨겨도 세션을 유지하며 출력 대기열은 유한한 크기로 제한하고 밀리면 프로세스에 역압을 적용합니다. 창 크기는 PTY에 전달하고, 여러 줄 붙여넣기 및 탭·앱 종료 시 확인합니다. Windows 작업 개체에 연결된 프로세스는 탭이나 앱을 닫을 때 정리합니다. 종료한 로컬 프로세스에 다시 연결할 수는 없습니다.

**다른 셸**은 Git for Windows의 기본 설치 경로와 현재 사용자의 WSL 배포판 등록 정보를 확인합니다. Git Bash는 `--login -i`로 시작하므로 프로필이 실행되고 셸 자체의 명령 기록이 남을 수 있습니다. Unix 도구는 설치된 셸이 제공합니다. WSL은 선택한 등록 이름을 `wsl.exe -d`에 전달하고 해당 배포판의 환경 설정을 사용합니다. 사용자 지정 실행 파일은 Windows 파일 선택 창에서 고른 로컬 `.exe` 경로와 일치해야 합니다. 실행 전 동의를 받고 인수를 추가하지 않습니다. 실행에 실패하면 파일을 다시 선택해야 합니다.

**시작 폴더**와 추가 PATH는 로컬 드라이브에 실제로 있는 폴더를 사용합니다. WSL을 제외한 셸에는 탭별 환경 변수 64개와 PATH 앞에 추가할 폴더 32개까지 지정할 수 있습니다. 셸 초기화 스크립트가 경로 순서를 바꿀 수 있습니다. **경로 변환**은 Git Bash의 `/c/`와 WSL 기본 마운트 `/mnt/c/` 형식을 지원합니다. **파일 탐색**에서 시작할 때에는 주소 입력란의 초안 대신 표시된 로컬 목록의 폴더를 사용합니다. 터미널이 보이지 않으면 파일 패널에서 검토하고, 취소하면 원래 패널을 복원합니다.

위 설정으로 연 탭은 복원 정보에 셸 종류만 남깁니다. 탭을 다시 열면 시작 폴더, 환경 변수와 경로를 새로 입력합니다. StackPort의 명령 기록은 설정을 지정해 연 탭마다 분리하고 탭을 닫으면 지웁니다. 사용자 지정 실행 파일에서는 명령 기록·스니펫·매크로·동시 입력을 지원하지 않습니다.

**다른 셸 → 도구 패키지**에서는 CMD, PowerShell, Git Bash에서 함께 쓸 명령줄 도구를 관리합니다(SP-TM-020, SP-ST-009). 설치본은 앱 데이터 폴더의 `terminal-tools/<UUID>/<명령>.exe`에 남습니다. 탭에서 사용할 도구는 새 탭을 열 때마다 직접 선택합니다.

- Windows 파일 선택 창에서 고른 로컬 단일 EXE(최대 512 MiB)를 지원합니다. `choose_terminal_tool`은 파일을 실행하지 않고 크기, SHA-256, Windows 서명과 파일 버전을 확인합니다. `discard_terminal_tool`로 선택을 취소하거나 `install_terminal_tool`로 설치를 시도하면 이 선택은 만료됩니다. 설치할 때 복사본과 사용자가 입력한 배포처의 해시도 확인합니다.
- 서명은 [WinVerifyTrust](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/nf-wintrust-winverifytrust)로 검증합니다. [WINTRUST_DATA](https://learn.microsoft.com/en-us/windows/win32/api/wintrust/ns-wintrust-wintrust_data)에 캐시 전용 URL 조회와 인증서 해지 검사를 지정합니다. 로컬 정보로 서명을 확인할 수 없으면 설치와 탭 적용을 중단합니다. 서명이 있는 프로그램도 사용자 권한으로 실행되므로 출처를 확인하세요.
- 파일 버전은 제안값입니다. 사용자가 지정한 SemVer로 업데이트 순서를 판정하며 `+` 뒤 빌드 번호만 바뀌면 업데이트할 수 없습니다. 의존 도구는 이미 설치한 명령과 버전 조건(예: `^1.0`)으로 지정합니다. 순환, 누락, 버전 충돌을 일으키는 설치·전환·삭제는 거부합니다. 배포본 다운로드, 압축 해제, 추가 DLL 자동 탐색은 지원하지 않습니다.
- `list_terminal_tools`로 읽은 목록의 리비전이 바뀌면 새 목록에서 다시 선택해야 합니다. `verify_terminal_tools`와 탭을 여는 `open_local_terminal`은 선택한 도구와 의존 도구의 설치 폴더, 파일 크기, 해시와 서명을 확인합니다. 탭의 PATH 순서는 직접 추가한 폴더, 기존 PATH, 패키지 폴더입니다. 이미 열린 셸에서 이후 파일 변경을 감시하지 않습니다. WSL과 사용자 지정 셸에는 패키지를 적용하지 않습니다.
- `change_terminal_tool`은 현재 버전과 직전 보관 버전을 맞바꾸거나, 두 버전을 함께 삭제하거나, 대기 파일 정리를 재시도합니다. 목록을 먼저 저장한 뒤 앱이 설치한 파일만 확인해 지웁니다. 사용 중이거나 변경된 파일과 다른 파일이 남은 폴더는 보존합니다. 도구 사용을 마친 후 **다시 정리**를 누르세요.

터미널 상단에 PowerShell·CMD 열기와 SSH 연결을 배치합니다. 직접 입력하는 SSH 연결은 별도 창에서 호스트·포트, 사용자·인증 방식을 각각 나란히 보여줍니다. 탐색기에서 저장된 SSH 연결을 열면 해당 서버와 환경을 연결 창에 표시합니다.

**빠른 터미널**은 현재 창을 모니터 작업 영역 상단에 일시적으로 배치합니다. 앱에서 Ctrl과 백틱을 함께 누르거나 명령 팔레트에서 열 수 있습니다. 기존 터미널 탭을 그대로 사용하며 자동으로 새 셸을 시작하지 않습니다. 대화상자가 열려 있거나 한글을 조합 중일 때는 앱 단축키로 전환하지 않습니다. 전체 화면이거나 작업 영역이 최소 크기보다 작으면 위치를 유지합니다. **작업 공간**으로 돌아가면 원래 창 위치·크기·최대화와 항상 위 상태를 복원합니다. 팝업의 임시 분할은 작업 공간 복원 정보에 기록하지 않습니다. SSH와 함께 연결한 파일 패널의 분할 비율과 최근에 접어 둔 세션은 창에서만 기억합니다.

Windows 전역 단축키 `Ctrl+Alt+T`는 사용자가 켜면 등록하고 해제하거나 앱을 종료할 때 반환합니다. 다른 앱이 사용 중이면 등록 오류를 안내합니다. **트레이로 숨기기**는 아이콘을 만든 후 창을 숨깁니다. 숨긴 채 전역 단축키로 연 경우 같은 단축키를 다시 누르면 트레이로 돌아갑니다. 트레이의 종료 메뉴도 미저장 작업과 열린 세션을 확인하는 기존 창 종료 절차를 거칩니다.

**시작 명령**은 현재 PC의 별도 ConPTY에서 CMD 또는 Windows PowerShell로 검토한 한 줄을 한 번 실행합니다. 제한은 UTF-8 기준 4,095바이트이며 첫 공백, 제어 문자, 여러 줄, 민감한 정보로 판별한 입력은 거부합니다. CMD는 `/D /V:OFF /S /C`, PowerShell은 `-NoLogo -NoProfile -Command`를 사용합니다. CMD에서 인용 부호와 끝의 역슬래시를 보존하기 위해 변환한 문자열이 8,191 UTF-16 코드 단위를 넘으면 실행하지 않습니다. 셸이 반환한 프로세스 종료 코드를 표시합니다. 연결 후 원격 서버에 자동으로 명령을 보내는 기능은 아직 없습니다.

기본값은 **종료 후 탭 유지**입니다. 해제하면 종료 코드 0, 출력 오류 없음, 고정 해제, Windows 작업 개체의 활성 프로세스 0개를 확인한 경우에만 탭을 자동으로 닫습니다. 자동으로 닫힌 탭은 최근 목록에서 제외합니다. 실행 명령은 검토 화면에서만 보관합니다. 탭과 복원 데이터에는 로컬 셸 종류만 넘깁니다. 명령은 운영체제의 프로세스 정보나 호출한 프로그램의 기록에 노출될 수 있습니다.

**터미널 명령 스니펫**은 작업 공간 스키마 v77에 개인용과 프로젝트별로 각각 최대 128개를 저장합니다. 이름은 80자 이내이고 템플릿과 치환 결과는 각각 UTF-8 기준 4,095바이트 이내의 한 줄입니다. 프로젝트를 복제하면 해당 프로젝트의 스니펫에 새 ID가 부여됩니다. 편집과 삭제에는 읽었을 때의 리비전이 필요합니다. 입력 직전에도 저장소의 리비전과 대상 탭을 확인합니다.

변수는 `{{경로}}`, 기본값은 `{{개수=10}}`처럼 쓰며 서로 다른 변수는 최대 16개입니다. 같은 이름에는 같은 기본값을 사용합니다. 변수는 한 인자 또는 `--옵션={{변수}}`의 값으로 놓습니다. PowerShell·CMD와 SSH용 POSIX 셸에 맞춰 값을 인용하며 CMD의 확장 문자 등은 거부합니다. 셸 문법 전체나 인자를 다시 코드로 실행하는 프로그램까지 검사하지 않으므로 공유받은 명령은 내용을 확인해야 합니다.

입력은 현재 탭의 붙여넣기 경로를 사용하고 Enter를 보내지 않습니다. PROD 또는 비밀값이 의심되는 입력은 추가 확인을 거칩니다. 확인을 마칠 때 대체 화면이 활성화돼 있으면 전송하지 않습니다. 일반 화면에서 프롬프트가 비었는지는 사용자가 확인합니다. 감지한 민감 변수는 기본값을 허용하지 않고 미리보기를 가립니다. 입력한 변수 값은 스니펫과 감사 기록에 저장하지 않지만 서버나 셸 기록에 남을 수 있습니다.

저장한 이름과 본문·기본값은 암호화되지 않습니다. 버전 1 JSON은 이름·셸·템플릿만 포함하며 가져온 내용은 검토와 저장을 거칩니다. 프로젝트 간 복사와 JSON 공유는 각각 독립된 사본을 만듭니다. 원격 공동 저장소와 자동 동기화는 지원하지 않습니다.

**터미널 명령 기록**은 창마다 기본으로 꺼져 있습니다. 로컬 셸은 CMD와 PowerShell을 분리합니다. 저장된 SSH 연결은 프로젝트·프로필·리비전이 모두 같을 때만 직접 연결과 경유 연결의 기록을 공유합니다. 임시 SSH는 해당 탭에서만 사용할 수 있고 탭을 닫으면 지웁니다. 켜기와 끄기도 같은 범위에 적용합니다. 최근 기록은 범위당 최대 100개, 창 전체 최대 500개이며 디스크에 저장하지 않습니다. 삭제는 StackPort의 명령 기록에만 적용됩니다.

Enter 입력 시 일반 화면에서 인식한 프롬프트의 위치를 표시하고, 셸이 다음 줄로 이동하면 그 위치에 표시된 명령을 읽습니다. 로컬 드라이브의 CMD·PowerShell 기본 프롬프트와 일반적인 SSH 셸의 `user@host:~$ ` 등을 인식합니다. 숨긴 입력이나 키 입력 스트림을 조합하지 않습니다. 대체 화면, 마우스 보고 모드, 인식하지 못한 프롬프트, 공백으로 시작하는 명령, 제어 문자나 4,095바이트 한도를 넘긴 명령은 건너뜁니다. 사용자 지정 프롬프트, 여러 줄 편집, 화면 재배치나 5초 넘게 지연된 응답에서는 기록이 빠질 수 있습니다. 셸 실행 결과나 종료 코드를 확인한 기록은 아닙니다.

민감한 인수·인증 정보·SQL 리터럴 등을 감지하면 명령 전체를 가리고 시각과 세션 정보만 남깁니다. 패턴에 따라 일반 명령도 가려지거나 비밀값을 놓칠 수 있습니다. 민감한 붙여넣기 직후 서버 응답이 지연되거나 프롬프트를 인식하지 못하면 다음 기록도 가려질 수 있습니다. 가려진 명령은 원문 검색과 재입력을 지원하지 않습니다. **기록 비우기**는 현재 필터에서 보이지 않는 명령도 포함합니다.

재입력은 선택한 명령만 붙여넣으며 운영 탭에서는 추가 확인을 거칩니다. 입력 직전에 일반 화면에서 식별할 수 있는 빈 프롬프트인지 다시 확인합니다. 이미 입력한 내용이 있거나 암호 질문으로 바뀌면 전송하지 않습니다. 화면에 표시된 프롬프트는 서버가 보낸 텍스트이므로 실행 전에 실제 대상과 내용을 확인하세요.

**동시 입력**은 한 번 검토한 한 줄만 선택한 탭에 보냅니다. 창을 열 때마다 대상과 Enter 전송을 직접 선택합니다. 가상 그룹에는 현재 프로젝트에서 저장된 SSH 프로필의 리비전이 일치하는 직접·경유 연결만 포함합니다. 해당 탭이 두 개 이상일 때 그룹을 표시하며, 새 연결을 만들지 않습니다. 같은 호스트라도 탭별로 한 번씩 보냅니다. 실제 권한은 확인할 수 없으므로 계정과 환경을 함께 표시합니다. 운영 대상은 `PROD`, 운영 대상이 없고 SSH 계정이 root 또는 Administrator로 보이면 `ADMIN`을 요구합니다.

입력은 UTF-8 기준 4,095바이트까지이며 제어 문자, 여러 줄, 민감한 명령으로 감지한 입력을 거부합니다. 단독 `SELECT 1` 점검문은 허용합니다. 검토한 탭과 현재 탭의 정보, 입력 대기열, 화면 갱신과 빈 프롬프트를 전송 직전에 다시 확인합니다. 하나라도 준비되지 않으면 모든 탭을 건너뜁니다. 프롬프트는 화면을 기반으로 판별하므로 사용자 지정 프롬프트나 지연된 서버 출력에서는 실제 셸 상태와 다를 수 있습니다.

Windows-949·Windows-1252는 전송 전에 실제 SSH 입력 변환기로 문자를 손실 없이 표현할 수 있는지 확인합니다. 한 곳이라도 변환에 실패하면 어떤 탭에도 보내지 않습니다. 앞서 보낸 키나 붙여넣기가 화면에 반영되기 전에는 다음 동시 입력을 보류합니다. 벨이나 창 제목 변경만으로는 대기를 해제하지 않습니다.

사전 검사를 통과하면 각 탭의 키보드 입력과 같은 대기열을 사용하고, Enter를 선택한 경우에만 끝에 CR 하나를 붙입니다. 전송 중 연결이 끊기거나 대기열이 가득 차면 일부만 성공할 수 있습니다. 전송 여부는 입력 요청 처리 결과이며 종료 코드나 원격 실행 성공을 보장하지 않습니다. 자동 재시도는 없습니다. **다시 검토**는 전송이 확인된 탭을 제외하고 Enter와 확인 문구를 초기화합니다. 남은 탭이 하나라면 해당 탭을 직접 확인하세요.

**SSH 일괄 실행**은 실행 전에 선택한 탭 2~32개의 호스트·계정·환경·인코딩과 한 줄 명령을 검토합니다. StackPort가 인증한 직접·저장·경유 SSH 연결에 별도 `exec` 채널을 요청합니다. Windows OpenSSH 프로세스나 로컬 셸은 이 채널을 제공하지 않습니다. 실행 요청은 진행 중인 다른 일괄 실행과 같은 탭을 쓸 수 없습니다. 코어는 실행 중이거나 최근 종료된 요청 128개의 ID 재사용을 막습니다. 실행을 마치면 명령과 출력을 저장하지 않습니다.

코어는 각 탭의 실제 계정·호스트와 환경을 검토 내용에 대조하고 운영·관리자 확인 문구와 모든 대상의 문자 변환을 검증합니다. 통과하면 각 연결에 병렬로 명령을 보냅니다. 기존 터미널의 입력 줄·디렉터리·환경변수를 사용하지 않습니다. 대화형 입력이 필요한 명령은 지원하지 않습니다. 서버가 별도 채널을 거부해도 재인증하거나 셸에 명령을 입력하지 않습니다.

제한 시간은 탭마다 채널 요청부터 종료까지 1~300초입니다. 중단하거나 시간이 초과되면 해당 실행 채널을 닫고 이미 받은 출력과 다른 탭의 결과를 보존합니다. 원격 작업의 종료는 보장하지 않습니다. 표준 출력과 오류 출력은 각각 최대 64 KiB를 유지하고 이후에도 채널을 계속 읽습니다. 잘린 출력은 표시하며 ANSI·OSC 등 터미널 제어 문자는 결과 화면에서 해석하지 않습니다. 정상적인 채널 종료와 종료 코드 0이 확인될 때만 성공입니다. 코드를 받지 못하거나 신호로 종료되면 오류를 표시합니다. 실행 결과는 검토한 탭 순으로 표시하며 첫 실패를 우선 선택합니다.

**개인 매크로**는 작업 공간 스키마 v78에 저장합니다. 기존 데이터베이스를 올리기 전에 백업을 만듭니다. 구버전에서는 업그레이드한 작업 공간을 열 수 없으므로 이전 버전으로 돌아가려면 백업 복사본을 사용하세요. 매크로 개수는 제한하지 않습니다. 이름은 1~80자이고 매크로마다 1~256단계를 지정할 수 있습니다. 편집·삭제와 각 단계 전송 직전에 저장된 ID와 수정 버전을 대조합니다.

**기록 시작**은 현재 탭에서 인식한 프롬프트에 표시된 한 줄 명령과 빈 프롬프트에서 누른 `Ctrl+C`·`Ctrl+L`만 수집합니다. 명령 기록 설정과 별개로 동작합니다. 다른 탭에서는 기록을 일시 중지합니다. 기록한 탭이 닫히거나 터미널 도구를 떠나면 수집을 마치고 편집할 수 있는 초안을 남깁니다. 민감한 명령, 여러 줄, 변수 구문이 포함된 입력 등은 제외합니다. 필터가 모든 비밀값을 판별할 수는 없습니다. 저장할 때 명령·대기 문구·기본값은 원문으로 남습니다.

재생할 때 같은 셸의 열린 탭 한 개를 지정합니다. 명령에는 스니펫과 같은 변수 구문을 사용할 수 있으며, 같은 이름의 변수는 단계가 달라도 기본값이 같아야 합니다. 템플릿과 치환 결과는 각각 UTF-8 기준 4,095바이트 이하입니다. 검토 화면에서 실제로 전송할 명령을 확인합니다. 운영 환경은 `PROD`, 그 밖의 관리자 추정 대상은 `ADMIN`을 입력합니다. Windows-949·1252 탭은 전체 명령의 문자 변환을 먼저 검사합니다.

각 단계는 새 빈 프롬프트까지 기다립니다. 제한 시간은 1~300초이며 기본값은 10초입니다. 대기 문구는 이전 출력, 명령 입력 줄과 프롬프트를 제외한 새 출력에서 대소문자를 구분해 찾습니다. 자동 줄바꿈은 이어서 읽습니다. 셸이 보고한 OSC 133 종료 코드가 0이 아니거나 일부 명령·경로 오류가 감지되면 다음 단계를 보내지 않습니다. 셸이 종료 코드를 보고하지 않으면 오류를 놓칠 수 있고 정상 출력이 오류 문구와 일치할 수도 있습니다. 재생 중 입력·화면 크기·대상 변경이나 시간 초과도 중단 사유입니다. 이미 보낸 작업은 취소하지 않습니다. 단계별 재생 기록은 원본 단계와 상태·소요 시간을 표시하며 재생 시 입력한 변수 값과 출력은 기록에 남기지 않습니다. 터미널 화면과 셸 자체 기록에는 실제 명령이 보일 수 있습니다.

**화면 설정 → 입력**은 열린 모든 터미널에 적용됩니다. `Ctrl+Shift+C`는 현재 선택 영역을 복사하고 `Ctrl+Shift+V`는 클립보드의 일반 텍스트를 붙여넣습니다. 자동 복사와 우클릭 붙여넣기는 기본으로 꺼져 있습니다. 자동 복사를 켜면 마우스로 선택한 내용을 시스템 클립보드에 씁니다. 검색 결과 강조에는 적용하지 않습니다. 마우스 보고를 요청한 터미널 프로그램은 우클릭을 그대로 받습니다. 기존 마우스 프로토콜의 좌표 바이트에는 문자 인코딩 변환을 적용하지 않습니다.

Backspace는 기본 DEL 또는 BS, Delete는 기본 `ESC [3~` 또는 DEL을 선택할 수 있습니다. Home과 End는 기본 터미널 모드, `ESC [1~`·`ESC [4~`, `Ctrl+A`·`Ctrl+E` 중에서 지정합니다. 조합 키와 IME 조합 중인 입력은 기존 키 처리를 유지합니다.

일반 붙여넣기 이벤트와 단축키, 우클릭은 같은 확인 절차를 거칩니다. `PROD`로 표시된 세션에서는 한 줄도 확인합니다. 다른 탭에서는 끝 줄바꿈을 포함한 여러 줄, 제어 문자·텍스트 방향 제어, 암호·토큰 대입이나 인증 헤더·개인 키 머리말·접속 주소의 암호 등 알려진 패턴이 있으면 확인합니다. 단독 비밀번호처럼 구분할 단서가 없는 입력은 감지하지 못할 수 있습니다. 환경이 지정되지 않은 직접 연결에는 운영 환경 판정이 적용되지 않습니다.

**화면 설정 → 입력 → 붙여넣기 보호**에서 **항상 확인**을 선택하면 일반 한 줄도 붙여넣기 전에 확인합니다. 클립보드와 명령 기록, 스니펫에 같은 설정을 적용합니다. **확인 후 입력 지연**은 즉시 또는 3·5·10초 중 고릅니다. 초기 설정은 위험을 감지할 때 확인하고 승인 직후 입력합니다. 확인창에서 지연을 바꿔도 해당 입력에만 적용됩니다.

확인창은 대상, 줄 수, UTF-8 기준 바이트 수와 사유만 보여 주고 취소에 초점을 둡니다. 대기 중 창을 벗어나면 다시 확인해야 합니다. 클립보드가 바뀌어도 처음 확인한 내용을 해당 탭에만 보냅니다. 취소하거나 탭이 숨겨지거나 세션이 종료되면 대기 중인 내용을 버립니다. 승인한 입력은 셸이나 원격 프로그램의 출력과 기록에 남을 수 있습니다.

터미널 탭은 끌거나 탭에 초점을 둔 상태에서 `Alt+←/→`로 이동합니다. 탭 오른쪽의 **터미널 탭 관리**, 우클릭 또는 `Shift+F10`에서 고정하거나 순서를 변경할 수 있습니다. 고정한 탭은 왼쪽에 표시하며 고정 상태가 같은 탭끼리 순서를 바꿉니다. 탭을 이동해도 실행 중인 셸과 출력은 유지됩니다.

**터미널 배치**(SP-UI-004, SP-AT-004)는 탭 목록 오른쪽에 있습니다. 탭 두 개부터 좌우·상하, 세 개부터 2×2를 선택할 수 있습니다. 세 영역에서는 아래쪽이 양쪽 열에 걸칩니다. 분할선을 끌거나 초점을 맞춘 뒤 방향키로 비율을 조절합니다. Home·End로 최소·최대 위치로 옮기고 두 번 클릭하면 절반으로 맞춥니다. 창이 좁아져도 저장한 비율은 유지됩니다.

- 영역 안에서 터미널을 클릭하면 그 탭으로 입력, 찾기, 명령 기록, 스니펫과 연동한 SFTP 파일 탐색이 전환됩니다. 같은 주소의 연결도 세션 ID로 구분합니다. 백그라운드 탭의 자동 재연결은 해당 영역만 교체하고 이전 탭의 출력은 남겨 둡니다.
- 탭 목록에서 화면에 없는 탭을 선택하면 활성 영역에 표시합니다. 영역의 선택 목록에서 다른 영역에 보이는 탭을 고르면 둘의 위치가 바뀝니다. **이 터미널 확대**를 누른 뒤 **분할로 복귀**하면 원래 배치가 돌아옵니다. 탭 고정·정렬·확대는 셸을 재시작하지 않습니다.
- **동시 입력**에서 분할 영역을 선택하면 현재 표시한 탭만 선택합니다. 일부 탭에서 입력 또는 SSH 일괄 실행이 불가능하면 대상을 직접 고릅니다. 확대 상태에서는 분할 대상 선택을 제공하지 않습니다. 한 줄 검토와 운영·관리자 확인, 전송 직전 상태 검사는 그대로 적용합니다.
- 재시작 시 탭 번호로 영역 순서와 활성 탭, 분할 비율을 복원합니다(SP-UI-012). 확대 상태, 분리 창, 셸 출력, 실행 중인 명령은 복원하지 않습니다. 직접 입력한 SSH 세션과 자동 복구 전의 이전 탭은 저장에서 제외합니다. 각 영역에서 다시 열기를 눌러야 셸이나 연결을 시작합니다. 유효하지 않은 분할 설정은 버리고 나머지 탭은 유지합니다.

**별도 창으로 분리**(SP-UI-005, SP-AT-004)는 Windows에서 열린 터미널 탭에 적용됩니다. 작업 공간과 분리 창에서 각각 `F11`로 전체 화면을 전환합니다. 원래 영역의 **창으로 이동**을 누르면 최소화한 창도 다시 열립니다. 양쪽의 **탭으로 복귀** 또는 분리 창의 ×로 돌아오면 출력과 입력 중이던 명령이 유지됩니다. 원래 탭을 닫으면 확인 후 셸과 분리 창이 함께 종료됩니다.

- 셸 출력 읽기, 장치 질의 응답, 입력 대기열, 시간 로그, SSH 복구와 SFTP는 원래 탭이 담당합니다. 분리 창에는 화면과 설정을 전달합니다. 출력 대기량이 한도에 이르면 밀린 쓰기를 마친 뒤 최신 화면으로 맞춥니다. 주소에는 매번 새로 만든 창 식별자만 넣습니다. 분리 창은 앱 명령 중 자기 창의 전체 화면 전환만 직접 요청할 수 있습니다.
- 분리 창에서 붙여넣기 확인과 지연 설정을 적용합니다. SSH 자동 재연결은 새 탭에서 시작합니다. 끊어진 창에는 이전 출력이 남고 새 탭으로 입력을 전달하지 않습니다. 출력 검색·저장과 매크로는 원래 탭으로 돌아와 사용하세요. 매크로를 기록하는 동안은 분리할 수 없습니다.

**탭 복제**와 **최근 닫은 탭**은 같은 종류의 새 셸 또는 새 SSH 연결을 엽니다. 저장된 SSH는 현재 연결 정의를 다시 확인하고, 직접 입력한 SSH는 마지막 호스트·포트·사용자를 채웁니다. SSH는 기존 인증 방식을 선택하며 호스트 키 및 운영 환경 확인을 거칩니다. 키 파일 경로, 암호, 출력과 명령은 복제하지 않습니다. 닫은 탭은 앱 메모리에 최대 12개까지 둡니다. **고정하지 않은 탭 닫기**는 확인한 뒤 해당 탭의 작업을 종료하고, 닫기에 실패한 탭은 남겨 오류를 표시합니다.

**화면 설정 → 터미널**은 PowerShell, CMD, SSH에 공통으로 적용됩니다. 터미널 도구 모음의 톱니바퀴나 명령 팔레트의 **터미널 화면 설정**으로도 열 수 있습니다. 글꼴, 글자 크기(10~28px), 줄 높이(1~1.8배), 색상표, 커서 모양·깜박임과 합자 설정을 바꾸면 기존 셸을 유지하면서 화면을 갱신합니다. 합자는 지원 글꼴에서 `->`, `===` 같은 연산자를 묶어 표시합니다. 시각적 알림을 켜면 활성 탭에서 BEL 신호를 받았을 때 테두리와 알림을 잠시 표시합니다. 표시 설정은 이 기기의 WebView에 저장합니다. 투명도와 안티앨리어싱 조정은 지원하지 않습니다.

메모리 스크롤백은 탭마다 기본 10,000줄입니다. 설정 범위는 100~100,000줄이며 열린 탭의 기록을 지우지 않도록 새 탭에서만 새 값을 사용합니다. `Ctrl+Shift+F`로 현재 탭을 검색합니다. 일반 문자열을 대소문자로 구분할 수 있고 `Enter`와 `Shift+Enter`로 앞뒤로 이동합니다. 일치하는 위치는 처음 500개까지 강조하며 이 한도에 도달하면 `500+`로 표시합니다. 검색어는 검색을 닫거나 탭을 닫으면 지웁니다.

**정규식 필터**는 적용 시점의 활성 버퍼를 줄 단위로 검사합니다. 화면 너비에 따라 나뉜 줄을 합친 뒤 Web Worker에서 유니코드 정규식을 실행합니다. 패턴은 UTF-16 코드 단위로 최대 512자, 출력은 8,388,608자입니다. 1.5초가 지나거나 입력을 바꾸거나 창을 닫으면 실행을 중단합니다. 총 일치 줄 수를 계산하고 처음 200줄을 보여 줍니다. 줄마다 첫 일치 위치 주변을 최대 512자까지 표시합니다. 오류·경고 버튼은 식을 입력해 주며 사용자가 적용한 시점에만 검사합니다. 필터와 결과는 저장하지 않습니다.

**출력 찾기 → 강조**는 오류·경고를 각각 켜고 정규식 8개에 색상과 대소문자 구분을 지정할 수 있습니다. 기본값은 모두 꺼짐입니다. 먼저 나오는 사용자 규칙이 우선합니다. 각 식은 UTF-16 코드 단위 256자로 제한하며 적용한 규칙은 이 기기의 WebView에 평문으로 저장합니다. 출력은 저장하지 않습니다. 활성 탭의 일반 화면과 현재 보이는 스크롤백에서만 검사합니다. 화면을 갱신할 때 65,536자 이내의 줄을 별도 Worker에 보내고 최대 500개 구간을 표시합니다. 1.5초를 넘기면 Worker를 종료하고 설정을 바꿀 수 있도록 알립니다. 숨긴 탭과 대체 화면에서는 강조를 중단합니다.

일반 웹 주소와 OSC 8 링크를 클릭하면 실제 목적지의 호스트와 전체 주소를 표시합니다. 사용자가 복사하거나 기본 브라우저에서 열기를 선택할 수 있습니다. HTTP와 HTTPS만 지원하고 계정 정보나 제어 문자가 들어 있는 주소는 거부합니다. Windows에서는 정규화된 주소를 다시 검사해 `ShellExecuteW`에 직접 전달합니다. 자동 인식과 강조는 한글 너비와 자동 줄바꿈을 고려하며, 숨김 문자가 포함된 줄과 32행 또는 16,384칸을 넘는 논리적 줄은 건너뜁니다.

터미널의 `출력 저장`은 저장 버튼을 누른 시점에 선택한 탭의 기본 화면과 메모리 스크롤백을 캡처합니다. TXT는 화면 너비에 맞춰 줄바꿈된 내용을 한 줄로 이어 저장하며, ANSI는 xterm.js 직렬화로 색상과 커서 이동 등 화면 형식을 저장합니다. `vim` 같은 프로그램의 대체 화면과 이미 스크롤백에서 밀려난 출력은 저장 범위에서 제외합니다. 두 형식 모두 16 MiB 이하의 UTF-8 파일을 새 경로에 게시합니다. 사용자 입력이 화면에 표시된 경우 파일에 포함되며, 내용과 경로는 작업 기록에 추가하지 않습니다. [xterm.js SerializeAddon](https://github.com/xtermjs/xterm.js/tree/6.0.0/addons/addon-serialize)

**화면 설정 → 터미널 → 출력 파일 기본 폴더**(SP-ST-002)는 이 기기의 WebView2 프로필에 선택한 폴더 경로만 남깁니다. 기본 폴더를 지정하면 출력 저장 창을 연 UTC 시각을 사용해 TXT·ANSI·LOG 또는 세션 ZIP 경로를 제안합니다. 파일명에 프로젝트·연결·사용자 이름을 넣지 않습니다. 저장 창에서 바꾼 경로는 기본 설정에 반영하지 않습니다. 저장을 눌러야 새 파일을 만들며 기존 파일은 덮어쓰지 않습니다. **해제** 또는 **터미널 기본값 복원**으로 기본 폴더를 지울 수 있습니다.

**인쇄 미리보기**는 선택한 탭의 기본 화면과 스크롤백 또는 중지한 시간 로그를 일반 텍스트로 고정합니다. 화면의 숨김 문자(SGR 8)가 들어 있는 줄 전체를 제외합니다. 미리보기 한도는 UTF-8 2 MiB입니다. 인쇄 전용 스타일은 작업 공간과 대화상자를 숨기고 미리보기와 같은 텍스트만 인쇄합니다. 실제 프린터 선택과 취소는 시스템 인쇄 창에서 처리합니다.

**시간 로그**는 기본으로 꺼져 있습니다. 시작한 뒤 xterm이 일반 화면에서 줄바꿈을 처리한 시각을 UTC 밀리초로 기록합니다. Windows ConPTY가 줄바꿈 대신 아래 행의 첫 열로 커서를 옮기는 경우도 처리합니다. 자동 줄바꿈은 한 줄로 합칩니다. 과거 버퍼와 기록 시작 전부터 있던 미완성 줄, 대체 화면, 빈 줄, 줄바꿈 없이 끝난 마지막 줄은 수집하지 않습니다. 새 탭이나 복원한 탭으로 기록 상태를 넘기지 않습니다.

입력 이벤트 본문은 시간 로그에 보관하지 않습니다. 입력이 반향될 것으로 예상되는 줄, 인식한 프롬프트·암호·개인 키·개인정보·SQL 리터럴, 숨김 문자, 4,095바이트를 넘는 줄 등은 통째로 제외합니다. 커서 위치와 장치 상태에 대한 자동 응답은 명령 입력으로 처리하지 않습니다. 서버가 따로 출력한 값이나 임의의 비밀 문자열은 식별하지 못할 수 있습니다.

기록 중지 후 저장할 내용을 검토할 수 있습니다. 여러 줄에 걸친 개인 키의 시작을 감지한 경우 **이어서 기록**을 눌러도 끝 표시까지 제외합니다. 기록을 중지한 사이에 끝 표시가 지나가서 이후 출력까지 제외되고 저장할 줄이 없다면 민감한 출력이 끝난 것을 확인한 뒤 **로그 초기화**를 누릅니다. 탭마다 최대 2만 줄 또는 8 MiB에서 기록을 중지합니다. 출력만 기록한 경우 **저장**을 누르면 새 `.log` 파일에 UTF-8과 CRLF로 기록합니다. 저장에 실패하면 메모리 로그를 유지하며 저장 성공·지우기·탭 종료 시 비웁니다.

**세션 녹화(SP-TM-024)**는 시간 로그에 입력 이벤트를 함께 남기는 선택 기능입니다. 명령 제출과 Ctrl+C·Ctrl+L 기록은 각각 기본으로 꺼져 있습니다. 사용자 지정 셸과 시작 명령 탭에서는 입력 녹화를 제공하지 않습니다. 사용자가 일반 셸 프롬프트에서 Enter를 누른 시각을 기준으로, 화면에 명령이 표시되고 입력이 완료된 경우에만 `command` 이벤트를 남깁니다. 민감 정보로 감지한 명령과 민감한 붙여넣기, 표시되지 않은 입력, 암호 질문과 대체 화면은 제외합니다. 빈 프롬프트에서 직접 누른 Ctrl+C와 Ctrl+L은 각각 `interrupt`, `clear`입니다. 입력 이벤트는 키보드 원문과 명령 내용을 저장하지 않으며 명령 기록·매크로를 자동으로 켜지 않습니다. 입력을 재생하는 기능은 제공하지 않습니다.

입력 기록을 선택한 경우 두 기록 중 하나가 한도에 이르면 함께 중지합니다. 입력 한도는 2만 건 또는 2 MiB입니다. 중지한 동안 받은 SSH 응답은 재개 후 입력 기록에 추가하지 않습니다. **출력 로그**와 **입력 이벤트**를 전환해 검토하고, **JSONL 원문**으로 실제 이벤트를 확인할 수 있습니다. 인쇄 대상은 현재 선택한 내용입니다.

`export_terminal_recording`은 새 ZIP의 `output.log`와 `input.jsonl`에 UTF-8과 CRLF로 두 기록을 따로 저장합니다. 입력은 UTC 밀리초 시각 `at`과 동작 종류 `type`만 있는 JSON 객체를 한 줄에 하나씩 저장합니다. 둘 중 하나만 비어 있어도 저장할 수 있습니다. 네이티브 코드에서 행 형식과 크기를 확인하고 임시 ZIP을 완성한 뒤 기존 파일을 덮어쓰지 않고 게시합니다. ZIP은 암호화되지 않으며 저장 후 파일 삭제와 공유 관리는 사용자가 담당합니다.

Windows ConPTY에서 TXT 저장과 정규식 필터는 논리적 한 줄의 마지막 행에서 오른쪽 끝 칸까지 채워진 일반 공백을 제거합니다. 터미널이 화면을 지우려고 넣은 공백과 사용자가 끝 칸까지 직접 채운 공백을 구분할 수 없기 때문입니다. 줄이 이어지는 부분의 공백, 오른쪽 끝에 닿지 않는 공백과 내장 SSH 세션의 공백은 유지합니다. `tests/terminal-text.test.mjs`에서 실제 xterm 버퍼의 한글 줄바꿈과 공백을 검사합니다.

다른 탭이나 화면을 보고 있는 동안 터미널에 출력 바이트가 도착하면 해당 탭에 `새 출력`을 표시합니다. 탭을 확인하면 표시를 지우고, 출력 내용과 표시 상태는 저장하지 않습니다. 제어 문자만 들어온 경우에도 표시될 수 있으며 OS 알림이나 창이 가려졌는지 감지는 아직 제공하지 않습니다.

Windows SSH는 시스템 OpenSSH의 `ssh-keyscan`으로 대상의 공개 키 후보를 조회합니다. 이 조회 자체는 서버를 인증하지 않으므로 사용자가 별도의 경로로 SHA-256 지문을 비교해 하나를 선택해야 합니다. 확인한 키는 앱 데이터의 별도 `ssh-trust.sqlite`에 호스트·포트별로 저장하며 암호와 개인 키는 저장하지 않습니다. 실제 접속에서는 선택한 키만 들어 있는 임시 파일과 [OpenSSH의 엄격한 호스트 키 검사](https://man.openbsd.org/ssh_config#StrictHostKeyChecking)를 사용합니다. 개인·시스템 SSH 설정은 읽지 않으며 프록시·포워딩을 자동 실행하지 않습니다. 키가 달라지면 인증 전에 차단되고, 별도 재조회와 `교체` 확인 후에만 기존 키를 원자적으로 교체합니다. 신뢰·교체 이력은 호스트·포트·이전/새 지문과 함께 같은 트랜잭션에 기록하며 작업 기록 화면에서 조회할 수 있습니다. 저장소의 변조 방지와 자동 백업은 아직 없습니다. 정상 종료 시 임시 키 파일은 삭제되지만 앱이 강제 종료되면 공개 키만 포함된 파일이 남을 수 있습니다.

SSH 터미널은 내장 SSH와 Windows OpenSSH를 사용합니다. 호스트/IP·사용자 이름은 영문으로 입력합니다. 호스트 키는 Ed25519, ECDSA 및 RSA-SHA2를 지원하며 서버 인증서는 아직 지원하지 않습니다. 프로젝트별 연결 정의에 이름·호스트·포트·사용자·환경을 저장하고 수정·삭제할 수 있습니다. 동시 수정은 버전으로 감지하고 연결 시 확인한 정의가 바뀌었으면 접속을 중단합니다. 저장된 `PROD` 연결은 Rust 명령에서 `PROD` 입력을 확인하고 터미널에 환경을 표시합니다. 직접 입력한 임시 연결은 환경 미지정이며 저장된 연결의 운영 환경 확인이 적용되지 않으므로 전체 호스트에 대한 접근 정책이 아닙니다. 연결 정의 삭제와 호스트 키 교체는 이미 열린 세션을 종료하지 않습니다. Windows OpenSSH를 사용할 때는 암호를 터미널에서 직접 입력하고 암호 인증 프롬프트는 한 번으로 제한합니다. 세션에 키 파일을 1~8개 지정할 수 있습니다. OpenSSH는 선택한 키만 사용하며 서버의 인증 시도 제한에 도달하면 나머지 키를 확인하기 전에 종료될 수 있습니다. 암호화된 키의 암호는 터미널에 직접 입력하며 키 경로와 암호는 저장하지 않습니다. OpenSSH의 경로 확장을 피하기 위해 키 경로의 `%`와 `${...}`는 거절합니다. 에이전트에 등록된 공개 키 파일 사용은 OpenSSH에 의존하며 별도 실서버 검증이 필요합니다. 다단계 경유와 터널은 내장 SSH를 사용합니다. 터미널의 자동 재연결과 다른 OS 검증은 아직 없습니다. 사용자 지정 SSH 설정은 보안 정책을 우회하지 않도록 적용하지 않습니다.

저장된 연결은 SSH 연결 창의 **세션 설정** 또는 열려 있는 탭의 **세션 설정**에서 조정합니다. 직접 지정한 항목만 기기 내 프로젝트·연결 ID별로 보관합니다. 나머지는 **화면 설정 → 터미널**을 따릅니다. **기본값 사용**을 누른 뒤 저장하면 전체 설정을 다시 따릅니다. SSH 프로필 교환 파일에 이 설정을 포함하지 않습니다. 표시 설정은 같은 프로필의 열린 탭에 바로 적용하며 인코딩과 스크롤백은 새 연결부터 바뀝니다.

내장 SSH는 기본 UTF-8 외에 Windows-949와 Windows-1252를 지원합니다. **파일 탐색 함께 열기**, 프로필 암호 또는 경유 연결을 사용하는 경우에 적용됩니다. Windows OpenSSH는 ConPTY의 UTF-8을 유지합니다. 인코딩은 SFTP 파일 이름이나 문서의 인코딩에 영향을 주지 않습니다. 내장 SSH에서 Windows 문자 집합을 사용하면 입력 한 건 전체를 변환한 뒤 원문과 대조합니다. 표현할 수 없는 문자가 있거나 입력이 UTF-8 기준 1MiB를 넘거나 전송 대기열 공간이 부족하면 해당 입력을 보내지 않습니다.

저장된 SSH 연결과 주소를 직접 입력하는 SSH 연결에서 **파일 탐색 함께 열기**는 기본으로 켜져 있습니다. 서버가 두 세션 채널을 허용하면 암호, 개인 키, SSH 에이전트 또는 서버 대화형 인증으로 한 번 로그인하고 하나의 SSH 연결에서 셸과 SFTP v3를 엽니다. 다단계 경유는 저장된 연결에서 사용할 수 있습니다. SFTP 승인 전의 SSH 흐름 제어와 표준 오류 출력은 건너뜁니다. SFTP 시작이 실패하면 실패 단계가 파일 창에 표시됩니다. 승인 응답이 없으면 SFTP 채널을 닫으며 터미널은 계속 사용할 수 있습니다. 파일 탐색을 끊은 상태는 SSH 탭별로 유지하며, 파일 창에서 SFTP를 다시 열 수 있습니다. 터미널을 닫으면 연동된 파일 연결도 닫힙니다. 별도로 열어 둔 독립 SFTP 연결은 터미널과 연동된 파일 탐색이 닫히면 이전에 보던 폴더로 돌아옵니다. 파일 탐색 영역을 닫았으면 터미널의 **SSH 원격 파일 보기**로 파일 목록을 다시 표시합니다. SSH 연결 창의 체크를 풀면 터미널만 엽니다. 동기화 설정을 프로필로 저장하려면 저장된 SSH 연결을 사용합니다. [SSH 연결 프로토콜](https://datatracker.ietf.org/doc/html/rfc4254)

OpenSSH의 `MaxSessions 1`처럼 서버가 두 번째 세션 채널을 거절하거나 공유 채널에서 SFTP 시작을 거부하면 암호나 개인 키 파일만 사용한 경우에 한해 같은 대상에 파일 전용 SSH 연결을 한 번 자동으로 시도합니다. SFTP 버전 응답 전에 채널이 닫히는 경우에도 적용됩니다. 터미널과 같은 호스트 키를 검증하고 연결 창에서 사용한 자격 증명으로 대상에 다시 인증합니다. 경유 중이면 이미 인증된 경로를 사용합니다. 각 터미널 탭은 열린 SFTP 연결과 폴더 위치, 방문 이력, 이름 필터, 경로 따라가기 설정을 유지합니다. 파일 연결을 직접 끊으면 해당 탭에서 **SSH 세션의 SFTP 다시 열기**로 재개할 수 있습니다. 터미널이 종료되면 연동 파일 연결을 닫습니다. 자동 연결에 실패하면 **별도 SFTP 연결**에서 지문과 자격 증명을 확인한 뒤 직접 다시 시도할 수 있습니다. [OpenSSH MaxSessions](https://man.openbsd.org/sshd_config#MaxSessions)

**SSH 네트워크 단절 복구(SP-CN-004, SP-NFR-004, SP-ST-004)**는 내장 SSH의 전송 계층에서 연결 손실, 입출력 오류, KeepAlive 시간 초과를 구분합니다. KeepAlive는 유휴 간격 60초와 응답 누락 한도 3으로 설정합니다. 사용자가 닫은 탭, 원격 셸의 종료 코드·신호·EOF, 채널 종료, 서버의 명시적인 SSH 종료 통지는 자동 재연결을 시작하지 않습니다.

직접 입력한 대상 또는 DEV·STAGING 프로필에 내장 SSH 암호로 접속할 때 **연결이 끊기면 자동 재연결**을 선택할 수 있습니다. 매번 기본값은 꺼짐이며 복원 정보나 연결 정의에 저장하지 않습니다. PROD·경유·개인 키·SSH 에이전트·서버 대화형 인증·Windows OpenSSH 접속은 직접 다시 로그인합니다.

1. 최초 연결에서 허용한 횟수(기본 3, 최대 5)를 Rust가 관리합니다. 끊긴 탭의 종료 상태와 일회성 승인으로만 `recover_ssh_terminal`을 호출할 수 있습니다. 대상과 계정은 기존 세션에서 가져옵니다. 탭을 닫거나 `stop_ssh_recovery`로 취소하면 승인이 만료됩니다.
2. 같은 단절에서 1초, 2초, 4초, 8초, 16초 순으로 기다리며 주소 해석과 TCP 연결에 회당 최대 8초를 허용합니다. 이 단계의 실패만 반복합니다. 시도와 실패 사유는 이전 탭에 표시하고 해당 탭을 닫으면 지웁니다. 새 탭에서 다시 단절되면 남은 횟수만 사용합니다.
3. 프로필과 프로젝트 보관 상태, 최초 연결의 호스트 키를 다시 확인합니다. 직접 입력한 암호는 재연결 허용 시 세션 메모리에만 유지합니다. Windows에 저장하기로 했거나 저장된 암호를 사용했다면 현재 프로필과 키에 연결된 암호를 자격 증명 관리자에서 다시 읽습니다. 호스트 검증, 인증 또는 셸 시작 실패 시 추가 로그인을 중지합니다.
4. 이전 출력과 시간 로그는 이전 탭에 남습니다. 새 ID로 셸과 입력 대기열을 만들고, 기존 명령·매크로·편집·전송을 넘기지 않습니다. 연동한 SFTP는 새 연결의 시작 폴더에서 열며, 사용자가 끊은 SFTP와 빠른 터미널에서 접은 파일 패널은 그 선택을 유지합니다. 기존 파일 편집과 전송 대기열은 원래 연결을 기준으로 처리합니다.

**터미널 경로 따라가기**를 켜면 파일 창이 셸의 `OSC 7` 보고를 받아 이동합니다. SSH에서 함께 연 SFTP는 같은 서버가 여러 탭에 있어도 탭 ID가 일치해야 합니다. 단독 SFTP에서는 저장된 프로필 ID와 버전이 일치하는 경우에만 따라갑니다. 원격 셸이 보고하는 경로를 로컬 파일 경로로 해석하지 않습니다.

**터미널에 경로 입력**은 SSH 탭과 연계된 SFTP를 함께 볼 때 사용할 수 있습니다. 탭 번호와 연결 대상, 실제 목록을 읽은 폴더의 `cd` 명령을 먼저 표시합니다. 주소 칸에 입력만 한 경로는 사용하지 않습니다. 확인 중에는 폴더 따라가기를 일시 중지합니다. 입력 직전 세션과 폴더, 활성 SSH 탭을 다시 확인하고, 대체 화면 버퍼를 쓰는 프로그램이나 종료 중인 탭에는 보내지 않습니다. 별도로 로그인한 독립 파일 창이나 FTP에는 이 기능이 없습니다.

입력은 POSIX 셸의 빈 프롬프트에서만 사용합니다. 명령은 절대 경로를 작은따옴표로 묶고 경로 안의 작은따옴표를 이스케이프합니다. 제어 문자, 방향 제어 문자, 손상된 문자와 UTF-8 기준 4,095바이트를 넘는 명령은 거부합니다. 자동 줄바꿈은 없으며 사용자가 Enter를 눌러 실행합니다. 원격 프로그램의 종류와 기존 입력 내용은 자동 판별하지 못합니다. 실행한 경로는 셸 기록에 남을 수 있고 SFTP의 루트가 셸과 다를 수 있습니다.

SSH 서버가 일반 암호 인증 대신 대화형 인증을 제공하면, 입력하거나 저장한 암호로 화면에 표시되지 않는 단일 `Password:` 질문에 답할 수 있습니다. 이 방식으로 일회용 코드나 추가 질문에 자동 응답하지 않습니다. [SSH 대화형 인증](https://www.rfc-editor.org/rfc/rfc4256.html)

**서버 대화형 인증**을 직접 선택하면 내장 SSH, SFTP, 경유 연결과 SSH 터널에서 호스트 키를 검증한 뒤 서버가 보낸 질문에 답할 수 있습니다. 연결 테스트도 같은 인증 창을 사용합니다. 경유 서버마다 인증 방식을 따로 선택할 수 있으며, 질문이 도착한 서버의 주소와 경유 순서를 표시합니다. 안내만 있으면 **계속**으로 확인하고, 질문이 있으면 서버의 표시 지시에 따라 일반 입력란과 암호 입력란을 구분합니다.

한 번에 질문 8개, 서버 요청 8회까지 받습니다. 한 응답은 UTF-8 기준 4,096바이트까지입니다. 답변 대기는 회당 최대 2분이고 서버 한 대의 대화형 인증 전체 제한은 5분입니다. 입력 취소, 서버 연결 종료나 시간 초과 시 대기 중인 요청을 폐기합니다. 질문이 열린 창에서 해당 요청에 한 번만 응답할 수 있습니다. 답변은 저장 암호, 작업 기록이나 세션 복원 정보에 포함하지 않습니다.

**암호 + 서버 대화형 인증**, **개인 키 + 서버 대화형 인증**, **SSH 에이전트 + 서버 대화형 인증**은 첫 인증을 같은 SSH 연결에서 이어갑니다. 서버가 첫 인증을 부분 승인하고 남은 방식에 `keyboard-interactive`가 있을 때만 추가 인증을 요청합니다. 첫 단계에서 거부되면 다른 방식을 시도하지 않고, 첫 단계에서 완전히 승인되면 추가 질문 없이 로그인합니다. 저장된 암호는 호스트 키와의 일치 여부를 확인한 뒤 사용합니다. 선택한 경우에만 전체 연결이 성공한 다음 첫 암호를 저장합니다. 파일 탐색을 꺼도 추가 인증은 내장 SSH로 처리합니다.

**SSH 에이전트**는 Windows에서 기본적으로 `\\.\pipe\openssh-ssh-agent`에 연결합니다. 앱을 시작할 때 `SSH_AUTH_SOCK`을 설정했다면 로컬 Windows 파이프 이름만 허용합니다. 키 목록은 5초 안에 읽어야 하며 로그인 요청 후 서명에는 서버별 SSH 접속 제한 시간이 적용됩니다. StackPort가 에이전트 서비스를 시작하거나 키를 등록하지 않습니다.

창에는 키 종류, 설명과 SHA-256 지문을 전달합니다. 서버마다 한 개를 명시적으로 선택합니다. 호스트 키 검증 후 에이전트에 해당 SSH 연결 정보를 전달하고, 같은 에이전트 연결에서 선택한 지문을 다시 조회해 서명을 요청합니다. `session-bind@openssh.com` 확장에 실패 응답을 보내는 구형 에이전트도 지원합니다. 키를 찾을 수 없거나 서명을 거절하면 중단합니다. 서버로 에이전트를 전달하지 않습니다. SSH 인증서와 일반 목록에 나오지 않는 대상 제한 키는 선택할 수 없습니다.

에이전트 사용 시 자동 재연결과 공유 SFTP 거부 후 자동 재서명은 사용하지 않습니다. **별도 SFTP 연결**에서 키를 새로 선택하세요. 에이전트 키의 지문과 설명은 프로필·감사 기록·복원 정보에 저장하지 않습니다.

대화형 인증에서는 인증 질문의 안내와 별도로 수신한 `SSH_MSG_USERAUTH_BANNER`도 읽을 수 있습니다. 서버 공지는 다음 대화형 응답을 처리할 때 입력란 없이 표시합니다. **계속**은 로컬 확인이며 답변을 서버에 전송하지 않습니다. 한 번에 8,192바이트를 넘거나 지원하지 않는 제어 문자가 있는 공지는 표시 제한을 알립니다.

대화형 인증 후 셸과 SFTP는 같은 연결을 사용합니다. 처음 열거나 나중에 다시 연 공유 채널이 거부되면 터미널을 유지하고 **별도 SFTP 연결**을 제안합니다. 대상 서버의 인증 방식만 미리 선택하며 키 파일 지정, 운영 환경 확인과 대화형 질문은 다시 진행합니다.

Windows에서 저장된 SSH 프로필로 직접 연결할 때 **연결 성공 후 Windows에 암호 저장**을 선택할 수 있습니다. **저장한 암호 사용**은 SSH와 SFTP를 함께 열 때, SFTP만 열 때, 터미널만 열고 **프로필 암호** 인증을 선택했을 때 사용할 수 있습니다. 암호는 작업 공간, 프로필 버전과 신뢰한 SSH 호스트 키에 묶입니다. 프로필이나 호스트 키가 바뀌면 변경된 설정에서 암호를 다시 입력해야 합니다. 연결 화면의 **저장한 암호 삭제** 또는 프로필·프로젝트 삭제로 Windows 항목을 지웁니다.

**폴더 트리**는 로컬 및 각 원격 파일 세션에서 따로 켜고 끕니다. 시작할 때는 현재 목록을 사용합니다. 화살표로 펼친 폴더만 한 단계씩 조회하고, 접으면 해당 하위 목록을 버립니다. 숨김 파일 표시 설정을 따르며 파일 이름 검색은 트리에 적용하지 않습니다. 폴더 이름이나 Enter로 이동하면 파일 목록과 방문 기록을 갱신합니다. 트리 안에서 이동하면 펼쳐 둔 이웃 폴더가 유지되고, 트리 밖의 경로로 이동하면 새 위치가 기준이 됩니다. 업로드와 다운로드는 현재 파일 목록의 위치를 사용합니다. 트리에는 파일을 끌어 놓을 수 없습니다.

로컬·SFTP 트리는 조회 전에 경로가 바뀌지 않았는지 확인합니다. SFTP는 서버가 반환한 경로의 원본 바이트를 보존하고 `LSTAT`으로 폴더임을 확인합니다. FTP와 FTPS는 펼친 폴더를 읽은 뒤 작업 위치를 원래대로 돌립니다. 링크와 종류를 확인할 수 없는 항목은 트리에서 제외합니다. 폴더 목록이 잘린 경우 안내가 표시됩니다. 한 트리에서 최대 4,096개 항목을 유지하고 깊이 32에 도달하면 폴더 이름을 눌러 그 위치에서 탐색을 이어갈 수 있습니다.

**원격 간 탐색**은 열린 SFTP 두 세션을 ID로 고정합니다. 좌우를 바꿔도 각 세션의 경로, 트리, 검색어와 방문 기록을 유지합니다. 좁은 창에서는 한쪽씩 표시합니다. 터미널 경로 따라가기와 로컬 전송을 잠시 끄며, 선택한 연결이 사라지면 두 원격 창을 함께 보는 모드를 종료합니다.

파일 행의 화살표로 일반 파일 하나를 복사하거나, 여러 파일을 선택해 반대편의 열린 폴더로 순서대로 복사합니다. 파일을 끌어 하위 폴더 행에 놓으면 그 폴더를 대상으로 지정합니다. 양쪽 세션과 경로, 원본 목록 정보를 고정하며 좌우 연결이나 경로가 바뀌면 선택을 지웁니다. FTP·FTPS 간 복사와 폴더 전체 복사는 지원하지 않습니다.

복사 중에는 두 세션에서 다른 전송을 시작할 수 없습니다. 운영 서버에 쓸 때는 재시도를 포함해 매번 `PROD`를 입력하며 백엔드도 확인합니다. 원본을 나눠 읽어 대상의 임시 파일로 보내고, SHA-256 검증을 통과한 새 파일만 공개합니다. 전송 중단은 두 세션에서 공유하고, 송신과 수신 감사 기록은 같은 전송 ID를 사용합니다.

같은 이름이 있으면 기본적으로 해당 파일을 실패로 표시합니다. 일괄 복사에서는 건너뛰기, 새 이름으로 저장, 크기와 수정 시각 또는 SHA-256이 같을 때만 건너뛰기를 선택할 수 있습니다. SHA-256 충돌 비교는 파일당 16 MiB까지 지원합니다. 저장 여부를 확인할 수 없으면 대기열을 멈추고 해당 파일을 재시도에서 제외합니다. 한쪽이 끊겨도 다른 세션으로 자동 대체하지 않습니다.

연결 테스트와 실제 SFTP 연결에서는 서버에 `REALPATH(".")`로 시작 경로를 요청합니다. 서버가 경로 없음, 일반 실패 또는 요청 미지원으로 답하면 같은 채널과 18초 제한 안에서 `REALPATH("")`를 한 번 시도합니다. 권한 거부, 잘못된 경로 응답, 통신 오류, 폴더 열기나 목록 읽기 실패에는 이 재시도를 적용하지 않습니다. 주소창에서 입력한 경로와 파일 변경 전 경로 검증에도 적용하지 않습니다.

파일 탐색과 연결 테스트는 실패한 요청을 `REALPATH`, `OPENDIR`, `READDIR`, `CLOSE`로 구분합니다. 서버가 오류 응답에 넣은 경로나 원문은 표시하지 않습니다. 목록을 읽다가 실패하면 폴더 핸들을 닫고 불완전한 목록을 버립니다. **SFTP 인증 완료** 안내에서 **다른 경로 입력**을 누르면 주소창의 경로가 선택됩니다. 이동에 성공하면 안내가 사라집니다.

서버가 `READDIR`에서 항목 유형을 생략하거나 접근 권한만 보낼 때는 **폴더로 열어 보기**로 해당 경로를 조회할 수 있습니다. 목록 전체에 추가 요청을 보내지 않습니다. 폴더로 열리지 않으면 기존 목록과 방문 기록을 유지합니다. 유형을 알 수 없는 항목에는 전송·편집·삭제·드롭 동작을 제공하지 않으며, 서버가 심볼릭 링크나 특수 파일로 표시한 항목에는 이 열기 동작도 없습니다.

**원격 항목 속성**을 열면 현재 폴더의 경로가 바뀌지 않았는지 확인하고 직계 자식 한 개만 `LSTAT`으로 조회합니다. 크기, 수정·접근 시각, UID·GID, 8진수와 기호로 나타낸 Unix 권한을 표시합니다. 경로를 문자로 정확하게 표시할 수 있을 때만 복사를 제공합니다. 심볼릭 링크는 `READLINK`로 대상 문자열만 읽으며, 서버가 이를 거부해도 링크 자체의 속성을 확인할 수 있습니다.

속성을 조회하면 해당 행이 새 응답으로 교체됩니다. 일반 파일로 확인되면 미리보기와 다운로드를 사용할 수 있고, 폴더로 확인되면 이름을 눌러 열 수 있습니다. 이후 전송과 편집에는 기존의 파일 확인 절차를 그대로 적용합니다. 조회에 실패하면 원래 목록을 유지합니다. 여러 파일을 선택하는 동안에는 속성 조회를 사용할 수 없습니다.

파일 탐색 도구에서 저장된 SSH 연결로 SFTP만 열 수도 있습니다. 인증 전에 저장한 SSH 호스트 키를 비교하며, 암호와 암호화된 개인 키를 지원합니다. 인증 정보는 연결 설정에 보존하지 않습니다. `PROD` 확인과 연결 정의 변경 검사는 SSH 터미널과 동일하게 적용합니다. 서버가 시작 폴더의 경로나 목록 요청을 거부하거나 유효한 경로를 반환하지 않아도 인증된 SFTP 연결을 유지합니다. 원격 파일 주소창에 접근 가능한 폴더의 경로를 입력해 이동할 수 있습니다. 로컬·원격 폴더를 나란히 표시하며 상위 폴더 이동·새로고침·숨김 파일 표시를 제공합니다. 원격 항목의 파일 크기·수정 시간·소유자와 그룹 ID·권한은 서버가 제공한 값입니다. 첫 2,000개 항목을 표시하고 유효한 원격 경로의 원본 바이트는 목록 이동에 유지합니다. [Russh](https://github.com/Eugeny/russh) · [Russh SFTP](https://github.com/AspectUnk/russh-sftp)

**파일 탐색 → FTP / FTPS 연결**에서 임시 파일 연결을 엽니다. 기본값은 명시적 FTPS와 Passive이며, 암시적 FTPS와 Active도 선택할 수 있습니다. FTPS는 로그인 전에 서버 이름과 인증서를 확인하고 제어·데이터 채널을 모두 TLS로 보호합니다. 시스템 신뢰 저장소에 없는 발급자는 연결별 CA 인증서를 추가할 수 있습니다. 평문 FTP는 연결할 때마다 확인이 필요하며 자격 증명은 저장하지 않습니다. Passive 데이터 채널은 제어 연결과 같은 서버 주소를 사용하고, Active는 제어 연결 상대의 접속만 받습니다. [RFC 4217](https://www.rfc-editor.org/rfc/rfc4217.html) · [SuppaFTP](https://github.com/veeso/suppaftp)

기존 로컬·원격 패널에서 폴더 이동, 새로고침, 이름 검색과 정렬, 일반 파일 업·다운로드를 사용할 수 있습니다. 폴더 목록은 `MLSD`를 먼저 요청하고 서버가 지원하지 않으면 `LIST`를 사용합니다. 파일 이름에는 UTF-8, CP949, Windows-1252를 선택할 수 있으며, 바이너리와 ASCII 전송을 지원합니다. SFTP 패널과 FTP 패널 사이에서 전환해도 각각의 폴더 위치가 유지됩니다.

FTP·FTPS 원격 패널에서 **새 폴더**, 파일·폴더의 **이름 변경**과 **다른 폴더로 이동**, 파일·빈 폴더의 **삭제**를 사용할 수 있습니다. 이동 창에서 대상 폴더를 탐색하거나 절대 경로를 확인하면 이동할 경로가 표시됩니다. 삭제 확인 창에는 서버와 원격 경로가 표시됩니다. 작업 직전에 목록을 다시 확인해 항목 종류나 서버가 제공한 크기·수정 시각이 바뀌었거나 대상 이름이 이미 있으면 작업을 멈춥니다. 서버가 `MLST`를 지원하면 목록에 없는 대상 이름도 한 번 더 검사합니다. FTP의 이름 변경과 이동에는 다른 클라이언트의 동시 변경까지 비교해 보호하는 표준 명령이 없으므로, 마지막 확인 뒤에 생기는 이름 충돌의 결과는 서버 동작에 따릅니다. [FTP 파일 작업](https://www.rfc-editor.org/rfc/rfc959.html#section-4.1.3) · [FTP MLST](https://www.rfc-editor.org/rfc/rfc3659.html#section-7)

다운로드는 완료 응답을 받고 바이너리 크기를 확인한 뒤 로컬 새 파일로 게시합니다. 다운로드 대상이 이미 있으면 기존 파일을 보존합니다. 업로드는 `STOU`를 사용해 서버가 할당한 새 이름으로 전송합니다. 서버가 `STOU`를 지원해야 업로드할 수 있으며, 완료 응답을 받지 못하면 확인된 원격 이름과 함께 일부 파일이 남을 가능성을 표시합니다. 전송한 데이터의 SHA-256을 표시하며, ASCII 모드에서는 줄바꿈이 변환될 수 있습니다. [RFC 959의 파일 전송 명령](https://www.rfc-editor.org/rfc/rfc959.html#section-4.1.3)

**여러 파일 선택**이나 로컬·원격 창 사이에서 파일을 끌어 놓는 방식으로 FTP·FTPS 업로드와 다운로드를 대기열에 넣을 수 있습니다. 진행률과 속도 및 예상 잔여 시간을 파일별로 보여 주며, 중지 후 대기 항목과 실패 항목을 재시도할 수 있습니다. 제어 연결이 끊기면 원래 서버, 프로토콜, 사용자, 프록시와 대기열의 원격 폴더에 다시 연결합니다. 원격 하위 폴더에 놓은 업로드는 재연결 후에도 그 하위 폴더를 사용합니다. 해당 폴더에 접근할 수 있을 때만 대기열을 재개하며, 저장 미확인 업로드는 재시도에서 제외합니다.

연결이 끊긴 바이너리 다운로드는 서버에서 파일 크기와 수정 시각을 얻었고 받은 데이터가 64 KiB를 넘으면 대기열 안에 임시 보관합니다. 재연결한 뒤 같은 대상과 파일의 크기·수정 시각을 확인하고, 로컬에 받은 부분의 SHA-256과 서버에서 다시 읽은 마지막 64 KiB를 대조한 뒤 `REST`로 이어받습니다. 이 확인은 저장한 부분 전체를 서버에서 다시 읽는 검사를 대신할 수 없으므로 서버가 크기·시각과 겹치는 구간을 그대로 두고 앞부분만 바꾼 경우까지 감지할 수는 없습니다. 서버가 재개를 거부하거나 대조 결과가 달라지면 처음부터 다시 받습니다. 대기열을 닫거나 전송을 직접 중지하면 보관한 부분을 정리합니다. [RFC 3659의 FTP 전송 재개](https://www.rfc-editor.org/rfc/rfc3659.html#section-5)

FTP 연결의 **전송 설정 → 프록시**에서 SOCKS5의 주소와 선택적 사용자 인증을 지정할 수 있습니다. 대상 이름을 로컬에서 조회하고, 제어 연결과 수동 데이터 연결을 같은 대상 IP에 고정해 프록시로 전달합니다. FTPS 인증서의 이름은 연결 창에 입력한 FTP 호스트와 비교합니다. 프록시 연결이 실패하면 오류를 표시하며, 프록시의 사용자 인증 정보는 연결 중에만 사용합니다. [RFC 1928 SOCKS5](https://www.rfc-editor.org/rfc/rfc1928.html) · [RFC 1929 SOCKS5 사용자 인증](https://www.rfc-editor.org/rfc/rfc1929.html)

SSH 터미널과 SFTP의 **경유 서버 사용**은 같은 프로젝트의 SSH 연결을 최대 3개 순서대로 열고, 이전 서버의 `direct-tcpip` 채널 안에서 다음 SSH 서버와 키 교환을 수행합니다. 직접 접속할 수 없는 주소도 경유 서버를 통해 확인할 수 있습니다. 호스트와 포트별 저장 지문이 있으면 일치해야 인증을 시도합니다. 첫 지문은 별도 확인을 위해 표시하고 해당 서버에는 자격 증명을 보내기 전에 연결을 끊습니다. 사용자가 신뢰한 뒤 계속하면 앞서 확인한 경유 서버부터 다시 연결합니다. 각 단계의 인증·키 검증·전달 오류와 `PROD` 확인은 해당 경유지 또는 대상 이름과 함께 표시됩니다. [RFC 4254 TCP/IP 전달 채널](https://www.rfc-editor.org/rfc/rfc4254.html#section-7.2)

Windows의 경유 연결과 SSH 터널은 각 경유 서버와 최종 대상에 저장한 암호를 따로 선택할 수 있습니다. 지문을 처음 신뢰한 서버부터 암호 저장 옵션을 표시하고, 요청한 연결이나 터널이 열린 뒤에만 선택한 암호를 저장합니다. 프로필이나 지문이 바뀐 서버는 암호를 다시 입력해야 합니다.

경유 터미널은 대상 SSH 채널에서 `xterm-256color` PTY를 요청하고 일반 터미널 탭과 같은 입출력, 크기 조절, 출력 검색 및 종료 상태 표시를 사용합니다. 프로그램 내에서 SSH 채널을 열고, 닫기나 셸 종료 후 대상과 경유 연결을 역순으로 정리합니다. SFTP 연결을 끊을 때도 같은 순서로 닫습니다. 탭 복제와 다시 열기는 경유 서버 순서만 보관합니다. [RFC 4254 SSH 상호작용 세션](https://www.rfc-editor.org/rfc/rfc4254.html#section-6)

**네트워크 → SSH 터널**에서 로컬·동적 SOCKS5·원격 전달을 프로젝트에 저장합니다. 기존 로컬 전달 설정은 이관 후에도 수신 포트·대상·버전을 유지합니다. 시작할 때 저장된 SSH 연결과 추가 경유 서버들의 지문·인증을 확인합니다. 포트 `0`은 자동 할당입니다. 로컬과 동적 전달은 `127.0.0.1`에서만 받고 Windows에서는 독점 바인드를 사용합니다. 포트 충돌·예약 오류는 SSH 인증 전에 표시합니다. 동적 전달은 확인을 거쳐 무인증 SOCKS5 TCP `CONNECT`를 받고, 요청의 도메인·IPv4·IPv6를 SSH 서버로 전달합니다. [RFC 1928 SOCKS5](https://www.rfc-editor.org/rfc/rfc1928.html) · [RFC 4254 포트 전달](https://www.rfc-editor.org/rfc/rfc4254.html#section-7) · [Windows 독점 포트 바인딩](https://learn.microsoft.com/en-us/windows/win32/winsock/using-so-reuseaddr-and-so-exclusiveaddruse)

원격 전달은 SSH 서버에 `127.0.0.1` 수신을 요청합니다. 실제 바인드는 서버의 `GatewayPorts` 설정에 따르므로 시작 전에 범위를 확인합니다. 앱은 등록된 주소·포트와 일치하고 서버가 루프백 출발지로 보고한 `forwarded-tcpip` 채널에 한해 사전에 지정한 로컬 대상에 연결합니다. 중단하면 새 채널 수락을 멈추고 원격 포트 해제를 요청합니다. 모든 전달 유형은 실제 포트·동시 접속 수·양방향 전달 바이트와 마지막 오류를 표시하며 중단·단절 시 전달 중인 연결을 닫습니다. 암호·키 파일 경로·경유 선택·전달 본문은 작업 공간에 기록하지 않습니다. [OpenSSH GatewayPorts](https://man.openbsd.org/sshd_config#GatewayPorts) · [RFC 4254 포트 전달](https://www.rfc-editor.org/rfc/rfc4254.html#section-7)

일반 원격 파일·폴더의 **권한 · UID/GID** 값을 선택하면 Unix 모드 또는 소유자·그룹을 변경할 수 있습니다. 모드는 8진수 0000~7777이며 UID와 GID는 10진수로 입력합니다. `PROD`에서는 변경할 때마다 `PROD`를 확인합니다. 서버가 보고한 기존 경로·유형·속성을 검증하고 변경 뒤 값을 다시 조회합니다. 서버가 OpenSSH의 `lsetstat` 버전 1을 광고하면 그 요청을 사용하며, 다른 서버에는 SFTP의 `SETSTAT`을 사용합니다. 서버가 미지원하거나 계정 권한으로 거부하면 이유를 표시합니다. 요청과 경로 검사를 하나로 묶는 기능은 SFTP에 없으므로 실행 중 경로가 바뀔 가능성이 남습니다. [OpenSSH SFTP 프로토콜 확장](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL)

연결을 열면 파일 화면 상단에 서버와 환경을 표시합니다. 넓은 창에서는 양쪽 목록을 독립적으로 스크롤할 수 있고, 좁은 창에서는 로컬·원격 전환 버튼으로 각 폴더의 경로와 목록을 유지한 채 작업합니다.

각 목록은 현재 폴더의 항목을 이름으로 검색하고, 이름·크기·수정 시각을 오름차순 또는 내림차순으로 정렬할 수 있습니다. 두 창의 검색과 정렬은 독립적입니다. 폴더는 목록 위에 표시되며, 속성을 확인할 수 없는 항목은 해당 정렬 그룹의 끝에 표시됩니다. 폴더를 새로고침하면 검색을 유지하고, 다른 폴더를 열면 검색을 지웁니다.

두 파일 창은 각각 방문했던 폴더를 기억합니다. 화살표 버튼이나 `Alt+←/→`로 이동하면 해당 폴더를 다시 읽습니다. 방문했던 폴더에 접근할 수 없으면 현재 목록을 유지하고 오류를 표시합니다. 뒤로 이동한 위치에서 새 폴더를 열면 그 경로부터 이어집니다. `Ctrl+L`은 초점이 있는 파일 창의 경로를 선택합니다.

**폴더 비교**는 현재 선택된 로컬·원격 폴더를 다시 읽고 바로 아래 항목을 대소문자가 같은 이름끼리 비교합니다. 한쪽에만 있는 항목, 유형·크기·수정 시각 차이와 메타데이터를 확인합니다. 이름 인코딩이 정확하지 않거나 목록 한도 때문에 상대 항목 존재를 판단할 수 없으면 확인 필요로 표시합니다.

**원격 간 탐색**에서도 **폴더 비교**를 열 수 있습니다. 좌우 창에 열린 두 SFTP 연결과 경로를 각각 고정하고, 조회할 때마다 경로가 여전히 같은 디렉터리인지 확인합니다. 어느 쪽이든 루트 검증에 실패하면 이전 비교 행을 지우고 실패한 쪽을 표시합니다. 파일 유형을 모르면 유형 차이를 단정하지 않습니다. 크기와 수정 시각이 같은 파일도 **전체 항목**에서 **내용 비교**로 확인할 수 있습니다. 두 원격 폴더의 비교는 읽기 전용이며 동기화 계획은 로컬·SFTP 조합에서만 제공합니다.

**하위 폴더 포함**을 선택하면 루트 기준 상대 경로로 두 구조를 비교합니다. 양쪽을 각각 깊이 16단계, 폴더 256개, 항목 4,000개까지 조회합니다. 폴더별 목록 한도는 2,000개입니다. 링크·경로 변경·목록 실패 등으로 확인할 수 없는 하위 경로는 누락과 구분합니다. 확인한 같은 상대 경로 파일은 개별적으로 내용 비교할 수 있습니다.

**동기화 계획**은 비교 시점의 목록과 확인한 SHA-256으로 폴더 생성, 파일 복사·갱신, 삭제 후보를 미리 보여줍니다. 단방향은 기준 쪽의 차이를 대상에 반영하는 작업을 계산하며, 대상에만 있는 항목은 삭제 반영을 켰을 때 후보에 포함합니다. 폴더는 확인하지 않은 하위 항목이나 보존 대상이 있으면 남깁니다. 양방향은 각 쪽에만 있는 항목을 서로 복사하는 후보를 제시하고 같은 경로의 변경은 충돌로 표시합니다. 크기와 시각이 같아도 SHA-256을 직접 확인하지 않은 파일은 내용 확인 대상으로 표시합니다. 제외 패턴은 대소문자를 구분하며, 한 줄에 한 개의 상대 경로를 입력합니다. 이름 패턴의 `*`, `?`와 경로 구간의 `**`를 지원합니다.

**새 항목 실행**은 미리 본 폴더 생성과 새 파일 복사를 확인 후 순차 실행합니다. 원격 쓰기가 있는 `PROD` 연결은 별도로 `PROD` 입력을 확인합니다. 원본의 확인 가능한 크기·수정 시각과 양쪽 경로를 재검사하고, 생성된 대상은 기존 파일을 덮어쓰지 않는 방식으로 저장합니다. 상위 폴더를 만들지 못하면 그 아래 항목을 건너뜁니다. 항목별 결과와 파일 SHA-256을 보여주며 작업 기록에 시작·완료 여부와 성공한 작업 수를 저장합니다.

**남은 작업 중단**을 누르면 진행 중인 항목의 결과를 확인한 뒤 후속 항목을 건너뜁니다. 완료한 항목 수와 건너뛴 항목은 실행 결과에서 확인할 수 있으며 중단은 작업 기록에 남습니다.

**갱신 후보 검증**은 양쪽 파일이 각각 16 MiB 이하인 단방향 후보의 SHA-256을 계산합니다. 내용이 다른 파일의 양쪽 해시를 확인하면 **동기화 실행**에 갱신을 포함할 수 있습니다. 실행 중 실제로 옮긴 바이트가 원본 해시와 같고, 교체 직전 대상의 해시와 확인한 메타데이터가 유지되어야 게시합니다. 원격은 OpenSSH의 원자적 이름 변경 확장과 기존 Unix 소유자·그룹·권한 보존을 요구합니다. Windows 로컬 교체는 같은 볼륨에 임시 원본 사본을 두고 운영체제의 파일 교체 기능을 사용합니다. 장애 후 즉시 복구할 수 없으면 사본의 위치를 결과에 표시합니다. 파일 시스템과 SFTP는 대상 해시를 교체 조건으로 전달하는 방법을 제공하지 않으므로 마지막 확인 뒤의 동시 변경 가능성이 남습니다. [ReplaceFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-replacefilew) · [OpenSSH SFTP 확장 명세](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL)

단방향에서 삭제 반영을 켠 뒤 **삭제 후보 검증**을 실행하면 대상 파일의 SHA-256과 메타데이터를 저장합니다. 확인은 현재 연결과 비교한 두 폴더에 한해 5분 동안 한 번 사용할 수 있습니다. 실행하려면 `삭제`를 입력하며 운영 서버에 쓰는 계획은 `PROD`도 입력해야 합니다. 실행 시 기준 쪽 경로의 부재와 대상이 그대로인지 다시 확인합니다. 폴더는 하위 항목부터 개별적으로 처리하고 마지막에 빈 상태를 확인합니다. 제외 대상과 새로 생긴 항목은 보존됩니다. 파일 시스템과 SFTP는 최종 확인과 삭제를 하나의 조건부 요청으로 묶는 기능을 제공하지 않습니다. 삭제를 포함한 실행은 별도로 작업 기록에 남습니다.

두 폴더에 같은 이름의 일반 파일이 있으면 행의 **내용 비교**로 양쪽 파일의 SHA-256을 확인할 수 있습니다. 파일당 최대 16 MiB까지 읽으며, 목록에 표시된 크기·수정 시각이 달라지면 폴더를 다시 읽도록 안내합니다. 해시는 비교 창에서 확인할 수 있습니다.

파일 탐색의 **파일 비교**에서는 현재 로컬 폴더와 SFTP 폴더에서 일반 파일을 하나씩 선택합니다. **원격 간 탐색** 중이면 왼쪽과 오른쪽 SFTP 서버의 파일을 고릅니다. 두 서버의 경로와 파일 이름이 같아도 별도 세션에서 읽습니다. 양쪽 파일을 모두 읽은 뒤 상위 경로와 크기·수정 시각을 다시 확인합니다. 파일 이름이 달라도 내용 비교, 차이 보기, 텍스트 병합을 사용할 수 있습니다.

내용이 다르고 두 파일이 각각 64 KiB 이하면 **차이 보기**에서 해시에 사용한 바이트를 비교합니다. 양쪽이 UTF-8이면 줄 추가·삭제, 줄 번호, 줄바꿈 형식, BOM과 공백을 확인할 수 있습니다. 바이너리는 같은 바이트 오프셋에서 다른 값을 HEX로 강조합니다. 텍스트는 차이와 주변 문맥을 최대 240줄, 바이너리는 차이가 있는 앞쪽 16바이트 구간 64개까지 표시합니다.

**텍스트 병합**에서는 각 변경 구간에 넣을 내용을 선택합니다. 기본 선택은 로컬 파일이며 두 SFTP 서버를 비교할 때는 왼쪽 파일입니다. 선택한 줄의 줄바꿈과 마지막 줄 상태는 보존됩니다. 결과의 BOM은 별도로 선택할 수 있습니다. 미리 본 결과는 기존 파일이 없는 로컬 절대 경로에 임시 파일을 기록한 뒤 게시합니다. 두 원본은 그대로 보존됩니다.

로컬·SFTP 목록의 미리보기는 일반 파일을 읽기 전용으로 엽니다. HTML·XML·JSON·CSV를 포함한 UTF-8은 처음 64 KiB까지 원문으로 표시하고, 바이너리는 처음 4 KiB까지 오프셋·HEX·ASCII로 표시합니다. 정적 PNG는 1 MiB와 가로·세로 각 2,048픽셀 한도를 적용하며 부가 메타데이터를 제거한 이미지로 표시합니다. 텍스트와 이미지 데이터는 미리보기 창에만 둡니다. 읽기 전후의 파일 크기와 수정 시간이 달라지면 결과를 폐기합니다. [W3C PNG 규격](https://www.w3.org/TR/png-3/)

SFTP 다운로드는 선택한 일반 파일을 최대 32 KiB 단위로 읽고, 사용자가 지정한 로컬 폴더의 임시 파일에 기록합니다. 전송한 바이트 수, 평균 속도와 예상 잔여 시간을 표시하며, 완료 후 받은 바이트의 SHA-256을 표시합니다. 전송 전후의 원격 크기와 수정 시간을 비교하고 예상 길이보다 일찍 끝난 파일은 폐기합니다. 같은 크기와 수정 시간을 가진 동시 변경은 SFTP 메타데이터만으로 검출할 수 없습니다. 파일을 디스크에 동기화한 뒤 새 경로로 옮기며, 같은 이름의 기존 파일은 그대로 보존합니다. 전송 중 중단을 요청하면 진행 중인 요청이 정리된 뒤 임시 파일을 없앱니다. 현재 연결당 한 파일을 처리하며, 앱 강제 종료 시 임시 파일이 남을 수 있습니다. [SFTP v3 파일 읽기](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-6.4)

로컬 또는 원격 목록에서 **여러 파일 선택**을 누른 뒤 전송할 일반 파일을 고릅니다. 대기열에서 선택한 파일과 저장 폴더를 확인하고 선택 순서대로 한 번에 하나씩 업로드하거나 다운로드합니다. 각 파일의 결과를 남기며 기본 설정에서는 동일한 이름의 파일을 보존하고 다음 항목을 처리합니다.

SFTP·FTP·FTPS 전송과 두 SFTP 서버 간 복사에서 다음 파일이 있으면 **일시정지**를 예약하거나 취소할 수 있습니다. 현재 파일을 처리한 뒤 멈추며 대기열 창을 닫으면 남은 작업은 사라집니다. 멈춘 동안 저장 폴더와 충돌 정책을 유지합니다. **전송 재개**는 이번 실행에서 아직 시작하지 않은 파일만 처리합니다. **전송 중지**는 일시정지보다 우선하며, 현재 전송을 중단할 수 있을 때 취소를 요청하고 대기 중인 파일은 시작하지 않습니다. **남은 파일 전송**은 앞서 실패하거나 중단된 파일도 다시 시도하며 완료, 건너뜀, 저장 미확인 항목은 제외합니다.

전송에 실패하고 SFTP 응답도 끊기면 대기열을 멈춥니다. **SFTP 다시 연결**은 기존 터미널에 SSH 연결이 남아 있으면 SFTP 채널을 다시 열고, 필요하면 같은 주소와 계정으로 다시 인증합니다. 재연결 검증에는 원래 대상과 경유지의 호스트 키, 경유 순서, 저장된 연결 버전과 원격 폴더 경로를 사용합니다. 연결한 뒤 **남은 파일 전송**을 누르면 보관한 다운로드가 있을 때 먼저 이어받고, 그다음 다른 실패 항목과 대기 항목을 처리합니다. 완료하거나 건너뛴 파일의 상태는 대기열 창에서 유지됩니다.

수정 시각을 제공하는 SFTP 일반 파일은 64 KiB를 초과해 받은 뒤 연결이 끊기면 중간 파일을 대기열에 보관합니다. 이어받을 때는 같은 SFTP 연결 정보, 파일 크기와 수정 시각, 로컬 중간 파일의 SHA-256, 이어받는 지점 직전 64 KiB를 대조합니다. 확인을 통과하면 SFTP의 오프셋 읽기로 나머지를 받고, 파일 정보나 확인 구간이 바뀌면 처음부터 받습니다. 원격 파일이 사라지면 중간 파일을 정리하고 다음 항목을 처리합니다. 파일 크기와 수정 시각을 유지한 채 대조 구간보다 앞쪽만 바뀌면 이 방식으로 확인할 수 없습니다. 같은 이름의 로컬 파일은 보존합니다. 전송 중지나 대기열 닫기, 앱 정상 종료 시 중간 파일을 정리합니다. [SFTP v3 파일 읽기](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-6.4)

원격 업로드의 최종 이름 변경 또는 교체 응답을 받지 못하면 **저장 미확인**을 표시합니다. 서버가 파일을 이미 게시했을 수 있으므로 이 항목은 재전송 대상에서 제외합니다. 원격 경로를 알 수 있으면 대기열에 함께 표시합니다. 청크부터 이어받는 대신 전송을 새로 시작하므로, 이전 임시 파일을 정리하지 못했을 때는 실패한 항목에 남아 있을 수 있는 경로를 표시합니다.

대기열의 **이름 충돌 시**에서 실패로 표시, 건너뛰기, 새 이름으로 저장을 선택할 수 있습니다. 새 이름으로 저장하면 전송 시작 시 기존 이름을 확인하고 확장자 앞에 ` (2)`, ` (3)` 등을 붙인 첫 빈 이름을 사용합니다. 대기열에 실제 저장 이름과 건너뛴 항목 수를 표시합니다. 전송 도중 다른 작업이 같은 저장 위치를 먼저 사용하면 기존 대상을 보존하고 해당 항목에 실패를 표시합니다. **남은 파일 전송**을 실행하면 현재 대상 폴더에서 이름을 다시 확인합니다.

**크기·수정 시각이 같으면 건너뛰기**는 양쪽 일반 파일의 바이트 길이와 초 단위 수정 시각을 비교합니다. **SHA-256이 같으면 건너뛰기**는 크기가 같은 파일을 최대 16 MiB까지 각각 읽어 체크섬을 비교합니다. 선택한 기준이 맞으면 건너뛴 이유를 대기열에 표시합니다. 차이가 있거나 비교할 수 없으면 해당 파일의 오류를 표시하고 다음 항목을 계속 처리합니다. 비교 도중 파일의 크기나 수정 시각이 바뀌면 결과를 폐기합니다.

**검토 후 덮어쓰기**는 업로드와 다운로드 양쪽에서 이름이 겹친 일반 파일을 최대 16 MiB까지 각각 읽습니다. 내용이 같으면 건너뛰고, 다르면 원본과 대상의 경로·크기·수정 시각·SHA-256을 보여 줍니다. 파일마다 건너뛰기, 대기열 중지, 덮어쓰기를 선택할 수 있습니다. 운영 연결에서는 파일마다 `PROD`를 입력해야 합니다. 승인은 이 세션의 검토 결과에 한 번만 사용할 수 있고 2분 뒤 만료됩니다.

앱은 검토한 파일의 내용과 속성을 다시 확인하고 검증한 임시 파일로 대상을 교체합니다. 원격 교체는 기존 소유자·그룹·Unix 권한을 보존할 수 있고 서버가 `posix-rename@openssh.com`을 지원할 때만 진행합니다. 로컬 교체에는 Windows의 `ReplaceFileW`를 사용합니다. 원격 서버에서는 마지막 검증과 이름 교체가 별도 요청이므로 두 요청 사이에 일어난 변경은 감지하지 못할 수 있습니다.

SFTP·FTP·FTPS에서 양쪽 폴더를 열면 일반 파일 이름을 반대쪽 창이나 목록의 하위 폴더에 끌어 놓을 수 있습니다. 선택한 파일 중 하나를 끌면 선택한 파일 전체가 대기열에 들어갑니다. 좁은 창에서는 **로컬 파일 보기** 또는 **원격 파일 보기** 버튼으로 끌어 놓으면 해당 창에서 열어 둔 폴더가 대상이 됩니다. 대기열에서 대상과 파일 목록을 확인하고 **업로드 시작** 또는 **다운로드 시작**을 눌러 전송합니다. 끄는 중에 연결이나 현재 폴더가 바뀌면 다시 파일을 끌어야 합니다.

Windows 탐색기에서 고른 파일도 원격 창, 목록의 하위 폴더 또는 **원격 파일 보기** 버튼에 끌어 놓아 업로드 대기열에 추가할 수 있습니다. 로컬 창에서 원본 폴더를 열지 않아도 됩니다. 폴더나 접근할 수 없는 항목은 제외한 수를 대기열에 표시합니다. 한 번에 최대 2,000개 항목을 놓을 수 있습니다. [Tauri 파일 드롭 이벤트](https://v2.tauri.app/reference/javascript/api/namespacewebview/#ondragdropevent)

SFTP 업로드는 현재 원격 폴더에 임시 파일을 새로 만들고 최대 32 KiB씩 전송합니다. 임시 파일을 다시 읽어 원본 SHA-256과 크기를 비교하며, 서버에서 지원하면 원격 `fsync`도 실행합니다. 게시할 때는 기존 이름을 교체하지 않는 SFTP v3 `RENAME`을 사용합니다. 서버가 Unix 권한을 적용하면 새 파일은 소유자 읽기·쓰기(`0600`)로 생성됩니다. 성공하면 원격 목록을 새로고침합니다. 검증 실패, 충돌 또는 중단 시 생성한 임시 파일을 정리하며, 연결이 끊겨 정리를 확인할 수 없으면 해당 경로를 표시합니다. 서버가 게시 응답을 보내기 전에 연결이 끊기면 사용자가 목록을 새로고침해 저장 상태를 확인할 수 있게 안내합니다. [SFTP v3 이름 변경](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-6.5)

원격 목록의 `새 폴더`는 확인 창에 현재 연결과 경로를 표시한 뒤 그 경로 바로 아래에 한 폴더를 만듭니다. 경로 구분자와 상위 경로는 입력할 수 없고, 기존 파일·폴더와 이름이 겹치거나 서버 권한이 부족하면 사유를 표시합니다. 서버가 Unix 권한을 적용하면 소유자만 접근하는 `0700`으로 생성합니다. 생성 후 현재 목록을 새로고침합니다. 생성 응답을 받지 못하면 다시 시도하기 전에 목록을 확인하도록 안내합니다. [SFTP v3 폴더 생성](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-6.6)

원격 목록에서 일반 파일이나 폴더의 이름을 같은 경로 안에서 변경할 수 있습니다. 서버의 최신 유형과 목록에 표시된 크기·수정 시각을 비교하고 값이 달라지면 다시 선택하도록 안내합니다. 표준 SFTP v3 이름 변경을 사용해 대상 이름이 이미 있으면 변경을 중단합니다. 서버 응답이 끊기면 목록을 새로고침해 결과를 확인할 수 있습니다. SFTP v3 이름 변경에는 원본의 메타데이터를 조건으로 전달할 수 없어 속성 조회와 변경 사이에 발생한 원본 교체는 감지 범위에 들지 않습니다. [SFTP v3 이름 변경](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-6.5)

원격 이동은 같은 SFTP 연결에서 파일이나 폴더를 선택해 다른 원격 폴더로 옮깁니다. 상위·하위 폴더 탐색과 경로 직접 입력을 지원하며, 이동 확인 전에 서버가 해석한 최종 경로를 표시합니다. 이동 직전에 두 폴더의 경로와 원본 속성을 다시 확인합니다. 기존 대상과 이름이 같거나 폴더를 자기 자신이나 하위 폴더로 옮기려 하면 작업을 중단합니다. 파일 시스템이 다르면 서버가 이동을 거부할 수 있습니다. [SFTP v3 이름 변경과 경로 해석](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-6.5)

원격 파일 복사는 같은 SFTP 연결에서 대상 폴더와 복사본 이름을 선택합니다. 원본의 크기·수정 시각을 확인하고 최대 32 KiB씩 읽어 원격 임시 파일에 기록합니다. 원격 임시 파일의 크기와 SHA-256을 읽은 원본과 비교하고 검증이 통과한 뒤 새 이름으로 게시합니다. 진행률과 중단을 지원하며, 중단·충돌·검증 실패 시 원본과 기존 대상을 보존하고 생성한 임시 파일을 정리합니다. Windows 디스크에는 복사 내용을 기록하지 않습니다. Unix 권한을 적용하는 서버에서는 복사본을 `0600`으로 만들며 원본 권한·시각을 복제하지 않습니다.

원격 삭제는 일반 파일 또는 빈 폴더 한 개에 적용됩니다. 확인 창에서 현재 연결과 환경, 정확한 경로와 삭제할 항목 수를 표시합니다. 확인 정보는 해당 연결에서 2분간 유효하며 한 번 사용합니다. `PROD` 연결에서는 삭제할 때마다 `PROD` 입력을 검사하고, 연결 설정이나 원격 항목 속성이 달라지면 삭제를 중단합니다. 폴더는 하위 항목 유무를 조회한 뒤 SFTP 서버에 빈 폴더 삭제를 요청합니다. 숨김 파일을 포함해 하위 항목이 하나라도 있으면 서버에서 거부합니다. SFTP v3에서는 경로를 지정해 삭제하므로 마지막 속성 조회와 삭제 요청 사이에 발생한 원본 교체는 감지 범위에 들지 않습니다. [SFTP v3 파일·폴더 삭제](https://datatracker.ietf.org/doc/html/draft-ietf-secsh-filexfer-02#section-6.5)

원격 파일 창의 **폴더 검사**는 현재 경로와 하위 폴더를 읽어서 빈 폴더, 심볼릭 링크와 중복 내용을 보여 줍니다. 숨김 파일을 포함하며 심볼릭 링크의 대상은 순회에서 제외합니다. 크기가 같은 일반 파일의 SHA-256을 계산해 내용이 같은 경로를 묶습니다. 이름을 구분하기 어려운 항목, 읽기 실패, 검사 중 변경된 파일과 한도 때문에 확인하지 못한 항목은 사유를 표시합니다. 폴더 탐색은 최대 256개 폴더·4,000개 항목과 깊이 16을 적용합니다. 해시 계산은 파일당 16 MiB, 한 번에 후보 128개와 합계 64 MiB까지 시도합니다. 검사 결과는 조회 당시의 내용이며 파일을 변경하거나 삭제하지 않습니다.

**삭제 항목 선택 → 삭제 검토**는 현재 원격 폴더의 일반 파일과 빈 폴더를 최대 64개까지 검토합니다. 연결과 환경, 각 절대 경로, 파일 크기와 삭제할 수 없는 사유를 보여 줍니다. 숨김 파일이 든 폴더와 심볼릭 링크는 삭제 대상에서 제외합니다. 모든 항목의 검토가 끝나야 승인할 수 있으며 승인은 해당 연결에서 일괄 삭제에 2분 동안 한 번만 사용할 수 있습니다. 운영 연결은 `PROD`를 다시 입력해야 합니다.

실행할 때 첫 삭제를 보내기 전에 모든 항목의 속성과 폴더가 비어 있는지 다시 검사합니다. 변경된 항목이 있으면 전체 실행이 중단됩니다. 이후 각 항목의 속성을 다시 확인하고 삭제한 경로를 조회합니다. 실행 도중 실패했거나 결과를 확인할 수 없으면 남은 항목을 중단하고 이미 삭제한 항목과 구분해 보여 줍니다. SFTP의 속성 비교와 삭제는 개별 요청이므로 두 요청 사이의 교체나 속성이 같은 내용 변경은 감지하지 못할 수 있습니다. 작업 기록에는 결과와 삭제를 확인한 개수를 남깁니다.

원격 폴더의 **보관 파일 만들기**는 선택한 폴더의 일반 파일과 하위 폴더를 검토한 뒤 같은 위치에 새 ZIP·TAR·TAR.GZ를 만듭니다. 여러 일반 파일을 고른 뒤에도 실행할 수 있습니다. 원격 보관 파일의 **보관 파일 풀기**는 내부 경로와 크기를 검토한 뒤 같은 위치의 새 폴더에 풉니다. StackPort가 보관 형식을 처리하고 SFTP로 읽고 쓰므로 원격 압축 프로그램 설치가 필요 없습니다. 운영 연결에서는 `PROD`를 입력합니다.

입력은 단일 ZIP32, TAR, TAR.GZ와 TGZ의 암호화되지 않은 일반 파일·폴더를 지원합니다. TAR 생성 시 USTAR 경로 길이 한도를 적용하며 TAR 해제는 PAX의 UTF-8 파일 이름을 읽을 수 있습니다. 전체 파일 내용과 보관 파일에 각각 64 MiB, 파일·폴더에 512개 한도를 적용합니다. 절대 경로, 상위 폴더 이동, 중복 이름, 링크 및 특수 항목은 거부합니다. 풀기 직전에 보관 파일의 SHA-256을 재확인합니다. 보관 파일과 풀어낸 폴더는 검증한 임시 경로에서 새 이름으로 게시하며 기존 파일이나 폴더와 충돌하면 중단합니다. 원본의 ACL·소유자·실행 권한은 복제하지 않습니다.

원격 편집은 최대 512 KiB의 UTF-8 일반 텍스트를 창에서 엽니다. BOM과 한 종류의 LF 또는 CRLF 줄바꿈을 저장할 때 유지합니다. `Ctrl+S`로 원격 파일을 저장할 수 있습니다. 미저장 변경이 있으면 편집기 또는 앱을 닫을 때 계속 편집, 로컬 초안 저장, 변경 버리기 중에서 선택할 수 있습니다. 로컬 초안은 사용자가 선택한 새 `.txt` 파일에 원본의 BOM과 줄바꿈 형식을 유지해 최대 16 MiB까지 저장합니다. 저장이 진행 중이면 작업이 끝날 때까지 앱을 유지하고, 실패하면 편집 내용은 창에 남습니다. 편집 원문과 초안은 작업 공간 파일이나 작업 기록에 자동으로 기록하지 않습니다.

**파일 탐색 → SFTP 초안 복구**에서 자동 복구를 켜면 편집을 멈춘 뒤 미저장 내용을 Windows 사용자 보호로 암호화해 `workspace.sftp-recovery.sqlite`에 보관합니다. 기본값은 꺼짐입니다. 비정상 종료 뒤에는 마지막으로 보관한 초안을 파일 탐색이나 명령 팔레트에서 찾을 수 있습니다. 정상 종료할 때는 **초안 보관 후 앱 종료**로 현재 내용을 즉시 저장할 수 있습니다. 보관된 내용은 연결 없이 미리보거나 원래 BOM과 줄바꿈으로 로컬에 저장할 수 있습니다. 원격 편집기로 다시 열려면 같은 SSH 연결로 접속하고 저장 당시 호스트 키와 파일 SHA-256이 일치해야 합니다. 연결이나 원본이 달라졌다면 로컬에 저장해 비교하세요. 복구한 내용은 편집기에 표시되며 **저장**을 눌러야 서버에 기록합니다. 복구 파일은 작업 공간 배치와 데이터 복사에서 분리됩니다.

SFTP와 SQL 편집기에서 스크롤에 맞춰 줄 번호와 현재 줄을 표시합니다. 커서의 줄·열 위치는 편집기 하단에서 확인할 수 있고, 긴 줄은 가로로 스크롤합니다. **찾기** 또는 `Ctrl+F`는 현재 문서의 일반 텍스트를 찾습니다. 대소문자 구분을 선택할 수 있고, `F3`과 `Shift+F3`으로 일치 위치를 오갑니다. **바꾸기** 또는 `Ctrl+H`로 한 건 또는 전체 일치 위치의 내용을 초안에서 바꿉니다. 바꾼 직후 `Ctrl+Z`로 그 작업을 되돌릴 수 있습니다. 바꿀 내용을 비워 두면 일치한 텍스트를 삭제하며, SQL 파일과 SFTP 원격 파일은 각각의 저장 단계에서 기록합니다.

원래 경로에 저장하려면 서버가 OpenSSH의 `posix-rename@openssh.com` 버전 1을 제공하고 일반 Unix 권한과 소유자·그룹을 보존할 수 있어야 합니다. `PROD` 연결은 원래 경로에 저장할 때마다 `PROD` 입력을 확인합니다. 저장 전에 원본 SHA-256·크기·시각·권한을 비교합니다. 수정본을 같은 원격 폴더의 임시 파일에 쓰고 체크섬을 검증한 다음, 원본을 다시 읽어 비교하고 서버의 원자적 파일 교체를 요청합니다. 충돌이 감지되면 편집 내용을 창에 남겨 두며 같은 폴더에서 기존 파일을 보존하는 새 이름 저장을 선택할 수 있습니다. 서버가 파일 교체를 지원하지 않거나 원본 메타데이터를 보존할 수 없는 경우에도 새 이름으로 저장할 수 있습니다. 기존 파일의 ACL·확장 속성·하드 링크 관계는 보존 대상에 포함되지 않습니다. SFTP 교체 요청에 원본 해시 조건을 전달할 수 없으므로 마지막 확인과 교체 사이에 이어진 동시 쓰기는 검출 범위 밖입니다. [OpenSSH SFTP 확장 명세](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL)

SFTP 전송·복사·편집, 원격 폴더 생성, 이름 변경, 이동·삭제, 권한·소유자 변경과 동기화의 시작과 결과는 동일한 작업 ID로 연결합니다. 작업 기록에는 실행 시각, 로컬 실행자, 프로젝트·연결 ID, 환경, 결과와 적용 정책을 저장합니다. 파일 경로·이름·내용과 체크섬, 인증 정보는 제외합니다. 시작 기록을 쓸 수 없으면 작업을 시작하지 않습니다. 원격 작업 또는 로컬 파일 게시 이후 결과 기록을 저장할 수 없으면 작업 완료와 기록 실패를 함께 표시합니다. 앱이 강제 종료되면 시작 기록만 남을 수 있습니다.

서버 대화형 인증 또는 암호를 선택하면 해당 방식으로만 접속합니다. 대화형 인증은 서버 안내와 여러 단계의 질문을 터미널에 전달하며, 각 답변의 표시 여부는 서버가 지정합니다. 질문이 여러 개여도 한 번의 인증 시도에 해당합니다. 입력 응답은 저장하지 않고 실패 후 다른 방식으로 전환하지 않습니다. 자동 모드에서는 OpenSSH가 기본 키·에이전트, 대화형 인증, 암호 순서로 시도합니다. 키와 대화형 인증을 함께 요구하는 실제 서버 구성은 별도 검증이 필요합니다.

SSH 연결 화면과 네트워크 도구의 DNS·TCP 진단은 DNS 결과와 TCP 연결 성공·거부·시간 초과를 구분하고 시도한 주소별 결과를 표시합니다. 최대 8개 주소를 대상으로 DNS 4초, TCP 전체 4초와 주소별 1초를 적용합니다. 연결은 즉시 닫고 애플리케이션 데이터를 전송하지 않으며 호스트 키·SSH 핸드셰이크·인증·서버 권한을 검사하지 않습니다. 서버에 접속 시도 기록이 남을 수 있습니다. OS의 DNS 조회는 중단할 수 없으므로 시간 초과 뒤에도 최대 4개의 조회 스레드가 남을 수 있습니다. 이 한도에 도달하면 추가 조회를 시작하지 않고 이전 조회가 진행 중이라고 표시합니다. 진단 요청은 동시에 최대 4개로 제한합니다.

SSH·SFTP 창의 **연결 테스트**는 지문을 신뢰한 뒤 앱에서 입력한 암호·개인 키 또는 사용자가 선택한 저장 암호로 실행합니다. DNS와 TCP를 진단하고, 연결된 소켓에서 키 교환·지문 검증 및 사용자 인증을 진행합니다. SSH는 세션 채널이 열리는지 확인합니다. SFTP는 서브시스템 승인과 시작 폴더 목록 조회를 따로 확인합니다. 실패한 단계의 코드와 원인, 재시도 전에 확인할 항목을 표시합니다. 저장된 운영 연결에는 `PROD` 확인을 적용합니다. 테스트 연결은 검사 직후 닫으며 셸 실행·파일 변경·자격 증명 저장 없이 결과를 표시합니다.

**진단 기록**은 명령 팔레트(`Ctrl+Shift+P`)와 네트워크 도구에서 엽니다. 결과의 **진단 기록 보기**로 해당 ID를 바로 선택할 수 있습니다. SSH·SFTP와 DB 연결 테스트, DNS·TCP, Ping·경로 추적, HTTP·HTTPS 검사에서 결과가 나온 단계와 SSH 터미널에서 파일 탐색을 여는 요청을 기록합니다. 파일 전용·경유 SFTP 접속은 SSH 인증을 마친 뒤부터 채널 개설과 시작 폴더 조회를 기록합니다. 입력 검증 중단, 빠른 연결 주소에 지정한 추가 경로 조회와 이후 전송은 기록 범위에서 제외합니다.

SSH 연동 파일 탐색은 세션·채널, SFTP 서브시스템, 프로토콜 시작과 버전, 시작 폴더를 구분합니다. 시작 폴더 오류에서는 경로 확인(`REALPATH`), 폴더 열기(`OPENDIR`), 목록 읽기(`READDIR`), 닫기(`CLOSE`) 중 실패한 요청을 확인할 수 있습니다. 현재 채널의 요청이 거절되고 별도 연결도 실패했다면 한 기록에 두 실패가 함께 표시됩니다. 파일 탐색의 경과 시간은 앱에서 열기를 요청한 뒤의 대기 시간입니다. SSH와 함께 미리 준비한 채널에는 단계별 시간을 표시하지 않습니다. 기록을 열거나 내보내는 과정에서 접속을 다시 시도하지 않습니다.

기본값은 오류만 기록합니다. 기록 중지·오류만·전체 중에서 선택하며, 앱 메모리에 최근 100건을 보관합니다. 기록 수준과 내역은 앱 종료 시 초기화됩니다. 기록 지우기와 수준 변경은 이미 진행 중이던 검사 결과의 추가와 기존 내보내기 승인을 막습니다. 기록을 중지해도 기존 내역은 직접 지우기 전까지 볼 수 있습니다.

진단 기록에는 임의로 생성한 ID, 시각과 소요 시간, 정해진 구성 요소·단계 이름, 오류 코드와 재시도 안내를 담습니다. 연결 이름, 주소, 사용자, 경로, 지문, 자격 증명, HTTP 헤더, 명령 출력, 서버 오류 원문은 담지 않습니다. 선택 항목 또는 목록 전체를 JSON으로 미리 본 뒤 확인하면 그 내용 그대로 새 로컬 파일에 저장합니다. 미리보기는 5분 동안 한 번만 사용할 수 있습니다. 기존 파일을 덮어쓰거나 외부로 자동 전송하지 않습니다. 저장한 파일은 기록을 지운 뒤에도 남습니다.

네트워크 도구는 사용자가 지정한 단일 대상에 Windows [Ping](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/ping)과 [tracert](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/tracert)를 실행합니다. 자동·IPv4·IPv6를 선택할 수 있습니다. Ping은 요청 4회와 전체 12초, 경로 추적은 역방향 조회를 끄고 최대 12홉과 전체 24초를 적용합니다. 종료 코드·경과 시간과 운영체제 출력을 표시하며 각 출력 스트림의 처음 16 KiB만 보관합니다. ICMP 결과는 서비스 인증이나 애플리케이션의 가용성을 검증하지 않습니다.

웹 상태 확인은 입력한 HTTP/HTTPS URL에 WinHTTP로 HEAD 또는 GET 요청을 보냅니다. 같은 URL을 1~5회 순차 측정하며, 다음 요청은 이전 요청이 끝난 뒤 1초 후에 시작합니다. 매번 새 세션으로 시작하고 응답 수, 2xx 수, 헤더까지 걸린 시간, HTTP 상태 코드와 헤더를 표시합니다. 연결 단계별 시간 제한과 응답 헤더 16 KiB 한도를 적용합니다. 프록시 자동 검색, 리디렉션, 쿠키 처리와 자동 인증을 끕니다. GET 요청도 본문은 읽지 않으며 쿠키와 인증 관련 응답 헤더 값은 화면에서 가립니다. URL에 사용자 정보나 `#` 조각이 있으면 요청을 거부합니다. [WinHTTP 옵션](https://learn.microsoft.com/en-us/windows/win32/winhttp/option-flags)

HTTPS는 Schannel로 서버 인증서를 검증하고 TLS 1.2 이상을 사용합니다. 검증 실패는 요청 결과에 표시합니다. Windows가 연결 세부 정보를 제공하면 협상한 TLS 버전, 암호 모음과 키 강도를 표시합니다. 이전 Windows에서는 키 강도만 표시될 수 있습니다. 결과는 현재 진단 화면에만 유지합니다. [WinHTTP TLS 연결 정보](https://learn.microsoft.com/en-us/windows/win32/api/winhttp/ns-winhttp-winhttp_security_info)

네트워크 화면의 로컬 포트 목록은 [Windows IP Helper TCP](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedtcptable)와 [UDP](https://learn.microsoft.com/en-us/windows/win32/api/iphlpapi/nf-iphlpapi-getextendedudptable) 테이블을 읽습니다. IPv4·IPv6의 로컬 주소·포트·PID, TCP 원격 주소와 연결 상태, UDP 바인딩을 표시합니다. 프로세스 조회 권한이 있으면 실행 파일 이름을 표시하고 파일 경로는 반환하지 않습니다. 소켓과 프로세스는 조회 사이에 바뀔 수 있습니다. 일부 테이블이 실패하면 읽은 목록과 원인을 함께 표시합니다. 조회는 수동 새로고침을 지원하며 연결 시도나 트래픽 전송을 수행하지 않습니다.

원격 화면의 RDP는 Windows 시스템 디렉터리의 `mstsc.exe`로 연결을 엽니다. 호스트 또는 IP와 포트, 사용자 이름·도메인, 창·전체 화면·다중 모니터, 창 해상도와 색 깊이를 지정합니다. 인증은 Windows 창에서 처리하며 연결 설정은 서버 인증 실패 시 연결 거부, CredSSP 활성화, 자격 증명 프롬프트를 요청합니다. 관리 콘솔은 선택 시 `/admin`을 전달합니다. 클립보드·프린터·스마트카드·드라이브 공유는 기본으로 끄고, 필요한 리소스와 드라이브 문자만 선택합니다. 창 크기 변경, 자동 재연결, Windows 단축키 전달은 Windows 클라이언트 및 서버 정책 범위에서 동작합니다. [Windows 원격 데스크톱 명령](https://learn.microsoft.com/en-us/windows-server/administration/windows-commands/mstsc) · [RDP 연결 속성](https://learn.microsoft.com/en-us/azure/virtual-desktop/rdp-properties)

RDP 연결 화면에서 화면과 리디렉션 옵션을 펼쳐 조정할 수 있습니다. 열린 클라이언트 목록은 연결 설정 옆에 표시하고, 좁은 창에서는 설정 아래에 배치합니다. StackPort는 실행한 Windows RDP 클라이언트와 각 클라이언트의 임시 연결 설정을 추적합니다. 프로세스 목록은 Windows 창의 실행 상태를 표시합니다. 연결 끊기와 정상 앱 종료는 실행한 클라이언트만 정리하며, 원격 세션의 로그아웃은 Windows 서버에서 처리합니다. 작업 공간의 임시 `.rdp` 파일에는 연결 대상·사용자 이름·도메인·설정이 들어가며, 앱이 강제 종료되면 남을 수 있습니다. Windows와 서버가 자체 인증 정책과 원격 화면을 관리합니다.

**재시작 후 이 연결 복원**을 선택하고 Windows RDP를 열면 작업 공간에 연결 대상, 사용자·도메인, 화면 모드, 관리 콘솔과 리디렉션 설정을 기록합니다. 앱을 다시 열면 **복원할 RDP 연결**에서 **설정 검토**를 눌러 설정을 확인하거나 수정한 뒤 **Windows RDP 다시 열기**로 인증을 시작합니다. 복원 항목은 연결 전 상태로 표시됩니다. 목록에서 닫거나 StackPort에서 연결을 끊으면 해당 항목을 제거합니다. 새 연결의 복원 선택은 기본으로 꺼져 있습니다.

네트워크 도구는 로컬 포트와 연결 진단을 전환하는 동안 각각의 필터와 결과를 유지합니다. 다른 도구를 열거나 프로젝트를 바꿔도 현재 앱 실행 중에는 같은 네트워크 화면으로 돌아올 수 있습니다.

선택한 SSH 연결은 자격 증명과 호스트 키 신뢰 기록 없이 JSON 파일로 교환할 수 있습니다. 내보내기는 선택 시점 이후 정의가 변경되면 중단하며 기존 파일을 덮어쓰지 않습니다. 가져오기는 파일을 검증하고 선택한 항목만 새 ID로 원자적으로 추가합니다. 미리보기 이후 파일이 변경되면 재확인이 필요하고 같은 이름의 기존 연결은 수정하지 않습니다. 가져오기와 내보내기는 작업 기록에 남기되 파일 경로와 연결 값은 기록하지 않습니다.

로컬 메타데이터는 SQLite 트랜잭션, 외래 키, 스키마 버전을 사용합니다. 버전 1~20에서 21로 이관하기 전 원본과 같은 폴더에 SQLite 스냅샷을 생성하고 무결성과 버전을 검사합니다. 이관 실패 시 원본 트랜잭션을 롤백하고 백업을 보존합니다. 지원하지 않는 버전이나 비어 있지 않은 미버전 파일은 변경하지 않고 거절합니다. 전체 메타데이터 DB의 자동 복구는 아직 구현하지 않았습니다. SSH와 PostgreSQL 연결 정의의 동시 수정은 감지하여 거절하며 자동 병합하지 않습니다. 프로젝트를 복제할 때 PostgreSQL 연결 정의도 복사합니다. 프로젝트 삭제는 연결 정의와 저장된 SSH 터널 설정을 삭제합니다. 현재 실행 중인 터널은 네트워크 화면에서 중단할 수 있습니다. 자격 증명 모델과 보안 저장소는 아직 없습니다.

앱을 다시 열면 마지막 프로젝트와 DB 연결, DB·터미널 탭의 순서·고정·선택 상태, 도구 배치와 분할 비율, 탐색기 열림 상태를 복원합니다. 삭제됐거나 현재 프로젝트에 속하지 않는 DB 탭은 건너뛰고, 마지막 DB 탭을 열 수 없으면 남은 첫 탭을 선택합니다. 프로젝트가 보관되거나 삭제됐으면 활성 프로젝트 목록에서 기본값을 선택합니다. 복원된 원격 DB 탭은 연결 버튼을 누르거나 탭을 다시 선택할 때 인증을 받습니다.

저장된 SSH 탭은 프로젝트가 여러 개여도 복원합니다. **SSH 다시 연결**을 눌러 현재 연결 정의와 경유 서버를 확인하고 인증합니다. 연결이 성공하면 복원한 탭에서 새 세션을 시작하고, 해당 탭에서 선택한 경우 SFTP도 함께 엽니다. PowerShell과 CMD 탭에서도 버튼을 눌러 새 셸을 시작합니다. 스냅샷에는 탭 번호, 고정·선택 상태, 셸 종류 또는 저장된 SSH 연결과 경유 서버의 참조, 파일 탐색 사용 여부를 기록합니다. 인증 정보, 출력, 실행 중인 작업, 작업 디렉터리와 직접 입력한 SSH 연결은 저장 대상에서 제외합니다.

저장된 SSH 프로필로 파일 전용 SFTP를 열면 재시작 후 파일 탐색에 **SFTP 다시 연결**이 표시됩니다. 마지막으로 선택한 프로젝트가 달라도 연결이 저장된 프로젝트의 최신 프로필과 경유 순서로 연결 확인을 시작합니다. 인증이 성공하면 서버가 지정한 시작 폴더를 엽니다. 연결을 끊거나 **복원 항목 닫기**를 누르면 해당 복원 항목이 사라집니다.

배치 저장은 작업 공간의 현재·이전 스냅샷과 버전을 한 SQLite 트랜잭션으로 갱신합니다. 현재 배치의 형식이 손상되면 이전에 검증된 배치를 읽습니다. 다른 창이 먼저 저장한 변경은 보존하고, 사용자가 **이 창의 배치 저장**을 선택하면 다시 시도합니다. 일반 변경은 짧은 지연 후 저장하고, 정상 종료 시 대기 중인 저장을 마친 다음 창을 닫습니다. 스키마 버전 67로 이관할 때 기존 배치와 DB·터미널 탭, SFTP·RDP 복원 항목을 유지하고, 이관 전 사본을 원본과 같은 폴더에 저장합니다.

프로젝트 복제는 SQLite·SSH 연결 정의의 이름·대상·환경을 새 프로젝트와 새 연결 ID로 복사합니다. 두 프로젝트는 같은 SQLite 파일과 SSH 서버를 참조합니다. 원본 파일과 활성 세션, SQL 초안, 작업 기록은 복사하지 않습니다. 복제와 작업 기록을 같은 트랜잭션에 저장하며 실패 시 새 프로젝트나 일부 연결이 남지 않습니다.

프로젝트 보관은 보관한 시각을 기록하고 프로젝트를 활성 선택 목록에서 숨깁니다. 보관된 프로젝트 목록에서 다시 활성화하면 같은 프로젝트와 연결 ID로 작업을 계속할 수 있습니다. 보관과 재활성화는 각각 작업 기록과 함께 한 트랜잭션으로 저장합니다. 보관은 탐색기에서 프로젝트를 정리하는 기능이며 기존 연결 정의와 파일, 열린 SSH 세션을 보존합니다.

Windows에서 EXE 인자 `--portable` 또는 EXE 옆 파일 `StackPort.portable`을 사용하면 메타데이터 및 SSH 호스트 키 저장소를 인접한 `StackPort-data`에 두고, 앱이 요청하는 WebView2 프로필도 그 안에 둡니다. 디렉터리 쓰기 권한과 WebView2 Runtime이 필요합니다. `STACKPORT_DATA_DIR`을 설정하면 표시 파일보다 우선하며, 명시적 인자와 동시에 제공하면 시작 오류를 표시합니다. 지정 경로와 표준 모드에서는 WebView2의 기본 동작을 유지합니다. OS·관리자 WebView 정책이 적용될 수 있습니다. 앱 상단에 Rust 빌드에 포함된 버전과 선택한 데이터 모드를 표시합니다. 기존 사용자 파일의 자동 이동, 서명 검증 업데이트, 플러그인 또는 자격 증명 저장은 제공하지 않습니다.

**데이터 복사**는 원본 경로, 새 폴더와 대상 파일을 미리 보여줍니다. `workspace.sqlite`와 선택한 `ssh-trust.sqlite`를 SQLite 온라인 백업으로 각각 복사하고 무결성과 SHA-256을 확인합니다. 대상과 같은 부모 아래에 임시 폴더를 만든 뒤 [Windows MoveFileW](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-movefilew)로 새 폴더에 게시합니다. 기존 폴더는 덮어쓰지 않습니다. DB 두 개의 스냅샷 시점은 다를 수 있으므로, 다른 앱에서 동시에 변경하지 않는 동안 복사하면 일관된 구성을 얻을 수 있습니다. 연결이 참조하는 원본 파일, WebView 데이터, 외부 자격 증명 및 메모리 초안은 복사 대상에서 제외합니다. 현재 실행은 원본 작업 공간을 계속 사용하며 다음 실행에서 경로를 선택할 수 있습니다. 원본 작업 기록에는 복사 결과와 파일 수만 남기며 경로·체크섬은 기록하지 않습니다.

프로젝트·연결 정의 변경은 메타데이터와 감사 이벤트를 같은 트랜잭션에 저장합니다. SQLite 백업·복원·결과 내보내기와 셀 변경은 시작과 완료·실패를 별도 이벤트로 기록합니다. 작업이 성공한 뒤 완료 기록이 실패하면 작업 성공과 기록 실패를 함께 표시합니다. 이벤트에는 ID, UTC 시각, 로컬 사용자 표시, 작업 종류, 대상 ID, 환경, 결과, 정책과 영향 개수를 저장하며 SQL, 행 값, 파일 경로와 자격 증명은 저장하지 않습니다. 개별 OS 사용자 식별, 변조 방지와 보존 기간 설정은 아직 없습니다. 앱이 작업 완료와 기록 저장 사이에 비정상 종료되면 시작 이벤트만 남을 수 있습니다.

SQLite SQL 조회는 기존 파일을 읽기 전용으로 열고 `query_only`와 SQLite authorizer를 함께 사용합니다. 임의 SQL의 첨부·PRAGMA·쓰기와 확장 로딩은 거부합니다. 요청별 연결은 작업 종료 시 닫힙니다. 중단 요청은 해당 SQLite 연결에 인터럽트를 보내며 실행 결과로 중단·시간 초과·완료를 구분합니다. 10초 제한은 SQLite 진행 콜백에서 확인하므로 긴 단일 연산·파일 I/O·잠금 대기 중에는 실제 중단이 지연될 수 있습니다. SQL과 원본 행은 로그에 기록하지 않습니다. 결과는 한 번에 최대 100행을 반환하고 추가 행 존재 여부를 별도로 표시합니다. OFFSET 페이지는 조회 중 원본이 바뀌거나 순서가 불안정하면 중복·누락될 수 있습니다.

탐색기에서 테이블이나 뷰를 열면 SQL 편집기를 접고 해당 객체의 데이터와 구조를 표시합니다. 객체나 연결을 오가는 동안 SQL 탭과 연결마다 선택한 탭이 유지됩니다. 탭에 초점을 두고 좌우 방향키로 전환하고 `Delete`로 닫을 수 있습니다. 편집기를 접어도 실행 중인 쿼리는 같은 위치에서 중단할 수 있습니다.

SQL 편집기에서 최대 1 MiB의 `.sql` 파일을 새 탭에 열 수 있습니다. **자동**은 BOM으로 UTF-8 또는 UTF-16 LE·BE를 확인하고, BOM이 없으면 UTF-8을 사용합니다. BOM 없는 UTF-16, Windows-949(EUC-KR), Windows-1252 파일은 인코딩을 직접 선택합니다. 파일 인코딩은 편집기로 읽거나 디스크에 쓸 때 사용하며, SQL 실행에는 각 연결의 기존 문자 전송 방식을 사용합니다. [WHATWG 인코딩 표준](https://encoding.spec.whatwg.org/)

`Ctrl+S`는 현재 탭의 새 파일 저장 창을 엽니다. 기본값은 원본 인코딩과 BOM이며, 다른 인코딩을 선택해 변환할 수 있습니다. 줄바꿈은 원본의 LF 또는 CRLF를 유지합니다. 저장 형식으로 표현할 수 없는 문자가 있으면 경고하고 입력한 내용을 열린 탭에 유지합니다. UTF-8이나 UTF-16으로 바꿔 다시 저장할 수 있습니다. 1 MiB 한도는 디스크에 쓰는 바이트 수로 확인합니다. 탭을 닫기 전에 변경 내용을 파일로 저장하거나 버릴 수 있습니다.

MySQL·MariaDB, SQL Server, Oracle, Snowflake도 PostgreSQL과 같은 연결별 SQL 문서 탭과 파일 열기·저장을 사용합니다. 파일을 열면 내용과 파일 이름을 표시하고 실행은 별도 버튼이나 단축키로 시작합니다. 한 번의 실행 요청은 MySQL 계열에서 128 KiB, SQL Server·Oracle·Snowflake에서 256 KiB까지 받습니다. 실행 중이거나 매개변수 입력이 열려 있으면 해당 탭에서 작업을 끝낸 뒤 탭을 전환합니다. 같은 연결 세션에서 탭별 결과를 유지하고, 연결을 끊거나 다른 연결을 열어도 초안은 앱을 닫을 때까지 메모리에 유지합니다.

열어 둔 SQL 파일 탭은 SQLite와 지원하는 원격 관계형 연결별로 순서와 마지막 선택을 복원합니다. 작업 공간에는 파일 경로와 인코딩을 기록하고, **파일 다시 열기**를 눌러 경로와 인코딩을 확인한 다음 **이 탭에서 열기**를 선택하면 디스크의 현재 내용을 읽습니다. 파일을 옮겼다면 같은 창에서 새 경로를 지정합니다. 복원할 때 파일 내용이나 미저장 변경을 작업 공간 스냅샷에 복사하지 않습니다.

쓰기 가능한 SQL 편집기는 실행 범위에 포함된 문장과 배치의 위험을 서버 실행 전에 검토합니다. 행을 제한하는 `WHERE`가 없는 `UPDATE`·`DELETE`, `WHERE TRUE`·`WHERE 1=1`, `TRUNCATE`, 객체·권한 변경, `INSERT … SELECT`, `MERGE`, 대량 로드와 `CALL`·`EXECUTE` 같은 호출을 구분합니다. PostgreSQL의 변경 CTE도 검사하며 SQL Server의 `GO` 반복 횟수를 경고에 표시합니다. MySQL 계열의 실행 가능한 주석과 Oracle의 PL/SQL 블록은 내부 영향이 달라질 수 있는 작업으로 표시합니다. [PostgreSQL의 변경 CTE](https://www.postgresql.org/docs/18/queries-with.html) · [SQL Server GO](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/sql-server-utilities-statements-go?view=sql-server-ver17) · [MySQL 실행 주석](https://dev.mysql.com/doc/refman/8.4/en/extensions-to-ansi.html)

검토 창에는 연결 이름·환경·기본 데이터베이스, 실행 범위, 문장 줄 번호와 구문에서 확인한 영향을 표시합니다. 실제 변경 행 수는 서버에서 실행한 뒤 확정됩니다. 운영 PostgreSQL과 MySQL 계열 스크립트는 실행마다 `PROD`를 입력하며, SQL Server·Oracle·Snowflake는 변경 가능성이 식별된 운영 요청에서 네이티브 실행 경로도 `PROD`를 확인합니다.

SQL을 선택하면 실행 버튼이 **선택 영역 실행**으로 바뀝니다. `Ctrl+Enter`와 실행 계획도 선택한 부분을 대상으로 합니다. 선택 영역이 없으면 편집기의 전체 입력을 사용합니다. **현재 문장** 또는 `Ctrl+Shift+Enter`는 커서가 속한 문장을 사용합니다. 따옴표나 주석 안의 세미콜론은 문장 끝으로 보지 않으며, SQLite 트리거 본문은 `END;`까지 같은 문장으로 읽습니다. 한 번에 실행 가능한 범위는 SQLite 읽기 전용 문장 하나입니다. [SQLite 문장 경계](https://www.sqlite.org/c3ref/complete.html) · [SQLite 주석 구문](https://www.sqlite.org/lang_comment.html)

열린 SQL 탭마다 마지막 조회 결과의 현재 페이지와 실행 계획을 메모리에 유지합니다. 다른 탭이나 연결을 거쳐 돌아와도 같은 페이지가 표시됩니다. 실행 후 편집한 SQL은 다음 실행부터 적용되며, 기존 결과의 페이지 이동과 내보내기에는 원래 실행한 입력을 사용합니다. 편집 내용이 바뀌면 이전 실행 계획은 닫힙니다.

관계형 SQL 편집기의 **SQL 템플릿**에서 문서 전체 또는 선택 영역을 프로젝트에 저장합니다. 템플릿은 이름·폴더·방언과 함께 로컬 저장소에 기록됩니다. 개인과 프로젝트 즐겨찾기를 각각 설정할 수 있고, 탐색기의 즐겨찾기와 명령 팔레트에서 미리보기로 이동합니다. 두 범위에 같은 템플릿을 고정하면 팔레트에는 두 범위가 표시된 결과 한 건이 나옵니다. 검색은 이름·폴더·방언·즐겨찾기 상태를 사용합니다. **새 탭에서 열기**를 누르면 현재 SQL 편집기에 가져옵니다. 방언이 다르면 편집기에서 실행하기 전에 구문을 확인할 수 있도록 안내합니다.

프로젝트 복제에는 템플릿과 프로젝트 즐겨찾기가 포함되며 개인 즐겨찾기는 원래 프로젝트에 남습니다. 이름이나 폴더를 변경하면 즐겨찾기에는 새 이름과 폴더가 표시됩니다. 템플릿을 삭제하면 두 범위의 항목이 제거됩니다. 작업 공간 스키마 v20은 기존 템플릿의 이름·폴더·본문·즐겨찾기를 보존하며 방언을 `공통 SQL`로 설정합니다. v58은 기존 템플릿의 별을 프로젝트 즐겨찾기로 유지합니다.

격리된 Windows 앱에서 두 범위에 고정, 이름 변경, 탐색기와 팔레트에서 열기, 프로젝트 별만 해제, 템플릿 삭제를 확인했습니다. `tests/sql-file-smoke.cjs`에 `STACKPORT_SQL_TEMPLATE_ONLY=1`을 지정하면 이 흐름을 별도로 실행합니다.

관계형 SQL 편집기의 **최근 SQL**은 연결별로 실행 범위·시작 시간·소요 시간·결과 상태를 보관합니다. 미리보기 행 수와 드라이버가 알려 준 변경 행 수를 구분해 표시합니다. 엔진이 제공하면 오류 위치, 서버 중단 확인 여부, 트랜잭션 정리 상태도 표시합니다. 원문 보관을 켜고 현재 문장이나 배치를 실행하면 엔진이 선택한 범위만 남깁니다. MySQL 계열에서 선택 범위의 구분 기호가 세미콜론과 다르면 새 탭에서 다시 사용할 수 있도록 `DELIMITER`를 포함합니다. 매개변수로 전달한 값과 서버 오류 상세는 기록에서 제외합니다.

기본값은 마스킹입니다. **최근 SQL**에서 실행 결과를 필터링하고 가린 미리보기·실행 범위·상태를 검색할 수 있습니다. 검색은 원문을 읽지 않습니다. **이 연결의 SQL 원문 보관**을 켜면 그 뒤에 실행하는 SQL부터 원문을 남깁니다. **SQL 원문 표시**를 누르면 30초 동안 보여 주며 창에서 포커스가 벗어나도 다시 가립니다. 새 탭에서 열면 바로 실행하지 않고 편집할 수 있습니다.

SQL에 직접 입력한 값과 주석은 원문에 포함됩니다. 자격 증명으로 추정되는 표현이 있거나 실행 범위를 확인할 수 없거나 길이가 UTF-16 코드 단위 65,536개를 넘으면 실행 정보만 남깁니다. 이 검사는 모든 개인정보나 시크릿을 식별하지 못합니다. 결과 열 마스킹은 SQL 원문에 적용되지 않습니다.

- 기록은 세션 메모리에서 연결별 최대 30건, 합계 최대 120건이며 보관한 원문 합계는 UTF-16 코드 단위 1,048,576개로 제한합니다. 앱을 종료하면 기록과 설정을 모두 지웁니다.
- 연결별 보관 기간은 앱 종료까지가 기본이며 15분과 1시간을 선택할 수 있습니다. 실행 시작 시각부터 계산하며 기존 기록과 실행 중인 요청에도 적용합니다. 만료된 기록은 기간을 늘려도 돌아오지 않습니다.
- 원문 보관을 끄면 실행 중인 요청까지 포함해 이 연결의 기록에서 원문을 지웁니다. **실행 기록 수집**을 끄면 기존 원문을 지우고 실행 중인 요청과 새 요청은 기록하지 않습니다. 이전의 가린 기록은 삭제하거나 만료될 때까지 남습니다.
- 개별 삭제와 연결별 전체 삭제를 지원합니다. 전체 삭제는 필터에 가려진 기록과 진행 중인 요청도 포함합니다. 기록을 지워도 편집 탭, 복구용 초안, SQL 파일은 그대로 남습니다.

`tests/sql-history-privacy.cjs`는 격리한 Windows 앱에서 SQLite 실행 기록의 마스킹, 원문 표시와 자동 숨김, 필터, 수집 중지와 삭제를 검사합니다. `tests/sql-history.test.mjs`는 시간 경과, 실행 중 설정 변경과 연결별 격리를 검증합니다.

앱을 닫을 때 미저장 SQL이 있으면 탭 제목과 프로젝트·연결 이름을 표시합니다. 필요한 탭을 골라 새 파일로 저장하거나 계속 작업할 수 있습니다. 저장에 실패하면 해당 초안은 목록에 남습니다. 종료 창에서 파일로 저장한 SQL도 재시작 후 같은 연결의 복원된 탭에서 다시 열 수 있습니다.

Windows의 **명령 팔레트 → SQL 초안 복구**에서 **미저장 SQL 초안 자동 복구**를 켜면 편집을 멈춘 뒤 잠시 후 초안을 Windows 사용자 보호로 암호화해 `workspace.sql-recovery.sqlite`에 저장합니다. 기본값은 꺼짐입니다. 복구 파일은 작업 공간 배치와 데이터 복사에서 분리됩니다. 비정상 종료 뒤에는 마지막으로 저장된 초안이 복구 목록에 표시됩니다. **복구**를 누르면 원래 연결의 새 편집 탭이 열리며, **파일로 저장**을 선택해 새 SQL 파일로 꺼낼 수도 있습니다. 정상 종료에서는 **초안 보관 후 종료**와 **남은 초안 버리고 종료** 중 선택합니다. 다른 창이 먼저 복구 목록을 저장하면 복구 창에서 다시 불러올 수 있습니다. [Windows 사용자 데이터 보호](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)

SQL 편집기의 매개변수는 SQLite가 준비한 문장에서 찾습니다. 같은 이름이 반복되면 값 하나를 공유하며, 위치 매개변수는 슬롯 번호로 표시합니다. 최대 32개 슬롯에 텍스트, 64비트 정수, 유한한 실수, NULL 또는 16진수 BLOB을 바인딩할 수 있습니다. 텍스트는 UTF-8로 16 KiB, BLOB은 8 KiB까지 받습니다. 입력을 숨길 수 있으며, SQL에서 그 값을 반환하면 결과 그리드에 표시됩니다. 실행한 바인딩 값은 해당 조회의 페이지 이동에 필요한 동안 메모리에 유지합니다. 다른 실행에서 일반 값을 재사용하려면 매개변수 세트에 저장합니다.

SQL 편집기의 실행 계획은 실제 페이지 조회와 같은 읽기 전용 문장에 SQLite `EXPLAIN QUERY PLAN`을 적용합니다. 매개변수를 묻고 쿼리 본문은 실행하지 않습니다. 반환된 계획을 트리 순서와 엔진 설명으로 표시하고 스캔·조건 검색·임시 B-Tree 단계를 구분합니다. 최대 200단계를 표시하며 SQLite가 제공하지 않는 비용·실제 행 수·실행 시간은 표시하지 않습니다.

테이블·뷰의 그리드에서는 최대 16개의 비교·포함·범위·NULL 조건을 AND 또는 OR로 결합하고 최대 8개 열에 정렬 방향과 NULL 순서를 지정할 수 있습니다. 날짜 입력은 `YYYY-MM-DD` 텍스트로 비교하며, 시간이 포함된 열에는 저장 형식에 맞는 텍스트나 숫자 조건을 선택해야 합니다. 스키마에서 확인한 객체·열과 고정된 연산자만 SQL에 넣고 값은 개별 매개변수로 전달합니다. 적용된 조건과 순서로 SQLite가 먼저 조회한 뒤 페이지를 나눕니다. 정렬값이 같은 경우 기본 키가 있으면 보조 정렬에 사용합니다. 키가 없거나 NULL 기본 키가 중복된 결과에서는 정렬 동률의 순서가 보장되지 않습니다. 조회 SQL에 값 대신 물음표를 표시하며, 조건을 디스크에 저장하거나 다시 불러오는 기능은 아직 제공하지 않습니다.

결과 내보내기는 그리드에 마지막으로 적용한 테이블 필터·정렬 또는 실행한 SQL·매개변수로 한 번 더 읽기 전용 조회를 실행합니다. 화면 페이지는 무시하며 SQL에 직접 쓴 LIMIT는 적용합니다. 행을 64 KiB 버퍼를 통해 임시 파일에 기록하고 동기화 후 새 경로에 게시합니다. 조회가 다시 실행되므로 원본 DB가 바뀌면 그리드에서 보았던 값과 달라질 수 있습니다. 진행 행 수를 표시하고, 완료 전 중단과 5분 제한을 지원합니다. 긴 SQLite 연산이나 디스크 쓰기 중에는 중단 확인이 지연될 수 있습니다. 취소·오류는 최종 파일을 게시하지 않으며 앱 강제 종료 시 임시 파일이 남을 수 있습니다. CSV와 JSON은 UTF-8 평문 파일입니다.

- CSV에서 열 이름은 선택 사항입니다. 쉼표·빈 문자열·개행을 포함한 텍스트는 인용하고, NULL은 인용하지 않은 `\N`, BLOB은 `X'16진수'` 형태로 기록합니다. 수식처럼 보이는 텍스트 앞에 작은따옴표를 붙이는 옵션이 기본으로 켜져 있으며 해당 텍스트와 열 이름을 바꿉니다.
- JSON은 `format: "stackport.sqlite-results"`, `version: 1`, `columns`와 `rows` 배열을 담습니다. 열 이름은 SQLite가 반환한 이름을 사용하고, 각 행은 열 순서와 일치하는 배열로 저장합니다. 같은 별칭은 SQLite가 `name`, `name:1`처럼 구분할 수 있습니다. 값은 JSON 문자열 또는 `null`, 10진수 문자열을 담은 `{"integer":"9223372036854775807"}`와 `{"real":"1.5"}`, 대문자 16진수 문자열을 담은 `{"blob_hex":"00FF"}`입니다. 실수의 무한대는 `"inf"`와 `"-inf"`로 기록합니다.

SQLite 행 편집은 5분 동안 한 행의 최대 16개 열에 입력한 값을 메모리에 보관합니다. 열을 전환하면서 초안을 편집할 수 있고 변경된 열의 전후 값을 함께 확인합니다. 편집 창이나 앱을 닫을 때 미적용 변경을 버릴지 묻습니다. 미리보기와 적용 시 전체 행의 SHA-256 지문, 구조와 파일 식별을 다시 확인합니다. 적용은 `BEGIN IMMEDIATE`에서 한 `UPDATE OR ABORT`로 실행하고, 승인한 모든 열의 저장 값과 다른 열의 변경 여부를 확인한 뒤 커밋합니다. 제약 위반이나 값 형식 변환이 있으면 전체를 롤백합니다. 커밋 결과가 불명확하면 재시도 전에 재조회를 안내합니다. 지원 범위는 읽을 수 있는 기본 키가 있고 사용자 트리거 및 생성·숨김 열이 없는 일반 테이블입니다. 기본 키·고유 열과 한도를 초과하는 긴 값은 읽기 전용입니다. 운영 환경은 `PROD` 입력을 요구합니다. 감사 기록에는 변경한 행 수를 남기고, 입력한 값은 편집 세션의 메모리에서 관리합니다. [SQLite UPDATE](https://sqlite.org/lang_update.html) [SQLite 충돌 처리](https://sqlite.org/lang_conflict.html)

**셀 편집기**(SP-DT-018)는 SQLite·PostgreSQL 행 추가와 편집, MySQL·MariaDB 행 편집의 텍스트 입력란에서 사용할 수 있습니다. 열의 선언 타입에 따라 도구가 자동으로 열리며 다른 텍스트 열에서도 **JSON**이나 **날짜**를 눌러 사용할 수 있습니다.

- **JSON**에서 문법을 검사하고 오류 위치를 확인합니다. **들여쓰기**와 **한 줄로**는 문자열 밖의 공백만 바꿉니다. 중복 키, 키 순서, 큰 정수, 지수 표기와 이스케이프 문자는 편집기에서 유지됩니다. 최대 중첩 깊이는 64입니다. 서식을 바꾼 결과는 SQLite·PostgreSQL에서 최대 4,096자, MySQL·MariaDB에서 최대 64KiB입니다. DB 타입에 따라 서버가 저장할 때 표현을 바꿀 수 있습니다.
- **날짜**에서는 연·월·일과 시간을 선택합니다. 예를 들어 `2024-02-29T23:58:09.123456+09:00`에서 날짜를 바꿔도 시간과 시간대가 유지됩니다. 지원하지 않는 표현은 원문 입력란에서 수정할 수 있습니다.
- SQLite 행 편집과 단일 행 추가에서 **바이너리 (HEX)** 를 선택하면 셀마다 최대 8,192바이트를 입력할 수 있습니다. 두 자리 16진수 바이트 사이에는 공백과 줄바꿈을 넣어도 됩니다. **파일에서 읽기**로 초안에 바이트를 넣고, 가로·세로 각각 2,048픽셀 이하인 정적 PNG는 이미지도 확인할 수 있습니다. 저장할 때는 이미지 표시 여부와 관계없이 원본 바이트를 사용합니다.
- SQLite 기본 키·고유 키·외래 키 열과 기존 값이 한도를 넘는 셀에서는 BLOB을 입력할 수 없습니다. 미리보기에서 HEX를 검토하고 **변경 적용** 또는 **행 추가 적용**을 누릅니다. SQLite가 반환한 바이너리의 타입이나 바이트가 달라지면 롤백합니다.
- SQLite·PostgreSQL의 행 추가 미리보기에서 NULL, 빈 문자열, DB 기본값, 자동 키는 별도 표시로 구분합니다. 예를 들어 문자열 `NULL`은 일반 텍스트로 보이고 SQL NULL에는 테두리가 표시됩니다. SQLite의 빈 BLOB도 구분됩니다.

**화면 설정 → 열 마스킹**(SP-DT-023)은 명령 팔레트에서도 열 수 있습니다. 가릴 결과 열 이름을 한 줄에 하나씩 입력하고 **마스킹 저장**을 누릅니다. 열린 작업을 저장한 뒤 StackPort 창을 모두 종료하고 앱을 다시 시작합니다. 실행 중인 앱은 시작할 때 읽은 규칙으로 기존 결과 탭과 진행 중인 내보내기를 일관되게 처리합니다.

- 작업 공간 하나에서 모든 프로젝트의 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 연결에 적용합니다. 초기 목록은 비어 있습니다. 이름은 각 256자, 목록은 128개까지이며 양쪽 공백과 대소문자를 무시합니다. SQL 결과에 같은 이름의 열이 여러 개 있으면 모두 가립니다. SQLite의 중복 열 구분용 숫자 접미사도 처리합니다.
- 실행 환경에서 `STACKPORT_MASK_COLUMNS`에 JSON 배열을 지정하면 해당 이름은 설정 창에서 해제할 수 없습니다. 예를 들어 PowerShell에서 `$env:STACKPORT_MASK_COLUMNS='["email","전화번호"]'`로 설정한 뒤 앱을 실행합니다. 잘못된 배열은 시작 단계에서 오류로 처리합니다. 작업 공간의 설정과 고정 목록은 합쳐서 적용합니다.
- 표와 행 보기, SQL 결과, SQLite·PostgreSQL 선택 행 복사(TSV·CSV·JSON·SQL INSERT), 관계형 결과 파일(CSV·JSON), PostgreSQL 스크립트 JSON에서 일치하는 값은 NULL과 바이너리를 포함해 텍스트 `••••`로 표시합니다. 파일 저장 결과에 가린 필드 수를 표시합니다. 복사본을 가져오면 해당 문자가 실제 값으로 들어갈 수 있습니다.
- 마스킹한 열이 있는 테이블은 그리드 편집을 제한합니다. 값 검색에서는 해당 열을 제외하고, 해당 키가 포함된 참조 탐색을 제한합니다. SQLite의 원본 열 통계, PostgreSQL의 셀 원본 보기·저장 및 일부 데이터 비교·전송도 제한합니다.
- **적용 범위**는 결과 열 이름 기준입니다. 별칭과 계산식, 뷰에서 이름이 바뀐 열은 그 이름을 따로 등록해야 합니다. SQL 본문·오류 메시지·백업·덤프·MongoDB·Redis에는 이 규칙이 적용되지 않습니다. 앱을 실행하는 사용자가 환경 자체를 변경할 수 있습니다. 데이터 접근 제어가 필요하면 DB의 계정 권한과 뷰를 별도로 구성하세요. 원본 DB의 값은 변경하지 않습니다.

작업 공간 형식 79에서 열 마스킹 설정을, 형식 80에서 프로젝트 대시보드와 버전 이력을 추가했습니다. 첫 실행 시 이전 형식의 작업 공간은 이관 전에 원본 사본을 남깁니다. 형식 80을 지원하지 않는 이전 버전은 이관된 작업 공간을 열 수 없습니다.

- `crates/stackport-core/tests/column_mask.rs`는 SQLite 조회·검색·내보내기와 원본 보존을 검사합니다. `tests/column-mask.cjs`는 격리한 Windows 테스트 앱에서 `STACKPORT_MASK_COLUMNS=["account_key"]`와 `STACKPORT_MASK_PHASE=save`로 저장하고, 같은 작업 공간을 다시 열어 `STACKPORT_MASK_PHASE=restore`로 확인합니다.
- PostgreSQL·MySQL·MariaDB의 Windows 테스트에서는 앱을 시작하기 전에 `STACKPORT_MASK_COLUMNS=["mask_email","mask_blob","mask_id"]`와 `STACKPORT_MASK_TEST=1`을 설정하고 각 엔진의 `postgres-smoke.cjs` 또는 `mysql-smoke.cjs`를 실행합니다. SQL Server·Oracle·Snowflake는 마스킹 관련 단위 테스트를 실행했으며 실서버 검증이 남아 있습니다.

**작업 기록 → 행 편집 기록**(SP-DT-020, SP-DT-022, SP-DT-024)은 명령 팔레트에서도 열 수 있습니다. 테이블, 연결, 작업 이름을 검색하거나 DB 종류와 편집 결과로 필터링합니다. 현재 프로젝트의 연결은 이름으로, 다른 프로젝트나 삭제된 연결은 ID로 식별할 수 있습니다.

- SQLite·PostgreSQL의 셀·행 변경, 추가·삭제·붙여넣기·파일 가져오기, SQLite에서 PostgreSQL로 전송하는 작업과 MySQL·MariaDB의 그리드 행 변경이 대상입니다. 적용을 승인한 작업의 쓰기 SQL, 소요 시간, 대상 및 반영 행 수, 트랜잭션 상태를 표시합니다. 미리보기, 취소한 초안, 운영 환경 확인 실패와 SQL 편집기에서 직접 실행한 문장은 포함하지 않습니다.
- 실패 위치는 선택 목록 또는 입력 순서 기준입니다. 여러 행을 한 SQL로 보내는 경우 해당 문장의 범위가 표시됩니다. 제약조건, 형식, 권한, 충돌, 교착 상태 등 구분할 수 있는 오류는 원인별로 안내합니다. 전체 롤백이 확인되면 앞서 처리한 행도 반영되지 않습니다. 커밋 결과가 불확실하거나 롤백 응답이 없으면 먼저 원본을 조회하세요. 이미 커밋된 작업을 이 화면에서 되돌릴 수는 없습니다.
- 생성된 SQL에는 테이블·열 이름과 매개변수 자리가 보입니다. 입력한 데이터, 키 값, 원본 오류 메시지는 기록하지 않습니다. 같은 SQL을 연속된 행에 반복하면 한 문장에 횟수를 표시합니다. 작업마다 최대 64개 문장 묶음 또는 UTF-8 기준 32 KiB까지 표시하며 남은 문장 수와 잘린 부분을 알립니다.
- 현재 앱의 작업 공간 메모리에 최대 100건을 보관합니다. **기록 지우기**는 확인 시점에 선택한 목록의 종료된 작업만 지웁니다. 앱을 종료하면 이 기록은 사라집니다. DB 내용과 별도로 보관하는 감사 기록은 영향을 받지 않습니다.
- 커밋을 요청한 뒤 응답을 확인하지 못하면 **감사 기록**과 명령 팔레트의 감사 검색에도 **커밋 미확정**으로 표시합니다. 기존 작업 공간의 저장 형식을 유지하기 위해 작업 이름에 `.unconfirmed`를 붙이고 원래의 감사 정책과 작업 ID를 유지합니다. 이전 버전에서 누락된 결과는 소급해 복원하지 않습니다.

SQLite의 **선택한 행 편집**은 현재 페이지의 2~100행에서 행당 16개, 전체 256개 셀까지 바꿉니다. 같은 열에 현재 입력값을 채우거나 행별로 다른 값을 지정할 수 있습니다. 창에서 행마다 기본 키와 변경 전후 값을 확인한 뒤 한 번 승인합니다. 변경할 각 행을 다시 검사하고 한 `BEGIN IMMEDIATE` 트랜잭션에서 적용합니다. 다른 연결이 뒤쪽 행을 수정했거나 제약조건이 위반되면 앞서 처리한 행도 롤백합니다. 완료 화면에서 실제 저장 값과 변경 행·셀 수를 확인할 수 있습니다. 현재 값이 큰 범위는 선택한 행 수를 줄여야 합니다. [SQLite 트랜잭션](https://www.sqlite.org/lang_transaction.html)

지원되는 SQLite 테이블의 그리드에서는 기본 키가 있는 일반 테이블을 대상으로 한 행을 추가하거나 삭제할 수 있습니다. 추가 미리보기는 명시적 NULL, 빈 문자열, 숫자와 생략한 열을 구분합니다. 적용 시 SQLite가 생략한 열의 기본값과 자동 기본 키를 계산하고, 그리드에서 저장된 행을 펼쳐 확인할 수 있습니다. 키 충돌은 다른 행을 대체하지 않고 중단합니다. 삭제 미리보기는 기본 키로 현재 행을 다시 읽고 적용 트랜잭션에서 전체 행을 재검증합니다. 삭제 시 연쇄 수정이 가능한 외래 키, 대상 테이블의 트리거와 생성 열은 지원 범위에서 제외합니다. `PROD`는 `PROD` 입력을 요구하고, 감사 기록에는 대상 테이블과 성공 여부·영향 행 수를 남깁니다. [SQLite INSERT](https://sqlite.org/lang_insert.html) [SQLite ROWID와 기본 키](https://sqlite.org/lang_createtable.html#rowid)

**행 붙여넣기**에서 TSV·CSV 범위나 JSON 데이터를 최대 100행·64열·256 KiB까지 추가할 수 있습니다. 첫 행의 제목이나 입력 순서로 대상 열을 제안합니다. 사용자가 대상 열, 문자열·정수·실수 형식, 빈 셀의 빈 문자열·NULL·DB 기본값을 지정합니다. 큰 정수는 문자열로 전달해 64비트 정수로 검증하며, 따옴표로 묶인 셀 안의 탭과 줄바꿈도 유지합니다. 미리보기에는 매핑한 입력값과 생략한 열을 표시합니다. SQLite는 적용 시 열의 형식에 따라 값을 저장하고 기본값과 자동 키를 계산합니다. 한 트랜잭션에서 새 행을 추가하며 제약조건 위반 시 전체를 롤백합니다. 운영 환경에서는 `PROD` 확인을 요구합니다. [SQLite INSERT](https://sqlite.org/lang_insert.html)

테이블·뷰의 열, 복합 기본 키, 생성 열, 인덱스, 외래 키 및 생성 SQL을 확인할 수 있습니다. 구조 조회는 별도의 읽기 전용 연결에서 허용 목록에 있는 메타데이터 PRAGMA만 실행하며 객체 이름은 바인딩합니다. 일반 SQL 입력에는 이 권한을 부여하지 않습니다. 표시한 구조는 조회 시점의 값입니다.

SQLite 백업은 온라인 백업 API를 사용해 WAL을 포함한 일관된 스냅샷을 대상 폴더의 임시 파일에 만듭니다. 독립 파일로 전환한 뒤 `integrity_check`를 통과하면 동기화하고 기존 파일을 교체하지 않는 방식으로 저장합니다. 실패 시 최종 경로에 불완전한 파일을 게시하지 않습니다. 백업은 암호화되지 않으며 무결성 검사는 사용자가 별도 환경에서 수행하는 복원 테스트와 구분합니다.

**작업 기록 → 백업 실행 → 백업 SQL 변환**에서 SQLite 독립 백업을 선택하거나 성공한 SQLite 기록의 **SQL로 변환**을 사용합니다. 구조와 데이터, 구조만, 데이터만을 UTF-8 `.sql`로 저장합니다. 파일의 무결성과 이력의 SHA-256을 확인하고 원본과 출력의 SHA-256을 표시합니다. SQLite 내장 엔진으로 일반 테이블을 읽으며, 전체 변환은 행을 먼저 쓴 뒤 인덱스·뷰·트리거를 생성합니다. 접근 가능한 ROWID, `AUTOINCREMENT`의 마지막 값, 생성 열의 정의, BLOB, 정수·실수 값을 보존합니다. 원시 텍스트 바이트를 포함한 파일은 UTF-8 SQLite 대상에서 실행합니다. 가상 테이블이나 32 MiB 문장 한도를 넘는 값이 있으면 변환을 중단합니다. [SQLite SQL 텍스트 덤프](https://sqlite.org/cli.html#converting_an_entire_database_to_a_text_file) · [SQLite ROWID와 AUTOINCREMENT](https://sqlite.org/autoinc.html)

SQLite **SQL 편집기 → SQL 파일 실행**에서 선택한 SQLite 연결의 파일 경로와 실행할 UTF-8 `.sql`을 확인합니다. 파일을 나눠 읽으며 읽은 비율과 실행한 문장 수를 표시합니다. 일반 테이블·인덱스·뷰·트리거와 데이터 변경을 한 트랜잭션으로 실행하고, 문장과 앞선 주석의 합은 최대 32 MiB입니다. 다른 DB를 붙이는 `ATTACH`, 확장 로딩, 작업 공간 메타데이터 파일은 실행 대상에서 차단합니다. 운영 연결은 `PROD`를 확인합니다. [SQLite 트랜잭션](https://sqlite.org/lang_transaction.html) · [SQLite 문장 권한](https://sqlite.org/c3ref/set_authorizer.html)

일반 SQL 파일은 외래 키를 커밋 시까지 검사합니다. 표준 `.dump` 경계 안에서 `PRAGMA foreign_keys=OFF`가 명시된 경우에는 참조 순서와 관계없이 읽고, 커밋 전에 전체 외래 키를 확인합니다. 오류나 중단으로 롤백을 확인하면 파일을 수정해 처음부터 다시 실행할 수 있습니다. SQL 본문과 파일 경로는 작업 기록에서 제외합니다. [SQLite 텍스트 덤프](https://sqlite.org/cli.html#converting_an_entire_database_to_a_text_file)

Windows의 **백업 → 백업 계획**에서 SQLite 연결별 폴더, 파일 이름 규칙, 보존 기간과 첫 실행 시각을 저장합니다. 실행 간격은 분 단위로 지정합니다. 첫 실행 시각은 장치의 시간대에서 입력해 저장할 때 UTC로 변환합니다. **용량 확인**은 원본 페이지로 추정한 크기와 현재 계정에 허용된 공간을 보여 줍니다. 실행 직전에도 용량을 확인합니다. [Windows 디스크 여유 공간](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-getdiskfreespaceexw)

SQLite, PostgreSQL, MySQL·MariaDB 계획의 기본 파일 이름 규칙은 `{prefix}-{utc}`입니다. 글자·숫자·하이픈·밑줄에 `{prefix}` 접두어, `{utc}` UTC 시각, `{date}` UTC 날짜, `{time}` UTC 시각, `{engine}` DB 엔진, `{trigger}` 실행 방식을 조합할 수 있습니다. **이름 미리보기**에는 예시 작업 ID가 표시됩니다. 실제 파일에는 실행마다 고유 ID와 `.sqlite`, `.backup`, `.sql` 중 해당 확장자를 붙입니다. 이력과 보존 정리는 파일을 만들 때 기록한 경로를 사용합니다.

MySQL·MariaDB 작업 공간의 **백업 계획**은 연결에 지정한 시작 데이터베이스의 구조와 데이터를 덤프합니다. 직접 연결, Windows에 저장한 암호, 서버와 일치하는 `mysqldump` 또는 `mariadb-dump`가 필요합니다. 데이터는 InnoDB의 트랜잭션 스냅샷으로 읽고 TLS 설정과 클라이언트 인증서를 연결에서 가져옵니다. 운영 연결의 계획 저장과 즉시 실행에는 `PROD`를 입력합니다. 연결 설정을 변경하면 새 설정의 암호를 저장하고 계획을 다시 검토합니다. SQL 덤프는 생성 시 SHA-256을 기록하고, 실제 복원은 별도 작업입니다.

Windows 앱이 켜져 있을 때 계획을 실행합니다. 종료 중 지난 예약이 여러 건이면 재시작 후 한 번 실행하고 다음 주기를 이어 갑니다. **예약 실패 시 자동 재시도**에서 최대 5회, 실패가 끝난 시점부터 1~1,440분 간격을 설정합니다. 기본값은 1분 뒤 한 번입니다. 계획마다 대기 중인 재시도 한 건을 관리합니다. 상태 표시줄에서 예약 결과를 알리고 실행 이력에 재시도 차수를 표시합니다. **예약 중지**는 예정분과 대기 중인 재시도를 취소합니다. **백업 취소**는 실행 중인 앱에서 최종 파일을 저장하기 전까지 예약 또는 수동 백업을 중지합니다. 취소한 실행은 이력에 **취소됨**으로 표시하며 자동 재시도 대상에서 제외합니다. 작업 공간을 다른 위치에서 열면 계획의 저장 폴더와 일정을 다시 검토합니다. 보관된 프로젝트의 계획은 보관 해제 후 다시 실행 대상이 됩니다.

**작업 공간 동시 백업 한도**는 기본 1개이며 최대 4개입니다. 같은 작업 공간을 연 모든 앱은 SQLite, PostgreSQL, MySQL·MariaDB의 예약과 수동 백업에 이 한도를 적용합니다. 한 연결의 백업은 한 번에 하나씩 실행합니다. 자리가 비면 먼저 예약된 백업부터 시작합니다. 한도를 낮추면 새 실행은 실행 중인 개수가 새 한도보다 적어질 때 시작합니다. 백업을 실행하던 앱이 종료되면 다른 백업은 계속 진행하고, 빈 자리에 기록된 이전 실행은 **완료 확인 필요**로 표시합니다.

**최대 실행 시간**은 백업 시작부터 파일을 최종 저장하기 직전까지 적용합니다. 1~86,400초를 설정할 수 있고 0은 전체 시간 제한을 해제합니다. 기존 계획과 새 계획의 기본값은 SQLite 0초, PostgreSQL 1,800초입니다. 제한을 넘긴 실행은 최종 파일을 게시하기 전에 중단하고 이력에 **시간 초과**, 실행 시간과 적용된 제한을 표시합니다. 시간 초과로 끝난 예약 실행에는 저장된 재시도 정책을 적용합니다. 각 재시도는 시작 시점부터 새 제한 시간을 사용합니다.

SQLite와 PostgreSQL의 **달력 일정**은 분·시·일·월·요일을 지정하는 5필드 cron 식과 IANA 시간대를 사용합니다. **일정 미리보기**에서 다음 실행 시각을 최대 다섯 개까지 확인합니다. 서머타임으로 사라진 시각은 건너뛰고, 두 번 나타난 시각은 첫 번째에 실행합니다. 사용자가 입력한 휴일과 제외 날짜에는 지난 예약 실행과 자동 재시도도 건너뜁니다. 예약을 중지해도 cron 식, 시간대와 제외 날짜는 보존합니다. [cronexpr 예약 문법](https://docs.rs/cronexpr/latest/cronexpr/)

실행 이력에는 예약과 재시도의 **예정 시각**이 표시됩니다. 달력 제외일에 해당하는 예약과 재시도는 **건너뜀**으로 남습니다. 한 제외일에 여러 cron 시각이 있으면 첫 시각을 기준으로 한 번 기록하고, 앱이 닫혀 있는 동안 지난 여러 제외일은 한 줄로 묶습니다. 밀린 반복 또는 달력 예약을 백업 한 번으로 처리하면 나머지 예약도 한 줄로 남습니다. 정기 예약과 대기 재시도는 각각 예정 시각에 처리합니다. 제외일에도 **지금 백업**으로 실행할 수 있습니다.

PostgreSQL 작업 공간의 **백업 계획**은 Windows에 저장한 자격 증명으로 전체 데이터베이스를 `.backup` 파일로 저장합니다. 작업 공간에 열린 PostgreSQL 세션 없이 실행할 수 있습니다. 운영 계획을 저장하거나 즉시 실행하려면 `PROD`를 입력합니다. 계획은 저장할 때 검토한 PostgreSQL 연결 버전에 묶입니다. **용량 확인**에 표시되는 원본 크기는 서버의 디스크 사용량이며 압축된 파일의 실제 크기는 실행 이력에서 확인할 수 있습니다. [PostgreSQL 크기 함수](https://www.postgresql.org/docs/15/functions-admin.html) · [PostgreSQL pg_dump](https://www.postgresql.org/docs/16/app-pgdump.html)

**백업 연결 경로**에서 직접 TLS 연결이나 같은 프로젝트에서 실행 중인 로컬 SSH 터널을 선택합니다. 계획에 터널과 경유 SSH 연결의 버전 및 순서를 저장합니다. 지정한 경로로 터널을 다시 열면 현재 로컬 포트를 사용하고 PostgreSQL 인증서는 원래 호스트 이름으로 검증합니다. 백업을 실행하는 앱 인스턴스에서 해당 터널을 시작해 둡니다. 터널이 중단되거나 경유 순서가 달라지면 해당 실행을 실패로 기록합니다. 터널이나 연결 정의를 편집하면 계획을 다시 검토합니다. [libpq 연결 설정](https://www.postgresql.org/docs/16/libpq-connect.html)

백업 계획은 최근 실행 40건에 파일 크기, 무결성 검사 결과와 보존 만료일을 표시합니다. SQLite는 온라인 스냅샷을 검사하고 PostgreSQL은 `pg_restore`로 아카이브를 읽어 검사합니다. 새 파일을 게시하기 전에 SHA-256과 Windows 파일 ID를 확인합니다. **파일 지문 확인**은 현재 파일을 생성 당시 값과 대조하고 확인 시각을 기록합니다. 작업 공간 v33 이관은 SQLite와 PostgreSQL의 계획, 실행 순서와 파일 지문을 보존합니다. v32 이관은 기존 계획에 기본 파일 이름 규칙을 적용하고 실행 이력과 파일 지문을 보존합니다. v26까지 자동 재시도를 사용하던 계획에는 기존과 같은 1회·1분 정책을 적용합니다. [PostgreSQL pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html)

**작업 기록 → 백업 실행**에서 작업 공간 전체의 SQLite·PostgreSQL 백업 계획 실행을 최신순으로 확인합니다. 프로젝트, 실행 상태, 예약·수동·재시도로 필터링할 수 있습니다. 첫 페이지는 자동으로 갱신되며 이전 실행은 40건씩 조회합니다. 보관된 프로젝트의 기록에는 보관 상태가 표시됩니다. 활성 프로젝트의 기록에서 **백업 계획 열기**를 선택하면 해당 연결의 현재 계획을 검토하고 **지금 백업**으로 다시 실행할 수 있습니다. PostgreSQL 운영 계획은 `PROD` 확인을 거칩니다.

### 로컬 백업 CLI

Windows 릴리스의 `StackPort-CLI-Windows-x64.exe`는 데스크톱 앱에서 저장한 백업 계획을 실행합니다. 기본 작업 공간을 사용하며, 다른 데이터 폴더는 명령 앞의 `--data-dir` 또는 `STACKPORT_DATA_DIR`로 지정합니다. 휴대형 작업 공간은 CLI를 데스크톱 EXE와 같은 폴더에 놓고 `--portable` 또는 기존 `StackPort.portable` 표시 파일을 사용합니다. 대상 폴더에는 앱에서 초기화한 `workspace.sqlite`가 있어야 합니다.

| CLI 오류 코드 | 확인할 사항 |
| --- | --- |
| `WORKSPACE_NOT_FOUND` | 데이터 폴더에 작업 공간 파일이 없습니다. 앱에서 사용할 작업 공간을 열고 데이터 폴더를 확인하세요. |
| `WORKSPACE_NOT_DIRECTORY` | `--data-dir`에 파일 경로를 지정했다면 파일 이름을 빼고 상위 폴더만 입력하세요. |
| `WORKSPACE_INVALID` | `workspace.sqlite`가 비었거나 일반 파일이 아닙니다. 앱에서 정상적으로 열리는 작업 공간을 지정하세요. |
| `WORKSPACE_UNAVAILABLE` | 파일 정보를 확인할 수 없습니다. 저장 장치 연결과 폴더 접근 권한을 확인하세요. |

위 오류는 종료 코드 1과 함께 표준 오류로 출력합니다. CLI는 누락된 작업 공간을 새로 만들지 않습니다.

```powershell
$cli = '.\StackPort-CLI-Windows-x64.exe'
& $cli backup plans
& $cli backup run $profileId --revision $revision --confirm PROD
& $cli backup history --status running
& $cli backup status $runId
& $cli backup cancel $profileId $runId
```

`plans`에서 `profile_id`와 `revision`을 확인하고 `run`에 전달합니다. 운영 환경은 `--confirm PROD`가 필요합니다. 서버 인증에는 연결별로 저장한 Windows 자격 증명 또는 기존 통합 인증 설정을 사용합니다. `requires_desktop_tunnel`이 `true`인 PostgreSQL 계획은 열린 SSH 터널이 있는 데스크톱 앱에서 실행합니다.

결과는 JSON입니다. `run`은 백업이 끝날 때까지 기다립니다. 실행 중인 작업은 다른 프로세스에서 `history`로 찾고 `status`로 조회할 수 있습니다. 이전 기록은 응답의 `next_before` 값을 `history --before STARTED_AT ROWID`에 전달해 조회합니다. `cancel`이 `requested: true`를 반환하면 중단 요청이 접수된 상태입니다. 마지막 실행 결과는 `status`에 기록됩니다. 종료 코드는 성공 `0`, 실행 실패 `1`, 인수 오류 `2`, 중단 요청을 수락할 수 없음 `3`입니다.

앱과 CLI는 같은 작업 공간의 동시 실행 한도, 중복 실행 방지, 중단 요청과 실행 기록을 공유합니다. 로컬 백업 파일을 게시하기 직전에 중단 요청을 확인합니다. 실행 프로세스가 사라진 작업은 이력 또는 상태를 조회할 때 완료 확인 필요로 기록합니다. v39 작업 공간 이관은 기존 계획과 실행 기록을 보존하며, 이전 버전에서 이미 시작한 작업은 그 프로세스에서 제어합니다.

### 승인된 로컬 백업 HTTP API

작업 공간에 로컬로 접근할 수 있는 운영자가 `backup plans`에서 `project_id`를 확인한 뒤 해당 프로젝트의 토큰을 발급합니다. `read`는 계획 목록과 실행 상태, `start`는 실행 시작, `cancel`은 중단 요청을 허용합니다. 유효 기간은 60초부터 30일까지입니다. 발급 응답에서만 토큰 원문을 확인할 수 있으며 작업 공간에는 SHA-256 검증값만 저장합니다. `backup token list`에는 토큰 ID·프로젝트·유효 기간·권한이 표시됩니다. `backup token revoke TOKEN_ID`로 회수하면 다음 요청부터 접근이 거부됩니다. 토큰은 발급한 작업 공간 경로에 묶이며 프로젝트가 보관된 동안에는 사용할 수 없습니다.

```powershell
$cli = '.\StackPort-CLI-Windows-x64.exe'
$approval = & $cli backup token issue $projectId --scopes read,start,cancel --expires-in 3600 | ConvertFrom-Json
```

별도 터미널에서 같은 작업 공간을 지정해 `backup serve --port 9465`를 실행합니다. 서버는 명시적으로 시작했을 때만 `http://127.0.0.1:9465`에서 요청을 받습니다. CLI가 첫 줄에 실제 주소를 JSON으로 출력합니다. 포트로 `0`을 지정하면 운영체제가 포트를 선택합니다. 브라우저 출처와 바인딩 주소에 해당하지 않는 `Host` 헤더는 거부합니다. `Ctrl+C`를 누르면 새 연결을 받지 않으며 이미 시작된 백업은 실행 결과를 기록합니다.

```powershell
$headers = @{ Authorization = "Bearer $($approval.token)" }
$base = 'http://127.0.0.1:9465/v1/backup'
$plans = Invoke-RestMethod -Uri "$base/plans" -Headers $headers
$plan = $plans | Select-Object -First 1
$body = @{ revision = $plan.revision; confirmation = 'PROD' } | ConvertTo-Json
$run = Invoke-RestMethod -Method Post -Uri "$base/plans/$($plan.profile_id)/runs" -Headers $headers -ContentType 'application/json' -Body $body
Invoke-RestMethod -Uri "$base/runs/$($run.run_id)" -Headers $headers
Invoke-RestMethod -Method Post -Uri "$base/runs/$($run.run_id)/cancel" -Headers $headers
```

시작 요청은 저장된 계획의 현재 `revision`을 요구하고 운영 환경에서는 `confirmation`에 `PROD`를 입력합니다. 실행이 작업 공간에 기록되면 HTTP `202`와 `run_id`를 반환합니다. 상태 조회에는 상태·시각·중단 가능 여부가 포함됩니다. 중단 응답의 `requested`는 접수 여부이며 최종 결과는 상태 조회에서 확인합니다. 인증 실패는 `401`, 권한 부족은 `403`, 조회·중단 대상 없음은 `404`, 시작 또는 중단을 접수할 수 없는 상태는 `409`로 응답합니다. 토큰 발급·회수와 실행·중단 접수는 감사 로그에 남습니다. 감사 로그와 API 상태 응답에는 토큰 원문을 기록하지 않습니다.

배치는 `POST /v1/backup/batches`의 `batch`에 실행할 배치 JSON을 넣어 시작합니다. 모든 계획은 토큰의 프로젝트에 속해야 하며, 운영 계획이 있으면 요청의 `confirmation`에 `PROD`를 지정합니다. 접수 응답은 `202`, `batch_id`, 상태 URL을 담은 `Location` 헤더를 반환합니다. `GET /v1/backup/batches/{id}`는 같은 프로젝트에서 API로 접수한 배치의 단계별 실행 상태와 이메일·Webhook 전송 상태를 보여 줍니다. `POST /v1/backup/batches/{id}/cancel`로 중단을 요청할 수 있습니다. 서버에 전달된 변수와 계획별 파일 경로, 오류 원문은 API 상태 응답에서 제외합니다.

```powershell
$items = $plans | Select-Object -First 2 | ForEach-Object { @{ profile_id = $_.profile_id; revision = $_.revision } }
$body = @{ batch = @{ name = '프로젝트 백업'; items = @($items) }; confirmation = 'PROD' } | ConvertTo-Json -Depth 5
$batch = Invoke-RestMethod -Method Post -Uri "$base/batches" -Headers $headers -ContentType 'application/json' -Body $body
Invoke-RestMethod -Uri "$base/batches/$($batch.batch_id)" -Headers $headers
```

배치의 각 단계는 시작 직전에 토큰이 만료되거나 회수됐는지 다시 확인합니다. 새 단계의 시작이 거부된 경우에도 먼저 시작한 백업은 제어 정책에 따라 결과를 기록합니다. 배치 접수와 중단은 프로젝트 감사 로그에서 확인할 수 있습니다.

### 여러 연결의 백업 배치

**작업 기록 → 백업 배치 → 새 배치**에서 현재 작업 공간의 백업 계획을 2~32개 선택합니다. 계획별 **선행 계획**에서 **성공 후** 또는 **실패 후**를 지정합니다. 해당 계획은 선택한 조건이 모두 충족됐을 때 실행됩니다. **실패 후**는 선행 백업의 결과가 실패로 기록됐을 때만 실행하며, 시작 실패·중단·시간 초과·완료 확인 필요 상태에서는 대기하던 분기를 건너뜁니다. 기본 백업이 성공하면 실패 분기는 **조건 미충족**으로 남고 전체 성공 판정에 영향을 주지 않습니다. 순환 의존성은 실행 전에 거부합니다.

**배치 동시 실행 한도**의 기본값은 한 개입니다. 두 개 이상을 지정하면 실행 가능한 계획에 선택 순서대로 작업을 배정하고, 최대 네 개를 동시에 실행할 수 있습니다. 실제 실행 수에는 백업 계획 화면의 **작업 공간 동시 백업 한도**가 함께 적용됩니다. 다른 백업이 한도를 사용 중이면 병렬 배치는 작업이 끝날 때까지 대기합니다. 배치마다 지정한 한도는 실행 이력과 재개 시에도 보존합니다.

**계획의 재시도 설정 사용**을 켜면 각 단계는 저장된 백업 계획의 횟수와 분 단위 간격을 사용합니다. 배치 JSON에서는 `"retry_failed_steps": true`에 해당합니다. 백업 엔진이 안전하다고 판단한 확정 실패 후에 재시도를 예약합니다. 대기하는 동안 다른 독립 단계는 실행할 수 있고, 성공·실패 분기는 마지막 시도 결과를 따릅니다. 백업 기록에는 시도별 실행 ID, 상태와 시각이 남습니다. 제한 시간 초과, 취소, 중단 후 결과 미확인 상태에서는 운영자가 상태를 확인합니다. 이 설정은 배치 템플릿에도 저장합니다.

배치 중단 또는 실행 프로세스 종료로 대기 중인 재시도를 정리하면 시도 이력이 보존됩니다. **미실행 항목 이어서 실행**의 대상은 실행을 시작한 적이 없는 항목입니다. CLI와 HTTP 조회의 `retry_at`은 대기 시각을 나타내며, 시도 기록은 `attempts`에 표시됩니다.

운영 환경이 포함되면 `PROD`를 입력합니다. 계획 버전과 선행 조건, 연결·프로젝트 이름 및 환경을 시작 시점의 입력으로 기록합니다. 각 항목의 실행 ID와 상태·오류는 개별 결과로 저장합니다. 성공과 실패가 함께 있으면 배치는 **부분 성공**으로 표시됩니다.

각 단계의 **파일 이름 접두어**에는 영문·숫자·하이픈·밑줄 1~40자를 입력하거나 **성공 후**로 지정한 선행 계획의 실행 ID를 사용할 수 있습니다. 해당 계획의 파일 이름 규칙에 `{prefix}`가 있어야 합니다. 접두어는 이번 배치에 적용되며 저장된 백업 계획의 이름 규칙과 저장 폴더를 보존합니다. 재개 시 이미 성공한 선행 계획의 실행 ID도 사용할 수 있습니다. 성공 항목의 **백업 파일**을 펼치면 실행 ID, 실제 접두어, 생성 위치, 확인 가능한 크기와 SHA-256을 확인할 수 있습니다. 이 값은 생성 당시 기록이며 파일의 현재 상태는 개별 백업 이력에서 확인합니다.

배치는 개별 백업과 동시 실행 한도 및 중복 실행 방지를 공유합니다. 이미 실행 중인 같은 계획에는 시작 실패를 기록합니다. **배치 중단**을 요청하면 대기 항목을 건너뛰고 진행 중인 모든 항목에 중단을 요청합니다. 실행 프로세스가 사라지면 다음 조회에서 현재 항목을 완료 확인 필요로, 대기 항목을 건너뜀으로 기록합니다. 이미 성공한 항목의 기록과 백업 파일은 보존됩니다.

종료된 배치의 **미실행 항목 이어서 실행**에서 대상과 기존 계획 버전을 확인합니다. 실행 ID와 시작 시각이 없는 항목 중 선행 조건을 충족했거나 재개할 선행 계획이 있는 항목을 실행합니다. 이미 기록된 성공·실패 결과를 인정하며, 남은 선행 관계와 실행 순서를 보존합니다. 대상 버전이 바뀌었으면 해당 연결의 백업 계획을 다시 검토해 별도로 실행할 수 있습니다. 운영 항목이 남아 있으면 `PROD`를 입력합니다. 배치마다 한 번 이어서 실행할 수 있고, 두 실행의 상세 화면에서 서로의 결과를 열 수 있습니다.

CLI는 `backup plans`에서 확인한 `profile_id`와 `revision`을 UTF-8 JSON 파일로 받습니다. 열린 SSH 터널이 필요한 PostgreSQL 계획은 데스크톱에서 실행합니다.

```json
{"name":"업무 시스템 백업","max_parallelism":2,"items":[{"profile_id":"기본 계획 ID","revision":1},{"profile_id":"성공 후 실행할 계획 ID","revision":2,"depends_on":["기본 계획 ID"]},{"profile_id":"실패 후 실행할 계획 ID","revision":1,"on_failure_of":["기본 계획 ID"]}]}
```

```powershell
& $cli backup batch run --file '.\backup-batch.json' --confirm PROD
& $cli backup batch list
& $cli backup batch status $batchId
& $cli backup batch cancel $batchId
& $cli backup batch resume $batchId --confirm PROD
```

`run`과 `resume`은 전체 결과를 JSON으로 출력합니다. 전체 성공은 종료 코드 `0`이며 부분 성공·실패·중단은 `1`입니다. 실행 중에는 다른 터미널에서 `list`로 확인한 ID를 `status`와 `cancel`에 전달할 수 있습니다. `status`의 `unstarted`는 미실행 항목을, `resumable`은 선행 조건상 재개할 수 있는 항목을, `branch_not_selected`는 조건에 해당하지 않은 항목을 나타냅니다. `source_batch_id`와 `resumed_batch_id`는 이어진 이력을 나타냅니다. 이전 이력은 `list --before ROWID`에 이전 응답의 `next_before`를 사용해 조회합니다.

CLI의 단계별 `prefix`에는 `{"source":"literal","value":"nightly"}` 또는 `{"source":"previous_run","profile_id":"선행 계획 ID"}`를 지정합니다. `effective_prefix`는 실제로 적용한 입력이며, `output`에는 성공 시 기록된 파일 경로와 확인 가능한 크기 및 해시가 들어갑니다.

### 백업 배치 일반 변수

**작업 공간 일반 변수**에서 모든 배치에 적용할 기본값을 저장합니다. 개별 배치의 **배치 일반 변수**에서 `RUN_LABEL=nightly`처럼 입력해 해당 실행의 값을 지정할 수 있습니다. 단계별 **파일 이름 접두어 → 일반 변수**에서 `RUN_LABEL`을 참조합니다. 배치 입력, 작업 공간 설정, 실행 환경의 `STACKPORT_BACKUP_VAR_RUN_LABEL` 순으로 값을 찾습니다. Windows 사용자 환경 변수를 설정한 경우 해당 값을 상속한 앱이나 CLI에서 사용할 수 있습니다.

이름은 영문 대문자로 시작하는 대문자·숫자·밑줄 1~40자이며, 값은 제어 문자를 제외한 1~256바이트입니다. 접두어로 사용할 값에는 파일 이름 규칙도 적용합니다. 일반 변수에는 실행 이력이나 템플릿에서 확인할 수 있는 값을 입력하세요.

템플릿 파일에는 배치에 직접 지정한 값과 단계에서 참조한 변수 이름만 들어갑니다. 실행 시 참조한 값을 `resolved_variables`에 기록하며, 재개 시에는 이 값을 사용합니다. 참조에 필요한 값이 없으면 배치 등록 전에 알려줍니다.

```powershell
$env:STACKPORT_BACKUP_VAR_RUN_LABEL = 'nightly'
$settings = & $cli backup variables list | ConvertFrom-Json
& $cli backup variables replace --revision $settings.revision --file '.\workspace-variables.json'
```

작업 공간 변수 JSON은 `{"RUN_LABEL":"production"}`처럼 이름과 값으로 구성합니다. 배치 입력 JSON에서는 같은 형식의 `variables` 객체를 넣고, 단계의 `prefix`에 `{"source":"variable","name":"RUN_LABEL"}`을 지정합니다.

### 백업 배치 실행 미리보기

**작업 기록 → 백업 배치 → 새 배치 → 실행 미리보기**에서 선택한 계획의 버전, 적용 변수, 선행 조건과 순환 여부를 읽기 전용으로 검사합니다. 같은 검사가 실행을 시작할 때 다시 적용됩니다. 미리보기의 단계 목록에는 실행 준비 순서, 조건, 작업 공간 한도를 반영한 동시 실행 수, 운영 환경 확인, 데스크톱 SSH 터널 필요 여부와 저장 경로 예시가 나타납니다.

경로 예시는 검사 시각과 예시 실행 ID를 사용합니다. 선행 실행 ID를 접두어로 사용하는 단계도 실제 성공 후 값이 정해집니다. 서버 접근, 원본 상태와 저장 권한의 실측 검사는 각 백업 계획의 **계획 검증**에서 수행합니다. 배치 미리보기는 백업 이력, 알림, 산출물에 영향을 주지 않습니다.

```powershell
& $cli backup batch preview --file '.\backup-batch.json'
```

CLI 미리보기는 같은 배치 JSON을 사용하며 현재 버전으로 초기화된 작업 공간을 읽습니다. 실행 중인 앱의 창과 함께 사용해도 미리보기 자체는 작업 공간의 형식을 변경하지 않습니다.

### 백업 배치 결과 Webhook

**작업 기록 → 백업 배치 → 배치 설정 → 백업 결과 Webhook**에서 수신 주소를 등록하고 **배치 결과 전송**을 켭니다. 기본값은 꺼짐이며, 설정을 켠 작업 공간에서 이후 시작하는 배치에 적용됩니다. 새 위치에 복제한 작업 공간은 설정을 다시 저장한 후 전송을 시작합니다.

수신 주소는 사용자 정보·쿼리·프래그먼트가 없는 HTTPS URL 또는 숫자 루프백 주소의 HTTP URL을 사용합니다. 인증 토큰은 별도 칸으로 입력해 Windows 자격 증명 관리자에 저장합니다. 토큰은 작업 공간과 정확한 수신 주소에 묶이며 해당 요청의 `Authorization` 헤더에만 사용됩니다. 주소를 바꿀 때는 새 토큰이나 **저장한 토큰 삭제**를 선택합니다.

POST 본문에는 `backup.batch.finished` 이벤트, 배치 ID, 결과 상태, 시작·종료 시각과 항목 건수가 들어갑니다. `Idempotency-Key` 헤더에는 배치 ID를 보냅니다. 배치 시작 때 승인된 설정 버전에 한 번 전송을 시도하며, 설정이 중간에 바뀌면 건너뜁니다. 2xx는 **전송 완료**, 다른 응답은 **전송 실패**, 요청 결과가 불확실하면 **수신 확인 필요**로 배치 이력과 CLI의 `webhook` 필드에 표시합니다. Webhook 전송 상태와 백업 결과는 각각 기록합니다.

### 백업 배치 결과 이메일

**작업 기록 → 백업 배치 → 배치 설정 → 백업 결과 이메일**에서 SMTP 서버, 포트, 발신 주소와 수신 주소를 지정하고 **배치 결과 이메일 전송**을 켭니다. SMTP는 TLS 또는 필수 STARTTLS와 서버 인증서 검증을 사용합니다. 인증이 필요한 서버는 TLS 위에서 `AUTH PLAIN`을 제공해야 합니다. 계정 암호는 Windows 자격 증명 관리자에 저장하며 작업 공간, SMTP 호스트·포트, TLS 방식과 계정 이름에 묶습니다. [SMTP 전송 암호화](https://www.rfc-editor.org/rfc/rfc8314.html) · [SMTP 인증](https://www.rfc-editor.org/rfc/rfc4954.html)

메일 본문에는 배치 ID, 상태, 종료 시각과 항목 수가 들어갑니다. **결과 요약 JSON 첨부**를 켜면 시작 시각을 포함한 같은 종류의 결과를 `stackport-backup-result.json`으로 첨부합니다. 백업 원본 파일, 작업 경로, 이름, 일반 변수와 인증 정보는 전송 데이터에서 제외합니다.

전송 설정은 활성화 이후 시작하는 배치에 적용합니다. 시작 후 설정이 바뀌면 전송을 건너뜁니다. SMTP 서버의 승인, 실패 또는 수신 여부가 불확실한 결과는 배치 이력과 CLI·HTTP의 `email` 필드에 각각 남깁니다. 중복 메일을 피하기 위해 수신 확인이 불확실한 건은 다시 보내지 않습니다. 새 위치에 복제한 작업 공간에서는 설정을 다시 저장해야 합니다.

### 백업 배치 템플릿

**작업 기록 → 백업 배치 → 배치 템플릿**에서 템플릿 목록을 엽니다. `Ctrl+Shift+P`로 명령 팔레트를 열고 **백업 배치 템플릿**을 선택하면 목록으로 바로 이동합니다.

목록에서 ↑·↓로 항목을 이동하고 `Home`과 `End`로 처음과 끝에 갈 수 있습니다. `Enter`를 누르면 해당 버전을 미리 보고, `Tab`을 누르면 버전 이력으로 이동합니다. 좁은 창에서는 상단의 선택 상자를 사용하세요. 저장된 템플릿이 없으면 **JSON 가져오기**와 **새 배치 만들기**를 바로 선택할 수 있습니다.

템플릿 목록의 돋보기를 누르거나 `Ctrl+F`를 누르면 최신 버전의 이름으로 찾습니다. 공백으로 나눈 검색어를 모두 포함하는 이름만 표시하고 계획이나 변수 값은 검색하지 않습니다. `Enter`로 첫 결과를 미리 보고 `Esc`로 검색을 닫습니다. 기존 선택이 검색 결과에 없으면 다른 템플릿을 선택하거나 검색을 닫을 때까지 배치에 불러올 수 없습니다.

저장한 백업 계획과 배치 템플릿 화면에서 탐색기에 선택된 개인 또는 프로젝트 범위로 즐겨찾기를 추가할 수 있습니다. 탐색기와 명령 팔레트는 이름과 종류로 검색합니다. 즐겨찾기를 열면 계획 설정 또는 검토한 버전의 배치 미리보기로 이동합니다. 실행과 운영 환경 확인은 기존 화면에서 별도로 진행합니다.

계획 즐겨찾기는 연결이 속한 프로젝트에 저장합니다. 여러 프로젝트의 계획을 묶은 배치 템플릿은 개인 즐겨찾기에 추가할 수 있습니다. 프로젝트 즐겨찾기는 모든 단계가 해당 프로젝트의 현재 계획을 가리킬 때 표시되며, 열 때 최신 버전의 범위를 다시 확인합니다. 기존 프로젝트 복제 정책에 따라 백업 계획·배치 템플릿과 그 즐겨찾기는 복제 대상에서 제외됩니다.

템플릿 목록을 불러오지 못하면 **목록 다시 불러오기**로 재시도합니다. 편집 중인 배치에 저장하지 않은 변경이 있으면 템플릿을 적용하기 전에 확인합니다. **현재 배치 유지**나 `Esc`를 누르면 기존 초안과 설정이 유지됩니다. 템플릿을 적용하면 배치 이름으로 포커스가 이동합니다.

격리한 Windows 앱에서 `STACKPORT_BACKUP_FAVORITE_ONLY=1`로 `tests/backup-batch-smoke.cjs`를 실행해 목록 조회 실패와 복구, 빈 목록, 키보드 탐색, 좁은 창에서 목록과 하단 버튼 표시, 미저장 변경 보호, 즐겨찾기의 범위 변경과 백업 파일 미생성을 검사합니다.

새 배치에서 계획을 선택한 뒤 **템플릿으로 저장**을 누르면 선택 순서, 선행 조건, 계획 버전, 단계별 파일 이름 접두어 설정 및 배치 동시 실행 한도를 보존합니다. **배치 템플릿**에서 목록과 선택한 버전의 계획을 함께 확인합니다. **버전 이력**에서 이전 버전을 골라 배치에 불러오거나 복제할 수 있습니다. **새 버전 저장**은 기존 이력을 보존합니다. 다른 창에서 최신 버전이 바뀌면 다시 열어 검토해야 합니다.

저장된 버전이 두 개 이상이면 **버전 비교**를 펼쳐 보세요. **버전 이력**에서 고른 버전이 배치에 불러올 대상입니다. **비교 기준**은 기본적으로 직전 버전이며, 가장 오래된 버전을 고르면 그다음 버전을 기준으로 삼습니다. 예를 들어 `v2 → v1`에서 **추가**는 v1을 선택했을 때 v2에 없던 계획이 포함된다는 뜻입니다. 비교 기준만 바꿔도 불러올 버전은 유지됩니다.

템플릿 이름과 검토 상태, 동시 실행 한도, 재시도 설정, 변수, 계획 목록·순서·버전과 실행 조건의 차이를 표시합니다. 비교 목록에는 변수 이름과 접두어 변경 여부만 표시하고 변수 값과 접두어 원문은 포함하지 않습니다. 비교해도 새 버전이 생기거나 백업이 실행되지 않습니다. 개별 계획의 설정 변경은 계획 버전으로 표시합니다.

**JSON 내보내기**는 연결 ID·계획 버전·이름과 환경을 담은 파일을 저장합니다. **JSON 가져오기**는 검토 대기로 등록합니다. 작업 공간에 없는 연결 또는 버전이 달라진 계획은 다시 선택하고 새 버전으로 저장한 뒤 실행합니다. 승인 문구와 자격 증명은 파일에 포함하지 않습니다. 같은 이름의 파일이 있으면 새 경로를 사용합니다.

```powershell
$template = & $cli backup template save --file '.\backup-batch.json' | ConvertFrom-Json
& $cli backup template history $template.id
& $cli backup template duplicate $template.id --revision 1 --name '업무 시스템 백업 사본'
& $cli backup template run $template.id --revision 1 --confirm PROD
& $cli backup template export $template.id --revision 1 --output '.\backup-template.json'
$imported = & $cli backup template import --file '.\backup-template.json' | ConvertFrom-Json
& $cli backup template update $imported.id --revision 1 --file '.\backup-batch.json'
```

`update --revision`에는 편집을 시작할 때의 템플릿 버전을 전달합니다. 입력 JSON 안의 각 `revision`은 검토한 백업 계획의 버전입니다. `show`와 `history`에서 이전 버전을 조회할 수 있으며 `run`에 버전을 명시해 실행합니다.

**계획 검증**은 저장 전 입력에서 예약 시각과 파일 이름·보존·재시도 설정을 검사합니다. 저장 폴더에 쓰는 데 사용한 임시 파일은 정리하며 원본 읽기와 여유 공간 확인 결과를 표시합니다. PostgreSQL은 저장된 Windows 자격 증명과 선택한 직접 TLS 또는 SSH 경유 TLS로 접속한 뒤 `pg_dump`와 `pg_restore` 버전을 확인합니다. MySQL·MariaDB는 시작 데이터베이스를 읽고 덤프 도구 버전을 확인합니다. 운영 연결에는 `PROD`를 입력합니다. PostgreSQL의 압축 아카이브 크기는 원본과 달라질 수 있어 원본보다 여유 공간이 작으면 확인 필요로 표시합니다. 검증 결과는 현재 입력과 연결 상태를 기준으로 하며 계획 저장과 실제 백업은 각각 실행합니다.

**만료 파일** 목록에서 최근 40건보다 오래된 항목도 **더 보기**로 찾을 수 있습니다. Windows의 **만료 파일 삭제**는 보존 기간이 지난 백업 한 개의 경로·용량·지문을 미리 보여 줍니다. 확인은 5분 동안 한 번만 사용합니다. 삭제할 때 저장된 위치·파일 ID·크기·SHA-256을 다시 확인하고, 쓰기나 이름 변경이 겹치지 않도록 연 파일 핸들로 대상을 영구 삭제합니다. 변경되거나 교체된 파일, 링크, 복사한 작업 공간의 백업은 보존합니다. 삭제 결과와 시각을 실행 이력에 기록합니다. 앱이 파일 작업 도중 종료되면 완료 확인 필요로 표시합니다. 공용 감사 기록에는 백업 경로나 지문을 저장하지 않습니다. [Windows 파일 삭제 핸들](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_disposition_info) · [Windows 파일 ID](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_id_info)

SQLite 복원은 독립된 백업의 경로·크기·SHA-256·사용자 버전·객체 수·일반 테이블의 전체 행 수를 미리 보여줍니다. 허용된 대상은 다른 보조 파일이 없는 새 절대 경로입니다. 확인은 5분 동안 유효하며 한 번만 사용할 수 있습니다. 확인 후 백업을 임시 파일로 옮겨 담고 새 연결에서 무결성과 테이블별 행 수를 검사합니다. 백업과 같은 SHA-256을 확인한 뒤 기존 파일을 덮어쓰지 않는 방식으로 게시합니다. 입력 및 대상 위치에 저널·WAL 보조 파일이 존재하면 진행하지 않습니다. 가상 테이블과 그 내부 테이블은 일반 테이블 행 수에서 제외합니다. 파일은 암호화되지 않으며 앱을 강제 종료하면 복원 중인 임시 파일이 남을 수 있습니다. 작업 기록에는 경로·체크섬·행 데이터를 저장하지 않습니다. 복원은 프로필 등록이나 워크스페이스 메타데이터 교체를 수행하지 않습니다.

## 작업 공간 링크와 Windows 바로가기

명령 팔레트의 **작업 공간 링크**에서 현재 프로젝트의 링크를 복사하거나 링크를 붙여 넣을 수 있습니다. 링크 형식은 프로젝트의 경우 `stackport://open/<프로젝트 UUID>`, 개별 항목은 `stackport://open/<프로젝트 UUID>/<종류>/<대상 UUID>`입니다. 두 UUID 모두 하이픈이 있는 소문자 표기를 사용합니다. 경로, 접속 주소, 사용자명, SQL, 추가 인수, 쿼리 문자열과 조각 식별자는 받지 않습니다.

| 종류 | 열기 승인 후 표시되는 내용 |
| --- | --- |
| 프로젝트 UUID만 지정 | 선택한 프로젝트의 작업 공간 탐색기 |
| `ssh` | 저장된 SSH 연결의 인증 및 연결 옵션 |
| `database` | 읽기 전용 SQLite 테이블·뷰 목록 또는 원격 DB 연결 탭 |
| `query` | 저장한 SQL 템플릿 미리보기 |
| `model` | 저장한 데이터 모델의 편집기와 보관된 초안 |
| `dashboard` | 저장한 차트 구성과 별도 원본 조회 절차 |
| `backup` | 연결 ID에 저장된 백업 계획 검토 화면 |

**데이터베이스 연결** 목록에는 프로젝트에 저장한 SQLite, PostgreSQL, MySQL·MariaDB, Redis, MongoDB, SQL Server, Oracle, Snowflake 연결이 함께 표시됩니다. **백업 계획**은 이 중 Snowflake를 제외한 엔진에서 실제 계획이 있는 연결만 표시합니다. 연결 ID가 여러 엔진과 일치하면 선택할 수 없습니다.

**DB 탭 관리 → 연결 링크 만들기**는 우클릭하거나 `Shift+F10`을 누른 탭의 연결을 선택합니다. 저장한 SSH 연결은 **터미널 탭 관리**에서 선택할 수 있습니다. 복원한 SSH 탭에서도 연결이 속한 프로젝트를 사용합니다. 로컬 셸과 저장하지 않은 SSH 세션에는 이 메뉴가 없습니다. SSH 경유 경로와 인증 수단은 새로 접속할 때 설정하세요.

원격 DB 링크를 열면 기존 탭을 선택하거나 접속 전 상태로 탭을 추가합니다. 이미 열린 탭과 저장된 연결의 버전이 다르면 기존 탭의 작업을 마치고 닫아야 합니다. 백업 계획은 계획 버전과 연결 버전을 따로 확인합니다. 검토 중 대상이 바뀌었거나 링크를 열면 미저장 배치나 그리드 편집 내용이 사라질 경우 전환을 중단합니다.

다음은 데스크톱 실행 파일에 링크를 전달하는 예입니다. 예시 UUID를 현재 작업 공간에서 복사한 값으로 바꾸세요. 링크만 전달해도 되며 휴대용 모드에서는 `--portable`을 맨 앞에 둡니다.

```powershell
.\StackPort-Windows-x64.exe --open "stackport://open/492ad915-c653-4314-b1ae-cc8e0e790d85"
.\StackPort-Windows-x64.exe --portable --open "stackport://open/492ad915-c653-4314-b1ae-cc8e0e790d85/query/75805aab-f131-457e-937c-8d890864ea56"
```

앱은 시작 요청을 한 번만 읽습니다. 현재 작업 공간의 활성 프로젝트와 목록에서 대상을 찾고 실제 이름, 환경 또는 버전을 표시합니다. **열기**를 누르면 대상을 다시 조회합니다. 대상이 사라지거나 검토한 정보가 달라지면 열지 않습니다. 링크로 로그인이나 쿼리, 백업을 자동 실행하지 않습니다. 링크를 공유해도 다른 PC에 프로젝트가 생성되거나 접근 권한이 부여되지 않습니다.

Windows 기본·휴대용 모드에서는 실행 파일과 이 인수를 담은 로컬 `.lnk` 파일을 새로 저장할 수 있습니다. 기존 파일을 덮어쓰지 않습니다. 사용자 지정 데이터 폴더는 바로가기에 저장하지 않습니다.

기본 모드의 **Windows에서 링크 열기**는 [Windows URI 처리기 등록 방식](https://learn.microsoft.com/en-us/previous-versions/windows/internet-explorer/ie-developer/platform-apis/aa767914%28v%3Dvs.85%29)을 사용합니다. 사용자가 경로를 확인하고 승인한 뒤 현재 계정의 `Software\Classes\stackport`에만 등록합니다. 다른 등록이 있으면 덮어쓰지 않으며 현재 실행 파일의 등록 내용이 달라졌거나 다른 값이 추가되면 제거하지 않습니다. 앱을 옮길 때는 기존 파일에서 먼저 연결을 해제하고 새 위치에서 다시 연결하세요. 바로가기도 새로 만드세요.

네이티브 테스트에서는 임시 폴더에서 바로가기를 저장해 다시 읽고, 실제 프로토콜 등록과 분리한 임시 레지스트리 키에서 등록·충돌·해제 후 변경을 롤백합니다. `tests/workspace-link.cjs`와 `tests/workspace-link-launch.cjs`는 분리한 Windows 작업 공간에서 붙여넣기, 대상 변경, 프로젝트 전환, 시작 인수와 실행 전 확인을 검사합니다.

`tests/workspace-database-link.cjs`는 원격 DB 7종의 탭 선택, 같은 이름의 연결 구분, 인증서 경로 변경과 자동 접속 방지를 검사합니다. `tests/workspace-backup-link.cjs`는 Redis·MongoDB 수동 계획 열기, 실행 기록과 배치 초안 보존을 확인합니다. `tests/workspace-ssh-link.cjs`는 복원한 SSH 탭의 프로젝트와 대상 ID를 확인합니다. 이 검사는 저장한 프로필과 탭을 사용하며 실제 원격 서버에 접속하지 않습니다.

## 프로젝트 데이터 모델

`Ctrl+Shift+P` 명령 팔레트에서 현재 프로젝트의 모델 이름을 검색하거나 **작업 공간 링크 → 데이터 모델**에서 링크를 만들 수 있습니다. 검색과 링크 확인에는 저장한 이름과 버전, 초안 유무를 표시합니다. 편집 중인 초안의 이름과 본문은 검색에 쓰지 않습니다. 링크에는 모델의 ID가 들어가며 검토한 버전이나 초안을 고정하지 않습니다.

다른 모델로 이동할 때 미저장 변경이 있으면 **계속 편집**, **초안 보관**, **변경 버리기**, **새 버전 저장** 중 하나를 선택합니다. 이미 편집 중인 모델을 다시 선택하면 현재 편집 내용을 유지합니다. 링크 대상을 확인하는 도중 또는 이 선택을 하는 동안 대상 모델의 저장 버전이나 초안이 바뀌면 열기를 중단합니다. `tests/workspace-model-link.cjs`에서 버전과 초안 변경, 초안 복원, 편집 취소와 보관 후 전환을 확인합니다.

상단 **모델 → 새 모델**에서 개념·논리·물리·하이브리드 중 유형을 선택해 프로젝트에 문서를 만듭니다. 관계도에서 엔터티를 선택하면 이름, 속성, 선언 자료형, 기본 키와 필수 여부를 편집할 수 있습니다. 관계는 시작과 대상 엔터티, 1:1·1:N·N:1·N:M, 식별·선택 여부와 여러 속성 쌍을 기록합니다. 선택한 엔터티와 직접 연결된 관계를 자동 배치하며 60~150% 확대를 지원합니다.

SQLite·PostgreSQL **관계도 → 모델로 가져오기**에서 테이블을 검색해 선택하고 새 물리 모델로 저장합니다. 관계도를 읽은 시점의 스키마 구조를 사용합니다. 선언 자료형·필수 여부·기본값과 기본 키 순서, 선택에 포함된 외래 키의 열 대응 및 삭제·갱신 동작을 보존합니다. PostgreSQL은 스키마 이름과 인용된 식별자의 대소문자도 보존합니다. 선택 범위 밖의 관계, 참조 대상을 확인할 수 없는 관계, 4,096자를 넘는 기본값 표현식은 저장 전에 개수를 표시합니다. 저장하면 모델 편집기를 열며, 열려 있던 모델에 미저장 변경이 있으면 먼저 보관 방법을 묻습니다.

SQL Server 작업 공간에서 스키마를 고르고 **관계도**를 엽니다. 현재 계정에 테이블 조회 권한이 있는 최대 150개 테이블과 선택한 스키마에 직접 연결된 관계를 표시합니다. 관계도에서 비활성 외래 키와 미검증 외래 키를 확인할 수 있습니다. **모델로 가져오기**에서 테이블을 골라 SQL Server 물리 모델로 저장합니다. 열 자료형, 기본값, 열 주석, 기본 `IDENTITY`, 키 순서, 일반 열 기반 인덱스와 필터를 가져옵니다. 비활성 외래 키와 표현 범위를 벗어난 세부 옵션은 생략 건수에 표시합니다. [SQL Server 외래 키 카탈로그](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-foreign-key-columns-transact-sql) · [SQL Server 인덱스 열 카탈로그](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/sys-index-columns-transact-sql)

Oracle 작업 공간의 **관계도**는 스키마 전체 또는 선택한 테이블과 직접 연결된 범위에서 최대 150개 테이블을 표시합니다. 현재 계정에 공개된 복합 기본 키와 외래 키의 열 순서, 다른 스키마의 참조, 삭제 규칙과 비활성·미검증 상태를 확인할 수 있습니다. 참조 정보가 일부만 공개되면 확인이 필요한 위치를 표시합니다. **스키마 분석**으로 참조 문제나 고립 테이블을 찾고 **테이블 열기**로 원래 객체의 열 화면에 이동할 수 있습니다. 관계도는 SVG, PNG 또는 Windows PDF로 저장합니다. [Oracle 테이블 카탈로그](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_TABLES.html) · [Oracle 제약조건 카탈로그](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_CONSTRAINTS.html) · [Oracle 제약조건 열 카탈로그](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_CONS_COLUMNS.html)

Oracle **관계도 → 모델로 가져오기**에서 테이블을 골라 편집 가능한 Oracle 물리 모델을 만듭니다. 자료형과 열 기본값·주석, 기본 IDENTITY 생성 방식, 복합 키 순서, 일반 UNIQUE·CHECK, 외래 키와 일반 열 기반 인덱스를 가져옵니다. 비활성·미검증·지연 가능 외래 키, 가상 열의 생성식, IDENTITY 시퀀스의 추가 설정 등 모델에 옮기지 못하는 항목은 저장 전에 확인할 수 있습니다. **새 모델**의 물리·하이브리드 유형에서 Oracle 엔진을 직접 선택할 수도 있습니다. [Oracle IDENTITY 카탈로그](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_TAB_IDENTITY_COLS.html) · [Oracle 인덱스 카탈로그](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_INDEXES.html)

물리 모델의 원본 엔진, 스키마 이름, 키 순서와 외래 키 동작은 모델 문서 포맷 v2에 저장합니다. 기존 v1 문서는 버전 이력이나 편집기에서 그대로 열 수 있습니다.

**모델 → SQL DDL 가져오기**에서 `.sql` 파일, SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 방언과 인코딩을 고릅니다. `CREATE TABLE`과 엔진에 따라 지원하는 열·제약 변경을 로컬에서 읽기 전용으로 분석합니다. 미리보기에서 제외된 문장과 세부 옵션의 수를 확인하고, 테이블을 골라 새 물리 모델로 저장할 수 있습니다. 열 이름 변경이나 테이블 삭제처럼 모델에 반영할 수 없는 구조 변경이 있으면 최종 테이블 정의가 담긴 파일을 요청합니다.

Snowflake는 한 데이터베이스의 표준·하이브리드 테이블 정의를 읽습니다. 스키마가 명시되지 않은 테이블은 SQL 파일의 `USE` 또는 `CREATE SCHEMA` 범위에 속하며, 범위 선언이 없으면 `PUBLIC`을 사용합니다. 열 주석, 자동 증가, 복합 키, UNIQUE·CHECK 제약, 하이브리드 인덱스의 INCLUDE 열을 보존합니다. 앱에서 저장한 Snowflake 생성 SQL도 같은 화면에서 다시 가져올 수 있습니다. [Snowflake 이름 해석](https://docs.snowflake.com/en/sql-reference/name-resolution) · [Snowflake 하이브리드 테이블](https://docs.snowflake.com/en/sql-reference/sql/create-hybrid-table)

MySQL·MariaDB는 표준 인용 규칙으로 작성한 테이블 DDL과 구조 전용 덤프를 읽습니다. `USE`로 바뀌는 데이터베이스 범위와 교차 데이터베이스 외래 키, `AUTO_INCREMENT` 열, 열 주석, 기본값과 일반 열 기반 인덱스를 보존합니다. 덤프의 `DROP TABLE IF EXISTS`는 뒤따르는 테이블 정의 또는 덤프용 임시 뷰와 짝이 맞는지 확인합니다. 뷰는 제외 문장에, 인덱스 접두 길이와 테이블 저장 옵션은 생략 건수에 표시합니다. 서버 버전 조건이 테이블 정의를 바꾸는 경우 확정된 `CREATE TABLE` 파일을 사용하세요. [MySQL SQL 덤프](https://dev.mysql.com/doc/refman/8.4/en/mysqldump-sql-format.html) · [MariaDB 구조 덤프](https://mariadb.com/docs/server/clients-and-utilities/backup-restore-and-import-clients/mariadb-dump)

SQL Server는 `GO`로 배치를 나눈 SSMS 구조 스크립트와 StackPort 모델에서 내보낸 생성 SQL을 읽습니다. 한 데이터베이스의 테이블을 가져오며 스키마를 생략한 이름은 `dbo`로 해석합니다. `IDENTITY(1,1)`, 열 기본값과 설명, 복합 키 순서, UNIQUE·CHECK, 외래 키와 일반 인덱스의 정렬 및 필터를 보존합니다. 파일 그룹, 기본값 제약 이름, 인덱스 INCLUDE 열, `IDENTITY(1,1)` 이외의 시드·증가량은 생략 건수에 표시합니다. [SQL Server GO 배치](https://learn.microsoft.com/en-us/sql/t-sql/language-elements/sql-server-utilities-statements-go) · [SQL Server 테이블 생성](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-table-transact-sql)

Oracle은 테이블 구조 스크립트와 StackPort에서 내보낸 생성 SQL을 읽습니다. `CURRENT_SCHEMA` 범위, 인용 이름, `VARCHAR2` 길이 단위, identity 방식, 기본값, 열 주석, 키 순서와 열 기반 인덱스를 보존합니다. 테이블스페이스와 저장 옵션은 생략 건수에, PL/SQL 블록과 지원하는 SQL*Plus 표시 명령은 제외 문장 수에 표시합니다. 외부 파일을 호출하는 스크립트는 테이블 정의를 한 파일에서 읽을 수 있도록 정리해야 합니다. [Oracle ALTER SESSION](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/ALTER-SESSION.html) · [Oracle DBMS_METADATA](https://docs.oracle.com/en/database/oracle/oracle-database/19/arpls/DBMS_METADATA.html)

모델 편집기의 **DDL 미리보기**에서 현재 편집 중인 초안 또는 저장본으로 새 테이블을 만드는 SQL을 확인하고 UTF-8 `.sql` 파일로 저장할 수 있습니다. 모델의 자료형, 필수 여부, 기본값, 기본 키 순서 및 복합 외래 키의 열 대응과 삭제·갱신 동작을 사용합니다. PostgreSQL은 스키마와 테이블을 만든 뒤 외래 키를 추가하고, SQLite는 테이블 정의에 외래 키를 포함합니다. 미리보기에서 생성 범위, 참조 방향과 카디널리티 경고를 확인합니다. 출력은 모델에 기록된 열과 키를 대상으로 합니다. 사용자 정의 자료형이나 기본값의 참조 객체는 대상 DB에 필요합니다. [SQLite 외래 키](https://www.sqlite.org/foreignkeys.html) · [PostgreSQL 제약 조건](https://www.postgresql.org/docs/current/ddl-constraints.html)

MySQL·MariaDB 생성 SQL은 모델에 지정된 데이터베이스와 InnoDB 테이블을 먼저 만들고, 이후 교차 데이터베이스 외래 키와 자기 참조를 추가합니다. 복합 참조 열은 대상의 기본 키나 UNIQUE 키 순서에 맞춰 대응 관계를 유지합니다. 선언 자료형, 기본값과 열 주석을 출력하며, `SET DEFAULT`나 필수 열의 `SET NULL`처럼 대상 엔진에서 적용할 수 없는 관계에는 수정이 필요한 이유를 표시합니다. DDL은 문장별로 반영됩니다. 따옴표와 백슬래시의 해석에 필요한 경우 세션 SQL 모드를 조정하고 정상적으로 끝난 뒤 기존 값을 복구합니다. [MySQL 테이블 생성과 외래 키](https://dev.mysql.com/doc/refman/8.4/en/create-table-foreign-keys.html) · [MariaDB DDL의 암시적 커밋](https://mariadb.com/docs/server/reference/sql-statements/transactions/sql-statements-that-cause-an-implicit-commit)

SQL Server 물리 모델의 생성 SQL은 지정된 스키마와 테이블을 만든 뒤 인덱스와 외래 키를 추가합니다. 스키마를 생략하면 `dbo`를 사용합니다. 열 기본값, 열 설명, `IDENTITY(1,1)`, UNIQUE·CHECK와 필터 인덱스가 출력됩니다. 생성 파일은 대상 데이터베이스에서 열린 트랜잭션이 없는 세션으로 실행합니다. 스크립트가 트랜잭션을 시작하고 DDL 처리 중 오류가 발생하면 해당 트랜잭션을 취소합니다. [SQL Server 테이블 생성](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-table-transact-sql) · [SQL Server 인덱스 생성](https://learn.microsoft.com/en-us/sql/t-sql/statements/create-index-transact-sql)

Oracle 모델의 **DDL 미리보기**는 테이블을 먼저 만들고 인덱스와 스키마 간 외래 키를 추가하는 순서로 출력합니다. 기본값과 열 주석, `GENERATED ALWAYS` 및 `GENERATED BY DEFAULT` IDENTITY, UNIQUE·CHECK, 복합 참조와 지원되는 삭제 동작을 포함합니다. 외래 키 의존 관계와 시퀀스를 참조하는 기본값을 검토하고 SQL 파일로 저장할 수 있습니다. 명시한 스키마는 대상 DB에 준비되어 있어야 하며, Oracle DDL은 각 문장이 실행될 때 확정됩니다. [Oracle 테이블 생성](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/CREATE-TABLE.html) · [Oracle 제약조건](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/constraint.html)

물리 모델의 관계 편집에서 **대상 키**로 기본 키, UNIQUE 제약 또는 전체 열에 적용한 고유 인덱스를 선택하고 각 열의 대응을 확인합니다. SQLite와 PostgreSQL 라이브 스키마를 가져올 때 일반 UNIQUE 제약을 보존하며, 모델이 표현할 수 없는 제약은 생략 건수에 표시합니다. MySQL·MariaDB는 카탈로그의 고유 인덱스를 사용합니다. 참조 열 전체에 고유성이 있어야 생성 SQL을 작성할 수 있으며, PostgreSQL에서 선택한 새 테이블의 고유 인덱스는 외래 키를 추가하기 전에 생성합니다. [SQLite 외래 키](https://www.sqlite.org/foreignkeys.html) · [PostgreSQL 제약 조건](https://www.postgresql.org/docs/current/ddl-constraints.html) · [MariaDB 외래 키](https://mariadb.com/docs/server/ha-and-performance/optimization-and-tuning/optimization-and-indexes/foreign-keys)

물리 모델의 **테이블 제약 조건**에서 UNIQUE에 사용할 열을 순서대로 선택하고 CHECK 조건을 대상 엔진의 SQL 표현식으로 입력합니다. 제약 이름은 선택 사항입니다. 저장 버전의 비교와 병합에 포함되며 SQLite·PostgreSQL의 SQL DDL 가져오기에서도 일반 UNIQUE·CHECK를 보존합니다. 네 엔진의 생성 SQL과 모델 비교에서 선택한 새 테이블에 반영됩니다. MySQL의 CHECK 생성에는 8.0.16 이상이 필요합니다. [SQLite CREATE TABLE](https://sqlite.org/lang_createtable.html) · [MySQL CHECK](https://dev.mysql.com/doc/refman/8.0/en/create-table-check-constraints.html) · [MariaDB 제약 조건](https://mariadb.com/docs/server/reference/sql-statements/data-definition/constraint)

물리 모델의 열에서 **자동 증가**를 선택하면 새 테이블 생성 SQL에 엔진별 번호 발급 설정이 반영됩니다. SQLite는 단일 `INTEGER PRIMARY KEY AUTOINCREMENT`에서 삭제된 행의 번호 재사용을 방지합니다. PostgreSQL의 정수 `IDENTITY`는 **값 생략 시 생성**과 **항상 생성**을 구분합니다. MySQL·MariaDB의 `AUTO_INCREMENT`는 테이블마다 한 개, 키 또는 인덱스의 첫 번째 오름차순 정수 열에 지정합니다. 라이브 스키마를 모델로 가져올 때 자동 증가 방식이 보존됩니다. PostgreSQL DDL 가져오기에서 별도 시퀀스 옵션을 발견하면 생략된 옵션 수에 포함합니다. [SQLite AUTOINCREMENT](https://www.sqlite.org/autoinc.html) · [PostgreSQL IDENTITY](https://www.postgresql.org/docs/current/ddl-identity-columns.html) · [MySQL InnoDB AUTO_INCREMENT](https://dev.mysql.com/doc/refman/8.0/en/innodb-auto-increment-handling.html) · [MariaDB AUTO_INCREMENT](https://mariadb.com/docs/server/reference/data-types/auto_increment)

물리 모델의 **인덱스**에서 이름, UNIQUE 여부, 포함할 열의 순서와 ASC·DESC 방향을 지정합니다. SQLite·PostgreSQL에서는 WHERE를 입력해 부분 인덱스를 만들 수 있습니다. 모델 비교에서 새 테이블을 적용하면 인덱스도 생성하고 서버 정의를 대조합니다. 저장 버전의 비교와 병합에서 인덱스를 선택할 수 있습니다. SQLite·PostgreSQL의 SQL DDL 가져오기는 일반 열 기반 인덱스와 지원하는 WHERE를 유지하고, 표현식 인덱스와 그 밖의 전용 옵션은 생략 건수로 표시합니다. 내림차순 인덱스를 직접 적용하려면 MySQL 8.0, MariaDB 10.8 이상이 필요합니다. [SQLite CREATE INDEX](https://www.sqlite.org/lang_createindex.html) · [PostgreSQL CREATE INDEX](https://www.postgresql.org/docs/current/sql-createindex.html) · [MySQL 내림차순 인덱스](https://dev.mysql.com/doc/refman/8.0/en/descending-indexes.html) · [MariaDB 10.8 변경 사항](https://mariadb.com/docs/release-notes/community-server/old-releases/10.8/what-is-mariadb-108)

SQLite 관계도에서 모델을 가져오면 기존 테이블의 일반 열 기반 인덱스도 보존합니다. **모델 비교 → SQLite**에서 인덱스별로 DB 정의를 초안에 병합하거나 추가·교체·삭제 SQL을 검토할 수 있습니다. 선택한 새 열을 먼저 추가하고 인덱스를 반영합니다. 적용 전 DB 파일을 백업하고 운영 연결은 `PROD`를 확인합니다. 교체는 같은 트랜잭션에서 인덱스를 삭제한 뒤 재생성합니다. 중복 데이터나 외래 키 의존 관계로 검증에 실패하면 전체 변경을 되돌립니다. 표현식 인덱스와 별도 정렬 규칙이 있는 인덱스는 생략 건수로 표시합니다.

PostgreSQL 관계도와 모델 비교에서도 일반 열 기반 B-tree 인덱스의 열 순서, ASC·DESC, UNIQUE와 WHERE를 가져옵니다. **모델 비교 → PostgreSQL**에서 인덱스별로 DB 정의를 초안에 병합하거나 추가·교체·삭제 DDL을 저장할 수 있습니다. 직접 적용은 소유 권한이 있는 일반 테이블에서 지원하며, 인덱스를 새로 만들거나 교체할 때 스키마의 CREATE 권한을 확인합니다. 표현식, INCLUDE, 전용 연산자 클래스 등 모델 밖의 옵션은 생략 건수에 포함됩니다. 외래 키 의존성이나 클러스터링 등 부가 설정이 있는 인덱스는 교체·삭제를 제한합니다. 적용할 때 대상 테이블의 잠금을 즉시 확보하고 구조와 권한을 다시 확인한 뒤 한 트랜잭션에서 실행합니다. 변경하는 동안 대상의 읽기와 쓰기가 대기할 수 있습니다. 검토 화면에서 사전 백업을 시작할 수 있습니다. [PostgreSQL 인덱스 카탈로그](https://www.postgresql.org/docs/current/catalog-pg-index.html) · [PostgreSQL DROP INDEX](https://www.postgresql.org/docs/current/sql-dropindex.html)

MySQL·MariaDB 관계도와 모델 비교는 일반 열 기반 B-tree 인덱스의 열 순서, ASC·DESC와 UNIQUE를 가져옵니다. **모델 비교**에서 인덱스별로 DB 정의를 초안에 병합하거나 추가·교체·삭제 SQL을 검토합니다. 기존 InnoDB 테이블은 잠근 뒤 인덱스 변경과 함께 선택한 열 변경을 테이블당 한 `ALTER TABLE ... ALGORITHM=INPLACE` 문으로 적용합니다. 교체할 인덱스의 삭제와 재생성은 같은 문에서 실행되고 다른 테이블의 DDL은 각각 확정됩니다. 중간에 실패하면 앞서 적용한 테이블과 이후 건너뛴 테이블을 결과에 표시합니다. 접두 길이·표현식·가시성 등 모델로 옮기기 어려운 옵션과 외래 키의 유일한 보조 인덱스는 직접 교체·삭제를 제한합니다. 새 인덱스로 인해 서버가 정리할 수 있는 기존 외래 키 보조 인덱스는 검토 화면에 이름을 표시하고, 정리가 확인되면 결과에 남깁니다. [MySQL InnoDB 인덱스 변경](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html) · [MariaDB INPLACE 변경](https://mariadb.com/docs/server/server-usage/storage-engines/innodb/innodb-online-ddl/innodb-online-ddl-operations-with-the-inplace-alter-algorithm) · [MySQL 외래 키 인덱스](https://dev.mysql.com/doc/refman/8.4/en/create-table-foreign-keys.html)

모델 편집기의 **모델 비교**에서 현재 편집본과 같은 프로젝트의 저장 모델 버전 또는 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle 읽기 스냅샷을 비교합니다. 엔터티·열·기본 키·관계의 차이를 표시하며 같은 모델의 버전을 비교할 때는 식별자가 유지된 이름 변경을 알아봅니다. SQLite·PostgreSQL·MySQL·MariaDB의 일반 테이블에서는 키 제약과 기본값 없이 NULL을 허용하는 열 추가를 선택해 변경 SQL로 저장할 수 있습니다. PostgreSQL·MySQL·MariaDB는 기존 열의 기본값 변경도 지원합니다. SQLite의 가상 테이블과 STRICT 테이블은 차이 검토에 포함됩니다. [SQLite ALTER TABLE](https://www.sqlite.org/lang_altertable.html) · [PostgreSQL 테이블 수정](https://www.postgresql.org/docs/current/ddl-alter.html)

**모델 비교 → Oracle 연결**에서 같은 프로젝트의 열린 연결과 기준 스키마를 고릅니다. 열 기본값·주석, 기본 키, 확인 가능한 UNIQUE·CHECK·외래 키와 일반 인덱스를 비교합니다. 스키마 이름이 없는 모델 테이블은 선택한 스키마에서 찾습니다. 스키마 밖의 참조 테이블은 관계 대응에 사용합니다. 공통 기준 버전을 선택하면 DB와 모델의 변경이나 충돌을 확인하고, 확인한 DB 값을 모델 초안에 병합할 수 있습니다.

연결 계정이 소유한 Oracle 스키마에서 새 테이블, 제약과 기본값이 없는 NULL 허용 열, 기존 열의 기본값, 일반 인덱스 추가·교체·삭제를 골라 **변경 DDL 미리보기**에서 SQL 파일로 저장합니다. 미리보기 직전에 카탈로그를 다시 읽고, 이미 사용 중인 이름, 제약을 지원하는 인덱스, 외래 키 열을 선두에 둔 인덱스와 함께 선택해야 할 열·테이블을 확인합니다. 기존 기본값 제거는 `DEFAULT NULL`로 출력합니다. Oracle에서 DDL 문장은 개별적으로 확정되므로 오류가 발생하면 그 시점의 스키마를 다시 비교합니다. [Oracle ALTER TABLE](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/ALTER-TABLE.html) · [Oracle COMMIT](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/COMMIT.html)

**Oracle 적용 검토**에서 대상 스키마와 실행 SQL을 확인하고 필요하면 Data Pump로 사전 백업합니다. 운영 연결은 `PROD` 입력 후 적용할 수 있습니다. 한 번에 변경 항목 32개와 실제 DDL 64문까지 선택할 수 있으며, 검토는 5분 동안 한 번 사용할 수 있습니다. 전용 연결에서 비교 기준을 다시 확인하고, 각 문장을 실행한 뒤 카탈로그에서 기대한 결과를 확인합니다. 실패하거나 확정 여부를 확인할 수 없으면 이후 문장을 멈춥니다. 문장별 결과와 일부 적용 내역을 표시하고 최신 구조를 다시 비교합니다. 작업 기록에는 시작, 실행 문장과 최종 결과를 남깁니다.

**모델 비교 → SQL Server 연결**에서 같은 프로젝트의 열린 연결과 기준 스키마를 고릅니다. 선택한 스키마의 변경을 표시하고, 연결된 다른 스키마의 테이블은 외래 키의 상대를 찾는 데 사용합니다. 공통 기준 버전으로 양쪽 변경과 충돌을 구분하고, 열·기본 키·외래 키·일반 인덱스·확인 가능한 UNIQUE와 CHECK 차이를 골라 초안에 병합합니다. 계정의 메타데이터 조회 범위를 벗어난 테이블이나 정의는 확인이 필요한 값으로 표시합니다. [SQL Server 메타데이터 공개 범위](https://learn.microsoft.com/en-us/sql/relational-databases/security/metadata-visibility-configuration)

SQL Server 비교에서 새 테이블, 제약과 기본값이 없는 NULL 허용 열, 기존 열의 기본값, 일반 인덱스 추가·교체·삭제를 골라 **변경 DDL 미리보기**에서 SQL 파일로 저장할 수 있습니다. 기존 테이블과 외래 키 참조를 비교할 수 있는 범위에서 검토합니다. 기본 키, UNIQUE 제약, 외래 키가 참조하는 인덱스와 부가 옵션이 있는 인덱스는 보호합니다. 미리보기 직전에 구조와 조회 권한을 다시 확인합니다. SQL 파일을 실행하면 DB 이름과 확인한 테이블의 변경 시점을 검사한 뒤 한 트랜잭션에서 반영합니다. [SQL Server ALTER TABLE](https://learn.microsoft.com/en-us/sql/t-sql/statements/alter-table-transact-sql) · [SQL Server DROP INDEX](https://learn.microsoft.com/en-us/sql/t-sql/statements/drop-index-transact-sql)

**SQL Server 적용 검토**에서 같은 변경 항목을 최대 32개까지 선택해 대상 DB와 SQL을 확인하고, 필요하면 서버 디스크 사전 백업을 실행합니다. 운영 연결에는 `PROD` 입력이 필요합니다. 검토 내용은 5분 동안 한 번 적용할 수 있습니다. 적용 연결은 기존 변경 테이블과 외래 키 참조 테이블의 잠금을 얻은 뒤 비교 기준을 확인합니다. 한 트랜잭션 안에서 변경을 실행하고 카탈로그가 기대한 구조를 보여 주는지 확인한 뒤 확정합니다. 적용한 테이블을 다시 읽을 수 있는 조회·정의 권한이 필요합니다. 완료 응답을 받지 못하면 확정 여부를 따로 표시하고 비교 화면에서 최신 구조를 다시 읽습니다. 시작과 결과는 작업 기록에 남습니다. [SQL Server 테이블 잠금 힌트](https://learn.microsoft.com/en-us/sql/t-sql/queries/hints-transact-sql-table) · [SQL Server 트랜잭션 오류 처리](https://learn.microsoft.com/en-us/sql/t-sql/statements/set-xact-abort-transact-sql)

SQLite·PostgreSQL의 라이브 비교에서 일반 UNIQUE 제약의 이름과 열 순서를 대조합니다. **모델 병합**에서 UNIQUE를 선택하면 해당 테이블의 DB 제약을 초안에 반영합니다. 초안의 CHECK 조건도 함께 보존됩니다. 지원 범위 밖의 UNIQUE 제약이 있는 테이블은 가져오기 안내에 포함하고 해당 테이블의 UNIQUE 병합 선택은 숨깁니다.

SQLite 연결과 비교할 때 새 엔터티의 **테이블 생성에 포함**을 선택하면 현재 SQLite 파일의 `main` 스키마에 테이블을 만들 수 있습니다. 모델의 열 타입, NULL 허용 여부, 기본값, 복합 기본 키와 외래 키를 적용하며 열 주석은 생성 SQL에 보존합니다. 대상 DB에 없는 참조 테이블은 같은 변경에 포함합니다. 새 테이블 생성과 기존 테이블의 일반 열 추가를 함께 검토할 수 있습니다. 적용 전에 대상 파일을 백업하고, 트랜잭션 안에서 생성 정의와 외래 키를 검증합니다. [SQLite CREATE TABLE](https://www.sqlite.org/lang_createtable.html) · [SQLite 외래 키](https://www.sqlite.org/foreignkeys.html)

PostgreSQL 연결과 비교할 때는 연결 계정에 `USAGE` 및 `CREATE` 권한이 있는 기존 스키마에서 **테이블 생성에 포함**을 사용할 수 있습니다. 선택한 테이블을 모두 만든 뒤 모델의 외래 키와 열 주석을 적용합니다. 기존 참조 테이블에는 대상 스키마의 `USAGE`와 참조 열의 `REFERENCES` 권한이 필요합니다. 검토 후 스키마 권한이나 참조 객체가 바뀌면 적용을 중단하고, 적용 중 오류가 나면 같은 트랜잭션의 테이블 생성과 열 변경을 되돌립니다. 운영 연결은 `PROD`를 확인합니다. [PostgreSQL CREATE TABLE](https://www.postgresql.org/docs/18/sql-createtable.html) · [PostgreSQL 권한 확인](https://www.postgresql.org/docs/18/functions-info.html#FUNCTIONS-INFO-ACCESS-TABLE)

PostgreSQL 비교에서는 같은 프로젝트에 열려 있는 연결을 고른 뒤 전체 또는 개별 스키마를 선택합니다. 서버가 현재 역할에 `USAGE`와 `SELECT`를 허용한 최대 512개 테이블 및 그 사이의 외래 키를 하나의 읽기 전용 스냅샷에서 읽습니다. 개별 스키마를 선택하면 모델 쪽도 같은 스키마로 맞춥니다. 생성 열과 IDENTITY 열은 기본값 변경 SQL 선택에서 제외하고, 파티션·상속·타입 테이블은 열 추가 SQL 선택에서 제외합니다. [PostgreSQL 트랜잭션 격리](https://www.postgresql.org/docs/current/transaction-iso.html) · [PostgreSQL 접근 권한 함수](https://www.postgresql.org/docs/current/functions-info.html)

MySQL·MariaDB 비교에서는 같은 프로젝트에 열려 있는 동일 엔진의 연결과 기준 데이터베이스를 고릅니다. 선택한 데이터베이스에 대해 현재 계정이 볼 수 있는 테이블과 열을 읽습니다. 교차 데이터베이스 참조를 표시하고 보이지 않는 참조 동작은 확인이 필요함을 표시합니다. NULL을 허용하는 열의 추가와 기존 열의 기본값 설정·제거를 선택해 SQL 파일로 저장할 수 있습니다. 변경 SQL을 만들기 전에 스키마가 비교 시점과 같은지 다시 읽고, 영향을 받는 테이블의 전체 열 조회 권한을 행을 반환하지 않는 쿼리로 확인합니다. SQL을 실행하면 DDL 문장이 각각 반영됩니다. [MySQL ALTER TABLE](https://dev.mysql.com/doc/refman/8.4/en/alter-table.html) · [MariaDB ALTER TABLE](https://mariadb.com/docs/server/reference/sql-statements/data-definition/alter/alter-table)

MySQL·MariaDB 비교에서 **테이블 생성에 포함**을 선택하면 기준 데이터베이스에 모델의 새 InnoDB 테이블을 만들 수 있습니다. 목록에서 테이블과 뷰가 사용 중인 이름을 확인합니다. 열의 자료형, NULL 여부, 기본값, 복합 기본 키와 주석을 생성하고, 선택한 테이블을 만든 뒤 자기 참조, 순환 참조 및 다른 데이터베이스의 외래 키를 추가합니다. 아직 없는 참조 테이블은 함께 선택합니다. 적용 전 참조 구조를 다시 비교하며, 서버가 현재 연결 계정의 생성·변경 권한을 검사합니다. [MySQL InnoDB 외래 키](https://dev.mysql.com/doc/refman/8.4/en/create-table-foreign-keys.html) · [MariaDB 외래 키](https://mariadb.com/docs/server/ha-and-performance/optimization-and-indexes/foreign-keys)

**MySQL·MariaDB 적용 검토**에서는 새 테이블과 기존 열 변경을 합쳐 최대 32개를 선택해 SQL과 대상을 확인합니다. 사전 백업을 열 수 있고 운영 연결은 `PROD` 입력이 필요합니다. 기존 테이블은 쓰기 잠금을 얻은 뒤 구조와 조회 권한을 확인하고, 같은 테이블의 변경은 `ALTER TABLE … ALGORITHM=INSTANT` 문 하나로 묶습니다. 오류가 나면 다음 문장의 실행을 멈춥니다. 테이블은 생성됐지만 외래 키가 아직 반영되지 않은 경우 **일부 적용**으로 표시하며, 적용 결과와 함께 연결을 다시 비교합니다. 서버가 테이블 복사를 요구하는 기존 열 변경은 비교 화면에서 SQL로 저장할 수 있습니다. [MySQL InnoDB 온라인 DDL](https://dev.mysql.com/doc/refman/8.4/en/innodb-online-ddl-operations.html) · [MariaDB DDL의 암시적 커밋](https://mariadb.com/docs/server/reference/sql-statements/transactions/sql-statements-that-cause-an-implicit-commit)

`STACKPORT_MYSQL_MODEL_CREATE_ONLY=1`로 `tests/mysql-smoke.cjs`를 실행하면 Windows 앱에서 선택한 테이블의 생성, 순환·교차 데이터베이스 외래 키, 이름 충돌, 검토 후 변경과 일부 적용을 검사합니다.

DB 연결과 비교할 때 DB와 모델의 구조가 같았던 **공통 기준 버전**을 현재 모델의 저장 이력에서 고를 수 있습니다. 이름으로 대응한 열, 기본 키 구성과 같은 열 대응의 외래 키에 대해 기준값, 현재 DB, 현재 모델을 나란히 표시합니다. 한쪽에서 바뀐 항목과 양쪽에서 서로 다르게 바뀐 충돌을 구분하며, 조회 범위나 기본값 일부를 확인할 수 없으면 **확인 필요**로 표시합니다. **충돌만 보기**에서 영향을 받는 항목을 찾고, DB 쪽은 모델 병합에, 모델 쪽은 지원하는 변경 SQL에 직접 선택합니다. DB에 적용한 뒤에도 같은 저장 버전을 기준으로 다시 비교합니다.

비교 화면의 **모델 병합**에서 기준의 엔터티·열·기본 키·관계 또는 저장 모델의 유형을 선택합니다. 기본 키는 속성별 편집과 따로 구성 전체를 선택합니다. 참조를 유지하려면 필요한 엔터티와 열도 함께 선택해야 합니다. 관계가 사용 중인 엔터티나 열을 제거하려면 관계 변경이 필요합니다. 저장된 모델 버전과 비교할 때는 현재 초안의 항목 제거도 선택할 수 있습니다. DB 읽기 스냅샷에서는 관측한 구조를 가져옵니다. 미리보기에서 참조와 모델 형식을 검증하고, 확인 후 현재 초안에 보관합니다. 새 버전은 편집기의 **새 버전 저장**으로 만듭니다.

같은 프로젝트의 SQLite 연결을 기준으로 비교한 뒤 **SQLite 적용 검토**에서 기본값·키 제약 없이 NULL을 허용하는 일반 테이블의 열을 최대 32개 선택합니다. 미리보기의 대상 연결과 SQL을 확인하고 새 사전 백업 파일 경로를 지정합니다. 운영 연결은 `PROD` 입력도 필요합니다. 비교 시점의 파일 식별자와 스키마를 확인한 뒤, 쓰기 트랜잭션을 확보하고 사전 백업을 저장합니다. 적용 결과의 기존 열, 신규 열, 뷰 및 외래 키를 확인한 뒤 커밋하고, 비교 화면에서 다시 읽은 결과와 백업 경로를 표시합니다. [SQLite ALTER TABLE](https://www.sqlite.org/lang_altertable.html)

**PostgreSQL 적용 검토**에서 현재 역할이 소유 권한을 가진 일반 테이블의 열 변경을 최대 32개 선택합니다. 기본값과 제약 없이 NULL을 허용하는 열을 추가하거나 일반 열의 기본값을 바꿀 수 있습니다. 대상 연결과 SQL을 확인하며, 운영 연결은 `PROD`도 입력합니다. 필요하면 같은 창에서 선택한 스키마 또는 데이터베이스를 백업할 수 있습니다. 한 트랜잭션에서 대상 테이블의 잠금을 대기 없이 요청한 뒤 비교 때의 테이블과 열 구성을 다시 확인합니다. 변경 후 열 구성을 검증하고 커밋하면 감사 기록을 남기고 비교 화면을 새로 읽습니다. 기본값 변경은 이후 저장되는 행에 적용됩니다. [PostgreSQL ALTER TABLE](https://www.postgresql.org/docs/current/ddl-alter.html) · [PostgreSQL LOCK](https://www.postgresql.org/docs/current/sql-lock.html)

**새 버전 저장**은 작업 공간 데이터베이스에 버전 하나를 추가합니다. 이전 버전을 편집기로 가져온 뒤 다시 저장하면 새 버전이 생깁니다. 모델과 버전 이력은 프로젝트 복제에 포함되며 복제본에서 독립적으로 편집할 수 있습니다. 연결된 데이터베이스에 변경을 적용하는 단계는 별도 기능입니다.

**모델 변환**에서 편집 중인 논리 모델을 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server·Oracle·Snowflake 물리 모델로 만들거나 지원 엔진 간에 물리 모델을 변환할 수 있습니다. 미리보기의 열별 매핑에서 자동으로 정한 자료형을 확인하고, 배열이나 사용자 정의 자료형처럼 직접 대응하기 어려운 열은 대상 자료형을 선택합니다. SQLite로 스키마를 펼칠 때 생기는 이름 충돌과 대상에서 대소문자만 다른 이름 충돌을 검토합니다. 길이·정밀도, 기본값, 자동 증가와 외래 키에서 달라지는 항목을 확인한 뒤 변환본을 새 모델로 저장합니다. 원본의 저장 이력과 편집 중인 초안이 보존되며, 변환본의 생성 SQL은 **DDL 미리보기**에서 확인합니다. [SQLite 자료형과 어피니티](https://www.sqlite.org/datatype3.html) · [PostgreSQL 자료형](https://www.postgresql.org/docs/current/datatype.html)

Snowflake로 변환하면 표준 테이블을 만듭니다. 기본 키·고유 키·외래 키는 선언만 유지하며, 필터가 없는 고유 인덱스는 `UNIQUE` 제약으로 바꿉니다. PostgreSQL 배열은 대상 자료형을 직접 지정해야 합니다. Snowflake에서 다른 엔진으로 변환할 때는 숫자 정밀도와 시간대, 자동 증가 열의 시작값·간격·NULL 허용 여부를 검토하세요. 하이브리드 테이블의 보조 인덱스에서 `INCLUDE` 열을 제외하면 미리보기에 표시합니다. [Snowflake 키 제약](https://docs.snowflake.com/en/sql-reference/constraints-overview) · [숫자 자료형](https://docs.snowflake.com/en/sql-reference/data-types-numeric)

Oracle 변환은 숫자 정밀도와 스케일, 문자열 길이, 바이너리와 시간대 자료형을 매핑합니다. 대상 범위를 넘는 정밀도는 선택을 요청합니다. Oracle DATE에 포함된 시각, 제한된 길이의 키와 기본값, 자동 증가 방식, 필터 인덱스 및 외래 키 동작이 달라지는 경우 미리보기에서 확인합니다. [Oracle 자료형](https://docs.oracle.com/en/database/oracle/oracle-database/19/sqlrf/Data-Types.html)

SQL Server로 변환할 때 유니코드 문자열과 기본값은 NVARCHAR와 N 문자열로 옮기고, 부호 없는 64비트 정수는 DECIMAL(20,0)으로 변환합니다. SQL Server의 ROWVERSION과 TIMESTAMP는 바이너리로 변환하며 갱신에 따른 자동 발급 동작을 검토 항목에 표시합니다. 외래 키는 변환된 기본 키 또는 UNIQUE 키에 연결합니다. 대상에서 해석할 수 있는 단순 NULL 조건을 옮기고, 동작을 확인하기 어려운 CHECK와 필터 인덱스는 제외 항목에 표시합니다. [SQL Server 자료형](https://learn.microsoft.com/en-us/sql/t-sql/data-types/data-types-transact-sql) · [SQL Server ROWVERSION](https://learn.microsoft.com/en-us/sql/t-sql/data-types/rowversion-transact-sql)

MySQL·MariaDB의 `BIGINT UNSIGNED`는 PostgreSQL에서 `NUMERIC(20,0)`, SQLite에서 `TEXT`로 변환해 값 범위를 보존합니다. MySQL과 MariaDB 사이에서는 공통 `ENUM`·`SET` 선언을 가져오고, 다른 엔진에 매핑할 때는 값 제한과 정렬 동작이 달라질 수 있음을 표시합니다. JSON 저장 방식, 시간대 변환, MariaDB의 네이티브 UUID 및 대상의 소수 자릿수 한도도 검토에 포함합니다. InnoDB에서 지원하지 않는 `SET DEFAULT`나 필수 열의 `SET NULL`은 `RESTRICT`로 바꾸고, 대응 자료형으로 만들 수 없는 외래 키는 제외 사유를 표시합니다. [MySQL 정수 범위](https://dev.mysql.com/doc/refman/8.4/en/integer-types.html) · [MySQL 외래 키 제약](https://dev.mysql.com/doc/refman/8.4/en/create-table-foreign-keys.html) · [MariaDB JSON](https://mariadb.com/docs/server/reference/data-types/string-data-types/json) · [MariaDB UUID](https://mariadb.com/docs/server/reference/data-types/string-data-types/uuid-data-type)

모델 작업 공간의 **명명 규칙**에서 프로젝트별로 테이블·열·키의 접두어, 접미어, 최대 글자 수와 대소문자를 설정합니다. 편집기의 **이름 검사**는 현재 초안을 읽고 항목별 위반 사유와 엔터티 위치를 보여줍니다. 논리 모델은 검사할 엔진을 선택합니다. PostgreSQL은 63바이트 한도와 PostgreSQL 18의 식별자 예약어를, SQLite는 앱에 내장된 엔진의 키워드와 테이블의 `sqlite_` 접두어를 확인합니다. 작업 공간 v69 마이그레이션에서 프로젝트 규칙 저장소를 추가하며, 프로젝트를 복제할 때 같은 규칙에서 시작합니다. [PostgreSQL 식별자](https://www.postgresql.org/docs/18/sql-syntax-lexical.html) · [PostgreSQL 18 키워드](https://www.postgresql.org/docs/18/sql-keywords-appendix.html) · [SQLite 키워드 검사](https://sqlite.org/c3ref/keyword_check.html)

엔터티의 **기본 키 이름**과 관계의 **외래 키 이름**은 모델 버전과 초안에 저장하고 생성 DDL의 `CONSTRAINT` 이름으로 내보냅니다. SQLite·PostgreSQL의 SQL DDL 파일과 PostgreSQL 관계도에서 가져온 키 이름을 보존합니다. 저장 모델과 PostgreSQL 스키마를 비교할 때 키 이름 차이도 검토할 수 있습니다.

모델 작업 공간의 **용어집**에서 작업 공간 공통 용어와 프로젝트별 용어를 등록하거나 검색·편집·삭제할 수 있습니다. 각 항목에 도메인, 용어, 정의, 자료형, 표준명, 금지어를 저장합니다. 이름 검사에서 같은 도메인과 용어의 정의가 양쪽에 있으면 프로젝트 항목을 사용하고, 나머지는 작업 공간 공통 항목을 사용합니다. 금지어는 `snake_case`와 `camelCase` 등 이름의 단어 경계에 맞춰 찾고, 표준명이 있으면 검사 결과에 함께 표시합니다. 작업 공간 v70 이관에서 용어집 저장소를 추가하며, 프로젝트를 복제하면 프로젝트 용어도 복제합니다.

**열 일괄 편집**에서 여러 테이블의 열 이름, 자료형, 필수 조건과 주석을 편집합니다. 테이블과 열 이름으로 검색하고, 여러 페이지에서 선택한 열에 같은 값이나 프로젝트의 열 명명 규칙을 적용할 수 있습니다. 변경 전후와 이름·관계 검사 결과를 확인한 뒤 초안에 반영하면 열 식별자와 키 연결이 보존됩니다. 작업 공간 v71부터 초안과 저장 버전에 열 주석을 기록합니다. 생성 DDL은 PostgreSQL에서 `COMMENT ON COLUMN`, SQLite에서 SQL 줄 주석으로 출력합니다.

모델 편집기의 **데이터 사전**에서 현재 편집본 또는 저장 버전을 선택합니다. 전체 엔터티나 한 엔터티의 열, 자료형, 기본값, 필수 여부, 기본 키 순서와 주석을 미리 볼 수 있습니다. 관계 표에는 관련 엔터티와 연결 열, 카디널리티, 식별·선택 여부와 참조 동작을 표시합니다. 문서는 독립 HTML, Markdown, Windows PDF로 저장하고, CSV는 열과 참조 열을 스프레드시트에서 사용할 수 있는 표로 저장합니다. 파일은 새 경로에 저장합니다. [WebView2 PDF 출력](https://learn.microsoft.com/en-us/microsoft-edge/webview2/how-to/print)

PostgreSQL·MySQL·MariaDB 작업 공간의 **데이터 사전**에서 선택한 테이블·뷰 또는 현재 스키마·데이터베이스 전체를 미리 보고 HTML·Markdown·Windows PDF·CSV로 저장합니다. 서버가 공개한 객체와 열의 주석, 자료형, 기본값, 기본 키 순서 및 생성 열 속성과 제약·인덱스·트리거·뷰 정의를 읽습니다. 외래 키에 나타나는 참조가 조회 범위 밖이면 이를 표시하고, 행 데이터는 쿼리하지 않습니다. 저장할 때 다시 읽은 구조를 미리보기와 대조하고, 새 파일 생성 결과를 작업 기록에 남깁니다. CSV에는 객체와 열의 주석, 키 및 규칙을 행으로 담고 스프레드시트 수식으로 해석될 수 있는 값에 텍스트 표시를 추가합니다. [PostgreSQL 카탈로그 주석](https://www.postgresql.org/docs/current/catalog-pg-description.html) · [MySQL 열 메타데이터](https://dev.mysql.com/doc/refman/8.4/en/information-schema-columns-table.html)

SQL Server·Oracle·Snowflake의 **테이블과 뷰** 목록에서도 같은 미리보기와 저장 기능을 사용합니다. SQL Server는 `MS_Description`과 계산 열, Oracle은 테이블·열·구체화 뷰 주석과 가상 열을 문서에 포함합니다. 두 엔진 모두 공개된 기본 키·고유 키·외래 키와 CHECK 규칙을 표시합니다. Snowflake는 역할에 공개된 키와 CHECK, 키의 강제 여부를 표시하고, Snowflake 카탈로그에서 읽은 기본 키 순서와 외래 키의 열 대응을 기록합니다. [SQL Server 객체 카탈로그](https://learn.microsoft.com/en-us/sql/relational-databases/system-catalog-views/object-catalog-views-transact-sql) · [Oracle 열 카탈로그](https://docs.oracle.com/en/database/oracle/oracle-database/19/refrn/ALL_TAB_COLS.html) · [Snowflake 제약 카탈로그](https://docs.snowflake.com/en/sql-reference/info-schema/table_constraints)

Snowflake 루프백 검사는 식별자를 인용한 조회, 기본 키 순서, 교차 데이터베이스 참조, 주석 이스케이프, 미리보기 이후 구조 변경 차단을 확인합니다. 세 엔진의 실제 서버용 Windows 스모크 테스트는 선택 객체의 미리보기와 CSV 저장을 확인합니다. SQL Server·Oracle은 제한 계정에서 현재 스키마 전체의 범위도 확인합니다. 실제 서버와 계정에서의 실행은 별도 검증이 남아 있습니다.

SQLite 데이터 사전의 **예약 설정**에서 선택 객체 또는 전체 스키마와 출력 형식, 저장 폴더를 지정합니다. 한 번 실행, 분 간격 반복, IANA 시간대를 사용한 cron과 제외 날짜를 설정할 수 있습니다. Windows 앱이 실행될 때 현재 스키마를 읽어 고유한 경로에 새 파일을 저장합니다. 앱이 닫힌 동안 놓친 여러 실행은 한 번으로 합치며, 제외 날짜에 해당하면 건너뜁니다. 예약을 일시 중지하거나 수동 실행할 수 있고, 생성 중 실행 취소를 요청하면 파일 게시를 중단합니다. 예약 설정 화면에서 최근 실행별 결과, 파일 경로, 오류를 확인합니다.

v74 작업 공간은 데이터 사전 예약과 실행 이력을 저장합니다. 한 작업 공간에서는 앱 창이 여러 개여도 데이터 사전 작업을 하나씩 실행합니다. 실행 중 앱이 종료되면 다음 앱에서 완료 확인이 필요한 상태로 기록합니다. 복제된 작업 공간의 예약은 저장 폴더와 원본 연결을 다시 검토해야 실행할 수 있습니다.

v75부터 PostgreSQL·MySQL·MariaDB 데이터 사전에도 **예약 설정**을 제공합니다. 예약은 연결 탭을 닫은 뒤에도 Windows에 저장된 암호로 새 읽기 연결을 열어 실행합니다. 스키마와 객체 이름을 저장하므로 PostgreSQL 세션이 바뀌어도 같은 범위를 다시 찾습니다. 연결 설정이 바뀌면 예약을 다시 검토해야 합니다. SSH로 접속한 상태에서 만든 예약은 당시의 터널과 경유 프로필을 저장하고, 실행할 때 같은 경로가 열려 있는지 확인합니다. 저장 인증이나 터널이 없으면 실패 원인을 이력에 표시합니다. 기존 SQLite 예약과 생성 이력은 v75로 옮겨집니다.

v76부터 SQL Server·Oracle·Snowflake의 데이터 사전도 예약할 수 있습니다. SQL Server 로그인과 Oracle은 Windows에 저장한 암호를 사용하고, SQL Server Windows 통합 인증은 앱을 실행하는 Windows 계정을 사용합니다. Snowflake는 저장한 PAT 또는 OAuth 액세스 토큰으로 접속하고 예약할 때 확인한 역할과 웨어하우스가 현재 값과 일치하는지 검사합니다. 새 세션에서 저장한 스키마와 선택 객체를 이름으로 다시 확인합니다. 인증이나 조회 권한이 달라지면 실패 원인을 실행 이력에 표시합니다. v74 SQLite 예약과 v75 SQLite·PostgreSQL·MySQL·MariaDB 예약은 해당 실행 이력과 함께 v76으로 옮겨집니다.

모델 편집기와 SQLite·PostgreSQL·MySQL·MariaDB·SQL Server의 관계도에서 **관계도 내보내기**를 엽니다. **자동 배치**에서는 전체 또는 선택한 테이블과 직접 연결된 관계를 미리 보고, 스키마를 포함한 이름과 전체 열, 기본 키 순서, 외래 키 및 참조 열 대응을 저장합니다. SVG는 벡터로, PNG는 1~4배율 이미지로 저장합니다. 자동 배치의 Windows PDF는 두 열로 배치하고 A4 가로 페이지로 나누어 벡터로 출력합니다. 모델 생성·변경 SQL은 **DDL 미리보기**에서 저장합니다.

모델 편집기의 버전 이력에서 **모델 파일 내보내기**를 선택합니다. 전체 이력이나 저장 버전 하나를 JSON으로 저장하고 최신 버전을 포함할 때 현재 초안을 함께 내보낼 수 있습니다. 대상 프로젝트의 **모델 파일 가져오기**에서 모델 이름과 버전별 저장 시각·엔터티·관계 수를 확인한 후 새 모델로 추가합니다. 새 문서에서 원래 버전 번호와 저장 시각, 모델 내부 식별자와 연결 관계를 이어 쓸 수 있습니다. 파일 사양 v1은 모델 문서 v1·v2를 읽으며, 최대 64 MiB와 저장 버전 1,024개를 지원합니다. 미리보기와 가져오기에서 파일 내용이 같은지 확인하고, 버전 이력과 선택한 초안을 한 트랜잭션으로 저장합니다.

모델 편집기와 SQLite·PostgreSQL·MySQL·MariaDB 관계도의 **스키마 분석**은 불러온 메타데이터에서 고립 테이블, 같은 스키마 또는 테이블 안의 유사 이름, 참조 대상이나 열 대응을 확인해야 하는 외래 키를 표시합니다. 스키마가 다른 동명 테이블은 별도 이름 목록에 표시하며, 결과에서 표시된 테이블로 이동할 수 있습니다. PostgreSQL은 카탈로그의 외래 키 검증 상태를 보여 줍니다. SQLite의 **외래 키 데이터 검사**는 선택한 테이블을 읽기 전용으로 검사하고 참조 대상, 외래 키 번호, 가능한 경우 행 ID를 표시합니다. 결과는 처음 100건을 보여 주며 시간 제한에 이르면 그때까지 확인한 결과를 표시합니다. [SQLite 외래 키 검사](https://www.sqlite.org/pragma.html#pragma_foreign_key_check) · [PostgreSQL 제약 카탈로그](https://www.postgresql.org/docs/18/catalog-pg-constraint.html)

**관계도 배치 편집**에서 모델 엔터티와 주석을 드래그하거나 방향키·좌표 입력으로 배치합니다. 정렬 가이드는 카드의 시작 위치가 가까워지면 표시하고 위치를 맞춥니다. 현재 페이지에 자동 배치를 적용하고 50~200%로 확대할 수 있습니다. 엔터티를 그룹으로 묶어 함께 이동하거나 레이어에 넣어 표시 여부를 바꿀 수 있고, 주석과 항목 색상도 지정합니다. 페이지를 새로 만들고 항목을 옮겨 모델을 나눕니다. 배치는 작업 공간 v72에서 모델 초안·저장 버전·모델 교환 파일에 포함됩니다. 배치를 반영한 모델을 다시 열면 선택한 엔터티가 속한 페이지를 보여 줍니다.

배치가 있는 모델은 **저장한 배치**를 기본으로 출력합니다. 전체 페이지 또는 한 페이지를 고를 수 있습니다. 페이지 안의 좌표·그룹·색상·주석을 보존하고, 표시된 레이어의 항목과 관계만 출력합니다. 배치 화면처럼 카드에는 키를 우선해 열을 최대 4개 표시합니다. 모든 열은 **자동 배치**에서 출력할 수 있습니다. 페이지를 넘는 관계는 양쪽 테이블과 페이지 이름을 관계 상세에 표시합니다. SVG와 PNG는 선택한 페이지를 위에서 아래로 이어서 저장하고, Windows PDF는 모델의 페이지마다 A4 가로 용지 한 장에 맞춥니다.

미저장 편집은 입력을 멈춘 뒤 작업 공간 데이터베이스의 모델 초안으로 보관됩니다. 앱이 비정상 종료된 뒤 모델 목록의 **초안** 표시가 있는 문서를 열면 마지막으로 보관된 편집을 이어갈 수 있습니다. 모델이나 앱을 닫을 때 **초안 보관**, **변경 버리기**, **새 버전 저장**을 선택할 수 있습니다. 다른 창이 먼저 초안이나 새 버전을 저장했다면 현재 편집을 복사본으로 저장할 수 있습니다.

## 현재 증거

- `crates/stackport-core/tests/workspace.rs`: 실제 임시 SQLite 파일을 사용해 프로젝트 지속성·삭제, 객체 조회, 페이지 경계, 쓰기·첨부 거부, 유효하지 않은 파일, 새 스키마 버전 보존 및 큰 텍스트 표시를 검사합니다.
- `crates/stackport-core/tests/backup.rs`: WAL 스냅샷을 독립 DB로 열어 데이터와 인덱스를 검사하고, 덮어쓰기 및 실패 시 부분 파일 생성을 방지하는지 검사합니다.
- `crates/stackport-core/src/backup_schedule.rs`의 테스트는 지난 예약의 합산 처리, 작업 공간별 잠금, 비정상 종료 이력, 복사한 계획의 재검토 및 예약 중지를 확인합니다.
- `tests/sqlite-backup-plan-smoke.cjs`는 Windows 앱에서 용량 확인, 수동 백업, 앱 재시작 뒤 지난 예약과 복원, 실패 알림 및 1분 뒤 재시도를 확인합니다. 생성된 파일의 SHA-256을 독립 계산하고, 미리보기 뒤 변경된 파일은 보존하고 검토한 만료 파일만 삭제되는지도 확인합니다. 같은 격리 작업 공간으로 두 번 시작합니다. 먼저 `STACKPORT_BACKUP_TEST_PHASE=prepare`로 실행하고 `schedule.json`의 `due` 시각이 지난 뒤 앱을 다시 열어 `STACKPORT_BACKUP_TEST_PHASE=resume`으로 실행합니다.
- `STACKPORT_BACKUP_TEST_PHASE=cancel`은 예약된 SQLite 스냅샷을 진행 중에 취소하고 임시 파일 정리, 취소 알림과 다음 실행 시각을 확인합니다. `STACKPORT_TEST_BACKUP_CLI_EXE`를 함께 지정하면 별도 CLI 프로세스에서 취소하고 데스크톱 앱의 결과를 확인합니다. `STACKPORT_POSTGRES_TUNNEL_PLAN_ONLY=1`은 터널에서 응답을 대기 중인 `pg_dump`를 백업 계획에서 취소하고 이전 아카이브가 보존되는지 확인합니다.
- `STACKPORT_BACKUP_TEST_PHASE=timeout`은 SQLite 예약의 시간 초과 이력, 임시 파일 정리와 재시도 예약을 확인합니다. PostgreSQL 터널 테스트는 연결 확인과 `pg_dump` 대기 중 저장된 시간 제한을 별도로 확인합니다.
- `STACKPORT_BACKUP_TEST_PHASE=concurrency`와 `STACKPORT_TEST_APP_EXE`로 같은 작업 공간을 연 Windows 앱 두 개의 동시 실행 한도와 중복 실행 차단을 확인합니다. 이어 앱 한 개에서 예약 두 건을 함께 실행하고 세 번째가 대기한 뒤 시작하는지 확인합니다.
- `STACKPORT_BACKUP_TEST_PHASE=skip`은 실제 달력 제외일을 만나 건너뛴 예약의 이력·알림과 다음 예정 시각을 확인합니다. 같은 날 수동 백업을 실행해 파일 무결성을 확인합니다.
- `STACKPORT_BACKUP_TEST_PHASE=history`는 Windows에서 두 프로젝트의 백업 이력을 조회하고 페이지와 필터를 바꾸며 실패 기록에서 저장된 계획을 다시 실행합니다. `STACKPORT_POSTGRES_HISTORY_ONLY=1`은 PostgreSQL 운영 계획의 `PROD` 확인과 재실행을 검증합니다.
- `STACKPORT_BACKUP_TEST_PHASE=validate`는 SQLite 초안의 잘못된 저장 폴더와 cron을 찾아내고 정상 입력 검증 뒤 임시 파일이 정리되는지 확인합니다. PostgreSQL 기록 및 SSH 경유 백업 테스트에서 운영 확인, TLS 경로와 백업 도구 검증을 확인합니다.
- `STACKPORT_BACKUP_TEST_PHASE=names`는 사용자 지정 파일 이름의 미리보기, 수동·예약 실행, 파일 지문 확인 및 만료 정리를 검증합니다. PostgreSQL 기록 테스트는 사용자 지정 이름으로 각각의 아카이브가 생성되는지 확인합니다.
- `crates/stackport-core/tests/schema.rs`: 복합 키·생성 열·표현식 인덱스·외래 키와 이름 바인딩, 일반 쿼리의 메타데이터 PRAGMA 차단을 검사합니다.
- `crates/stackport-core/tests/migration.rs`: 이전 형식 백업·이관, 이관 실패 시 원본 보존과 동시 초기화·이관을 검사합니다.
- `crates/stackport-core/tests/ssh_profiles.rs`: SSH 연결 정의의 저장·검증, 동시 수정 충돌, 감사 기록의 원자성과 프로젝트 삭제를 검사합니다.
- `crates/stackport-core/tests/ssh_exchange.rs`: 선택한 연결의 교환, 형식·크기 검증, 파일 변경 감지, 덮어쓰기 방지와 가져오기 롤백을 검사합니다.
- `crates/stackport-core/tests/network.rs`와 `crates/stackport-core/src/network.rs` 단위 테스트: 로컬 DNS·TCP 단계 구분, 데이터 미전송, 연결 실패와 DNS 시간 초과 시 동시성 제한을 검사합니다.
- `tests/diagnostic-journal.cjs`는 로컬 서버와 격리된 SQLite 파일로 진단 단계·오류 ID, 기록 정책 변경, 개인정보 제외, 미리보기와 내보낸 JSON 일치, 기존 파일 보존을 검증합니다. 연결 양식 안에서 기록을 열고 저장한 뒤 원래 양식으로 돌아올 때 중복 요청이 없는지도 확인합니다.
- `tests/sftp-smoke.cjs`의 `STACKPORT_SFTP_LINK_ONLY=1`과 `STACKPORT_SFTP_ROUTE_ONLY=1`은 파일 전용·SSH 연동·경유 연결에서 SFTP 시작 실패, 단계별 진단과 기록을 본 뒤의 재시도를 확인합니다.
- `crates/stackport-core/tests/audit.rs`: 감사 기록과 메타데이터 변경의 원자성, 백업 완료 기록 실패, 개인정보 제외와 안정적인 페이지 이동을 검사합니다.
- `crates/stackport-core/tests/edit.rs`: 미리보기의 비변경, 운영 환경 확인, 동시 변경·파일 교체·구조 변경 충돌, 트랜잭션 롤백과 감사 실패를 실제 파일로 검사합니다.
- `crates/stackport-core/tests/query_cancel.rs`와 `crates/stackport-core/src/query.rs` 단위 테스트: 실행 전·실행 중 중단, 시간 초과, 요청 재사용 방지와 독립 조회를 검사합니다.
- `crates/stackport-core/tests/terminal.rs`: 실제 Windows CMD 입출력·크기 변경·종료 코드, 하위 프로세스 종료와 입출력이 막힌 상태에서의 종료를 검사합니다.
- `crates/stackport-core/src/ssh.rs` 단위 테스트: 대상 검증, 지문 선택·만료, 신뢰 키의 동시 변경 차단, 이력 저장 실패 시 롤백과 손상된 저장소 거부를 검사합니다.
- `crates/stackport-core/tests/table_query.rs`: 실제 SQLite 파일에서 바인딩 값, 스키마 확인, NULL과 다중 열 정렬, 날짜 범위, 페이지 이동을 검사합니다.
- `crates/stackport-core/tests/result_export.rs`에서 여러 페이지 분량의 결과, 필터·정렬·매개변수 보존, CSV 인코딩과 JSON 타입 보존, 취소·오류 시 정리와 감사 기록의 값 제외를 검사합니다.
- `crates/stackport-core/tests/ports.rs`, `crates/stackport-core/tests/network.rs`, `tests/ports-smoke.cjs`: Windows에서 직접 연 루프백 소켓으로 포트 주소·상태·PID·프로세스, 필터·새로고침, DNS·TCP, Ping과 경로 추적을 검사합니다.
- `crates/stackport-core/tests/web_check.rs`, `tests/ports-smoke.cjs`에서 HTTP 헤더와 상태 코드, 반복 간격, IPv6, 리디렉션과 쿠키 차단을 검사합니다. 임시 자체 서명 인증서와 키 파일을 `STACKPORT_TEST_TLS_CERT`, `STACKPORT_TEST_TLS_KEY`로 지정하면 인증서 거부를 추가로 검사합니다. 신뢰된 HTTPS URL을 `STACKPORT_TEST_HTTPS_URL`로 지정하면 실서버의 TLS 버전과 암호 모음도 검사합니다.
- `crates/stackport-core/src/rdp.rs` 단위 테스트와 `tests/rdp-smoke.cjs`에서 연결 파일의 유효성, Windows `mstsc.exe` 실행, 독립 클라이언트 두 개, 개별 연결 끊기와 앱 종료 시 정리를 검사합니다. 재시작한 앱에서 선택한 설정만 복원하고, 검토 중에는 접속이 시작되지 않으며, 다시 열면 Windows 인증 옵션과 원래 설정이 적용되는지도 검사합니다. RDP 서버의 실제 로그인·화면 렌더링과 주변 장치 전달은 Windows 원격 호스트로 별도 검증해야 합니다.
- `crates/stackport-core/src/sftp.rs` 단위 테스트와 `tests/sftp-smoke.cjs`에서 로컬·원격 탐색, `PROD`와 정의 버전 확인, 암호·암호화 키 인증, 폴더 이동·권한·숨김 파일 표시, 호스트 키 변경 시 사용자 인증 차단을 검사합니다.
- `crates/stackport-core/src/sftp/download.rs` 단위 테스트와 `tests/sftp-smoke.cjs`에서 SFTP 다운로드의 바이트·체크섬·빈 파일, 전송 전과 전송 중 충돌, 중단과 원격 변경 시 임시 파일 정리를 검사합니다.
- `STACKPORT_SFTP_QUEUE_ONLY=1`은 Windows 앱에서 다중 업로드·다운로드, 이름 충돌 시 건너뛰기·새 이름 저장·크기와 수정 시각·SHA-256 비교, 전송 중 충돌 보존, 남은 파일 재전송 및 대기열 중지를 검사합니다.
- `STACKPORT_SFTP_QUEUE_RECOVERY_ONLY=1`은 업로드·다운로드 중 단절, 완료 파일 보존, 게시 응답 유실 후 중복 저장 방지, 원래 대상과 원격 경로 검증 및 공유 SSH 채널 재연결을 검사합니다. 파일 오프셋 이어받기, 원격 파일과 로컬 중간 파일 변경 시 처음부터 받기, 대기열 닫기 시 정리도 확인합니다. `STACKPORT_SFTP_ROUTE_RECOVERY_ONLY=1`은 원래 경유 순서에서 다시 인증하고 같은 대기열을 이어가는지 확인합니다.
- `STACKPORT_SFTP_OVERWRITE_ONLY=1`은 양방향 덮어쓰기 검토, 운영 확인, 동일한 파일 건너뛰기, 승인 전 변경 감지, 원격 권한 보존과 승인 재사용 차단을 검사합니다.
- `STACKPORT_SFTP_TREE_ONLY=1`은 로컬·SFTP 폴더 트리의 키보드 이동, 접근 거부 후 재시도, 변경된 경로 차단, 숨김 폴더 표시, 업로드·다운로드 위치와 방문 기록을 검사합니다. `STACKPORT_FTP_SESSION_ONLY=1`로 `tests/ftp-smoke.cjs`를 실행하면 FTP와 두 FTPS 방식에서도 트리 펼치기와 폴더 이동을 구분해 검증합니다.
- `STACKPORT_SFTP_PAIR_ONLY=1`은 SSH 연동 SFTP와 파일 전용 SFTP를 서로 다른 테스트 서버에서 엽니다. 같은 경로에서의 양방향 복사, 대상 서버 확인, 손상·중단 시 임시 파일 정리, 중복 방지와 세션별 경로 복원을 검사합니다.
- `STACKPORT_SFTP_INSPECT_ONLY=1`은 중복 내용과 동일 크기·다른 내용 구분, 숨김 파일, 빈 폴더, 심볼릭 링크, 읽을 수 없는 폴더, 변경 감지, 파일 크기 한도와 원본 보존을 검사합니다.
- `STACKPORT_SFTP_BATCH_DELETE_ONLY=1`은 일괄 삭제 범위, 운영 확인, 변경된 항목이 있을 때 전체 보존, 부분 성공과 결과 미확인 표시, 승인 재사용 차단 및 감사 기록을 검사합니다.
- `STACKPORT_SFTP_ARCHIVE_ONLY=1`은 원격 ZIP·TAR·TAR.GZ 생성과 해제, 독립 판독기로 바이트 비교, 외부 PAX TAR.GZ 해제, 빈 폴더, 운영 확인, 기존 폴더 보존 및 검토 후 보관 파일의 변경을 검사합니다. 외부 판독에 사용할 Python을 `STACKPORT_ARCHIVE_PYTHON`으로 지정할 수 있습니다.
- `STACKPORT_SFTP_DRAG_ONLY=1`은 Windows 앱에서 단일·선택 파일 끌기, 하위 폴더 대상, 좁은 창의 전환 버튼, 대기열 확인 전 전송 차단을 검사합니다. 로컬 창을 열지 않은 상태에서도 탐색기 파일 드롭 이벤트로 SFTP 업로드를 준비할 수 있는지 확인합니다.
- `tests/sftp-smoke.cjs`에서 SFTP 업로드의 실제 바이트와 SHA-256, 빈 파일, 업로드 후 목록 갱신, 충돌·중단·해시 불일치의 임시 파일 정리와 상위 경로 입력 차단을 검사합니다.
- `STACKPORT_SSH_RECONNECT_ONLY=1`은 테스트 서버의 TCP 연결을 끊고 같은 포트를 닫았다가 열어 지수 백오프, 횟수 제한과 재인증, 새 셸과 SFTP 연동, 명령 미전송, 중지와 탭 닫기, 다른 탭 유지, 정상 종료, 인증 거부와 프로필 변경을 확인합니다. `STACKPORT_TEST_ROOT` 아래의 새 앱 데이터 폴더를 사용합니다.
- `STACKPORT_SSH_SETTINGS_ONLY=1`은 같은 서버에 연결하는 두 프로필의 표시 설정, 작은 창에서 저장, Windows-949의 분할 수신과 확장 한글, Windows-1252의 실제 발신 바이트, 변환 실패 시 입력 전체 차단, 기존 탭과 새 탭의 인코딩, SFTP 파일 이름과 좁은 파일 도구 모음을 검사합니다.
- `STACKPORT_SSH_GROUP_ONLY=1`은 선택한 SSH 그룹과 가상 그룹의 접속, 서버별 키 확인과 인증, 운영 환경 확인, 건너뛰기와 중단, 터미널과 파일 창을 검사합니다. 순서 변경 후 실제 대상 주소와 포트, 조건에 따른 연쇄 건너뛰기와 독립 서버 진행, 순서 저장·취소·복원도 확인합니다.
- `tests/sftp-smoke.cjs`는 경유 서버 두 곳을 거치는 SFTP와 SSH 터미널을 검사합니다. 각 지문 승인 전 인증 차단, 운영 경유지 확인, TCP·인증·PTY 요청 거부, 터미널 입출력·크기 변경·종료 코드·다시 열기, 닫기 후 연결 해제를 확인합니다. 자동 파일 연결에서는 경유 서버를 다시 인증하지 않는지, 대상 키가 바뀌면 암호 전송 전에 차단하는지도 확인합니다. `STACKPORT_SFTP_ROUTE_ONLY=1`로 경유 흐름을 따로 실행할 수 있습니다. `STACKPORT_SSH_RESUME_ONLY=1`은 새 앱 프로세스에서 직접·경유 SSH 탭 복원과 수동 인증, SFTP 연동을 확인합니다. `STACKPORT_SFTP_RESUME_ONLY=1`은 파일 전용 SFTP의 직접·경유 재연결과 연결을 끊은 후 복원 항목 삭제를 확인합니다.
- `STACKPORT_SFTP_LINK_ONLY=1`은 Windows 앱에서 SSH 암호·암호화 개인 키로 파일 탐색을 함께 여는 흐름을 검사합니다. SFTP 승인 전의 SSH 흐름 제어와 표준 오류 메시지, 승인 거부·시간 초과와 승인 후 채널 종료, 같은 연결의 재시도, 원격 파일 편집과 재조회, 독립 연결로 돌아갔을 때 폴더 복원을 확인합니다. 시작 폴더를 읽을 수 없는 경우 다른 폴더로 이동할 수 있는지, 대화형 인증의 추가 질문에 암호가 전송되지 않는지, 네 영역을 쓰는 배치에서 터미널과 SFTP가 함께 표시되고 배치를 저장할 수 있는지 확인합니다. 세션 채널 거부, 공유 SFTP 요청 거부, 초기화 중 채널 종료 때 파일 전용으로 자동 연결되는지와 두 연결을 함께 닫는지 확인합니다. 자동 연결이 실패한 뒤 수동으로 파일 연결을 열 수도 있습니다.
  - 같은 테스트에서 시작 폴더 경로를 재조회하는 조건, 잘못된 경로와 목록 오류, 권한 거부 후 수동 이동을 검사합니다. 목록에서 유형이 누락된 파일은 **속성**을 연 뒤 미리보기와 다운로드 내용을 원본과 대조합니다. 상위 경로 변경 시 조회 차단, 링크 대상 읽기 실패 시 속성 유지, 좁은 다크 모드 창의 버튼 위치도 확인합니다.
- `STACKPORT_SFTP_INTERACTIVE_ONLY=1`은 SSH 서버 공지, 여러 단계에 걸친 질문, 표시·비표시 입력, 취소, 입력 중 단절과 공유 채널 거절 후 수동 로그인을 확인합니다.
- `STACKPORT_SFTP_AGENT_ONLY=1`은 Windows에서 앱과 테스트 프로세스의 `SSH_AUTH_SOCK`을 같은 새 `\\.\pipe\stackport-fixture-agent-<GUID>`로 지정해 실행합니다. `tests/ssh-agent.cjs`의 임시 에이전트로 시간 초과 후 새로고침, 키 제거, 서명 거절, RSA 경유 서버와 Ed25519 대상 서버, 터미널 단독·공유 SFTP·추가 인증을 검사합니다.
- `STACKPORT_SFTP_SECOND_ONLY=1`은 암호·암호화 개인 키의 부분 승인과 거절, 추가 인증 취소, 진단과 실제 접속의 분리, 셸과 SFTP의 공유, 파일 창을 다시 열 때 재인증을 확인합니다. `STACKPORT_SFTP_ROUTE_ONLY=1`에서는 경유 서버와 최종 서버의 독립적인 추가 인증도 검사합니다. `STACKPORT_SFTP_ROUTE_CREDENTIALS=1`을 함께 지정하면 Windows에 저장한 첫 암호로 검사합니다.
- `STACKPORT_SFTP_CREDENTIAL_ONLY=1`과 `STACKPORT_TEST_APP_EXE`를 지정하면 Windows에 저장한 SSH 암호를 공유 연결, SSH 단독, SFTP 단독과 두 번째 앱 프로세스에서 검사합니다. 로그인 실패 시 비저장, 호스트 키 교체 전후 인증 차단, 암호 삭제와 감사 기록도 확인합니다.
- `STACKPORT_SFTP_ROUTE_ONLY=1`과 `STACKPORT_SFTP_ROUTE_CREDENTIALS=1`을 함께 지정하면 경유 서버 두 곳과 대상에 저장한 암호를 검증합니다. `tests/ssh-tunnel-smoke.cjs`에 `STACKPORT_SSH_TUNNEL_CREDENTIALS=1`을 지정하면 저장 암호로 터널을 다시 시작해 바이트를 전달하는 흐름을 검사합니다.
- `crates/stackport-core/tests/ssh_tunnel.rs`와 `tests/ssh-tunnel-smoke.cjs`는 터널 정의의 저장·복제·이관, 로컬 포트 충돌, SOCKS5의 도메인·IPv4·IPv6 CONNECT와 거부 응답, 원격 수신·미등록 채널 차단·포트 해제, 바이너리 전달과 카운터를 검사합니다.
- `crates/stackport-core/src/sftp/preview.rs` 단위 테스트와 `tests/sftp-smoke.cjs`에서 로컬 UTF-8과 키보드 조작, 원격 HTML의 원문 표시, 정적 PNG, HEX 표시 범위, 빈 파일과 읽기 중 변경을 검사합니다.
- `crates/stackport-core/src/sftp/audit.rs` 단위 테스트는 시작 기록과 결과 기록 실패를 검사합니다. `tests/sftp-smoke.cjs`에서 전송 시작과 완료·실패·중단의 작업 ID 연결, 민감 정보 제외와 작업 기록 화면을 확인합니다.
- `tests/sftp-smoke.cjs`에서 원격 폴더 생성·열기, 권한·자동 목록 갱신, 경로 입력 차단, 기존 항목과 동시 생성 충돌 처리, 권한 거부 및 폴더 생성 작업 기록을 확인합니다.
- `tests/ftp-smoke.cjs`는 pyftpdlib와 pyOpenSSL이 있는 Python으로 격리된 FTP·FTPS 서버를 시작합니다. Windows 앱에서 능동·수동 연결, 전송과 임시 파일 정리, 이름 충돌, 인증서 오류, SOCKS5 경유, 빠른 연결의 시작 폴더를 확인합니다. 원격 파일 작업은 폴더 생성, 이름 변경, 이동, 삭제 확인, 비어 있지 않은 폴더와 변경된 원본 및 기존 대상의 보호를 검사합니다. 드래그앤드롭 검증에는 하위 폴더 대상, 좁은 창, 프로토콜 전환 후 이전 드래그 취소, 전송 전 확인이 포함됩니다. 탐색기 파일 드롭 이벤트에서는 로컬 창에 놓으면 반응하지 않는지, 일반 파일만 대기열에 들어가며 원격 파일이 실제 원본과 일치하는지도 확인합니다. 대기열 검증은 전송 중지와 재시도, 하위 폴더 대상 재연결, 잘못된 폴더로 재연결 차단, 저장 미확인 업로드의 중복 전송 방지를 확인합니다.
- `tests/sftp-smoke.cjs`에서 원격 파일과 하위 파일이 있는 폴더의 이름 변경, 이름 충돌 시 원본 보존, 권한 거부, 목록 조회 이후 속성 변경 감지와 작업 기록을 확인합니다.
- `tests/sftp-smoke.cjs`에서 원격 경로 직접 입력과 상·하위 탐색, 서버가 해석한 대상 경로 표시, 폴더 경로 변경·이름 충돌·하위 폴더로 이동 차단, 파일과 폴더의 실제 이동 및 작업 기록을 확인합니다.
- `tests/sftp-smoke.cjs`에서 같은 폴더와 다른 폴더로 복사, 실제 원격 바이트·SHA-256·권한, 빈 파일, 기존 파일·게시 중 충돌, 원본 변경, 체크섬 불일치, 중단과 작업 기록을 확인합니다.
- `tests/sftp-smoke.cjs`에서 원격 파일·빈 폴더 삭제, `PROD` 확인, 확인 재사용 차단, 연결 설정·원본 속성 변경과 권한 거부, 하위 항목 및 요청 중 생성된 숨김 파일 보존, 작업 기록을 확인합니다.
- `tests/sftp-smoke.cjs`에서 원격 편집 후 재조회, BOM·CRLF·소유자·권한 보존, 저장 전·임시 파일 게시 전의 동일 크기 내용 변경 감지, 편집 내용 유지, 새 이름 저장과 작업 기록을 확인합니다. 격리된 `STACKPORT_TEST_WINDOW_PID`가 주어지면 저장 중 그리고 미저장 초안이 있을 때 앱 종료 동작도 검사합니다.
- `tests/portable-smoke.cjs`: 새 폴더에 복사한 Windows EXE에서 지정 모드, 버전 표시, 데이터 파일과 휴대형 WebView2 프로필 위치를 확인합니다.
- `crates/stackport-core/tests/workspace_copy.rs`: Windows에서 WAL이 있는 작업 공간의 복사, 선택한 신뢰 저장소, 체크섬, 기존 대상 거절 및 실패 시 대상 폴더 부재를 확인합니다.
- `crates/stackport-core/tests/query_parameters.rs`: SQLite 슬롯 감지, 정밀한 값 바인딩, 실제 쿼리를 실행하지 않는 인덱스·정렬 계획, 쓰기 차단을 검사합니다.
- `crates/stackport-core/tests/restore.rs`: 백업 복원 후 객체·행 수·체크섬 검증, 미리보기 이후 백업 변경, 기존 대상·저널 충돌과 작업 기록의 민감 정보 제외를 검사합니다.
- `tests/desktop-smoke.cjs`: 독립된 테스트 앱과 실제 SQLite 파일에서 그리드 필터·정렬·페이지 이동, 조회 중단·재조회, 단일·다중 행의 셀 편집 미리보기와 적용, 뒤쪽 행의 동시 수정에 따른 일괄 롤백, 행 추가·삭제, 운영 환경 확인, 별도 파일 복원 후 원본 보존·재조회 및 작업 기록을 검사합니다.
- `STACKPORT_SQLITE_SEARCH_ONLY=1`은 SQLite 객체 검색의 종류, 생성 열, 주석과 문자열 리터럴 구분, 읽을 수 없는 뷰, 페이지 이동 및 결과의 키보드 포커스를 검사합니다.
- `STACKPORT_SQLITE_VIEW_ONLY=1`은 쿼리 빌더의 뷰 생성과 변경, 조건 값과 조인·집계, 사전 백업, 열과 트리거 보존 및 순환 참조 시 롤백을 검사합니다.
- `tests/schema-model-smoke.cjs`에 `STACKPORT_SQLITE_MODEL_CREATE_ONLY=1`을 지정하면 SQLite 모델의 테이블 생성과 열 추가를 함께 적용하고 사전 백업, 기본값, 주석, 복합 키와 외래 키 불일치 시 롤백을 검사합니다.
- `STACKPORT_SQLITE_FILE_ONLY=1`은 SQLite의 2 MiB 이상 텍스트 덤프, 트리거와 외래 키, 다른 DB 연결 차단, 진행률·중단·롤백·재실행을 검사합니다. 빈 테스트 SQLite 파일 경로를 `STACKPORT_TEST_DATABASE`에 지정합니다.
- `STACKPORT_SQLITE_BACKUP_SQL_ONLY=1`은 SQLite 백업 이력과 로컬 파일 변환, 세 변환 범위, 지문 대조와 새 DB 왕복 복원을 검사합니다.
- `tests/structured-preview.test.mjs`, `crates/stackport-core/tests/edit.rs`, `tests/desktop-smoke.cjs`: 탭 구분 입력의 따옴표·빈 셀·범위를 확인하고, SQLite의 제목 매핑, 큰 정수 보존과 중복 오류 시 전체 붙여넣기 롤백을 검사합니다.
- `tests/appearance-smoke.cjs`: 격리된 Windows 앱에서 테마와 창 모양 전환, SQLite 목록 밀도 및 집중 모드, 분할 위치·탐색기 상태·SQL 초안·터미널 세션 유지, 재시작 후 설정 복원을 검사합니다. 첫 프로세스에서 `STACKPORT_THEME_PHASE=write`로 실행하고, 같은 WebView2 프로필을 사용해 앱을 다시 띄운 뒤 `STACKPORT_THEME_PHASE=read`로 실행합니다.
- `tests/desktop-smoke.cjs`와 `tests/terminal-smoke.cjs`에서 도구의 키보드 전환, 다른 도구에서 탐색기 접기·펼치기와 SQLite 객체 열기, 전환 뒤 열린 터미널 유지 및 개수 표시를 확인합니다.
- `tests/database-folders-smoke.cjs`와 `crates/stackport-core/tests/database_folders.rs`에서 8가지 연결 유형의 혼합 배치, 하위 폴더와 검색, 재시작, 프로젝트 복제, 삭제 후 연결 보존 및 v33 이관을 확인합니다.
- `tests/database-picker-smoke.cjs`는 한글·포트 검색, 방향키 이동과 입력기 조합 중 Enter 처리, 8개 등록 양식의 첫 포커스와 좁은 창 배치, MySQL 인증서 입력과 저장을 확인합니다. `tests/database-explorer-filter-smoke.cjs`는 중첩 폴더에서 엔진·환경·검색어 조합, 조건 밖 선택 해제, 프로젝트 전환을 검증합니다.
- 각 검사는 별도 데이터 폴더를 쓰는 새 Windows 앱에서 실행합니다. `tests/desktop-smoke.cjs`에서 등록·복제·내보내기·가져오기만 검사하려면 `STACKPORT_DATABASE_EXPLORER_ONLY=1`로 실행하고 `STACKPORT_TEST_DATABASE`를 테스트 루트 바로 아래의 새 `explorer.sqlite` 경로로 지정합니다. 검증용 SQLite 파일은 테스트가 생성합니다.
- `crates/stackport-core/tests/workspace_resume.rs` 및 `tests/workspace-resume-smoke.cjs`에서 배치 저장 충돌, 손상 시 이전 설정 복원, 보관된 프로젝트와 삭제된 연결 제외, 새 Windows 프로세스에서 선택된 DB 탭·고정·순서·4분할 복원과 수동 접속을 검사합니다. Windows 테스트는 `STACKPORT_RESUME_PHASE=write`로 먼저 실행한 뒤, 같은 `STACKPORT_DATA_DIR`과 새 WebView2 프로필로 앱을 시작해 `STACKPORT_RESUME_PHASE=read`로 실행합니다. 쓰기 단계는 격리된 앱의 `STACKPORT_TEST_WINDOW_PID`가 필요합니다.
- `tests/terminal-smoke.cjs`에서 격리된 Windows 앱의 PowerShell·CMD와 한글 입력·24비트 색상 출력, 탭별 스크롤백 검색, 비활성 탭의 새 출력 표시와 확인, 탭 전환·키보드 이동과 창 종료 확인을 검사합니다. 실제 IME 조합 입력과 스크린 리더 사용성은 별도 검증이 필요합니다.
- `tests/terminal-highlights-smoke.cjs`는 격리된 Windows 앱에서 정규식 검증, 강조 색상, 탭 이동, 검색과 강조의 동시 사용, 창 크기를 복원한 뒤 스크롤백 검색, 실제 웹 주소 클릭과 취소를 검사합니다. 시스템 클립보드나 외부 브라우저는 사용하지 않습니다.
- `tests/terminal-clipboard.cjs`는 같은 검사에서 테스트용 클립보드로 선택 복사, 검색 시 클립보드 유지, 우클릭 및 키보드 붙여넣기, 취소·초점 이탈·지연 전송, 확인 후 내용 변경과 늦은 읽기 결과를 확인합니다. 시스템 클립보드의 실제 접근 권한은 검사하지 않습니다.
- `tests/ssh-terminal-settings.cjs`와 `tests/terminal-ssh-input.cjs`는 로컬 SSH 서버에서 운영 환경·비밀값 확인 및 취소 시 입력 차단, 창 본문에 비밀값 미노출, 변경 전후 키 입력 바이트, 대체 화면에서의 커서 모드, VT200과 SGR 우클릭 보고, 일반 화면 복귀를 확인합니다.
- `tests/terminal-interactive-smoke.cjs`는 Windows 앱과 검사 프로세스 양쪽에 같은 임시 `STACKPORT_TEST_ROOT`를 설정한 뒤 실행합니다. Git for Windows의 `C:\Program Files\Git\usr\bin`에 있는 Vim, less, nano가 필요합니다. 240줄짜리 임시 문서에서 Vim 편집·저장, less 검색과 nano 읽기 전용 탐색을 확인합니다. 각 프로그램에서 창 크기를 바꿔 표시 행 수와 화면 경계를 측정하고, 종료한 뒤 CMD로 돌아와 명령을 실행합니다. top, tmux, screen의 실사용 검증은 남아 있습니다.
- `crates/stackport-core/tests/terminal_snippets.rs`와 `tests/terminal-snippets.test.mjs`는 저장소 이전, 범위·동시 편집, 변수 처리와 JSON을 검사합니다. `tests/terminal-snippets-smoke.cjs`는 격리 앱과 테스트 프로세스에 같은 `STACKPORT_TEST_ROOT`를 설정하고 실행합니다. CMD에서 직접 Enter를 누르기 전까지 입력을 이어 쓸 수 있는지 확인합니다. `tests/ssh-terminal-settings.cjs`는 `tests/terminal-ssh-snippets.cjs`를 호출해 로컬 SSH 서버에서 PROD 승인과 취소, 전체 화면 전환, 민감한 값 가림, 한글 바이트를 검사합니다.
- `tests/terminal-history.test.mjs`와 `tests/terminal-history-capture.test.mjs`는 프로필 격리·보존 한도·가림, 화면 줄바꿈과 입력 제외 조건을 검사합니다. `tests/terminal-history-smoke.cjs`는 격리된 Windows 앱에서 CMD·PowerShell 수집과 검색, 재사용, 삭제를 검사합니다. `tests/ssh-terminal-settings.cjs`가 호출하는 `tests/terminal-ssh-history.cjs`는 같은 호스트의 SSH 프로필 분리, 화면에 표시되지 않은 응답 제외, Windows-1252 재입력을 검사합니다.
- `tests/terminal-broadcast.test.mjs`와 `tests/terminal-input-queue.test.mjs`는 대상 변경, 중복 전송, 확인 문구와 입력 순서를 검사합니다. `tests/terminal-broadcast-smoke.cjs`는 Windows 앱의 CMD·PowerShell 동시 입력과 미선택 탭, 좁은 화면을 확인합니다. `tests/ssh-terminal-settings.cjs`에서 실행하는 `tests/terminal-ssh-broadcast.cjs`는 가상 그룹, 운영 확인, 암호 질문이 나타난 뒤 전체 차단, Enter 전송 여부와 인코딩별 수신 바이트를 검사합니다.
- `tests/terminal-batch.test.mjs`는 SSH 일괄 실행 검토와 재사용 차단을 검사합니다. 코어의 `terminal::batch` 테스트는 종료 코드와 채널 닫힘, 출력 상한, 인코딩, 중단·시간 초과를 검사합니다. `tests/terminal-ssh-batch.cjs`와 `tests/terminal-ssh-batch-group.cjs`는 로컬 SSH 서버를 사용하는 Windows 앱에서 호스트별 실행 결과, 실패 필터, 기존 셸과 SFTP 유지 여부를 검사합니다.
- `crates/stackport-core/tests/terminal_macros.rs`는 이전 버전에서의 업그레이드와 저장·충돌·민감 정보 처리를 검사합니다. `tests/terminal-macros.test.mjs`는 검토와 출력 판별을, `tests/terminal-macros-smoke.cjs`는 Windows CMD 녹화·편집·다른 탭 재생을 검사합니다. `tests/terminal-ssh-macros.cjs`는 로컬 SSH 서버에서 실제 입력 바이트, 운영 환경 확인, 오류·시간 초과·중지·저장본 변경 후 추가 전송 차단을 검사합니다.
- `crates/stackport-core/tests/terminal_startup.rs`에서 CMD·PowerShell의 인용 부호, 한글 출력, 종료 코드와 세션 정리를 확인합니다. `tests/terminal-startup.test.mjs`와 `tests/terminal-startup-smoke.cjs`에서 한 번만 실행하는 검토 절차, 탭 유지·자동 닫기, 복원 시 재실행 방지와 비저장을 검사합니다.
- `crates/stackport-core/tests/local_terminal.rs`와 `tests/local-terminal.test.mjs`에서 로컬 셸 실행, 경로 변환, 입력 제한과 탭별 환경 격리를 확인합니다. `tests/local-terminal-smoke.cjs`에는 Git for Windows가 필요합니다. `tests/local-folder-terminal-smoke.cjs`에서 파일 탐색의 경로 초안과 현재 목록을 구분하고 단일·분할 화면에서 취소한 뒤 실제 PowerShell 작업 폴더를 확인합니다.
- `tests/quick-terminal.test.mjs`와 `src-tauri/src/quick_terminal.rs`에서 팝업 전환과 모니터 영역 계산을 검사합니다. `tests/quick-terminal-smoke.cjs`는 Windows에서 창 위치·크기·항상 위 상태와 분할 배치 복원, CMD 세션 유지, 트레이 메뉴 이벤트 처리와 테마를 검사합니다. `STACKPORT_SFTP_POPUP_ONLY=1`로 `tests/sftp-smoke.cjs`를 실행하면 로컬 SSH 서버에서 팝업 파일 패널을 접고 복원해도 인증과 SFTP 채널 요청이 반복되지 않는지 확인합니다.
- `tests/grid-search.test.mjs`와 `tests/grid-replace.test.mjs`는 범위 제한, 워커 취소, 유니코드와 치환 결과 크기를 검사합니다. `tests/grid-search-smoke.cjs`는 Windows 앱에서 한글 검색, 선택 행, 행·열 이동, 시간 초과 후 복구와 페이지 전환을 검사합니다. `tests/grid-clipboard-smoke.cjs`는 PostgreSQL 선택 행 검색과 편집 취소, SQLite 저장 전후 실제 값을 비교합니다.
- `tests/database-search-request.test.mjs`는 조회 등록 전 중단, 재시도 및 지연된 응답 처리를 검사합니다. `tests/sqlite-foreign-key-smoke.cjs`는 Windows에서 복합 외래 키의 정확한 입력, 여러 행 편집, 행 추가와 운영 환경 확인을 검사합니다. PostgreSQL은 `STACKPORT_GRID_CLIPBOARD_ONLY=1`로 `tests/postgres-smoke.cjs`를 실행하고 MySQL·MariaDB는 `STACKPORT_MYSQL_FK_ONLY=1`로 `tests/mysql-smoke.cjs`를 실행합니다. 임시 서버에서 조회 권한을 회수한 경우와 재부여한 경우를 모두 확인합니다.
- `tests/relation-navigation.test.mjs`는 표시 순서와 무관한 참조 키 매핑과 탭 재사용을, `tests/sqlite-relations-smoke.cjs`는 Windows에서 양방향 탐색·탭 전환·새로 고침과 미적용 필터 보존을 확인합니다. 위 PostgreSQL과 MySQL·MariaDB 실행 범위에는 읽기 전용 연결, 복합 키, 참조 대상 변경과 권한 확인도 포함됩니다.
- `tests/database-value-search-smoke.cjs`는 SQLite의 페이지 밖 행 이동, 큰 셀 제외, 중단 후 재검색과 좁은 창을 확인합니다. `STACKPORT_GRID_CLIPBOARD_ONLY=1`로 `tests/postgres-smoke.cjs`를 실행하면 PostgreSQL 잠금·행 수준 보안·상속 결과와 기본 키 필터를 확인합니다. `STACKPORT_MYSQL_SEARCH_ONLY=1`로 `tests/mysql-smoke.cjs`를 실행하면 MySQL 또는 MariaDB에서 권한, 복합 키, JSON, 리터럴 검색과 테이블 이동을 확인합니다.
- `tests/relational-value-search-smoke.cjs`는 격리한 Windows 앱에서 SQL Server·Oracle·Snowflake의 닫힌 연결 거부를 확인합니다. 이어서 로컬 모의 응답으로 검색과 참조 탐색 중단·재시도, 부모·자식 탭 이동, 같은 테이블의 연속 행 이동, 다른 스키마의 동명 테이블, 좁은 창을 검증합니다. Snowflake Rust 테스트는 로컬 TLS 서버로 요청 바인딩과 취소, 복합 키 매핑, 접근 권한 변경 및 메타데이터 페이지 경계를 확인합니다.
- 실서버 검증에는 각 엔진의 전용 테스트 환경이 필요합니다. `tests/sql-server-smoke.cjs`와 `tests/oracle-smoke.cjs`에 복합 키 조회 및 권한 시나리오가 있습니다. `tests/snowflake-smoke.cjs`에 `STACKPORT_SNOWFLAKE_TEST_PARENT=스키마.테이블`을 지정하면 첫 행부터 해당 부모 테이블을 거쳐 자식으로 돌아오는 경로도 확인합니다.
- 실서버 검증에는 `tests/sql-server-smoke.cjs`와 `tests/oracle-smoke.cjs`의 전용 테스트 DB가 필요합니다. `tests/snowflake-smoke.cjs`는 대상 테이블에 있는 열과 값을 `STACKPORT_SNOWFLAKE_TEST_SEARCH_COLUMN`, `STACKPORT_SNOWFLAKE_TEST_SEARCH_VALUE`에 모두 지정한 경우에만 데이터 검색을 실행합니다. 세 엔진의 실서버 검색 검증은 아직 완료하지 않았습니다.
- `tests/grid-statistics.test.mjs`와 `tests/database-stat-cell.test.mjs`는 원본 타입, 큰 수와 소수, 구간 경계와 열 관계를 검사합니다. `tests/grid-statistics-smoke.cjs`는 격리된 Windows 앱에서 SQLite 150행을 만들고 편집 중인 필터와 적용한 필터, 선택 행과 페이지, 중복 열 이름, 좁은 화면과 다크 모드를 검사합니다. `crates/stackport-core/tests/sqlite_column_statistics.rs`는 조회 중단과 자원 한도, 뷰, 정수와 실수, 바이너리, 잘못된 입력을 검사합니다.
- `tests/workspace-shortcuts.test.mjs`는 조합 충돌, 예약 키, IME 및 설정 복구를 검사합니다. `tests/keyboard-shortcuts-smoke.cjs`는 Windows에서 단축키 검색·변경·복원과 두 CMD 탭의 전환을 검사합니다. `tests/keyboard-shortcuts-sql.cjs`는 임시 SQLite 연결 두 개로 미저장 SQL 문서를 열고 분할 화면에서 터미널과 편집기의 단축키가 서로 영향을 주지 않는지 검사합니다.
- `tests/quick-terminal-tray.cjs`는 테스트 폴더에 복사한 실행 파일의 경로와 PID를 `STACKPORT_TEST_APP_EXE`와 `STACKPORT_TEST_WINDOW_PID`에 지정한 뒤 별도 앱에서 실행합니다. `STACKPORT_TEST_REGISTER_SHORTCUT=1`이면 전역 키를 임시 등록하고 해제합니다. 실제 키 입력은 보내지 않습니다. 테스트 창이 숨겨진 상태로 끝나므로 실행한 테스트 프로세스를 정리하세요.
- `crates/stackport-core/tests/terminal_output.rs`와 `tests/terminal-smoke.cjs`에서 터미널 TXT/ANSI 내보내기의 UTF-8, 화면 줄바꿈 복원, 한글·색상·스크롤백, 탭 범위, 파일 크기 제한과 기존 파일 보존을 검사합니다.
- `tests/terminal-time-log.test.mjs`와 `tests/terminal-log-mask.test.mjs`에서 메모리 한도, 민감한 줄과 여러 줄 키 제외, ConPTY 커서 이동을 확인합니다. `tests/terminal-output-smoke.cjs`는 별도의 Windows 테스트 앱에서 CMD·PowerShell 시간 로그, 중지·재개와 셸 종료 시 자동 중지, 기존 파일 보호, 인쇄 미리보기와 WebView2 PDF 페이지 생성을 검사합니다. 실제 프린터는 사용하지 않습니다. `STACKPORT_SSH_SETTINGS_ONLY=1`로 `tests/sftp-smoke.cjs`를 실행하면 `tests/ssh-terminal-settings.cjs`에서 Windows-949로 받은 한글 기록과 대체 화면·민감한 줄 제외도 검사합니다.
- `tests/terminal-output-folder-smoke.cjs`는 별도 앱과 WebView2 프로필에서 Windows 폴더 선택·취소, 새로고침 후 설정 유지, 긴 경로의 파일명 표시, 기본값 복원, LOG·ZIP 저장을 확인합니다. `STACKPORT_TEST_ROOT` 아래에 복사한 `stackport.exe`의 절대 경로와 PID를 `STACKPORT_TEST_APP_EXE`, `STACKPORT_TEST_WINDOW_PID`에 지정합니다. `tests/terminal-smoke.cjs`의 클립보드 검사는 가상 클립보드로 일반 한 줄의 확인·취소, 확인창에서 한 번만 바꾼 지연, 입력 기본값 복원을 검증합니다.
- `tests/terminal-grid-smoke.cjs`는 별도 Windows 앱에서 CMD 탭 다섯 개를 열어 분할선 조절, 영역 교체, 확대·복귀, 개별 입력과 네 탭 동시 입력, 종료 후 배치를 검증합니다. `tests/terminal-grid-resume-smoke.cjs`는 같은 테스트 폴더에서 앱을 두 번 실행하고 각 PID와 `STACKPORT_THEME_PHASE=write`, `read`를 순서대로 지정합니다. 복원 시 셸이 시작되지 않는지와 사용자가 연 영역만 새 프로세스를 갖는지 확인합니다. `STACKPORT_SSH_GRID_ONLY=1`로 `tests/sftp-smoke.cjs`를 실행하면 같은 로컬 SSH 서버에 두 번 접속해 SFTP 경로와 입력을 구분하고, 두 소켓을 차례로 끊어 활성 영역과 이전 출력 보존을 검사합니다.
- `tests/terminal-detach-smoke.cjs`에는 격리한 실행 파일의 경로와 PID를 `STACKPORT_TEST_APP_EXE`, `STACKPORT_TEST_WINDOW_PID`로 지정합니다. 서로 다른 CMD 탭의 입력과 스크롤백, 붙여넣기 취소, 권한 제한, 전체 화면, 크기 조절, 양쪽 복귀 버튼과 Windows 창 닫기를 검사합니다. SSH 분할 테스트에 `STACKPORT_SSH_DETACH=1`을 추가하면 분리 중 장치 응답과 명령이 한 번씩 전달되는지, SFTP 연결이 유지되는지, 재연결 후 이전 창의 입력이 차단되는지 검사합니다.
- `tests/terminal-recording-smoke.cjs`에서 새 ZIP의 두 파일을 읽어 화면과 바이트 단위로 비교하고 저장 실패 후 재시도와 탭 종료 경고를 확인합니다. 같은 SSH 설정 검사에서 `tests/terminal-ssh-recording.cjs`로 입력 이벤트만 있는 경우와 지연된 명령 표시, 암호 입력, 대체 화면을 확인합니다.
- `tests/ssh-smoke.cjs`: 루프백 SSH 서버에서 DNS·TCP 진단, 지문 대조, 암호 로그인, 대화형 인증의 서버 안내·다중 프롬프트·표시 정책, 인증 실패 제한, 키 변경 차단과 교체, 운영 연결 확인 및 신뢰 기록을 검사합니다.
- `tests/ssh-key-smoke.cjs`: 합성 RSA 키와 루프백 SSH 서버에서 다중 키, 중복 경로 차단, 암호화 키의 암호 입력, 지정 키 실패 시 암호 인증 차단, 저장된 운영 연결 및 자격 증명 비저장을 검사합니다.
- `tests/ssh-profile-exchange-smoke.cjs`: 격리된 앱에서 선택 내보내기, 덮어쓰기 방지, 파일 변경 후 재확인, 선택 가져오기와 작업 기록을 검사합니다.
- `npm run build`: 프런트엔드 타입 검사와 배포용 번들 생성.
- `cargo check --manifest-path src-tauri/Cargo.toml`: 네이티브 명령과 Tauri 호스트 컴파일 검사.

이 검사는 원격 프로토콜이나 명세의 전체 E2E 수용 테스트를 대체하지 않습니다. 서명된 설치 파일, 실제 원격 서버, 장애 복구, 다중 OS, 접근성 및 보안 경계 전체에 대한 검증이 추가로 필요합니다.

GitHub Actions의 Windows 릴리즈 작업은 `main` 푸시와 수동 실행마다 빌드·테스트 후 SemVer 태그, 실행 파일과 SHA-256 체크섬을 게시합니다. 버전 계산과 파일 반영은 `tools/release-version.mjs`에서 수행하며 `tests/release-version.test.mjs`가 버전 증가, 실제 Git 태그와 재시도 충돌을 검사합니다. 실행들은 최대 100개까지 대기열에 보관하고 순서대로 처리합니다. 한 실행의 실패는 릴리즈를 게시하지 않으며 실패 지점에 따라 같은 실행의 태그나 초안이 남을 수 있습니다. 재시도 시 해당 실행이 만든 태그·초안만 이어서 사용하고 기존 파일이 다르면 덮어쓰지 않습니다. 자동으로 `main`을 수정하지 않으므로 소스의 버전 필드는 기준 버전이며 EXE에는 해당 실행에서 계산한 릴리즈 버전을 적용합니다.

## SSH 연결 교환 형식

현재 형식은 UTF-8 JSON이며 `format`은 `stackport.ssh-profiles`, `version`은 숫자 `1`입니다. 파일 하나에 연결을 1~200개, 최대 1 MiB까지 담습니다. 각 연결은 `name`, `host`, `port`, `username`, `environment`만 포함하며 `environment`는 `DEV`, `STAGING`, `PROD` 중 하나입니다. 알 수 없는 필드와 지원하지 않는 버전은 거절합니다. 예를 들면 다음과 같습니다.

```json
{
  "format": "stackport.ssh-profiles",
  "version": 1,
  "profiles": [
    { "name": "개발 서버", "host": "server.example.com", "port": 22, "username": "alice", "environment": "DEV" }
  ]
}
```

자격 증명, 프로젝트 ID, 연결 ID, 호스트 키 신뢰 정보는 교환하지 않습니다. 가져온 서버의 키가 이 장치에 신뢰되어 있지 않으면 처음 접속할 때 별도로 확인해야 합니다. 파일은 암호화되지 않으며 호스트와 사용자 이름이 포함됩니다.

## 연결 복제

탐색기에서 데이터베이스·SSH 연결의 복제 버튼을 누르면 새 이름과 원본 설정이 채워집니다. 이름, 환경과 엔진별 설정을 확인한 뒤 같은 프로젝트에 새 연결로 저장합니다. SQLite는 선택한 파일 경로를 연결 정의에 저장합니다. 암호와 토큰은 새 연결을 열 때 입력합니다. 복제를 저장하면 현재 작업 화면과 세션으로 돌아갑니다.

## 데이터베이스 연결 교환 형식

탐색기의 데이터베이스 그룹에서 여러 엔진의 연결을 골라 JSON으로 내보낼 수 있습니다. 가져오기에서 파일을 미리 확인하고 필요한 연결만 선택합니다. 가져올 이름을 바꿀 수 있으며, 중복 이름으로 인해 하나라도 저장에 실패하면 선택한 연결을 모두 되돌립니다. 저장을 마치면 현재 프로젝트의 연결 목록을 새로 읽습니다.

UTF-8 JSON 형식 이름은 `stackport.database-profiles`이며 `version`은 숫자 `1`입니다. 파일 하나에 연결을 1~200개, 최대 1 MiB까지 담습니다. `connection.engine`의 값은 `sqlite`, `postgres`, `mysql`, `redis`, `mongodb`, `sql_server`, `oracle`, `snowflake`입니다. `mysql`은 MySQL과 MariaDB에 공통으로 쓰입니다. `connection.settings`에는 엔진별 이름, 환경과 접속 설정을 넣습니다. 다음 예시는 사용자 지정 CA를 쓰는 PostgreSQL 연결과 SQLite 정의를 함께 내보낸 파일입니다.

~~~json
{
  "format": "stackport.database-profiles",
  "version": 1,
  "profiles": [
    {
      "connection": {
        "engine": "postgres",
        "settings": {
          "name": "보고서",
          "host": "db.example.com",
          "port": 5432,
          "database": "reports",
          "username": "reader",
          "environment": "STAGING"
        }
      },
      "local_requirements": { "ca_certificate": true, "client_identity": false }
    },
    {
      "connection": {
        "engine": "sqlite",
        "settings": { "name": "분석 자료", "file_name": "reports.sqlite", "environment": "DEV" }
      },
      "local_requirements": { "ca_certificate": false, "client_identity": false }
    }
  ]
}
~~~

`local_requirements`의 각 플래그 기본값은 `false`입니다. 사용자 지정 CA나 MySQL 클라이언트 인증이 필요한 연결은 가져오는 장치에서 인증서와 키 파일을 선택해야 합니다. SQLite 정의에는 원래 파일 이름만 들어가며, 가져올 때 실제 DB 파일을 선택합니다. 암호와 토큰은 접속할 때 입력합니다. 앱은 내보낸 JSON에 로컬 인증서 경로와 연결 ID를 기록하지 않으며, JSON에 포함된 인증서 경로를 거부합니다.

내보내기는 현재 연결 버전을 확인한 뒤 새 파일을 만들고, 가져오기는 미리보기 당시의 SHA-256과 파일을 비교한 뒤 선택 항목을 하나의 트랜잭션으로 등록합니다. 작업 기록에는 가져오기·내보내기 건수와 결과를 남깁니다. `crates/stackport-core/tests/database_exchange.rs`에서 엔진별 설정 왕복과 선택·충돌·파일 검증을, `tests/desktop-smoke.cjs`에서 Windows 탐색기의 선택과 가져온 연결 표시를 검사합니다.

### Windows 데스크톱 E2E 실행

테스트는 디버깅 포트를 열고 테스트 DB와 로컬 셸을 사용하므로 테스트용 앱 데이터, WebView 및 사용자 프로필만 사용해야 합니다. 기존 사용자의 앱이나 데이터를 대상으로 실행하지 마세요. 아래 환경 변수는 테스트 전용 PowerShell 창에서 설정하고, 테스트 후 그 창을 닫으세요. Playwright Node 패키지와 Python이 별도로 필요합니다(예: `npm install --no-save playwright`). Node 모듈 경로는 `STACKPORT_PLAYWRIGHT_PATH`, Python 실행 파일은 `STACKPORT_TEST_PYTHON`으로 지정할 수 있습니다.

```powershell
$testRoot = Join-Path $env:TEMP ('stackport-e2e-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $testRoot | Out-Null
$env:STACKPORT_TEST_DATABASE = Join-Path $testRoot 'fixture.sqlite'
python tests/create_desktop_fixture.py $env:STACKPORT_TEST_DATABASE
npm run build
cargo build --features custom-protocol --manifest-path src-tauri/Cargo.toml
$env:STACKPORT_DATA_DIR = Join-Path $testRoot 'workspace'
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $testRoot 'webview'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9331 --disable-background-networking'
$env:USERPROFILE = Join-Path $testRoot 'profile'
$env:HOME = $env:USERPROFILE
$env:HISTFILE = Join-Path $env:HOME 'history'
$env:APPDATA = Join-Path $env:USERPROFILE 'AppData\Roaming'
$env:LOCALAPPDATA = Join-Path $env:USERPROFILE 'AppData\Local'
$env:TEMP = Join-Path $env:LOCALAPPDATA 'Temp'
$env:TMP = $env:TEMP
New-Item -ItemType Directory -Force -Path $env:APPDATA, $env:LOCALAPPDATA, $env:TEMP | Out-Null
Write-Output $testRoot
& '.\src-tauri\target\debug\stackport.exe'
```

앱이 열리면 다른 터미널에서 위에 출력된 테스트 폴더를 사용해 다음을 실행합니다.

```powershell
$env:STACKPORT_TEST_DATABASE = '<출력된 테스트 폴더>\fixture.sqlite'
node tests/desktop-smoke.cjs
```

MongoDB 검사는 `tests/mongo-smoke.cjs`를 사용합니다. `STACKPORT_CDP_URL`에 격리 앱의 디버깅 주소, `STACKPORT_TEST_ROOT`에 빈 테스트 폴더, `STACKPORT_MONGO_BIN`에 Windows ZIP에서 꺼낸 `mongod.exe`의 절대 경로를 지정합니다. `STACKPORT_TEST_PYTHON`으로 PyMongo가 설치된 Python을 실행해 임시 서버의 문서와 제한 계정을 만듭니다. `STACKPORT_TEST_OPENSSL`은 테스트용 TLS 인증서 생성에 사용합니다. `STACKPORT_MONGO_TOOLS_BIN`에 공식 데이터베이스 도구 폴더의 절대 경로를 지정하면 아카이브 백업·복원도 검사합니다.

`STACKPORT_MONGO_MONITOR_ONLY=1`로 실행하면 임시 MongoDB 8.0.38 서버에서만 프로파일러를 잠시 켜고 예제 기록 60건을 만듭니다. 수집을 끈 뒤 계정별 권한과 최근 50건, 자동 새로 고침, 단독 서버의 별도 클라이언트 두 개에서 실제 조회 중단, 자연 종료한 명령 및 다른 세션의 승인 거부를 검사합니다. `STACKPORT_MONGO_REPLICA=1`도 지정하면 단일 노드 복제 세트에서 취소가 제한되고 `readPreference=secondary`를 사용한 연결의 모니터도 주 노드에서 정보를 읽는지 확인합니다. 여러 노드 간 장애 조치와 샤드 구성은 검증하지 않았습니다.

Windows의 MongoDB 8.0.38에서 제한 계정의 데이터베이스 범위, TLS 호스트 이름 검증, 운영 환경 확인, 컬렉션·뷰·인덱스 탐색, BSON 타입 보존과 문서 필터·표시 필드·정렬·페이지를 확인했습니다. 문서 편집은 네 가지 변경, 표시 필드를 제한한 조회에서 전체 문서 편집, 쓰기 권한 확인, BSON 타입만 바뀐 원본과 같은 이름으로 다시 생성한 컬렉션의 변경 거절을 검사합니다. 스키마 분석은 같은 계정에서 배열 내부 유형의 문서별 집계, 점이 포함된 필드와 중첩 경로 구분, 크기 초과 문서 제외, 권한 범위와 뷰를 검사합니다. 집계는 단계 이동과 비활성화의 결과 차이, 중간 및 전체 미리보기, 프로젝트 저장·다시 열기·JSON 교환, 중첩 쓰기 단계 차단을 검사합니다. 레플리카 세트와 Atlas의 DNS SRV 접속은 실서버 검증이 남았습니다.

SQL Server 검사는 `tests/sql-server-smoke.cjs`를 사용합니다. `STACKPORT_SQL_SERVER_PORT`에 루프백 테스트 인스턴스의 TCP 포트, `STACKPORT_SQL_SERVER_CA`에 PEM CA 경로, `STACKPORT_SQL_SERVER_SA_PASSWORD`에 테스트 인스턴스의 관리자 암호를 지정합니다. 스크립트는 Node의 `tedious` 패키지로 실행마다 별도 데이터베이스, 테이블·뷰와 제한 계정을 생성합니다. 패키지 경로는 `STACKPORT_TEDIOUS_PATH`로 지정할 수 있습니다. 격리 인스턴스에서 검사하고, 앱의 디버깅 주소는 `STACKPORT_CDP_URL`에 지정합니다.

서버가 TDS 8.0을 제공하면 `STACKPORT_SQL_SERVER_TEST_STRICT=1`을 지정해 엄격한 TLS 연결도 검사합니다.

`STACKPORT_SQL_SERVER_FILE_ONLY=1`은 Windows 앱에서 큰 UTF-16 SQL 파일, 반복 배치와 수동 인코딩, 시작 전 재시도, 부분 커밋, 취소와 감사 기록을 확인합니다.

격리 서버의 쓰기 가능한 백업 폴더를 `STACKPORT_SQL_SERVER_BACKUP_DIR`로 지정하면 백업·검증·앱 복원을 검사합니다. `STACKPORT_SQL_SERVER_BACKUP_ONLY=1`은 이 흐름만 실행합니다. 제한 계정의 권한, 기존 백업 세트 보존, 운영 확인, 체크섬 및 판독 검증, 검토 이후 생긴 DB·파일 이름 충돌을 확인합니다. Windows 저장 암호로 예약과 즉시 실행을 검증하고, 예약 파일을 새 DB로 복원한 뒤 온라인 상태와 파일 경로, 행 수·큰 정수·바이너리를 비교합니다.

SQL Server 2022 CU28과 2025 CU11에서 Windows 앱의 SQL 로그인, 필수 TLS와 인증서·호스트 이름 검증, 제한 계정의 스키마·테이블·뷰, 열 타입, 복합 기본 키 페이징, 큰 정수·소수·HEX·유니코드 보존을 확인했습니다. 2025 CU11에서는 TDS 8.0 엄격한 TLS 연결과 미등록 CA 차단도 확인했습니다. Windows 통합 인증은 도메인 환경에서의 실서버 확인이 남았습니다.

SQL Server 2022와 Oracle Database 26ai Free의 Windows 검사에서 큰 소수와 시각 조건, 문자열 포함, 여러 열·NULL 정렬, 조건이 적용된 페이지 이동과 저장된 조건의 재적용을 확인합니다.

같은 검사에서 두 스키마에 있는 동명 객체, 권한이 없는 객체 제외, 열 검색의 리터럴 `%_`, 검색 결과에서 키보드로 열 구조 이동, Escape로 검색 버튼에 포커스 복귀를 확인합니다. SQL Server의 열 이름 검색은 한 객체에 일치하는 열이 여러 개여도 한 건으로 표시하고, 51개 결과의 두 페이지를 검사합니다.

SQL Server 구조 검사는 내림차순 복합 기본 키, 포함 열과 필터가 있는 인덱스, 컬럼스토어 열의 정렬 방향 생략, 비활성 인덱스·고유 키·CHECK, DEFAULT, 51개 제약조건의 두 페이지를 확인합니다. 교차 스키마·자기 참조 외래 키, 접근할 수 없는 참조 대상 가림, 키보드로 부모·자식 테이블에 오가는 동작도 확인합니다.

정의 SQL 검사는 SQL Server 뷰의 권한 제한·암호화, Oracle의 소유 객체 정의와 타 스키마 메타데이터 제한, 두 엔진에서의 원문 복사 및 UTF-8 파일 저장을 확인합니다.

SQL Server 테이블 검사는 사용자 정의 타입, XML 스키마 모음, 한글·대괄호 이름, IDENTITY, 계산 열, 마스킹, 포함 열과 필터, 비활성 인덱스와 제약조건을 포함합니다. Windows 앱에서 저장한 스크립트를 동일 의존성이 있는 별도 데이터베이스에 실행하고, 재생성한 테이블의 SQL을 다시 읽어 원본 스크립트와 비교합니다.

Oracle 검사는 `tests/oracle-smoke.cjs`를 사용합니다. `STACKPORT_ORACLE_PORT`와 `STACKPORT_ORACLE_TCPS_PORT`에 시험용 루프백 TCP·TCPS 포트, `STACKPORT_ORACLE_CA`에 `localhost` 서버 인증서의 PEM CA 경로, `STACKPORT_ORACLE_SYS_PASSWORD`에 폐기 가능한 인스턴스의 관리자 암호를 지정합니다. `STACKPORT_ORACLE_SERVICE` 기본값은 `FREEPDB1`입니다. `STACKPORT_TEST_PYTHON`으로 지정한 Python에 `oracledb`가 필요하며, 실행할 때마다 별도 테이블스페이스와 제한 계정을 생성합니다.

Oracle 관계도 시험 데이터는 복합 참조, 다른 스키마에서 들어오는 참조와 조회 권한이 없는 참조 대상, IDENTITY, 기본값·주석과 일반 인덱스를 포함합니다. `STACKPORT_ORACLE_TEST_MOCK_BIND_EDITOR=1`로 서버 응답을 대체하면 Windows 앱에서 범위 전환, 미검증·비활성 표시, 분석, SVG 저장과 테이블 이동을 검사합니다. 같은 테스트에서 모델을 저장하고 실제 DDL 생성기를 통해 인덱스, IDENTITY, 대체 인용 기본값과 스키마 간 외래 키가 출력되는지 확인합니다.

Oracle AI Database 26ai Free 23.26.4.0.0에서 Windows 앱의 서비스 이름·SID 로그인, 네이티브 TCPS와 인증서·호스트 이름 검증, 제한 계정의 스키마·테이블·뷰·구체화 뷰, NUMBER·유니코드·RAW·LOB 표시와 복합 기본 키 페이징을 확인했습니다.

시험용 CDB에 SID로 연결할 수 있으면 `STACKPORT_ORACLE_TEST_SID`를 지정해 SID 로그인도 확인합니다. TCP로 필터·정렬 등 데이터 탐색만 검증하는 환경에서는 `STACKPORT_ORACLE_TEST_TCP_ONLY=1`로 TCPS 검사를 생략할 수 있습니다.

격리 Oracle 서버가 쓸 수 있는 폴더를 `STACKPORT_ORACLE_PUMP_DIRECTORY_PATH`에 지정하면 Data Pump 검사를 실행합니다. 테스트는 권한이 다른 계정과 Oracle 디렉터리를 생성해 운영 확인, 기존 파일 보존, 진행 중인 서버 작업의 중단, 세 가지 백업과 가져오기 방식을 검사합니다. 서버가 체크섬을 지원하면 예약·즉시 백업과 검증을 거친 덤프를 별도 스키마로 복원합니다. `STACKPORT_ORACLE_TEST_CHECKSUM=1`을 지정하면 이 경로를 필수로 검사합니다. 검토 후 변경한 원본 덤프와 대상 객체를 차단하고, 기존 행의 보존과 새 객체의 테이블스페이스·행 수·38자리 숫자·RAW·유니코드를 대조합니다.

Snowflake는 격리된 HTTPS 서버에서 인증 헤더, 인증서 검증, 상태 확인, gzip 분할 응답, 진행 중 조회 취소, 완전한 객체 경로가 지정된 정의 SQL 응답과 크기 제한을 검증합니다. 코어 테스트에서 정밀 소수와 문자열 필터의 바인딩, 정렬과 행 제한의 적용 순서, 스키마·객체·열 검색 SQL과 값 바인딩을 확인합니다. Windows 공통 탐색기 검사에서는 연결 등록과 검색, PAT·OAuth 입력 화면을 확인합니다.

실제 계정에 대한 Windows 검사는 `tests/snowflake-smoke.cjs`를 사용합니다. 시험용 계정의 `STACKPORT_SNOWFLAKE_TEST_ACCOUNT`, `STACKPORT_SNOWFLAKE_TEST_DATABASE`, `STACKPORT_SNOWFLAKE_TEST_SCHEMA`, `STACKPORT_SNOWFLAKE_TEST_OBJECT`, `STACKPORT_SNOWFLAKE_TEST_TOKEN`을 지정합니다. 객체에는 미리보기에 사용할 행이 한 개 이상 있어야 합니다. 필요하면 `STACKPORT_SNOWFLAKE_TEST_WAREHOUSE`, `STACKPORT_SNOWFLAKE_TEST_ROLE`, OAuth 사용 시 `STACKPORT_SNOWFLAKE_TEST_AUTH=oauth`를 지정합니다. 현재 역할에 객체 정의가 공개된 경우 `STACKPORT_SNOWFLAKE_TEST_DEFINITION=1`로 원문 복사와 파일 저장을 검증합니다. 소량의 시험 데이터로 `STACKPORT_SNOWFLAKE_TEST_EXPORT=1`을 설정하면 전체 결과의 JSON 저장도 검증합니다. 격리된 Windows 앱의 디버깅 주소는 `STACKPORT_CDP_URL`로 지정합니다.

MySQL 계열 E2E는 `tests/mysql-smoke.cjs`를 사용합니다. `STACKPORT_TEST_ROOT`에 빈 테스트 폴더, `STACKPORT_MYSQL_BIN`에 Windows ZIP에서 꺼낸 `mysqld.exe` 또는 `mariadbd.exe`의 절대 경로, `STACKPORT_MYSQL_ENGINE`에 `MySQL` 또는 `MariaDB`를 지정합니다. 테스트용 앱에 `STACKPORT_CDP_URL`을 연결하고 필요한 경우 `STACKPORT_TEST_OPENSSL`을 설정합니다. MySQL 8.4.13과 MariaDB 11.8.10에서 TLS 서버 검증과 `REQUIRE X509` 클라이언트 인증, SSH 점프 경유 및 터널 중단 후 재연결, 예상 실행 계획과 실제 분석 및 중단, 테이블·뷰 탐색, 그리드 필터·정렬과 조건 재적용, 읽기 전용 SQL 실행과 중단·시간 초과 후 재조회, 50행·128열을 넘는 전체 결과 저장, CSV·JSON 값 보존과 내보내기 중단을 확인합니다. 스크립트의 범위, 프로시저의 여러 결과 집합, 운영 환경 확인과 계정 권한, 저장점·커밋·롤백, 중단과 서버 시간 초과 후의 데이터도 검증합니다.

`STACKPORT_MYSQL_CAPABILITIES_ONLY=1`은 새 테스트 서버에서 실행 계획 감지만 집중 검사합니다. 로그인 전후의 준비 문장 개수와 실행 횟수, 준비 문장 한도에 도달한 연결과 정상 연결의 격리, 일반 조회 복구, 재연결 후 예상 계획과 분석 승인·취소를 검증합니다. 한도는 테스트가 시작한 루프백 서버에서만 변경하고 로그인 직후 원래 값으로 복원합니다.

MySQL 8.4.13에서는 TREE 준비가 성공합니다. 이 서버의 JSON 예상 계획을 별도로 요청한 결과가 `crates/stackport-core/tests/support/mysql-plan-8.4.json`입니다. 테스트 루트에 생성되는 `mysql-estimate.json`과 같은 쿼리입니다. Rust 단위 테스트로 이 응답의 비용·인덱스·행 수와 조건식 제외를 검사하고, TREE만 거부하는 경우의 형식 선택은 모의 응답으로 확인합니다. TREE를 지원하지 않는 구버전 서버와의 전체 연결 흐름은 별도 검증이 필요합니다.

`STACKPORT_MYSQL_FILE_ONLY=1`은 큰 UTF-8 파일과 엔진별 공식 덤프를 Windows 앱에서 실행합니다. SQL 모드 변경과 프로시저 구분자, 운영 환경 확인, 암시적으로 커밋된 변경의 보존, 중단과 열린 트랜잭션 롤백, 시작 전 실패의 재시도 및 감사 기록을 검사합니다.

`STACKPORT_MYSQL_SEARCH_ONLY=1`은 객체 검색의 범위, 객체 종류, 이름·열·주석·뷰 정의 검색, 메타데이터 권한, 결과 페이지와 상세 화면 이동을 검증합니다.

`STACKPORT_MYSQL_BACKUP_ONLY=1`은 논리 백업과 복원 검증을 실행합니다. Windows 앱과 MySQL 8.4.13·MariaDB 11.4.10을 사용해 클라이언트 인증서가 필요한 계정의 SQL 백업, SHA-256, 같은 경로 저장 차단, 사전 취소와 권한 검사를 확인했습니다. 앱과 공식 클라이언트에서 SQL을 복원해 한글·바이너리·큰 정수 값, 뷰·트리거·루틴·이벤트와 기본 콜레이션을 확인했습니다. 앱 경로에서는 구조 전용 백업, 구조와 데이터를 나눈 백업, 승인 뒤 원본 파일 교체, 대상 DB 이름 충돌, 부분 복원과 행 수 확인도 검증합니다.

같은 테스트에서 복합 기본 키 행의 여러 셀을 미리 보고 적용하거나 취소합니다. 조회 미리보기 범위를 벗어난 값 변경, 테이블 구조 변경, 제약·길이 오류가 적용을 막는지 확인합니다.

구조 검사는 인덱스 순서·접두 길이·가시성, 권한별 제약조건 조회, 전체 101개 제약조건의 두 페이지, 교차 데이터베이스 복합 외래 키와 자기 참조, 공개되지 않은 참조 대상, 뷰 정의 권한과 SQL 파일 저장을 다룹니다.

`STACKPORT_MYSQL_DIAGRAM_ONLY=1`을 지정하면 관계도와 물리 모델 가져오기를 검증합니다. 교차 데이터베이스의 복합 키와 자기 참조, 계정에 공개되지 않은 참조, 스키마 분석, 선택 범위 SVG 저장과 연결된 테이블 열기를 확인합니다. 선택한 테이블에서 물리 모델을 만들고 긴 ENUM 자료형, 기본값, 열 주석, 복합 키를 확인한 뒤 수정 내용을 새 버전으로 저장합니다. 생성 DDL을 격리된 데이터베이스에 실행해 참조 순서, 기본값, 따옴표·백슬래시가 있는 주석과 세션 SQL 모드 복구를 확인합니다. 라이브 비교에서는 공통 기준 버전의 충돌, 선택한 DB 범위, 열 단위 권한, 비교 이후의 스키마 변경, 내보낸 변경 SQL 실행과 초안 병합을 검증합니다. 직접 적용에서는 운영 확인, 스키마 변경 후 검토 만료, 테이블별 부분 반영 및 기존 행 보존을 확인합니다.

모니터 검사는 두 엔진에서 실제 행 잠금 대기를 만들고 차단 ID, 실행 시간 필터, SQL 표시 한도 및 권한 제한을 확인합니다. MySQL에서는 잠금 테이블을 읽을 수 있지만 다른 계정의 세션이 보이지 않는 계정도 검증합니다. Windows 화면은 SQL 표시 옵션, 자동 갱신, 모니터를 나간 뒤 객체 화면 복귀를 확인합니다.

`STACKPORT_MYSQL_MONITOR_ACTION_ONLY=1`로 같은 Windows 테스트를 실행하면 별도 TLS 클라이언트가 같은 SQL을 두 번 실행해 이전 확인의 재사용을 검사합니다. SQL 표시 동의, 타 계정 제외, MySQL 메타데이터 권한 회수, PROD 확인, 취소 오류 1317과 동일 연결에서의 다음 조회, 감사 기록 및 화면 너비에 따른 통계 배치를 확인합니다.

PostgreSQL 검사는 PostgreSQL의 `bin` 폴더에 있는 `initdb.exe`, `postgres.exe`, `pg_ctl.exe`, `libpq.dll`과 OpenSSL, Python 3을 사용합니다. 실서버는 격리된 테스트 폴더에서 새로 초기화되고 루프백에만 바인딩됩니다. 테스트 스키마는 `libpq`로 TLS 연결을 열어 생성합니다. Python 실행 파일을 직접 지정하려면 `STACKPORT_TEST_PYTHON`을 설정합니다. 임시 CA와 DNS 이름이 있는 인증서로 직접 연결과 로컬 SSH 터널의 인증서 검증을 확인합니다. PostgreSQL 18.6에서 조회 제한, SQL 쓰기 차단, 매개변수 바인딩과 Latin-1 인코딩 오류, 예상·실제 실행 계획, 서버 취소·시간 제한, SQL 파일, 전체 CSV·JSON 내보내기와 중단·파일 충돌을 검사합니다. [libpq 명령 실행](https://www.postgresql.org/docs/18/libpq-exec.html)

SSH 점프 호스트와 게이트웨이를 각각 루프백에서 실행해 두 호스트 키를 확인하고, 경유 연결에서 PostgreSQL 조회와 서버 취소를 검증합니다. 터널을 중단하거나 점프 연결을 끊었을 때의 안내와 복구 버튼, 중단된 터널 선택 시 연결 제한, 같은 터널을 다시 시작한 뒤 남은 SQL 초안 실행도 확인합니다. 내보내기 매개변수를 입력하는 도중 연결이 끊기면 저장을 중단하고 결과 파일을 만들지 않는지 검사합니다.

객체 검색 검사는 두 스키마의 동명 객체, 리터럴 `%`와 `_`, 열 주석, 표시 한도보다 긴 SQL 정의 뒤쪽의 일치, 접근 권한이 없는 객체, 종류 필터와 40개 단위 페이지 이동을 확인합니다. 검색 결과에서 해당 구조로 이동한 뒤 데이터 보기를 직접 열어 확인합니다.

서버 모니터 검사는 작업용 세션에서 쿼리를 실행하는 동안 별도의 연결로 실행 시간과 실제 자문 잠금의 차단 PID를 조회합니다. 권한이 다른 역할의 실행 SQL·상태·대기 정보 가림, 모니터의 5초 새로 고침, 작업 연결 종료와 SSH 터널 중단 시 모니터 정리를 확인합니다.

`STACKPORT_PG_MONITOR_ACTION_ONLY=1`로 같은 Windows 테스트를 실행하면 별도 TLS 클라이언트와 임시 클러스터에서 역할 카탈로그와 신호 함수의 권한 제한, 확인 재사용 차단, 취소 후 같은 세션의 재사용, 세션 종료 후 미커밋 변경 롤백, 감사 기록을 확인합니다.

누적 쿼리 검사는 `pg_stat_statements` 서버 모듈과 확장 설치 파일을 사용합니다. 큰따옴표가 포함된 스키마에 확장을 설치하고, 같은 이름의 다른 뷰가 있어도 확장 소유 뷰를 조회하는지 확인합니다. 실제 실행 시간·호출 수·세션 역할, 정렬·페이지·하한, 타 DB 통계 제외, SQL·쿼리 ID 가림, 확장 미설치·사전 로드 누락·권한 부족 안내를 각각 확인합니다.

객체 구조 검사에서는 복합 외래 키 열 순서, 생성 열, 부분 인덱스, 비활성 트리거, 하위 파티션의 직접 조회 권한, 구조 목록의 페이지 이동과 뷰 정의 파일의 내용을 확인합니다.

그리드 검사는 날짜 범위와 NULL 순서, 정밀한 `numeric` 일치, 다른 열 페이지의 필터 조건, 입력 형식 오류 후 수정, 적용한 조건의 페이지 이동과 전체 CSV·JSON 행 순서를 확인합니다.

조회 조건 저장 검사는 PostgreSQL 재접속 후 날짜 범위와 정렬 복원, SQLite에서 저장·적용·갱신·삭제, 작업 공간 재열기 후 데이터 보존, 변경된 연결과 오래된 조건 버전의 재사용 거절을 확인합니다. 버전 10에서 이관하기 전 백업과 이관 실패 시 원본 보존도 검사합니다.

PostgreSQL 그리드 편집 검사는 복합 기본 키, 정확한 숫자 미리보기, `PROD` 확인, NULL과 서버 기본값 적용, 활성 행 수준 보안 정책의 변경 거절, 동시 수정 충돌을 확인합니다. 두 열의 조합을 검사하는 제약조건으로 여러 셀이 동시에 적용되는지 확인하고, 변경을 거절했을 때 두 값이 보존되는지 별도 연결에서 검사합니다. Windows 편집 창에서 미적용 초안 경고와 취소도 확인합니다.

PostgreSQL 다중 행 편집 검사는 Windows 그리드에서 같은 열 채우기, 행별 입력, 전후 비교와 저장 후 재조회를 확인합니다. 두 번째 행의 동시 수정·행 수준 보안·제약조건 오류와 커밋에서 확인되는 지연 외래 키 위반을 발생시켜 앞 행의 변경도 롤백되는지 별도 연결에서 검사합니다. 긴 셀의 편집 제한과 미리보기에서 확정한 상대 시간의 저장도 확인합니다.

Windows 파일 가져오기 검사는 실제 SQLite 파일에 UTF-16 CSV 120행을, 테스트 PostgreSQL 서버에 Windows-949 TSV 105행을 추가합니다. 25행 미리보기, 큰 숫자, NULL과 빈 문자열, 따옴표 안의 줄바꿈, 운영 확인을 검사합니다. SQLite의 중복 키와 PostgreSQL의 마지막 행 수준 보안 오류에서 앞서 처리한 데이터도 롤백되는지 확인합니다.

JSON 검사는 Windows에서 SQLite와 PostgreSQL의 결과를 내보낸 파일을 다른 테이블에 가져와 큰 정수·소수, BLOB·`bytea` 및 중첩 JSON을 다시 조회합니다. SQLite 형식 결과를 PostgreSQL의 `numeric`·`bytea` 열로 매핑하는 흐름도 검사합니다. 일반 객체 배열의 NULL·빈 문자열·생략한 기본값과 SQLite가 타입을 바꿀 때의 전체 롤백도 확인합니다.

XML 검사는 Windows의 두 엔진에서 레코드 경로 선택과 속성 매핑 후 큰 숫자, NULL, 빈 문자열과 기본값을 따로 조회합니다. SQLite에서 UTF-16 입력, 접두사가 다른 같은 네임스페이스, CDATA와 DTD 거절을 검사합니다. PostgreSQL에서 중첩 요소를 `xml` 열에 저장해 네임스페이스를 지정한 XPath로 확인합니다.

행 추가·삭제 검사는 UPDATE 권한 없이 INSERT와 DELETE를 실행할 수 있는지, 미리보기 중 행이 생기지 않는지, 서버 기본값과 자동 생성 키가 적용되는지 확인합니다. 이미 사용한 승인, 행 수준 보안의 삽입 거부, 연쇄 삭제와 다른 연결이 수정한 행의 삭제를 검사합니다. Windows 화면에서 초안 보존, 운영 환경 확인, 저장된 행 보기와 삭제 취소도 확인합니다.

붙여넣기 검사는 PostgreSQL의 숫자 타입 변환과 미리보기 시각 보존, 빈 셀·기본값 처리, 행 수준 보안 및 지연 외래 키 제약조건에 의한 전체 롤백을 확인합니다. Windows 화면에서 열 매핑, 운영 환경 확인, 두 번째 행의 중복으로 첫 번째 행도 롤백되는 흐름을 검사합니다.

셀 원본 검사는 PostgreSQL의 72,003자 유니코드 텍스트와 90,002바이트 바이너리를 페이지로 읽고 새 파일의 전체 바이트를 비교합니다. 빈 값과 NULL 구분, 행 수준 보안, 조회 뒤 변경된 행의 미리보기·저장 거절, 같은 이름의 기존 파일 보존과 저장 감사 기록도 확인합니다.

셀 형식 검사는 긴 JSON의 중복 키와 큰 정수, 원문 페이지 복귀, XML 트리와 처리 지시문 원문 표시, PNG 렌더링·HEX 전환을 확인합니다. 크기 제한을 넘은 자료를 원문에서 계속 읽을 수 있는지 확인하고, PNG 미리보기에서 제외한 메타데이터가 실제 파일 저장 결과에는 보존되는지 비교합니다.

열 설정 검사는 SQLite에서 기본 키를 숨긴 채 행 편집을 열고 WebView2 페이지를 다시 열어 배치와 보기 프로필을 복원합니다. PostgreSQL에서는 이전 페이지 범위 밖의 열을 앞으로 옮겨 고정한 뒤 폭, 가로 스크롤 위치와 다음 열 페이지에서의 표시를 확인합니다. 조회 SQL, 필터 매개변수와 기본 배치 복귀를 함께 확인합니다.

표시 형식 검사는 SQLite와 PostgreSQL의 큰 정수·고정밀 숫자 표시, 날짜 형식, 타입별 색상과 프로필 복원을 확인합니다. SQLite 행 편집과 두 엔진의 CSV 내보내기에서 원래 숫자 값도 확인합니다.

```powershell
$env:STACKPORT_TEST_ROOT = '<출력된 테스트 폴더>'
$env:STACKPORT_POSTGRES_BIN = '<PostgreSQL 설치 폴더>\bin'
$env:STACKPORT_TEST_OPENSSL = '<OpenSSL 경로>\openssl.exe'
node tests/postgres-smoke.cjs
```

Windows 자격 증명 검사에서는 `STACKPORT_POSTGRES_CREDENTIAL_ONLY=1`, `STACKPORT_TEST_APP_EXE`에 격리 앱 실행 파일, `STACKPORT_POSTGRES_TOOLS_DIR`에 백업 도구 폴더를 지정합니다. 테스트용 암호만 저장해 별도 앱 프로세스에서 TLS 연결 및 모니터를 열고, 기존 앱에서 백업과 새 DB 복원을 수행한 뒤 저장 항목을 삭제합니다.

`STACKPORT_POSTGRES_HISTORY_ONLY=1`과 `STACKPORT_POSTGRES_TOOLS_DIR`을 지정하면 백업 계획 검증, 이력에서 재실행, 서버 종료 후 SQL 변환을 검사합니다. 변환의 세 가지 범위, 파일과 이력 진입점, 원본·출력 지문, 기존 파일 보존 및 오류 시 임시 파일 정리를 확인합니다.

`STACKPORT_GRID_CLIPBOARD_ONLY=1`로 `tests/postgres-smoke.cjs`를 실행하면 `tests/grid-clipboard-smoke.cjs`에서 임시 SQLite 파일과 TLS PostgreSQL 사이의 JSON 왕복, PostgreSQL 숫자 열 집계, 운영 확인과 CSV의 NULL 복원을 검사합니다. Windows 클립보드 쓰기는 테스트에서 가로챕니다. 생성한 SQLite와 PostgreSQL INSERT는 각각 격리된 DB에서 실행한 뒤 실제 저장된 값과 원본을 대조합니다.

`STACKPORT_POSTGRES_SQL_FILE_ONLY=1`은 2 MiB가 넘는 SQL, 긴 `COPY` 행, 읽기 진행률, 운영 확인, 오류·취소 후 롤백과 다시 실행을 검사합니다. `STACKPORT_POSTGRES_TOOLS_DIR`을 함께 지정하면 실제 백업을 SQL로 변환한 뒤 다시 실행해 원본 행을 확인합니다.

`STACKPORT_POSTGRES_MODEL_CREATE_ONLY=1`은 PostgreSQL 모델 테이블 생성과 기존 열 추가의 혼합 적용, 스키마 권한, 다른 스키마의 열 단위 `REFERENCES`, 검토 후 참조 객체 교체 감지와 트랜잭션 롤백을 검사합니다.

`STACKPORT_MYSQL_PLAN_ONLY=1`로 계획 검증, 수동 및 자동 실행, SQL 파일 지문과 데이터 복원을 검사합니다.

MySQL·MariaDB에서 `STACKPORT_MYSQL_CREDENTIAL_ONLY=1`과 `STACKPORT_TEST_APP_EXE`를 지정하면 암호 저장 흐름만 검증합니다. 일회성 연결과 인증 실패 시 저장 여부, 운영 환경 확인, 별도 프로세스에서 재접속, 설정 변경 후 재사용 차단과 암호 삭제를 검사합니다.

Redis에서 `STACKPORT_REDIS_CREDENTIAL_ONLY=1`과 `STACKPORT_TEST_APP_EXE`를 지정하면 Windows 암호 저장, 별도 프로세스의 TLS 재접속과 Pub/Sub 메시지 수신, 설정 변경과 암호 삭제를 검사합니다.

MongoDB에서 `STACKPORT_MONGO_CREDENTIAL_ONLY=1`, `STACKPORT_TEST_APP_EXE`, `STACKPORT_MONGO_TOOLS_BIN`을 지정하면 별도 프로세스의 TLS 재접속과 Windows에 저장한 암호로 수행하는 실제 아카이브 백업·복원을 검사합니다.

SSH 검사는 같은 격리 앱에서 테스트 전용 루프백 서버를 시작합니다. Node 24와 개발 의존성 `ssh2`가 필요하며, 아래 경로는 위에서 만든 테스트 폴더여야 합니다.

```powershell
$env:STACKPORT_TEST_ROOT = '<출력된 테스트 폴더>'
node tests/ssh-smoke.cjs
```

키 인증 검사는 격리된 테스트 폴더에 합성 개인 키를 만들고 해당 파일의 Windows 권한을 제한합니다. 기존 사용자의 키나 프로필을 대상으로 실행하지 마세요.

```powershell
$env:STACKPORT_TEST_ROOT = '<출력된 테스트 폴더>'
node tests/ssh-key-smoke.cjs
```

연결 교환 검사는 같은 방식으로 실행하되, 파일 경로와 선택 결과를 격리된 테스트 폴더에 기록합니다.

```powershell
$env:STACKPORT_TEST_ROOT = '<출력된 테스트 폴더>'
node tests/ssh-profile-exchange-smoke.cjs
```

로컬 셸과 파일 탐색 연동은 각 검사마다 새 테스트 폴더와 앱을 준비합니다. Git Bash 검사는 Git for Windows를 사용합니다. 테스트 프로필의 임시 폴더가 없으면 Git Bash 시작 시 `/tmp` 경고가 표시될 수 있습니다.

```powershell
$env:STACKPORT_TEST_ROOT = '<출력된 테스트 폴더>'
$env:STACKPORT_CDP_URL = 'http://127.0.0.1:9331'
node tests/local-terminal-smoke.cjs
# 새 격리 앱을 연 뒤 STACKPORT_TEST_ROOT를 새 경로로 바꾸고 실행
node tests/local-folder-terminal-smoke.cjs
```

도구 패키지 검사는 Windows에 포함된 서명된 `tar.exe`의 복사본을 사용합니다. 일반 단위 검사와 서명된 실행 파일을 사용하는 통합 검사를 다음과 같이 실행합니다.

```powershell
cargo test --locked --offline --manifest-path crates/stackport-core/Cargo.toml --lib tool_packages
$env:STACKPORT_TEST_SIGNED_EXE = Join-Path $env:SystemRoot 'System32\tar.exe'
cargo test --locked --offline --manifest-path crates/stackport-core/Cargo.toml --test tool_packages -- --include-ignored
```

화면 검사는 위 Windows E2E 준비 과정에서 새 테스트 폴더를 만들고 마지막 앱 실행 줄을 아래 명령으로 교체합니다. 복사한 앱의 PID와 실행 경로가 일치할 때만 해당 앱의 **명령줄 도구 선택** 창을 조작합니다. 설치 취소, 해시 불일치, 업데이트, 의존성, 복귀, CMD 실행, 다른 탭과의 분리 및 삭제를 확인합니다.

```powershell
$env:STACKPORT_TEST_ROOT = $testRoot
$env:STACKPORT_CDP_URL = 'http://127.0.0.1:9331'
$env:STACKPORT_TEST_APP_EXE = Join-Path $testRoot 'stackport.exe'
Copy-Item -LiteralPath '.\src-tauri\target\debug\stackport.exe' -Destination $env:STACKPORT_TEST_APP_EXE
$testApp = Start-Process -FilePath $env:STACKPORT_TEST_APP_EXE -WindowStyle Hidden -PassThru
$env:STACKPORT_TEST_WINDOW_PID = $testApp.Id
try {
  $deadline = (Get-Date).AddSeconds(30)
  do {
    if ($testApp.HasExited -or (Get-Date) -ge $deadline) { throw '테스트 앱이 준비되지 않았습니다.' }
    Start-Sleep -Milliseconds 200
    $pages = try { Invoke-RestMethod "$env:STACKPORT_CDP_URL/json/list" -TimeoutSec 2 } catch { @() }
  } until ($pages.type -contains 'page')
  node tests/terminal-tools-smoke.cjs
  if ($LASTEXITCODE -ne 0) { throw '도구 패키지 검사 실패' }
} finally {
  if (!$testApp.HasExited) { Stop-Process -InputObject $testApp }
}
```

시간 로그와 인쇄 검사는 새 격리 앱을 사용합니다. PDF와 로그는 테스트 폴더에만 저장됩니다.

```powershell
$env:STACKPORT_TEST_ROOT = '<출력된 테스트 폴더>'
$env:STACKPORT_CDP_URL = 'http://127.0.0.1:9331'
node tests/terminal-output-smoke.cjs
# 새 격리 앱을 열고 STACKPORT_TEST_ROOT를 새 테스트 폴더로 변경한 뒤 실행
node tests/terminal-recording-smoke.cjs
```

터미널 종료 확인 검사는 새 격리 앱을 열고 테스트 앱 프로세스가 하나뿐인지 확인한 뒤 PID를 지정합니다. 이 검사는 종료 확인을 검증한 뒤 앱을 닫습니다.

```powershell
$testExe = (Resolve-Path -LiteralPath 'src-tauri\target\debug\stackport.exe').Path
$testProcesses = @(Get-Process -Name stackport | Where-Object { $_.Path -eq $testExe })
if ($testProcesses.Count -ne 1) { throw '격리된 테스트 앱 하나만 실행하세요.' }
$env:STACKPORT_TEST_WINDOW_PID = [string]$testProcesses[0].Id
node tests/terminal-smoke.cjs
```

테스트 후 앱을 종료하고 임시 폴더를 삭제합니다. 앱 개발 시 이 디버깅 포트는 기본으로 열리지 않습니다.

## 다음 구현 경계

1. 저장 파일의 자동 복구와 다중 창 편집 충돌 처리, 모델 및 원격 파일 미저장 편집의 복구 범위를 확장합니다.
2. SSH 인증 방식·세션 수명주기를 확장하고, 확인된 호스트 키 정책을 SSH 터널·SFTP에도 적용합니다. 별도 자격 증명 저장소와 프로토콜별 기능 감지를 추가합니다.
3. 편집 복구를 확장하고 다른 DB 어댑터를 개별 지원 매트릭스 및 실제 서버 테스트에 연결합니다.
4. 파일 전송, 원격 화면, 모델링, 이관·백업, 자동화, BI, AI, 협업과 게이트웨이를 명세의 각 SP ID 및 수용 테스트에 연결합니다. 미구현 기능은 지원되는 것처럼 표시하지 않습니다.
