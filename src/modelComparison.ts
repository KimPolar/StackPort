import { cardinalities, modelEntityLabel, modelKinds, type ModelColumn, type ModelDocument, type ModelEngine, type ModelEntity } from "./schemaModel";
import { sqliteNameKey } from "./sqlCompletion";

export type ModelDdlChange = { operation: "add_column" | "change_default"; entity: string; column: string };
type Member = { category: string; name: string; before: string | null; after: string | null; change?: ModelDdlChange };
export type ModelDifference = { id: string; name: string; status: "added" | "removed" | "changed"; members: Member[] };
type LiveBaseline = {
  schema?: string;
  blockedAdds: ReadonlySet<string>;
  blockedDefaults?: ReadonlyMap<string, ReadonlySet<string>>;
};
type ComparisonOptions = { sameModel: boolean; live?: LiveBaseline };

function pairs<T extends { id: string }>(before: readonly T[], after: readonly T[], sameModel: boolean, key: (item: T) => string) {
  const previous = new Map(before.map(item => [item.id, item]));
  const matches = new Map<string, T>();
  if (sameModel) {
    for (const item of after) {
      const match = previous.get(item.id);
      if (match) {
        matches.set(item.id, match);
        previous.delete(match.id);
      }
    }
  }
  const byName = new Map([...previous.values()].map(item => [key(item), item]));
  for (const item of after) {
    if (matches.has(item.id)) continue;
    const match = byName.get(key(item));
    if (match) {
      matches.set(item.id, match);
      previous.delete(match.id);
      byName.delete(key(item));
    }
  }
  return [...after.map(item => [matches.get(item.id), item] as const), ...[...previous.values()].map(item => [item, undefined] as const)];
}

function primaryPositions(columns: ModelColumn[]) {
  const primary = columns.filter(column => column.primary_key);
  primary.sort((a, b) => (a.primary_key_position ?? Infinity) - (b.primary_key_position ?? Infinity));
  return new Map(primary.map((column, index) => [column.id, index + 1]));
}

function describeColumn(column: ModelColumn, key: number | undefined) {
  return [column.data_type || "자료형 미지정", column.required ? "필수" : "NULL 허용",
    key && `기본 키 ${key}`, column.default_sql && `기본값 ${column.default_sql}`].filter(Boolean).join(" · ");
}

function relationIndex(document: ModelDocument, physicalOnly: boolean, identity: (entity: ModelEntity) => string, nameKey: (name: string) => string) {
  const entities = new Map(document.entities.map(entity => [entity.id, { entity, columns: new Map(entity.columns.map(column => [column.id, column.name])) }]));
  const bySource = new Map<string, { key: string; label: string; description: string }[]>();
  const linked = new Set<string>();
  for (const relation of document.relationships) {
    const source = entities.get(relation.source);
    const target = entities.get(relation.target);
    if (!source || !target) continue;
    const mapping = relation.fields.map(field => {
      linked.add(JSON.stringify([relation.source, field.source]));
      linked.add(JSON.stringify([relation.target, field.target]));
      return [source.columns.get(field.source) ?? "?", target.columns.get(field.target) ?? "?"];
    });
    const label = `→ ${modelEntityLabel(target.entity)} (${mapping.map(([from, to]) => `${from} → ${to}`).join(", ")})`;
    const key = JSON.stringify([identity(target.entity), mapping.map(pair => pair.map(nameKey))]);
    const description = [!physicalOnly && `${cardinalities[relation.cardinality]} · ${relation.identifying ? "식별" : "비식별"} · ${relation.optional ? "선택" : "필수"}`,
      `삭제 ${relation.on_delete ?? "NO ACTION"}`, `갱신 ${relation.on_update ?? "NO ACTION"}`].filter(Boolean).join(" · ");
    const list = bySource.get(relation.source) ?? [];
    list.push({ key, label, description });
    bySource.set(relation.source, list);
  }
  return { bySource, linked };
}

