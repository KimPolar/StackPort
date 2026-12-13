import { primaryPositions, type ModelMatch, type ModelMergeChange } from "./modelComparison";
import { withoutRemovedEntities } from "./modelDiagramLayout";
import { modelCandidateKeys, modelEntityLabel, sameModelKey, type ModelColumn, type ModelDocument, type ModelEntity, type ModelIndex, type ModelRelation } from "./schemaModel";

type EntityMapping = { entity: string; columns: Map<string, string> };

function candidateKeys(entities: Iterable<ModelEntity>) {
  return new Map(Array.from(entities, entity => [entity.id, modelCandidateKeys(entity).map(key => key.columns)]));
}

function usesCandidateKey(relation: ModelRelation, keys: ReadonlyMap<string, string[][]>) {
  const columns = relation.fields.map(pair => pair.target);
  return !!keys.get(relation.target)?.some(key => sameModelKey(key, columns));
}

function copyIndexes(indexes: ModelIndex[] | undefined, remapColumn: (id: string) => string) {
  return indexes?.map(index => ({ ...index, id: crypto.randomUUID(),
    ...(index.include && { include: index.include.map(remapColumn) }),
    columns: index.columns.map(part => ({ ...part, column: remapColumn(part.column) })) }));
}

export function mergeSchemaModel(current: ModelDocument, baseline: ModelDocument, matches: ModelMatch[], changes: ModelMergeChange[]) {
  if (!changes.length) throw new Error("초안에 병합할 항목을 선택하세요.");
  if (current.engine && baseline.engine && current.engine !== baseline.engine) throw new Error("같은 DB 엔진의 모델을 선택하세요.");

  const entities = new Map(current.entities.map(entity => [entity.id, { ...entity, columns: [...entity.columns] }]));
  const references = new Map<string, EntityMapping>(matches.map(match => [match.baseline, { entity: match.current, columns: new Map(match.columns) }]));
  const donors = new Map(baseline.entities.map(entity => [entity.id, entity]));
  const donorRelations = new Map(baseline.relationships.map(relation => [relation.id, relation]));
  const relations = new Map(current.relationships.map(relation => [relation.id, relation]));
  const originalNames = new Map(current.entities.map(entity => [entity.id, modelEntityLabel(entity)]));
  const primaryChanges = new Set(changes.flatMap(change => change.kind === "primary_key" ? [change.current] : []));
  const constraintChanges = new Set(changes.flatMap(change => change.kind === "constraints" && !change.checkOnly ? [change.current] : []));
  const indexChanges = new Set(changes.flatMap(change => change.kind === "indexes" ? [change.current] : []));
  const replacedIndexes = new Set(changes.flatMap(change => change.kind === "index" && change.current ? [change.current] : []));
  const originalKeys = candidateKeys(current.entities);
  const donorKeys = candidateKeys(baseline.entities);
  const keyedRelations = new Set(current.relationships.filter(relation => usesCandidateKey(relation, originalKeys)).map(relation => relation.id));

  function entityAt(id: string) {
    const entity = entities.get(id);
    if (!entity) throw new Error("현재 초안의 엔터티를 찾을 수 없습니다. 다시 비교하세요.");
    return entity;
  }

  function sourceEntity(id: string) {
    const entity = donors.get(id);
    if (!entity) throw new Error("기준의 엔터티를 찾을 수 없습니다. 다시 비교하세요.");
    return entity;
  }

  for (const change of changes) {
    if (change.kind !== "entity") continue;
    if (change.current) entities.delete(change.current);
    else if (change.baseline) {
      const donor = sourceEntity(change.baseline);
      const id = crypto.randomUUID();
      const columns = donor.columns.map(column => ({ ...column, id: crypto.randomUUID() }));
      const mapping = new Map(donor.columns.map((column, index) => [column.id, columns[index].id]));
      const constraints = donor.constraints?.map(rule => rule.kind === "unique"
        ? { ...rule, id: crypto.randomUUID(), columns: rule.columns.map(column => mapping.get(column)!) }
        : { ...rule, id: crypto.randomUUID() });
      entities.set(id, { ...donor, id, columns, constraints, indexes: copyIndexes(donor.indexes, column => mapping.get(column)!) });
      references.set(donor.id, { entity: id, columns: mapping });
    }
  }

  for (const change of changes) {
    if (change.kind === "identity") {
      const entity = entityAt(change.current);
      const donor = sourceEntity(change.baseline);
      entity.name = donor.name;
      entity.schema = donor.schema;
    }
    if (change.kind === "snowflake_table_kind") {
      entityAt(change.current).snowflake_hybrid = sourceEntity(change.baseline).snowflake_hybrid;
    }
    if (change.kind !== "column") continue;
    const entity = entityAt(change.currentEntity);
    const fields = references.get(change.baselineEntity)?.columns;
    if (!fields) throw new Error("병합할 열의 기준 엔터티를 다시 확인하세요.");
    const index = change.current ? entity.columns.findIndex(column => column.id === change.current) : -1;
    const prior = entity.columns[index];
    if (change.current && !prior) throw new Error("현재 초안의 열을 찾을 수 없습니다. 다시 비교하세요.");
    if (!change.baseline) {
      if (prior?.primary_key && !primaryChanges.has(entity.id)) {
        throw new Error(`${modelEntityLabel(entity)} · ${prior.name} 열을 삭제하려면 기본 키 구성 변경도 선택하세요.`);
      }
      if (prior && !constraintChanges.has(entity.id) && entity.constraints?.some(rule => rule.kind === "unique" && rule.columns.includes(prior.id))) {
        throw new Error(`${modelEntityLabel(entity)} · ${prior.name} 열을 삭제하려면 UNIQUE·CHECK 제약 변경도 선택하세요.`);
      }
      if (prior && !indexChanges.has(entity.id) && entity.indexes?.some(index => !replacedIndexes.has(index.id)
        && (index.columns.some(part => part.column === prior.id) || index.include?.includes(prior.id)))) {
        throw new Error(`${modelEntityLabel(entity)} · ${prior.name} 열을 삭제하려면 인덱스 변경도 선택하세요.`);
      }
      if (prior) entity.columns.splice(index, 1);
      continue;
    }
    const donor = sourceEntity(change.baselineEntity).columns.find(column => column.id === change.baseline);
    if (!donor) throw new Error("기준의 열을 찾을 수 없습니다. 다시 비교하세요.");
    const column: ModelColumn = { ...donor, ...(change.keepComment && { comment: prior?.comment }), id: prior?.id ?? crypto.randomUUID(),
      primary_key: prior?.primary_key ?? false, primary_key_position: prior?.primary_key_position };
    if (prior) entity.columns[index] = column;
    else entity.columns.push(column);
    fields.set(donor.id, column.id);
  }

  function translatedColumn(entity: ModelEntity, original: string) {
    const mapping = references.get(entity.id);
    const columnId = mapping?.columns.get(original);
    const column = mapping && columnId && entities.get(mapping.entity)?.columns.find(item => item.id === columnId);
    if (!column) {
      const name = entity.columns.find(item => item.id === original)?.name ?? original;
      throw new Error(`${modelEntityLabel(entity)} · ${name} 열을 함께 병합해야 합니다.`);
    }
    return column.id;
  }

  for (const change of changes) {
    if (change.kind === "index") {
      const donor = sourceEntity(change.baselineEntity);
      const entity = entityAt(change.currentEntity);
      const previous = entity.indexes ?? [];
      const source = donor.indexes?.find(index => index.id === change.baseline);
      if ((change.baseline && !source) || (change.current && !previous.some(index => index.id === change.current))) {
        throw new Error("병합할 인덱스를 찾을 수 없습니다. 다시 비교하세요.");
      }
      const retained = previous.filter(index => index.id !== change.current);
      entity.indexes = source ? [...retained, { ...source, id: change.current ?? crypto.randomUUID(),
        ...(source.include && { include: source.include.map(column => translatedColumn(donor, column)) }),
        columns: source.columns.map(part => ({ ...part, column: translatedColumn(donor, part.column) })) }] : retained;
      continue;
    }
    if (change.kind === "indexes") {
      const donor = sourceEntity(change.baseline);
      entityAt(change.current).indexes = copyIndexes(donor.indexes, column => translatedColumn(donor, column));
      continue;
    }
    if (change.kind === "constraints") {
      const donor = sourceEntity(change.baseline);
      const entity = entityAt(change.current);
      const kind = change.uniqueOnly ? "unique" : change.checkOnly ? "check" : undefined;
      const rules = kind ? donor.constraints?.filter(rule => rule.kind === kind) : donor.constraints;
      const copied = rules?.map(rule => rule.kind === "unique"
        ? { ...rule, id: crypto.randomUUID(), columns: rule.columns.map(column => translatedColumn(donor, column)) }
        : { ...rule, id: crypto.randomUUID() });
      entity.constraints = kind ? [...(entity.constraints ?? []).filter(rule => rule.kind !== kind), ...(copied ?? [])] : copied;
      continue;
    }
    if (change.kind === "primary_key") {
      const entity = entityAt(change.current);
      const donor = sourceEntity(change.baseline);
      const positions = new Map([...primaryPositions(donor.columns)].map(([id, position]) => [translatedColumn(donor, id), position]));
      entity.columns = entity.columns.map(column => ({ ...column, primary_key: positions.has(column.id), primary_key_position: positions.get(column.id) }));
      entity.primary_key_name = positions.size ? (change.keepKeyName ? entity.primary_key_name : donor.primary_key_name) : undefined;
    }
    if (change.kind !== "relation") continue;
    if (!change.baseline) {
      if (change.current) relations.delete(change.current);
      continue;
    }
    const donor = donorRelations.get(change.baseline);
    if (!donor) throw new Error("기준의 관계를 찾을 수 없습니다. 다시 비교하세요.");
    const from = sourceEntity(donor.source);
    const to = sourceEntity(donor.target);
    const source = references.get(from.id)?.entity;
    const target = references.get(to.id)?.entity;
    if (!source || !target || !entities.has(source) || !entities.has(target)) {
      throw new Error(`${modelEntityLabel(from)} → ${modelEntityLabel(to)} 관계에 필요한 엔터티를 함께 병합하세요.`);
    }
    const fields = donor.fields.map(pair => ({ source: translatedColumn(from, pair.source), target: translatedColumn(to, pair.target) }));
    const id = change.current ?? crypto.randomUUID();
    const previous = relations.get(id);
    const options = change.physicalOnly && previous ? {
      optional: previous.optional, identifying: previous.identifying, cardinality: previous.cardinality,
      ...(change.keepKeyName && { name: previous.name }),
    } : {};
    relations.set(id, { ...donor, ...options, id, source, target, fields });
    if (usesCandidateKey(donor, donorKeys)) keyedRelations.add(id);
    else keyedRelations.delete(id);
  }

  const names = new Map([...entities.values()].map(entity => [entity.id, modelEntityLabel(entity)]));
  const columns = new Map([...entities.values()].map(entity => [entity.id, new Set(entity.columns.map(column => column.id))]));
  const keys = candidateKeys(entities.values());
  const physical = current.engine || current.kind === "physical";
  const warnings = new Set<string>();
  if (current.engine === "snowflake") {
    for (const entity of entities.values()) {
      if (!entity.snowflake_hybrid && entity.indexes?.length) {
        throw new Error(`${modelEntityLabel(entity)}을 표준 테이블로 바꾸려면 인덱스 변경도 선택하세요.`);
      }
    }
  }
  for (const relation of relations.values()) {
    const source = columns.get(relation.source);
    const target = columns.get(relation.target);
    if (!source || !target || relation.fields.some(pair => !source.has(pair.source) || !target.has(pair.target))) {
      const label = (id: string) => names.get(id) ?? originalNames.get(id) ?? id;
      throw new Error(`${label(relation.source)} → ${label(relation.target)} 관계가 삭제할 엔터티나 열을 사용합니다. 관계 변경을 함께 선택하세요.`);
    }
    if (physical && keyedRelations.has(relation.id) && !usesCandidateKey(relation, keys)) {
      warnings.add(`${names.get(relation.source)} → ${names.get(relation.target)} 관계의 참조 열에 해당하는 기본 키 또는 UNIQUE 키가 사라졌습니다.`);
    }
  }

  const document: ModelDocument = { ...current, format: current.format === 2 || baseline.format === 2 ? 2 : 1,
    kind: changes.some(change => change.kind === "model_kind") ? baseline.kind : current.kind,
    entities: [...entities.values()], relationships: [...relations.values()],
    ...(current.diagram && { diagram: withoutRemovedEntities(current.diagram, [...entities.values()]) }) };
  return { document, warnings: [...warnings] };
}
