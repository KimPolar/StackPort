import { cardinalities, isMysqlModel, modelEntityLabel, modelKinds, type ModelColumn, type ModelDocument, type ModelEngine, type ModelEntity, type ModelIndex } from "./schemaModel";
import { postgresEditorTokens, sqliteEditorTokens, tsqlEditorTokens, type SqlEditorToken } from "./editorSyntax";
import { sqliteNameKey } from "./sqlCompletion";

export type ModelDdlChange = { operation: "add_column" | "change_default" | "change_comment"; entity: string; column: string }
  | { operation: "create_table"; entity: string }
  | { operation: "set_index"; entity: string; index: string; replace: boolean }
  | { operation: "drop_index"; entity: string; name: string };
export type ModelMergeChange =
  | { kind: "entity"; baseline?: string; current?: string }
  | { kind: "identity"; baseline: string; current: string }
  | { kind: "snowflake_table_kind"; baseline: string; current: string }
  | { kind: "primary_key"; baseline: string; current: string; keepKeyName?: boolean }
  | { kind: "constraints"; baseline: string; current: string; uniqueOnly?: boolean; checkOnly?: boolean }
  | { kind: "indexes"; baseline: string; current: string }
  | { kind: "index"; baselineEntity: string; currentEntity: string; baseline?: string; current?: string }
  | { kind: "column"; baselineEntity: string; currentEntity: string; baseline?: string; current?: string; keepComment?: boolean }
  | { kind: "relation"; baseline?: string; current?: string; physicalOnly?: boolean; keepKeyName?: boolean }
  | { kind: "model_kind" };
export type ChangeOrigin = { kind: "database" | "model" | "conflict" | "uncertain"; common: string | null };
type Member = { category: string; name: string; before: string | null; after: string | null; change?: ModelDdlChange; merge?: ModelMergeChange; origin?: ChangeOrigin };
export type ModelDifference = { id: string; name: string; status: "added" | "removed" | "changed"; members: Member[];
  catalogUnknown?: boolean; create?: ModelDdlChange; merge?: ModelMergeChange };
