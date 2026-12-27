import { useState } from "react";
import { CircleCheck, CircleHelp, Info } from "lucide-react";
import { Dialog } from "./Dialog";
import "./mysqlPlanSupport.css";

export type MysqlPlanCapabilities = {
  estimate: "tree" | "mysql_json" | "mariadb_json" | null;
  analyze: "tree" | "mariadb_json" | null;
};

const estimateSyntax = { tree: "EXPLAIN FORMAT=TREE", mysql_json: "EXPLAIN FORMAT=JSON", mariadb_json: "EXPLAIN FORMAT=JSON" };
const analyzeSyntax = { tree: "EXPLAIN ANALYZE FORMAT=TREE", mariadb_json: "ANALYZE FORMAT=JSON" };

function PlanFormat({ label, syntax }: { label: string; syntax: string | null }) {
  return <div>
    <dt>{label}</dt>
    <dd>{syntax
      ? <><CircleCheck size={15} aria-hidden /><code>{syntax}</code></>
      : <><CircleHelp size={15} aria-hidden />확인 불가</>}</dd>
  </div>;
}

export function MysqlPlanSupport({ engine, version, capabilities }: {
  engine: "MySQL" | "MariaDB"; version: string; capabilities: MysqlPlanCapabilities;
}) {
  const [open, setOpen] = useState(false);
  const { estimate, analyze } = capabilities;
  return <>
    <button type="button" className="mysql-plan-support-trigger" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Info size={13} aria-hidden />실행 계획 지원 정보
    </button>
    {open && <Dialog title="실행 계획 지원 정보" className="mysql-plan-support" busy={false} onClose={() => setOpen(false)}>
      <dl>
        <div><dt>SQL 방언</dt><dd>{engine}</dd></div>
        <div><dt>서버 버전</dt><dd><bdi>{version}</bdi></dd></div>
        <PlanFormat label="실행 계획" syntax={estimate && estimateSyntax[estimate]} />
        <PlanFormat label="실행 분석" syntax={analyze && analyzeSyntax[analyze]} />
      </dl>
      <p>연결할 때 SELECT 1로 서버가 구문을 인식하는지 확인했습니다.
        {analyze && " 실행 분석은 승인 후 쿼리를 실행해 소요 시간과 행 수를 측정합니다."}
        {(!estimate || !analyze) && " 확인할 수 없는 항목은 서버 설정과 권한을 점검한 뒤 다시 연결하세요."}
      </p>
    </Dialog>}
  </>;
}