export function compareSchemaModels(baseline: ModelDocument, current: ModelDocument, { sameModel, live }: ComparisonOptions) {
  const engine: ModelEngine | undefined = current.engine ?? baseline.engine;
  if (current.engine && baseline.engine && current.engine !== baseline.engine) {
    throw new Error("같은 DB 엔진의 모델을 선택하세요.");
  }
  const nameKey = engine === "sqlite" ? sqliteNameKey : engine === "postgres" ? (name: string) => name : (name: string) => name.toLowerCase();
  const schema = (entity: ModelEntity) => entity.schema ?? (engine === "postgres" ? "public" : engine === "sqlite" ? "main" : "");
  const identity = (entity: ModelEntity) => JSON.stringify([nameKey(schema(entity)), nameKey(entity.name)]);
  const scoped = (document: ModelDocument) => live?.schema === undefined ? document
    : { ...document, entities: document.entities.filter(entity => schema(entity) === live.schema) };
  const beforeModel = scoped(baseline);
  const afterModel = scoped(current);
  const beforeLinks = relationIndex(beforeModel, !!live, identity, nameKey);
  const afterLinks = relationIndex(afterModel, !!live, identity, nameKey);
  const allAfterLinks = live?.schema === undefined ? afterLinks : relationIndex(current, true, identity, nameKey);
  const differences: ModelDifference[] = [];
  let unchanged = 0;
  for (const [before, after] of pairs(beforeModel.entities, afterModel.entities, sameModel, identity)) {
    const entity = after ?? before;
    if (!entity) continue;
    const members: Member[] = [];
    const title = modelEntityLabel(entity);
    const beforeName = modelEntityLabel(before);
    const afterName = modelEntityLabel(after);
    const renamed = !!before && !!after && (before.name !== after.name || schema(before) !== schema(after));
    if (renamed) members.push({ category: "엔터티", name: "이름", before: beforeName, after: afterName });
    const mayAlter = before && after && !renamed;
    const beforePrimary = primaryPositions(before?.columns ?? []);
    const afterPrimary = primaryPositions(after?.columns ?? []);
    for (const [previous, next] of pairs(before?.columns ?? [], after?.columns ?? [], sameModel, column => nameKey(column.name))) {
      const column = next ?? previous;
      if (!column) continue;
      const beforePk = previous && beforePrimary.get(previous.id);
      const afterPk = next && afterPrimary.get(next.id);
      if (previous && next && previous.name === next.name && previous.data_type === next.data_type && previous.required === next.required
        && beforePk === afterPk && previous.default_sql?.trim() === next.default_sql?.trim()) continue;
      const member: Member = { category: "열", name: previous && next && previous.name !== next.name ? `${previous.name} → ${next.name}` : column.name,
        before: previous ? describeColumn(previous, beforePk) : null, after: next ? describeColumn(next, afterPk) : null };
      if (mayAlter && before && engine && after && next) {
        if (!previous && !live?.blockedAdds.has(before.id) && !next.required && !next.primary_key && next.default_sql === undefined
          && (engine !== "postgres" || !/^(smallserial|bigserial|serial[248]?)$/i.test(next.data_type.trim()))
          && !allAfterLinks.linked.has(JSON.stringify([after.id, next.id]))) {
          member.change = { operation: "add_column", entity: after.id, column: next.id };
        } else if (engine === "postgres" && previous?.name === next.name && previous.data_type === next.data_type
          && !live?.blockedDefaults?.get(before.id)?.has(previous.name)
          && previous.default_sql?.trim() !== next.default_sql?.trim()) {
          member.change = { operation: "change_default", entity: after.id, column: next.id };
        }
      }
      members.push(member);
    }
    const old = before ? beforeLinks.bySource.get(before.id) ?? [] : [];
    const desired = after ? afterLinks.bySource.get(after.id) ?? [] : [];
    const available = new Map<string, typeof old>();
    for (const link of old) {
      const group = available.get(link.key) ?? [];
      group.push(link);
      available.set(link.key, group);
    }
    // Match equivalent duplicates first so reordering relationships alone never reports a change.
    const missing = desired.filter(link => {
      const group = available.get(link.key);
      const index = group?.findIndex(candidate => candidate.description === link.description) ?? -1;
      if (index < 0) return true;
      group?.splice(index, 1);
      return false;
    });
    for (const link of missing) {
      const previous = available.get(link.key)?.shift();
      members.push({ category: "관계", name: link.label, before: previous?.description ?? null, after: link.description });
    }
    for (const links of available.values()) for (const link of links) {
      members.push({ category: "관계", name: link.label, before: link.description, after: null });
    }
    if (before && after && !members.length) unchanged++;
    else differences.push({ id: JSON.stringify([before?.id, after?.id]), name: title, status: !before ? "added" : !after ? "removed" : "changed", members });
  }
  const kindChange = current.kind !== baseline.kind && !live ? [modelKinds[baseline.kind], modelKinds[current.kind]] : null;
  return { differences, unchanged, engine, kindChange };
}