export type ModelMatch = { baseline: string; current: string; columns: [string, string][] };
type IndexAccess = { create: boolean; drop: boolean; occupied: ReadonlySet<string>; protectedNames?: ReadonlySet<string>; unknownMissing?: boolean };
type LiveBaseline = {
  schema?: string;
  blockedAdds: ReadonlySet<string>;
  blockedDefaults?: ReadonlyMap<string, ReadonlySet<string>>;
  omittedDefaults?: ReadonlyMap<string, ReadonlySet<string>>;
  common?: ModelDocument;
  limitedCatalog?: boolean;
  unresolvedRelations?: boolean;
  keyNamesKnown?: boolean;
  sqliteOccupiedNames?: ReadonlySet<string>;
  indexes?: ReadonlyMap<string, IndexAccess>;
  knownUniqueConstraints?: ReadonlySet<string>;
  sqlServerCoverage?: {
    visibleDefinitions: ReadonlySet<string>;
    unknownPrimaryKeys: ReadonlySet<string>;
    unknownColumns: ReadonlyMap<string, ReadonlySet<string>>;
    knownConstraints: ReadonlySet<string>;
    changeableTables?: ReadonlySet<string>;
    creationScopes?: ReadonlyMap<string, ReadonlySet<string>>;
  };
  oracleCoverage?: {
    unknownPrimaryKeys: ReadonlySet<string>;
    unknownColumns: ReadonlyMap<string, ReadonlySet<string>>;
    knownConstraints: ReadonlySet<string>;
    changeableTables?: ReadonlySet<string>;
    hiddenColumns?: ReadonlyMap<string, ReadonlySet<string>>;
    occupiedNames?: ReadonlySet<string>;
  };
  snowflakeCoverage?: {
    unknownPrimaryKeys: ReadonlySet<string>;
    unknownColumns: ReadonlyMap<string, ReadonlySet<string>>;
    knownConstraints: ReadonlySet<string>;
    knownChecks: ReadonlySet<string>;
    unknownRelations: ReadonlySet<string>;
    unknownTableKinds: ReadonlySet<string>;
    completeDefinitions: ReadonlySet<string>;
    occupiedNames?: ReadonlySet<string>;
  };
  postgresCreationScopes?: ReadonlyMap<string, ReadonlySet<string>>;
  mysqlCreationScope?: { occupiedNames: ReadonlySet<string>; caseInsensitive: boolean };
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

export function primaryPositions(columns: ModelColumn[]) {
  const primary = columns.filter(column => column.primary_key);
  primary.sort((a, b) => (a.primary_key_position ?? Infinity) - (b.primary_key_position ?? Infinity));
  return new Map(primary.map((column, index) => [column.id, index + 1]));
}

function describeColumn(column: ModelColumn, key: number | undefined, engine: ModelEngine | undefined) {
  const sequence = column.snowflake_identity;
  const identity = sequence ? `자동 증가 ${sequence.start}부터 ${sequence.increment}씩${sequence.ordered === undefined ? "" : sequence.ordered ? " · ORDER" : " · NOORDER"}`
    : column.identity === "always" ? "자동 증가 · 항상 생성" : column.identity && "자동 증가";
  return [column.data_type || "자료형 미지정", column.required || engine !== "snowflake" && column.identity ? "필수" : "NULL 허용",
    identity,
    key && `기본 키 ${key}`, column.default_sql && `기본값 ${column.default_sql}`, column.comment && `주석 ${column.comment}`].filter(Boolean).join(" · ");
}

function describeConstraints(entity: ModelEntity | undefined) {
  const names = new Map(entity?.columns.map(column => [column.id, column.name]));
  return (entity?.constraints ?? []).map(rule => {
    const definition = rule.kind === "unique" ? `UNIQUE (${rule.columns.map(id => names.get(id) ?? "?").join(", ")})`
      : `CHECK (${rule.expression.trim()})`;
    return rule.name ? `${rule.name} · ${definition}` : definition;
  }).sort();
}

function uniqueConstraints(entity: ModelEntity, nameKey: (name: string) => string) {
  const names = new Map(entity.columns.map(column => [column.id, column.name]));
  const keys = (entity.constraints ?? []).filter(rule => rule.kind === "unique").map(rule => {
    const columns = rule.columns.map(id => names.get(id) ?? "?");
    const key = JSON.stringify([rule.name && nameKey(rule.name), columns.map(nameKey)]);
    const label = `UNIQUE (${columns.join(", ")})`;
    return { key, label: rule.name ? `${rule.name} · ${label}` : label };
  });
  return { identity: JSON.stringify(keys.map(item => item.key).sort()), label: keys.map(item => item.label).sort().join(" · ") || null };
}

function constraintsWithChecks(entity: ModelEntity, nameKey: (name: string) => string, expressionKey: (expression: string) => string) {
  const unique = uniqueConstraints(entity, nameKey);
  const checks = (entity.constraints ?? []).flatMap(rule => rule.kind === "check" ? [{
    key: JSON.stringify([rule.name && nameKey(rule.name), expressionKey(rule.expression)]),
    label: `${rule.name ? `${rule.name} · ` : ""}CHECK (${rule.expression})`,
  }] : []);
  return { identity: JSON.stringify([unique.identity, checks.map(item => item.key).sort()]),
    label: [unique.label, ...checks.map(item => item.label).sort()].filter(Boolean).join(" · ") || null };
}

function indexDefinition(entity: ModelEntity, index: ModelIndex) {
  const names = new Map(entity.columns.map(column => [column.id, column.name]));
  const columns = index.columns.map(part => [names.get(part.column) ?? "?", part.descending] as const);
  const keys = columns.map(([name, descending]) => `${name} ${descending ? "DESC" : "ASC"}`).join(", ");
  const condition = index.where_sql?.trim();
  const include = index.include?.map(id => names.get(id) ?? "?") ?? [];
  return { columns, unique: index.unique, condition, include, label: `${index.unique ? "UNIQUE " : ""}(${keys})${include.length ? ` INCLUDE (${include.join(", ")})` : ""}${condition ? ` WHERE ${condition}` : ""}` };
}

function describeIndexes(entity: ModelEntity | undefined) {
  return entity?.indexes?.map(index => `${index.name} · ${indexDefinition(entity, index).label}`).sort() ?? [];
}

function predicateTokens(tokens: SqlEditorToken[]) {
  let first = 0;
  let last = tokens.length - 1;
  while (tokens[first]?.text === "(" && tokens[last]?.text === ")") {
    let depth = 1;
    let position = first + 1;
    for (; position < last && depth > 0; position++) {
      if (tokens[position].text === "(") depth++;
      else if (tokens[position].text === ")") depth--;
    }
    if (depth === 0) break;
    first++;
    last--;
  }
  return tokens.slice(first, last + 1);
}

function sqlServerExpression(value: string) {
  return JSON.stringify(predicateTokens(tsqlEditorTokens(value)).map(token => {
    // Keep identifiers and string contents case-sensitive when the catalog collation is unknown.
    const text = token.kind === "word" && /^(?:is|not|null|and|or|in|between|like|convert|cast)$/i.test(token.text)
      ? token.text.toLowerCase() : token.kind === "string" ? token.text.replace(/^n'/i, "N'") : token.text;
    return [token.kind, text];
  }));
}

function sqlServerType(value: string) {
  const native = /^\s*(?:\[([a-z0-9_]+)\]|([a-z0-9_]+))\s*(\(\s*(?:max|\d+)(?:\s*,\s*\d+)?\s*\))?\s*$/i.exec(value);
  const kind = (native?.[1] ?? native?.[2])?.toLowerCase();
  if (!kind || !/^(?:bigint|binary|bit|char|date|datetime|datetime2|datetimeoffset|decimal|float|int|integer|money|nchar|numeric|nvarchar|real|smalldatetime|smallint|smallmoney|time|tinyint|uniqueidentifier|varbinary|varchar)$/.test(kind)) {
    return value.trim();
  }
  return `${kind}${(native?.[3] ?? "").replace(/\s/g, "").toLowerCase()}`;
}

function oracleType(value: string) {
  const number = /^\s*number\s*\(\s*(\d+|\*)\s*(?:,\s*([+-]?\d+)\s*)?\)\s*$/i.exec(value);
  return number ? `NUMBER(${number[1]},${Number(number[2] ?? 0)})` : value.trim();
}

function snowflakeType(value: string) {
  const type = /^\s*([a-z][a-z0-9_]*(?:\s+[a-z]+)*)\s*(?:\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\))?\s*$/i.exec(value);
  if (!type) return value.trim();
  const [, base, size, scale] = type;
  const name = base.toUpperCase().replace(/\s+/g, " ");
  if (/^(?:NUMBER|DECIMAL|NUMERIC|FIXED|INT|INTEGER|BIGINT|SMALLINT|TINYINT|BYTEINT)$/.test(name)) {
    return `NUMBER(${Number(size ?? 38)},${Number(scale ?? 0)})`;
  }
  const character = /^(?:CHAR|CHARACTER|NCHAR)$/.test(name);
  const canonical = character || /^(?:TEXT|STRING|VARCHAR|CHARACTER VARYING|CHAR VARYING|NVARCHAR|NVARCHAR2)$/.test(name) ? "VARCHAR"
    : name === "VARBINARY" ? "BINARY" : name === "BOOL" ? "BOOLEAN"
    : /^(?:FLOAT4|FLOAT8|DOUBLE|DOUBLE PRECISION|REAL)$/.test(name) ? "FLOAT" : name;
  if (size === undefined && canonical === "VARCHAR") return character ? "VARCHAR(1)" : "VARCHAR(16777216)";
  if (size === undefined && canonical === "BINARY") return "BINARY(8388608)";
  return size === undefined ? canonical : `${canonical}(${[size, scale].filter(part => part !== undefined).map(Number).join(",")})`;
}

function snowflakeIndexCandidates(before: ModelEntity, after: ModelEntity, members: Member[]) {
  const additions = new Set(members.flatMap(member => member.change?.operation === "add_column" ? [member.change.column] : []));
  const liveColumns = new Map(before.columns.map(column => [column.name, column]));
  const liveNames = new Map(before.columns.map(column => [column.id, column.name]));
  const modelColumns = new Map(after.columns.map(column => [column.id, column]));
  const keys = new Set(before.indexes?.map(index => JSON.stringify(index.columns.map(part => liveNames.get(part.column)))));
  function supported(id: string, key: boolean) {
    const model = modelColumns.get(id);
    if (!model) return false;
    const live = liveColumns.get(model.name);
    if (!live && !additions.has(id)) return false;
    return (live ? [live, model] : [model]).every(column => {
      const type = snowflakeType(column.data_type);
      return !/^(ARRAY|OBJECT|VARIANT|GEOGRAPHY|GEOMETRY)\b/i.test(type)
        && !(key && /^(VECTOR|TIMESTAMP_TZ|TIMESTAMPTZ|TIMESTAMP WITH TIME ZONE)\b/i.test(type));
    });
  }
  return new Set(after.indexes?.filter(index =>
    !index.unique && index.where_sql === undefined && index.columns.length > 0
    && index.columns.every(part => !part.descending && supported(part.column, true))
    && (!index.include || index.include.every(id => supported(id, false)))
    && !keys.has(JSON.stringify(index.columns.map(part => modelColumns.get(part.column)?.name)))
  ).map(index => index.id));
}

function compareLiveIndexes(before: ModelEntity, after: ModelEntity, ancestor: ModelEntity | undefined,
  access: IndexAccess, engine: ModelEngine, checkpoint: boolean, snowflakeCandidates?: ReadonlySet<string>): Member[] {
  const postgres = engine === "postgres";
  const sqlServer = engine === "sql_server";
  const mysql = isMysqlModel(engine);
  const nameKey = postgres || sqlServer || engine === "oracle" || engine === "snowflake" ? (value: string) => value
    : mysql ? (value: string) => value.toLowerCase() : sqliteNameKey;
  const textColumns = postgres ? new Set(before.columns.filter(column => column.data_type === "text").map(column => column.name)) : new Set<string>();
  const textColumn = (token: SqlEditorToken) => token.kind === "word" ? textColumns.has(sqliteNameKey(token.text))
    : token.kind === "identifier" && textColumns.has(token.text.slice(1, -1).replaceAll('""', '"'));
  const conditionKey = (condition?: string) => {
    if (!condition) return undefined;
    if (sqlServer) return sqlServerExpression(condition);
    const tokens = predicateTokens((postgres ? postgresEditorTokens : sqliteEditorTokens)(condition));
    // PostgreSQL deparses the implicit cast in a comparison against a text column.
    if (postgres && tokens.length === 5 && textColumn(tokens[0]) && /^(=|<>|<|<=|>|>=)$/.test(tokens[1].text)
      && tokens[2].kind === "string" && tokens[2].text.startsWith("'") && tokens[3].text === "::" && tokens[4].text.toLowerCase() === "text") tokens.splice(3);
    return tokens.map(token => token.kind === "word" ? sqliteNameKey(token.text) : token.text);
  };
  type Definition = ReturnType<typeof indexDefinition>;
  const equal = (left: Definition, right: Definition) => left.unique === right.unique && left.columns.length === right.columns.length
    && left.columns.every(([name, desc], position) => nameKey(name) === nameKey(right.columns[position][0]) && desc === right.columns[position][1])
    && JSON.stringify(left.include.map(nameKey).sort()) === JSON.stringify(right.include.map(nameKey).sort())
    && JSON.stringify(conditionKey(left.condition)) === JSON.stringify(conditionKey(right.condition));
  const indexKey = (index: ModelIndex) => nameKey(index.name);
  const common = new Map(ancestor?.indexes?.map(index => [indexKey(index), indexDefinition(ancestor, index)]));
  const modelColumns = new Map(after.columns.map(column => [column.id, nameKey(column.name)]));
  const representedByConstraint = (index: ModelIndex, current: Definition) => mysql && index.unique && after.constraints?.some(rule =>
    rule.kind === "unique" && (!rule.name || nameKey(rule.name) === indexKey(index)) && rule.columns.length === current.columns.length
    && rule.columns.every((id, position) => modelColumns.get(id) === nameKey(current.columns[position][0])));
  return pairs(before.indexes ?? [], after.indexes ?? [], false, indexKey).flatMap(([old, desired]) => {
    const index = desired ?? old;
    if (!index) return [];
    const previous = old && indexDefinition(before, old);
    const next = desired && indexDefinition(after, desired);
    if (old && previous && !desired && representedByConstraint(old, previous)) return [];
    if (previous && next && equal(previous, next)) return [];
    const key = indexKey(index);
    const occupied = !old && access.occupied.has(sqlServer ? key.toLowerCase() : key);
    const unknown = !old && access.unknownMissing;
    const protectedIndex = access.protectedNames?.has(key);
    const legalName = engine === "sqlite" ? !key.startsWith("sqlite_") : !mysql || key !== "primary";
    const allowed = !occupied && !unknown && !protectedIndex && legalName
      && (engine !== "oracle" || !desired?.where_sql)
      && (engine !== "snowflake" || !old && desired && snowflakeCandidates?.has(desired.id))
      && (!desired || access.create) && (!old || access.drop);
    const origin = checkpoint && changeOrigin(common.get(key), previous, next, equal, value => value.label, occupied || !!unknown);
    const change: ModelDdlChange | undefined = allowed ? desired
      ? { operation: "set_index", entity: after.id, index: desired.id, replace: !!old }
      : { operation: "drop_index", entity: after.id, name: index.name } : undefined;
    return [{ category: "인덱스", name: index.name,
      before: previous ? `${previous.label}${protectedIndex ? " · 교체·삭제 제한" : ""}` : occupied ? "이름이 이미 사용 중" : unknown ? "조회 범위에서 확인되지 않음" : null, after: next?.label ?? null,
      ...(change && { change }), ...(origin && { origin }), ...(!occupied && !unknown && { merge: { kind: "index" as const,
        baselineEntity: before.id, currentEntity: after.id, baseline: old?.id, current: desired?.id } }) }];
  });
}

function sameDefault(before: ModelColumn, after: ModelColumn, liveEngine?: ModelEngine) {
  const previous = before.default_sql?.trim();
  const next = after.default_sql?.trim();
  if (previous === next) return true;
  if (liveEngine === "sql_server" && previous && next) return sqlServerExpression(previous) === sqlServerExpression(next);
  if (liveEngine !== "postgres" || before.data_type !== "text" || after.data_type !== "text" || !previous || !next) return false;
  // PostgreSQL's catalog renders a plain text literal with an explicit cast.
  const plainText = /^('(?:''|[^'\\])*')(?:\s*::\s*text)?$/i;
  const literal = plainText.exec(previous)?.[1];
  return literal !== undefined && literal === plainText.exec(next)?.[1];
}

