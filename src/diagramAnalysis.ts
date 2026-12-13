import { diagramTargetLabel, type DiagramRelationship, type DiagramTable } from "./sqlSchemaDiagram";

export const analysisCategories = { reference: "참조 확인", naming: "중복 이름", isolated: "고립 테이블" } as const;
export type AnalysisCategory = keyof typeof analysisCategories;
export type AnalysisLocation = { id: string; label: string };
export type DiagramFinding = {
  id: string; category: AnalysisCategory; title: string; detail: string; tables: AnalysisLocation[];
};
const catalogNames = { oracle: "Oracle", postgres: "PostgreSQL", snowflake: "Snowflake", sql_server: "SQL Server" } as const;
export type DiagramCatalog = keyof typeof catalogNames;
type AnalysisOptions = { physicalModel?: boolean; catalog?: DiagramCatalog };

function similarName(name: string) {
  return name.normalize("NFKC").toLowerCase().replace(/[\s_-]+/gu, "");
}

function groups<T>(items: Iterable<T>, groupBy: (item: T) => string | null) {
  const grouped = new Map<string, T[]>();
  for (const item of items) {
    const key = groupBy(item);
    if (key === null) continue;
    const group = grouped.get(key);
    if (group) group.push(item);
    else grouped.set(key, [item]);
  }
  return [...grouped.values()].filter(group => group.length > 1);
}

function tableLabel(table: DiagramTable) { return table.label || table.source?.name || table.name || "(빈 이름)"; }
function location(table: DiagramTable) { return { id: table.name, label: tableLabel(table) }; }

export function analyzeDiagram(tables: readonly DiagramTable[], links: readonly DiagramRelationship[], options: AnalysisOptions = {}) {
  const findings: DiagramFinding[] = [];
  const catalog = options.catalog ?? "postgres";
  function add(category: AnalysisCategory, title: string, detail: string, tables: DiagramTable[]) {
    const locations = [...new Map(tables.map(table => [table.name, location(table)])).values()];
    findings.push({ id: `${category}-${findings.length}`, category, title, detail, tables: locations });
  }

  const byName = new Map(tables.map(table => [table.name, table]));
  const columns = new Map(tables.map(table => [table.name, new Map(table.columns.map(column => [column.name, column]))]));
  const linked = new Set<string>();
  for (const link of links) {
    linked.add(link.source);
    linked.add(link.target);
    const source = byName.get(link.source);
    if (!source) continue;
    const target = byName.get(link.target);
    const affected = target ? [source, target] : [source];
    const relationship = `${tableLabel(source)} → ${target ? tableLabel(target) : diagramTargetLabel(link.target)}${link.name ? ` · ${link.name}` : ""}`;
    if (!target || link.issue === "missing_table") {
      add("reference", "참조 대상 테이블을 확인할 수 없음", relationship, affected);
    } else if (link.issue === "missing_columns" || (options.physicalModel && !link.fields.length)) {
      add("reference", "참조 열 대응을 확인해야 함", relationship, affected);
    }
    if (link.disabled) add("reference", `${catalogNames[catalog]} 비활성 외래 키`, relationship, affected);
    else if (link.validated === false) add("reference", `${catalogNames[catalog]} 미검증 외래 키`, relationship, affected);
    if (link.informational) continue;
    const sourceColumns = columns.get(source.name)!;
    const actions = [["수정", link.onUpdate], ...(options.catalog !== "postgres" ? [["삭제", link.onDelete]] : [])];
    for (const [operation, action] of actions) {
      if (action !== "SET NULL" && action !== "SET DEFAULT") continue;
      const blockers = link.fields.flatMap(field => {
        const column = sourceColumns.get(field.source);
        return column?.not_null && (action === "SET NULL" || column.default_sql === null) ? [field.source] : [];
      });
      if (blockers.length) {
        add("reference", `필수 열과 ${operation} ${action} 충돌`, `${relationship} · ${blockers.join(", ")}`, affected);
      }
    }
  }

  const tableName = (table: DiagramTable) => table.source?.name ?? table.name;
  for (const group of groups(tables, table => {
    const key = similarName(tableName(table));
    return key ? JSON.stringify([table.source?.schema ?? "", key]) : null;
  })) {
    add("naming", "같은 스키마의 유사 테이블 이름", group.map(tableLabel).join(" · "), group);
  }
  for (const group of groups(tables, table => table.source?.schema ? tableName(table) : null)) {
    if (new Set(group.map(table => table.source?.schema)).size > 1) {
      add("naming", "스키마가 다른 동명 테이블", group.map(tableLabel).join(" · "), group);
    }
  }
  for (const table of tables) {
    for (const group of groups(table.columns, column => similarName(column.name) || null)) {
      add("naming", "한 테이블의 유사 열 이름", `${tableLabel(table)} · ${group.map(column => column.name).join(" · ")}`, [table]);
    }
    if (!linked.has(table.name)) add("isolated", tableLabel(table), "현재 분석 범위에서 연결된 관계가 없습니다.", [table]);
  }
  return findings;
}
