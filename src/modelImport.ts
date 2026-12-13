import { modelCandidateKeys, modelReferenceActions, sameModelKey, type ModelColumn, type ModelDocument, type ModelEngine, type ModelEntity, type ModelReferenceAction } from "./schemaModel";
import type { DiagramTable, DiagramRelationship } from "./sqlSchemaDiagram";

const defaultLimit = 4096;

function action(value: string): ModelReferenceAction | undefined {
  return modelReferenceActions.find(item => item === value);
}

export function prepareModelImport(tables: DiagramTable[], indexed: Map<string, DiagramRelationship[]>, selection: ReadonlySet<string>) {
  const included = tables.filter(table => selection.has(table.name));
  const links: DiagramRelationship[] = [];
  let excluded = 0;
  let unresolved = 0;
  let longDefaults = 0;
  let unmodeledColumns = 0;
  let unmodeledIndexes = 0;
  let unmodeledUniqueKeys = 0;
  let unmodeledOptions = 0;
  for (const table of included) {
    unmodeledIndexes += table.unmodeled_indexes ?? 0;
    unmodeledUniqueKeys += table.unmodeled_unique_keys ?? 0;
    unmodeledOptions += table.unmodeled_options ?? 0;
    for (const column of table.columns) {
      if (column.default_sql && Array.from(column.default_sql).length > defaultLimit) longDefaults++;
      if (column.has_unmodeled_options) unmodeledColumns++;
    }
    for (const link of indexed.get(table.name) ?? []) {
      if (link.source !== table.name) continue;
      if (link.issue) unresolved++;
      else if (!selection.has(link.target)) excluded++;
      else if (link.disabled || link.unmodeled) unmodeledOptions++;
      else links.push(link);
    }
  }
  return { tables: included, links, excluded, unresolved, longDefaults, unmodeledColumns, unmodeledIndexes, unmodeledUniqueKeys, unmodeledOptions };
}

export function toImportedModel(preview: ReturnType<typeof prepareModelImport>, name: string, engine: ModelEngine): ModelDocument {
  const stores = new Map<string, { entity: ModelEntity; columns: Map<string, ModelColumn> }>();
  const entities = preview.tables.map(table => {
    const id = crypto.randomUUID();
    const columns: ModelColumn[] = table.columns.map(column => ({
      id: crypto.randomUUID(),
      name: column.name,
      data_type: column.declared_type,
      required: column.not_null ?? false,
      primary_key: column.primary_key_position > 0,
      ...(column.primary_key_position > 0 ? { primary_key_position: column.primary_key_position } : {}),
      ...(!column.identity && column.default_sql != null && Array.from(column.default_sql).length <= defaultLimit ? { default_sql: column.default_sql } : {}),
      ...(column.comment ? { comment: column.comment } : {}),
      ...(column.identity && { identity: column.identity }),
      ...(engine === "snowflake" && column.snowflake_identity && { snowflake_identity: column.snowflake_identity }),
    }));
    const byName = new Map(columns.map(column => [column.name, column]));
    function columnId(name: string) {
      const column = byName.get(name);
      if (!column) throw new Error(`모델에 가져올 ${name} 열을 찾을 수 없습니다.`);
      return column.id;
    }
    const constraints = table.constraints?.map(rule => rule.kind === "check" ? { ...rule, id: crypto.randomUUID() } : {
      ...rule, id: crypto.randomUUID(), columns: rule.columns.map(columnId),
    });
    const indexes = table.indexes?.map(index => ({ ...index, id: crypto.randomUUID(),
      ...(index.include && { include: index.include.map(columnId) }),
      columns: index.columns.map(part => ({ ...part, column: columnId(part.column) })) }));
    const entity: ModelEntity = { id, name: table.source?.name ?? table.name, schema: table.source?.schema, columns,
      ...(table.primary_key_name && { primary_key_name: table.primary_key_name }),
      ...(engine === "snowflake" && table.snowflake_hybrid && { snowflake_hybrid: true }),
      ...(constraints?.length && { constraints }), ...(indexes?.length && { indexes }) };
    stores.set(table.name, { entity, columns: byName });
    return entity;
  });
  const relationships = preview.links.map(link => {
    const source = stores.get(link.source);
    const target = stores.get(link.target);
    if (!source || !target) throw new Error("스키마에서 참조한 테이블을 찾을 수 없습니다.");
    const mapped = link.fields.map(field => {
      const from = source.columns.get(field.source);
      const to = field.target === null ? undefined : target.columns.get(field.target);
      if (!from || !to) throw new Error("스키마에서 참조한 열을 찾을 수 없습니다.");
      return { from, to };
    });
    const identifying = mapped.every(({ from }) => from.primary_key);
    const sourceKey = mapped.map(({ from }) => from.id);
    return {
      id: crypto.randomUUID(),
      source: source.entity.id,
      target: target.entity.id,
      fields: mapped.map(({ from, to }) => ({ source: from.id, target: to.id })),
      cardinality: modelCandidateKeys(source.entity).some(key => sameModelKey(key.columns, sourceKey)) ? "one_to_one" as const : "many_to_one" as const,
      identifying,
      optional: mapped.some(({ from }) => !from.required),
      on_delete: action(link.onDelete),
      on_update: action(link.onUpdate),
      ...(link.name && { name: link.name }),
    };
  });
  return { format: 2, name, kind: "physical", engine, entities, relationships };
}