function changeOrigin<T>(common: T | undefined, database: T | undefined, model: T | undefined,
  equal: (a: T, b: T) => boolean, describe: (value: T) => string | null, uncertain: boolean): ChangeOrigin {
  const detail = common === undefined ? null : describe(common);
  if (uncertain) return { kind: "uncertain", common: detail };
  const matches = (value: T | undefined) => value === undefined || common === undefined ? value === common : equal(common, value);
  const databaseChanged = !matches(database);
  const modelChanged = !matches(model);
  return { kind: databaseChanged && modelChanged ? "conflict" : databaseChanged ? "database" : modelChanged ? "model" : "uncertain", common: detail };
}

function relationIndex(document: ModelDocument, physicalOnly: boolean, keyNamesKnown: boolean, identity: (entity: ModelEntity) => string, nameKey: (name: string) => string, sameModel: boolean, unknownActionBaseline = false) {
  const entities = new Map(document.entities.map(entity => [entity.id, { entity, columns: new Map(entity.columns.map(column => [column.id, column.name])) }]));
  const bySource = new Map<string, { id: string; name?: string; key: string; targetKey: string; label: string; description: string; unknownActions: boolean }[]>();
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
    const targetKey = identity(target.entity);
    const key = sameModel ? JSON.stringify([target.entity.id, relation.fields]) : JSON.stringify([targetKey, mapping.map(pair => pair.map(nameKey))]);
    const missingAction = unknownActionBaseline ? "확인 필요" : "NO ACTION";
    const unknownActions = unknownActionBaseline && (!relation.on_delete || !relation.on_update);
    const description = [keyNamesKnown && relation.name, !physicalOnly && `${cardinalities[relation.cardinality]} · ${relation.identifying ? "식별" : "비식별"} · ${relation.optional ? "선택" : "필수"}`,
      `삭제 ${relation.on_delete ?? missingAction}`, `갱신 ${relation.on_update ?? missingAction}`].filter(Boolean).join(" · ");
    const list = bySource.get(relation.source) ?? [];
    list.push({ id: relation.id, name: relation.name, key, targetKey, label, description, unknownActions });
    bySource.set(relation.source, list);
  }
  return { bySource, linked };
}

export function compareSchemaModels(baseline: ModelDocument, current: ModelDocument, { sameModel, live }: ComparisonOptions) {
  const engine: ModelEngine | undefined = current.engine ?? baseline.engine;
  if (current.engine && baseline.engine && current.engine !== baseline.engine) {
    throw new Error("같은 DB 엔진의 모델을 선택하세요.");
  }
  if (engine === "snowflake" && current.engine !== baseline.engine) throw new Error("Snowflake 물리 모델을 함께 선택하세요.");
  const common = live?.common;
  const liveMysql = !!live && isMysqlModel(engine);
  const liveSqlServer = !!live && engine === "sql_server";
  const liveOracle = !!live && engine === "oracle";
  const liveSnowflake = !!live && engine === "snowflake";
  const snowflakeCoverage = live?.snowflakeCoverage;
  const sqlServerCoverage = live?.sqlServerCoverage;
  const catalogCoverage = sqlServerCoverage ?? live?.oracleCoverage ?? snowflakeCoverage;
  const scopedRelationContext = liveMysql || liveSqlServer || liveOracle || liveSnowflake;
  if (common?.engine && engine && common.engine !== engine) throw new Error("비교할 연결과 같은 DB 엔진의 공통 기준 버전을 선택하세요.");
  const nameKey = engine === "sqlite" ? sqliteNameKey : engine === "postgres" || engine === "sql_server" || engine === "oracle" || engine === "snowflake"
    ? (name: string) => name : (name: string) => name.toLowerCase();
  const tableNameKey = isMysqlModel(engine) ? (name: string) => name : nameKey;
  const typeKey = liveSqlServer ? sqlServerType : liveOracle ? oracleType : liveSnowflake ? snowflakeType : (name: string) => name;
  const defaultSchema = engine === "postgres" ? "public" : engine === "sqlite" ? "main" : engine === "sql_server" ? "dbo"
    : engine === "snowflake" ? "PUBLIC" : liveOracle ? live.schema ?? "" : "";
  const schema = (entity: ModelEntity) => entity.schema ?? defaultSchema;
  const identity = (entity: ModelEntity) => JSON.stringify([tableNameKey(schema(entity)), tableNameKey(entity.name)]);
  const defaultEqual = (a: ModelColumn, b: ModelColumn) => sameDefault(a, b, live ? engine : undefined)
    || ((liveOracle || liveMysql && !a.required && !b.required)
      && [a.default_sql, b.default_sql].every(value => value === undefined || /^NULL$/i.test(value.trim())));
  const scoped = (document: ModelDocument) => live?.schema === undefined ? document
    : { ...document, entities: document.entities.filter(entity => schema(entity) === live.schema) };
  const beforeModel = scoped(baseline);
  const afterModel = scoped(current);
  const commonModel = common && scoped(common);
  if ((liveOracle || liveSnowflake) && [afterModel, commonModel].some(model => model && new Set(model.entities.map(identity)).size !== model.entities.length)) {
    throw new Error("선택한 스키마에서 같은 이름의 모델 테이블이 겹칩니다. 모델의 스키마를 확인하세요.");
  }
  const keyNamesKnown = !live || !!live.keyNamesKnown;
  const beforeLinks = relationIndex(scopedRelationContext ? baseline : beforeModel, !!live, keyNamesKnown, identity, nameKey, sameModel, liveMysql || liveSnowflake);
  const afterLinks = relationIndex(scopedRelationContext ? current : afterModel, !!live, keyNamesKnown, identity, nameKey, sameModel);
  const allAfterLinks = live?.schema === undefined ? afterLinks : relationIndex(current, true, keyNamesKnown, identity, nameKey, sameModel);
  const commonTables = new Map(commonModel?.entities.map(entity => [identity(entity), entity]));
  const commonLinks = commonModel && relationIndex(scopedRelationContext && common ? common : commonModel, true, keyNamesKnown, identity, nameKey, false);
  const observedTables = new Set(live?.limitedCatalog ? (scopedRelationContext ? baseline : beforeModel).entities.map(identity) : []);
  const differences: ModelDifference[] = [];
  const matches: ModelMatch[] = [];
  if (scopedRelationContext && live?.schema !== undefined) {
    const targets = new Map(current.entities.filter(entity => schema(entity) !== live.schema).map(entity => [identity(entity), entity]));
    for (const neighbor of baseline.entities.filter(entity => schema(entity) !== live.schema)) {
      const model = targets.get(identity(neighbor));
      if (!model) continue;
      const columns = new Map(model.columns.map(column => [nameKey(column.name), column.id]));
      matches.push({ baseline: neighbor.id, current: model.id, columns: neighbor.columns.flatMap(column => {
        const match = columns.get(nameKey(column.name));
        return match ? [[column.id, match]] : [];
      }) });
    }
  }
  let unchanged = 0;
  for (const [before, after] of pairs(beforeModel.entities, afterModel.entities, sameModel, identity)) {
    const entity = after ?? before;
    if (!entity) continue;
    const members: Member[] = [];
    const title = modelEntityLabel(entity);
    const beforeName = modelEntityLabel(before);
    const afterName = modelEntityLabel(after);
    const ancestor = commonTables.get(identity(entity));
    const pgNames = after && live?.postgresCreationScopes?.get(schema(after));
    const mysqlScope = live?.mysqlCreationScope;
    const sqlServerNames = after && sqlServerCoverage?.creationScopes?.get(schema(after));
    const oracleNames = liveOracle && live?.oracleCoverage?.occupiedNames;
    const snowflakeNames = liveSnowflake && live.schema !== undefined && snowflakeCoverage?.occupiedNames;
    const canCreate = !before && !!after?.columns.length && (
      (engine === "sqlite" && !!live?.sqliteOccupiedNames && sqliteNameKey(schema(after)) === "main"
        && !sqliteNameKey(after.name).startsWith("sqlite_") && !live.sqliteOccupiedNames.has(sqliteNameKey(after.name)))
      || (engine === "postgres" && !!pgNames && !pgNames.has(after.name))
      || (liveSqlServer && !!sqlServerNames && !after.name.startsWith("#") && !sqlServerNames.has(after.name.toLowerCase()))
      || (!!oracleNames && !oracleNames.has(after.name))
      || (!!snowflakeNames && !snowflakeNames.has(after.name))
      || (liveMysql && !!mysqlScope && !mysqlScope.occupiedNames.has(mysqlScope.caseInsensitive ? after.name.toLowerCase() : after.name)));
    const unknownDatabaseTable = !before && !!live?.limitedCatalog && (!canCreate || liveSnowflake);
    const renamed = !!before && !!after && (before.name !== after.name || schema(before) !== schema(after));
    if (renamed && before && after) {
      const origin = common && changeOrigin(ancestor ? modelEntityLabel(ancestor) : undefined, beforeName, afterName,
        (a, b) => a === b, value => value, false);
      members.push({ category: "엔터티", name: "이름", before: beforeName, after: afterName,
        merge: { kind: "identity", baseline: before.id, current: after.id }, ...(origin && { origin }) });
    }
    const mayAlter = before && after && !renamed;
    const unknownTableKind = !!(before && snowflakeCoverage?.unknownTableKinds.has(before.id));
    const partialSnowflakeTable = !!(before && snowflakeCoverage && !snowflakeCoverage.completeDefinitions.has(before.id));
    if (engine === "snowflake" && before && after && !unknownTableKind && !!before.snowflake_hybrid !== !!after.snowflake_hybrid) {
      members.push({ category: "테이블", name: "Snowflake 테이블 종류",
        before: before.snowflake_hybrid ? "하이브리드 테이블" : "표준 테이블",
        after: after.snowflake_hybrid ? "하이브리드 테이블" : "표준 테이블",
        ...(common && { origin: changeOrigin(ancestor ? !!ancestor.snowflake_hybrid : undefined,
          !!before.snowflake_hybrid, !!after.snowflake_hybrid, (a, b) => a === b,
          value => value ? "하이브리드 테이블" : "표준 테이블", false) }),
        merge: { kind: "snowflake_table_kind", baseline: before.id, current: after.id } });
    }
    const omittedDefaults = before && live?.omittedDefaults?.get(before.id);
    const unknownColumns = before && catalogCoverage?.unknownColumns.get(before.id);
    const definitionVisible = !!(before && sqlServerCoverage?.visibleDefinitions.has(before.id));
    const unknownPrimary = !!(before && catalogCoverage?.unknownPrimaryKeys.has(before.id));
    const canChangeSqlServer = !!(before && sqlServerCoverage?.changeableTables?.has(before.id));
    const canChangeOracle = !!(before && live?.oracleCoverage?.changeableTables?.has(before.id));
    const canChangeSnowflake = !!(snowflakeNames && before && after && snowflakeNames.has(before.name)
      && snowflakeCoverage?.completeDefinitions.has(before.id) && !unknownTableKind && !unknownPrimary
      && !unknownColumns?.size && !omittedDefaults?.size && !!before.snowflake_hybrid === !!after.snowflake_hybrid);
    const hiddenOracleColumns = before && live?.oracleCoverage?.hiddenColumns?.get(before.id);
    const beforePrimary = primaryPositions(before?.columns ?? []);
    const afterPrimary = primaryPositions(after?.columns ?? []);
    const ancestorPrimary = primaryPositions(ancestor?.columns ?? []);
    const matchedColumns = pairs(before?.columns ?? [], after?.columns ?? [], sameModel, column => nameKey(column.name));
    const columnMatches = matchedColumns.flatMap(([previous, next]): [string, string][] => previous && next ? [[previous.id, next.id]] : []);
    if (before && after) {
      matches.push({ baseline: before.id, current: after.id, columns: columnMatches });
      const translation = new Map(columnMatches);
      const beforeKeys = [...beforePrimary.keys()];
      const afterKeys = [...afterPrimary.keys()];
      if (beforeKeys.length !== afterKeys.length || beforeKeys.some((id, index) => translation.get(id) !== afterKeys[index])
        || (keyNamesKnown && before.primary_key_name !== after.primary_key_name)) {
        const keyNames = (entity: ModelEntity, keys: string[]) => {
          const names = new Map(entity.columns.map(column => [column.id, column.name]));
          return { name: keyNamesKnown ? entity.primary_key_name : undefined, columns: keys.map(id => names.get(id)!) };
        };
        const describeKeys = (keys: ReturnType<typeof keyNames>) => [keys.name, keys.columns.join(", ")].filter(Boolean).join(" · ") || null;
        const databaseKeys = keyNames(before, beforeKeys);
        const modelKeys = keyNames(after, afterKeys);
        const origin = common && changeOrigin(ancestor ? keyNames(ancestor, [...ancestorPrimary.keys()]) : { name: undefined, columns: [] }, databaseKeys, modelKeys,
          (a, b) => a.name === b.name && a.columns.length === b.columns.length && a.columns.every((name, index) => nameKey(name) === nameKey(b.columns[index])), describeKeys, unknownPrimary);
        members.push({ category: "기본 키", name: "구성과 순서", before: unknownPrimary ? "조회 범위에서 확인되지 않음" : describeKeys(databaseKeys), after: describeKeys(modelKeys),
          ...(!unknownPrimary && { merge: { kind: "primary_key", baseline: before.id, current: after.id, ...(!keyNamesKnown && { keepKeyName: true }) } }), ...(origin && { origin }) });
      }
    }
    const ancestorColumns = new Map(ancestor?.columns.map(column => [nameKey(column.name), column]));
    for (const [previous, next] of matchedColumns) {
      const column = next ?? previous;
      if (!column) continue;
      const beforePk = previous && beforePrimary.get(previous.id);
      const afterPk = next && afterPrimary.get(next.id);
      const compareComment = !live || liveMysql || liveOracle || liveSnowflake || liveSqlServer && (definitionVisible || previous?.comment !== undefined);
      const sameDefinition = (a: ModelColumn, b: ModelColumn) =>
        a.name === b.name && typeKey(a.data_type) === typeKey(b.data_type)
        && a.identity === b.identity && (engine !== "snowflake" && a.identity !== undefined || a.required === b.required)
        && a.snowflake_identity?.start === b.snowflake_identity?.start
        && a.snowflake_identity?.increment === b.snowflake_identity?.increment
        && a.snowflake_identity?.ordered === b.snowflake_identity?.ordered
        && defaultEqual(a, b);
      const columnEqual = (a: ModelColumn, b: ModelColumn) => sameDefinition(a, b) && (!compareComment || a.comment === b.comment);
      if (previous && next && columnEqual(previous, next)) continue;
      const unknownColumn = !previous && (liveMysql || liveSqlServer && !definitionVisible || hiddenOracleColumns?.has(column.name)
        || liveSnowflake && (!before || unknownTableKind));
      const protectedColumn = !!(previous && (omittedDefaults?.has(previous.name) || unknownColumns?.has(previous.name)));
      const origin = common && changeOrigin(ancestorColumns.get(nameKey(column.name)), previous, next, columnEqual,
        field => describeColumn(field, ancestorPrimary.get(field.id), engine),
        unknownDatabaseTable || unknownColumn || protectedColumn);
      const member: Member = { category: "열", name: previous && next && previous.name !== next.name ? `${previous.name} → ${next.name}` : column.name,
        before: previous ? `${describeColumn(previous, beforePk, engine)}${protectedColumn && (liveSqlServer || liveOracle || liveSnowflake) ? " · 일부 정의 확인 필요" : ""}` : unknownColumn ? "조회 범위에서 확인되지 않음" : null,
        after: next ? describeColumn(next, afterPk, engine) : null, ...(origin && { origin }) };
      if (before && after && (previous || !live || liveSnowflake && !unknownColumn) && !protectedColumn) {
        member.merge = { kind: "column", baselineEntity: before.id, currentEntity: after.id, baseline: previous?.id, current: next?.id,
          ...(!compareComment && { keepComment: true }) };
      }
      if (mayAlter && before && engine && (engine !== "snowflake" || canChangeSnowflake) && (engine !== "oracle" || canChangeOracle) && (engine !== "sql_server" || canChangeSqlServer)
        && after && next && (!isMysqlModel(engine) || liveMysql)) {
        if (!previous && !live?.blockedAdds.has(before.id) && !next.required && !next.primary_key && !next.identity && next.default_sql === undefined
          && (liveSnowflake ? !after.constraints?.some(rule => rule.kind === "unique" && rule.columns.includes(next.id)) : next.comment === undefined)
          && !hiddenOracleColumns?.has(next.name)
          && (engine !== "postgres" || !/^(smallserial|bigserial|serial[248]?)$/i.test(next.data_type.trim()))
          && !allAfterLinks.linked.has(JSON.stringify([after.id, next.id]))) {
          member.change = { operation: "add_column", entity: after.id, column: next.id };
        } else if (canChangeSnowflake && previous && beforePk === afterPk && sameDefinition(previous, next) && previous.comment !== next.comment) {
          member.change = { operation: "change_comment", entity: after.id, column: next.id };
        } else if ((engine === "postgres" || liveMysql || canChangeSqlServer || canChangeOracle) && previous?.name === next.name
          && typeKey(previous.data_type) === typeKey(next.data_type)
          && !previous.identity && !next.identity
          && !live?.blockedDefaults?.get(before.id)?.has(previous.name)
          && (!(liveMysql || liveSqlServer || liveOracle) || (previous.required === next.required && previous.primary_key === next.primary_key))
          && !defaultEqual(previous, next)) {
          member.change = { operation: "change_default", entity: after.id, column: next.id };
        }
      }
      members.push(member);
    }
    const old = before ? beforeLinks.bySource.get(before.id) ?? [] : [];
    const desired = after ? afterLinks.bySource.get(after.id) ?? [] : [];
    const ancestorLinks = ancestor ? commonLinks?.bySource.get(ancestor.id) ?? [] : [];
    const appendRelation = (previous: typeof old[number] | undefined, next: typeof desired[number] | undefined) => {
      const link = next ?? previous;
      if (!link) return;
      const candidates = ancestorLinks.filter(item => liveSnowflake && link.name ? item.name === link.name : item.key === link.key);
      const unknownDatabaseRelation = !previous && (!!live?.unresolvedRelations
        || (liveSnowflake && (!before || snowflakeCoverage?.unknownRelations.has(before.id)))
        || (!!live?.limitedCatalog && !observedTables.has(link.targetKey)));
      const origin = common && changeOrigin(candidates.length === 1 ? candidates[0] : undefined, previous, next,
        (a, b) => a.description === b.description && (!liveSnowflake || a.key === b.key),
        value => liveSnowflake ? `${value.description} · ${value.label}` : value.description,
        unknownDatabaseTable || unknownDatabaseRelation || !!previous?.unknownActions || candidates.length > 1
        || old.filter(item => item.key === link.key).length > 1 || desired.filter(item => item.key === link.key).length > 1);
      members.push({ category: "관계", name: link.label,
        before: previous ? `${previous.description}${next && previous.key !== next.key ? ` · ${previous.label}` : ""}`
          : liveSnowflake && unknownDatabaseRelation ? "조회 범위에서 확인되지 않음" : null,
        after: next?.description ?? null, ...(origin && { origin }),
        ...((previous || !live || liveSnowflake && !unknownDatabaseRelation) && !(previous?.unknownActions && (next || liveSnowflake))
          && { merge: { kind: "relation", baseline: previous?.id, current: next?.id,
            ...(live && next && { physicalOnly: true, ...(!keyNamesKnown && { keepKeyName: true }) }) } }) });
    };
    const stable = new Set<string>();
    if (sameModel) {
      const oldById = new Map(old.map(link => [link.id, link]));
      for (const link of desired) {
        const previous = oldById.get(link.id);
        if (!previous) continue;
        stable.add(link.id);
        if (previous.key !== link.key || previous.description !== link.description) appendRelation(previous, link);
      }
    }
    const available = new Map<string, typeof old>();
    for (const link of old) {
      if (stable.has(link.id)) continue;
      const group = available.get(link.key) ?? [];
      group.push(link);
      available.set(link.key, group);
    }
    // Match equivalent duplicates first so reordering relationships alone never reports a change.
    const missing = desired.filter(link => {
      if (stable.has(link.id)) return false;
      const group = available.get(link.key);
      const index = group?.findIndex(candidate => candidate.description === link.description) ?? -1;
      if (index < 0) return true;
      group?.splice(index, 1);
      return false;
    });
    for (const link of missing) {
      let previous = available.get(link.key)?.shift();
      if (!previous && liveSnowflake && link.name) {
        for (const group of available.values()) {
          const named = group.findIndex(candidate => candidate.name === link.name);
          if (named < 0) continue;
          [previous] = group.splice(named, 1);
          break;
        }
      }
      appendRelation(previous, link);
    }
    for (const links of available.values()) for (const link of links) {
      appendRelation(link, undefined);
    }
    const indexAccess = before && live?.indexes?.get(before.id);
    if (mayAlter && indexAccess && engine) {
      const candidates = canChangeSnowflake && before.snowflake_hybrid && indexAccess.create
        ? snowflakeIndexCandidates(before, after, members) : undefined;
      members.push(...compareLiveIndexes(before, after, ancestor, indexAccess, engine, !!common, candidates));
    }
    const knownConstraints = !!(before && catalogCoverage?.knownConstraints.has(before.id));
    const knownUnique = !!(before && live?.knownUniqueConstraints?.has(before.id));
    const knownChecks = !!(before && snowflakeCoverage?.knownChecks.has(before.id));
    if (mayAlter && (knownConstraints || knownUnique || knownChecks)) {
      const describe = (entity: ModelEntity) => knownConstraints || knownChecks
        ? constraintsWithChecks(knownConstraints || knownUnique ? entity
          : { ...entity, constraints: entity.constraints?.filter(rule => rule.kind === "check") },
        nameKey, liveSqlServer ? sqlServerExpression : expression => expression.trim())
        : uniqueConstraints(entity, nameKey);
      const previous = describe(before);
      const next = describe(after);
      const equal = (left: typeof previous, right: typeof next) => left.identity === right.identity;
      if (!equal(previous, next)) {
        const origin = common && changeOrigin(ancestor && describe(ancestor), previous, next, equal, value => value.label, false);
        members.push({ category: "제약", name: knownConstraints || knownUnique && knownChecks ? "UNIQUE·CHECK" : knownChecks ? "CHECK" : "UNIQUE",
          before: previous.label, after: next.label,
          merge: { kind: "constraints", baseline: before.id, current: after.id,
            ...(!knownConstraints && !knownChecks && { uniqueOnly: true }),
            ...(!knownConstraints && !knownUnique && { checkOnly: true }) }, ...(origin && { origin }) });
      }
    }
    if (!live || canCreate) {
      const previous = describeConstraints(before);
      const next = describeConstraints(after);
      if (previous.length !== next.length || previous.some((item, index) => item !== next[index])) {
        members.push({ category: "제약", name: "UNIQUE·CHECK", before: previous.join(" · ") || null, after: next.join(" · ") || null,
          ...(before && after && !live && { merge: { kind: "constraints", baseline: before.id, current: after.id } }) });
      }
      const previousIndexes = describeIndexes(before);
      const nextIndexes = describeIndexes(after);
      if (previousIndexes.length !== nextIndexes.length || previousIndexes.some((item, index) => item !== nextIndexes[index])) {
        members.push({ category: "인덱스", name: "구성", before: previousIndexes.join(" · ") || null, after: nextIndexes.join(" · ") || null,
          ...(before && after && !live && { merge: { kind: "indexes", baseline: before.id, current: after.id } }) });
      }
    }
    const create = canCreate && after
      ? { operation: "create_table" as const, entity: after.id } : undefined;
    if (partialSnowflakeTable && !members.length) members.push({ category: "정의", name: "조회 범위",
      before: "일부 정의 확인 필요", after: null, ...(common && { origin: { kind: "uncertain", common: null } }) });
    if (before && after && !members.length) unchanged++;
    else differences.push({ id: JSON.stringify([before?.id, after?.id]), name: title, status: !before ? "added" : !after ? "removed" : "changed", members,
      ...((liveSqlServer || liveOracle || liveSnowflake) && unknownDatabaseTable && { catalogUnknown: true }),
      ...(create && { create }),
      ...((!after && !omittedDefaults?.size && !unknownColumns?.size && !unknownPrimary && !partialSnowflakeTable || !before && !live)
        && { merge: { kind: "entity", baseline: before?.id, current: after?.id } }) });
  }
  const kindChange = current.kind !== baseline.kind && !live ? [modelKinds[baseline.kind], modelKinds[current.kind]] : null;
  return { differences, matches, unchanged, engine, kindChange };
}
