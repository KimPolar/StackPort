import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Dialog } from "./Dialog";
import { compareSchemaModels, type ChangeOrigin, type ModelDdlChange, type ModelDifference, type ModelMergeChange } from "./modelComparison";
import { prepareModelImport, toImportedModel } from "./modelImport";
import { mergeSchemaModel } from "./modelMerge";
import { mysqlDiagramTables, mysqlIdentifierKey, type MysqlDiagramTable } from "./mysqlDiagram";
import { MysqlModelSyncReview, type MysqlModelSyncPreview, type MysqlModelSyncReport } from "./MysqlModelSyncReview";
import { ObjectDefinitionPanel } from "./ObjectDefinitionPanel";
import { StatementModelSyncReview, StatementModelSyncResult, type StatementReview, type StatementModelSyncPreview, type StatementModelSyncReport } from "./StatementModelSyncReview";
import { PostgresModelSyncReview, type PostgresModelSyncReport } from "./PostgresModelSyncReview";
import { postgresDiagramTables, postgresIdentifierKey, type PostgresDiagram } from "./postgresDiagram";
import { SchemaSyncReviewForm, type SchemaSyncPreview, type SchemaSyncReport } from "./SchemaSyncReviewForm";
import { isMysqlModel, modelEngines, type ModelDocument, type ModelEngine, type ModelListEntry, type ModelVersion } from "./schemaModel";
import type { ModelMysqlConnection, ModelOracleConnection, ModelPostgresConnection, ModelSnowflakeConnection, ModelSqlServerConnection } from "./schemaModelNavigation";
import { catalogDiagramIdentifierKey, catalogDiagramTables, indexSchemaDiagram, type CatalogDiagramTable, type DiagramTable } from "./sqlSchemaDiagram";
import { sqlServerDiagramTables, sqlServerIdentifierKey, type SqlServerDiagramTable } from "./sqlServerDiagram";
import { SqlServerModelSyncReview, type SqlServerModelSyncReport } from "./SqlServerModelSyncReview";
import { sqliteNameKey } from "./sqlCompletion";
import { snowflakeDiagramTables, type SnowflakeDiagramTable } from "./snowflakeDiagram";
import "./schemaComparison.css";

type SqliteBaseline = { tables: DiagramTable[]; restricted_tables: string[]; indexable_tables: string[]; occupied_names: string[]; review_token: string };
type PostgresBaseline = { schema: string | null; diagram: PostgresDiagram; review_token: string;
  creation_scopes: { name: string; occupied_names: string[] }[] };
type PostgresSchema = { id: number; name: string; accessible: boolean };
type PostgresSchemaPage = { schemas: PostgresSchema[]; has_next: boolean };
type MysqlDatabasesPage = { items: string[]; has_next: boolean };
type MysqlBaseline = { engine: ModelEngine; tables: MysqlDiagramTable[]; fingerprint: string; occupied_names: string[]; case_insensitive_names: boolean };
type SqlServerBaseline = { schema: string | null; tables: SqlServerDiagramTable[]; database: string; fingerprint: string;
  creation_scopes: Record<string, string[]> };
type SchemaNamesPage = { items: string[]; has_next: boolean };
type OracleDiagramTable = CatalogDiagramTable & { ordinary_table: boolean; unknown_primary_key?: boolean; unknown_checks?: boolean };
type OracleBaseline = { tables: OracleDiagramTable[]; fingerprint: string; scope: {
  occupied_objects: string[]; occupied_indexes: string[]; hidden_columns: Record<string, string[]>; protected_indexes: Record<string, string[]>;
} | null };
type SnowflakeBaseline = { database: string; schema: string; tables: SnowflakeDiagramTable[]; fingerprint: string;
  occupied_names: string[] | null;
  coverage: Record<string, {
    table_kind_known: boolean; primary_key_known: boolean; unique_keys_known: boolean; checks_known: boolean;
    foreign_keys_known: boolean; indexes_known: boolean; complete_definition: boolean;
    unconfirmed_foreign_keys: number[];
  }> };
type Source = "model" | "sqlite" | "postgres" | "mysql" | "sql_server" | "oracle" | "snowflake";
type Profile = { id: string; name: string; environment: string };
type Checkpoint = { revision: number; document: ModelDocument };
type Result = ReturnType<typeof compareSchemaModels> & { baseline: ModelDocument; unresolved: number; longDefaults: number;
  unmodeledIndexes?: number; unmodeledUniqueKeys?: number; unmodeledOptions?: number;
  checkpoint?: Checkpoint; sqliteToken?: string; postgresSession?: string; postgresScope?: string; postgresToken?: string; postgresApplyEntities?: Set<string>;
  mysqlSnapshot?: { id: string; database: string; fingerprint: string }; mysqlApplyEntities?: Set<string>;
  sqlServerSnapshot?: { id: string; scope: string | null; database: string; fingerprint: string };
  oracleSnapshot?: { id: string; schema: string; fingerprint: string; canExport: boolean };
  snowflakeSnapshot?: { id: string; schema: string; database: string; fingerprint: string; incomplete: number; canExport: boolean } };
type MergeItem = { change: ModelMergeChange; label: string; before: string | null; after: string | null };
const status = { added: "현재 모델에만 있음", removed: "기준에만 있음", changed: "정의가 다름" };
const differenceStatus = (item: ModelDifference) => item.catalogUnknown ? "DB 조회 범위에서 확인되지 않음" : status[item.status];
const changeOriginLabels: Record<ChangeOrigin["kind"], string> = {
  database: "DB에서 변경", model: "모델에서 변경", conflict: "충돌", uncertain: "확인 필요",
};
const countConflicts = (item: ModelDifference) => item.members.filter(member => member.origin?.kind === "conflict").length;
const pageSize = 100;
const mysqlApplyState = { applied: "적용 및 검증 완료", partial: "일부 적용", rejected: "적용 거부", unverified: "확인 필요", skipped: "실행하지 않음" };

function diagramModel(tables: DiagramTable[], engine: ModelEngine) {
  const identifierKey = engine === "postgres" ? postgresIdentifierKey : engine === "sql_server" ? sqlServerIdentifierKey
    : engine === "oracle" || engine === "snowflake" ? catalogDiagramIdentifierKey : isMysqlModel(engine) ? mysqlIdentifierKey : sqliteNameKey;
  const index = indexSchemaDiagram(tables, identifierKey);
  const prepared = prepareModelImport(tables, index.relationships, new Set(tables.map(table => table.name)));
  const model = toImportedModel(prepared, `${modelEngines[engine]} 스키마`, engine);
  const omittedDefaults = new Map<string, Set<string>>();
  for (const [index, entity] of model.entities.entries()) {
    const omitted = entity.columns.filter((column, position) => column.default_sql === undefined && tables[index].columns[position].default_sql != null);
    if (omitted.length) omittedDefaults.set(entity.id, new Set(omitted.map(column => column.name)));
  }
  return { model, omittedDefaults, unresolved: prepared.unresolved, longDefaults: prepared.longDefaults,
    unmodeledIndexes: prepared.unmodeledIndexes, unmodeledUniqueKeys: prepared.unmodeledUniqueKeys,
    unmodeledColumns: prepared.unmodeledColumns, unmodeledOptions: prepared.unmodeledOptions };
}

function knownUniqueConstraints(model: ModelDocument, tables: DiagramTable[]) {
  return new Set(model.entities.flatMap((entity, index) => tables[index].unmodeled_unique_keys ? [] : [entity.id]));
}

export function ModelComparisonDialog({ document, projectId, id, revision, postgresConnections, mysqlConnections, sqlServerConnections, oracleConnections,
  snowflakeConnections, onMerge, onSchemaBusy, onSchemaApplied, onClose }: {
  document: ModelDocument; projectId: string; id: string; revision: number; postgresConnections: ModelPostgresConnection[];
  mysqlConnections: ModelMysqlConnection[];
  sqlServerConnections: ModelSqlServerConnection[];
  oracleConnections: ModelOracleConnection[];
  snowflakeConnections: ModelSnowflakeConnection[];
  onMerge: (document: ModelDocument) => Promise<void>; onSchemaBusy: (busy: boolean) => void;
  onSchemaApplied: (profile: string) => void; onClose: () => void;
}) {
  const [source, setSource] = useState<Source>("model");
  const [models, setModels] = useState<ModelListEntry[]>([]);
  const [model, setModel] = useState(id);
  const [versions, setVersions] = useState<{ model: string; items: ModelVersion[] } | null>(null);
  const [version, setVersion] = useState(revision);
  const [commonVersion, setCommonVersion] = useState(0);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [profile, setProfile] = useState("");
  const [connection, setConnection] = useState("");
  const [schemas, setSchemas] = useState<{ connection: string; items: PostgresSchema[] } | null>(null);
  const [scope, setScope] = useState<{ connection: string; schema: number | null } | null>(null);
  const [mysqlDatabases, setMysqlDatabases] = useState<{ connection: string; items: string[] } | null>(null);
  const [mysqlScope, setMysqlScope] = useState<{ connection: string; database: string } | null>(null);
  const [sqlServerSchemas, setSqlServerSchemas] = useState<{ connection: string; items: string[] } | null>(null);
  const [sqlServerScope, setSqlServerScope] = useState<{ connection: string; schema: string | null } | null>(null);
  const [oracleSchemas, setOracleSchemas] = useState<{ connection: string; items: string[] } | null>(null);
  const [oracleScope, setOracleScope] = useState<{ connection: string; schema: string } | null>(null);
  const [snowflakeSchemas, setSnowflakeSchemas] = useState<{ connection: string; items: string[] } | null>(null);
  const [snowflakeScope, setSnowflakeScope] = useState<{ connection: string; schema: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [comparison, setResult] = useState<Result | null>(null);
  const [selection, setSelection] = useState("");
  const [filter, setFilter] = useState("");
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [selectedChanges, setSelectedChanges] = useState<Map<string, ModelDdlChange>>(new Map());
  const [sql, setSql] = useState("");
  const [mode, setMode] = useState<"sql" | "merge">("sql");
  const [selectedMerge, setSelectedMerge] = useState<Set<string>>(new Set());
  const [mergePreview, setMergePreview] = useState<{ document: ModelDocument; items: MergeItem[]; warnings: string[] } | null>(null);
  const [review, setReview] = useState<{ plan: SchemaSyncPreview; profile: string; impact: string } | null>(null);
  const [postgresReview, setPostgresReview] = useState<{ plan: SchemaSyncPreview; connection: ModelPostgresConnection; schema: number | null; name?: string; indexImpact: string } | null>(null);
  const [mysqlReview, setMysqlReview] = useState<{ plan: MysqlModelSyncPreview; connection: ModelMysqlConnection; database: string; indexImpact: string } | null>(null);
  const [statementReview, setStatementReview] = useState<StatementReview | null>(null);
  const [sqlServerReview, setSqlServerReview] = useState<{
    plan: SchemaSyncPreview; connection: ModelSqlServerConnection; target: NonNullable<Result["sqlServerSnapshot"]>; indexImpact: string;
  } | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [backup, setBackup] = useState("");
  const [applied, setApplied] = useState<SchemaSyncReport | null>(null);
  const [mysqlApplied, setMysqlApplied] = useState<MysqlModelSyncReport | null>(null);
  const [statementApplied, setStatementApplied] = useState<(StatementModelSyncReport & { engine: StatementReview["engine"] }) | null>(null);
  const [sqlServerUnconfirmed, setSqlServerUnconfirmed] = useState<SqlServerModelSyncReport | null>(null);
  const pending = useRef(false);
  const field = useId();
  const postgres = postgresConnections.find(item => item.id === connection) ?? postgresConnections[0];
  const postgresId = postgres?.id;
  const postgresSchemas = schemas && schemas.connection === postgresId ? schemas.items : null;
  const postgresSchema = scope?.connection === postgresId ? scope?.schema ?? null : null;
  const mysqlOptions = mysqlConnections.filter(item => item.engine === document.engine);
  const mysql = mysqlOptions.find(item => item.id === connection) ?? mysqlOptions[0];
  const mysqlId = mysql?.id;
  const databases = mysqlDatabases?.connection === mysqlId ? mysqlDatabases?.items ?? null : null;
  const preferredDatabase = mysqlScope?.connection === mysqlId ? mysqlScope?.database : mysql?.database;
  const mysqlDatabase = preferredDatabase && databases?.includes(preferredDatabase) ? preferredDatabase : databases?.[0];
  const sqlServer = sqlServerConnections.find(item => item.id === connection) ?? sqlServerConnections[0];
  const sqlServerId = sqlServer?.id;
  const sqlServerSchemaItems = sqlServerSchemas?.connection === sqlServerId ? sqlServerSchemas?.items ?? null : null;
  const sqlServerSchema = sqlServerScope?.connection === sqlServerId ? sqlServerScope?.schema ?? null : null;
  const oracle = oracleConnections.find(item => item.id === connection) ?? oracleConnections[0];
  const oracleId = oracle?.id;
  const oracleSchemaItems = oracleSchemas && oracleSchemas.connection === oracleId ? oracleSchemas.items : null;
  const preferredOracleSchema = oracleScope && oracleScope.connection === oracleId ? oracleScope.schema
    : document.entities.find(entity => entity.schema && oracleSchemaItems?.includes(entity.schema))?.schema;
  const oracleSchema = preferredOracleSchema && oracleSchemaItems?.includes(preferredOracleSchema) ? preferredOracleSchema : oracleSchemaItems?.[0];
  const snowflake = snowflakeConnections.find(item => item.id === connection) ?? snowflakeConnections[0];
  const snowflakeId = snowflake?.id;
  const snowflakeSchemaItems = snowflakeSchemas?.connection === snowflakeId ? snowflakeSchemas?.items ?? null : null;
  const preferredSnowflakeSchema = snowflakeScope?.connection === snowflakeId ? snowflakeScope?.schema
    : document.entities.find(entity => snowflakeSchemaItems?.includes(entity.schema ?? "PUBLIC"))?.schema ?? "PUBLIC";
  const snowflakeSchema = preferredSnowflakeSchema && snowflakeSchemaItems?.includes(preferredSnowflakeSchema)
    ? preferredSnowflakeSchema : snowflakeSchemaItems?.[0];
  const result = comparison?.postgresSession && comparison.postgresSession !== postgresId
    || comparison?.mysqlSnapshot && (comparison.mysqlSnapshot.id !== mysqlId || comparison.mysqlSnapshot.database !== mysqlDatabase)
    || comparison?.sqlServerSnapshot && (comparison.sqlServerSnapshot.id !== sqlServerId || comparison.sqlServerSnapshot.scope !== sqlServerSchema)
    || comparison?.oracleSnapshot && (comparison.oracleSnapshot.id !== oracleId || comparison.oracleSnapshot.schema !== oracleSchema)
    || comparison?.snowflakeSnapshot && (comparison.snowflakeSnapshot.id !== snowflakeId || comparison.snowflakeSnapshot.schema !== snowflakeSchema)
    ? null : comparison;
  const sqliteToken = result?.sqliteToken;
  const reviewToken = review?.plan.token;
  const comparedPostgresId = comparison?.postgresSession;
  const postgresToken = comparison?.postgresToken;
  const postgresReviewId = postgresReview?.connection.id;
  const postgresReviewToken = postgresReview?.plan.token;
  const mysqlReviewId = mysqlReview?.connection.id;
  const mysqlReviewToken = mysqlReview?.plan.token;
  const sqlServerReviewId = sqlServerReview?.connection.id;
  const sqlServerReviewToken = sqlServerReview?.plan.token;
  const versionModel = source === "model" ? model : id;
  const commonVersions = versions?.model === id ? versions.items : null;
  const canCompare = source === "model" ? !!version && versions?.model === model
    : (!commonVersion || !!commonVersions?.some(item => item.revision === commonVersion))
      && (source === "sqlite" ? !!profile : source === "mysql" ? !!mysqlId && !!mysqlDatabase
        : source === "sql_server" ? !!sqlServerId && sqlServerSchemaItems !== null : source === "oracle" ? !!oracleId && !!oracleSchema
          : source === "snowflake" ? !!snowflakeId && !!snowflakeSchema
          : !!postgresId && postgresSchemas !== null);

  useEffect(() => () => {
    if (sqliteToken) void invoke("cancel_schema_sync", { token: sqliteToken }).catch(() => {});
  }, [sqliteToken]);
  useEffect(() => () => {
    if (reviewToken) void invoke("cancel_schema_sync", { token: reviewToken }).catch(() => {});
  }, [reviewToken]);
  useEffect(() => () => {
    if (comparedPostgresId && postgresToken) void invoke("cancel_postgres_model_sync", { id: comparedPostgresId, token: postgresToken }).catch(() => {});
  }, [comparedPostgresId, postgresToken]);
  useEffect(() => () => {
    if (postgresReviewId && postgresReviewToken) void invoke("cancel_postgres_model_sync", { id: postgresReviewId, token: postgresReviewToken }).catch(() => {});
  }, [postgresReviewId, postgresReviewToken]);
  useEffect(() => () => {
    if (mysqlReviewId && mysqlReviewToken) void invoke("cancel_mysql_model_sync", { id: mysqlReviewId, token: mysqlReviewToken }).catch(() => {});
  }, [mysqlReviewId, mysqlReviewToken]);
  useEffect(() => () => {
    if (!statementReview) return;
    const command = statementReview.engine === "oracle" ? "cancel_oracle_model_sync" : "cancel_snowflake_model_sync";
    void invoke(command, { id: statementReview.connection.id, token: statementReview.plan.token }).catch(() => {});
  }, [statementReview]);
  useEffect(() => () => {
    if (sqlServerReviewId && sqlServerReviewToken) void invoke("cancel_sql_server_model_sync", { id: sqlServerReviewId, token: sqlServerReviewToken }).catch(() => {});
  }, [sqlServerReviewId, sqlServerReviewToken]);

  useEffect(() => {
    let live = true;
    const reportError = (cause: unknown) => { if (live) setError(String(cause)); };
    void invoke<ModelListEntry[]>("list_schema_models", { projectId }).then(items => {
      if (live) setModels(items);
    }).catch(reportError);
    if (!document.engine || document.engine === "sqlite") void invoke<Profile[]>("list_profiles", { projectId }).then(items => {
      if (!live) return;
      setProfiles(items);
      setProfile(items[0]?.id ?? "");
    }).catch(reportError);
    return () => { live = false; };
  }, [projectId, document.engine]);

  useEffect(() => {
    let live = true;
    void invoke<ModelVersion[]>("list_schema_model_versions", { projectId, id: versionModel }).then(items => {
      if (!live) return;
      setVersions({ model: versionModel, items });
      setVersion(versionModel === id && items.some(item => item.revision === revision) ? revision : items[0]?.revision ?? 0);
    }).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [projectId, versionModel, id, revision]);

  useEffect(() => {
    if (source !== "postgres" || !postgresId) return;
    let live = true;
    async function readSchemas(id: string) {
      const items: PostgresSchema[] = [];
      for (let page = 0; live; page++) {
        const response = await invoke<PostgresSchemaPage>("postgres_schemas", { id, page });
        if (!live) return;
        items.push(...response.schemas.filter(schema => schema.accessible));
        if (!response.has_next) break;
      }
      if (live) setSchemas({ connection: id, items });
    }
    void readSchemas(postgresId).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [source, postgresId]);

  useEffect(() => {
    if (source !== "mysql" || !mysqlId) return;
    let live = true;
    async function readDatabases(id: string) {
      const items: string[] = [];
      for (let page = 0; live; page++) {
        const result = await invoke<MysqlDatabasesPage>("mysql_databases", { id, search: "", page });
        if (!live) return;
        items.push(...result.items);
        if (!result.has_next) break;
      }
      if (live) setMysqlDatabases({ connection: id, items });
    }
    void readDatabases(mysqlId).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [source, mysqlId]);

  useEffect(() => {
    if (source !== "sql_server" || !sqlServerId) return;
    let live = true;
    async function readSchemas(id: string) {
      const items: string[] = [];
      for (let page = 0; live; page++) {
        const result = await invoke<SchemaNamesPage>("sql_server_schemas", { id, search: "", page });
        if (!live) return;
        items.push(...result.items);
        if (!result.has_next) break;
      }
      if (live) setSqlServerSchemas({ connection: id, items });
    }
    void readSchemas(sqlServerId).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [source, sqlServerId]);

  useEffect(() => {
    if (source !== "oracle" || !oracleId) return;
    let live = true;
    async function readSchemas(id: string) {
      const items: string[] = [];
      for (let page = 0; live; page++) {
        const result = await invoke<SchemaNamesPage>("oracle_schemas", { id, search: "", page });
        if (!live) return;
        items.push(...result.items);
        if (!result.has_next) break;
      }
      if (live) setOracleSchemas({ connection: id, items });
    }
    void readSchemas(oracleId).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [source, oracleId]);

  useEffect(() => {
    if (source !== "snowflake" || !snowflakeId) return;
    let live = true;
    async function readSchemas(id: string) {
      const items: string[] = [];
      for (let page = 0; live; page++) {
        const result = await invoke<SchemaNamesPage>("snowflake_schemas", { id, search: "", page });
        if (!live) return;
        items.push(...result.items.filter(schema => schema !== "INFORMATION_SCHEMA"));
        if (!result.has_next) break;
      }
      if (live) setSnowflakeSchemas({ connection: id, items });
    }
    void readSchemas(snowflakeId).catch(cause => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [source, snowflakeId]);

  function clear() {
    setResult(null);
    setSelection("");
    setFilter("");
    setConflictsOnly(false);
    setSelectedChanges(new Map());
    setSql("");
    setMode("sql");
    setSelectedMerge(new Set());
    setMergePreview(null);
    setApplied(null);
    setMysqlApplied(null);
    setStatementApplied(null);
    setSqlServerUnconfirmed(null);
    setError("");
  }

  async function run(action: () => Promise<void>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError("");
    try { await action(); }
    catch (cause) { setError(String(cause)); }
    finally { pending.current = false; setBusy(false); }
  }

  async function readSqliteComparison(profileId: string, checkpoint?: Checkpoint) {
    const baseline = await invoke<SqliteBaseline>("sqlite_model_baseline", { projectId, profileId });
    const { model, omittedDefaults, ...warnings } = diagramModel(baseline.tables, "sqlite");
    const restricted = new Set(baseline.restricted_tables.map(sqliteNameKey));
    const blockedAdds = new Set(model.entities.filter(entity => restricted.has(sqliteNameKey(entity.name))).map(entity => entity.id));
    const indexable = new Set(baseline.indexable_tables.map(sqliteNameKey));
    const occupied = new Set(baseline.occupied_names.map(sqliteNameKey));
    const indexes = new Map(model.entities.map(entity => {
      const allowed = indexable.has(sqliteNameKey(entity.name));
      return [entity.id, { create: allowed, drop: allowed, occupied }];
    }));
    return { ...compareSchemaModels(model, document, { sameModel: false,
      live: { blockedAdds, omittedDefaults, common: checkpoint?.document, unresolvedRelations: warnings.unresolved > 0,
        sqliteOccupiedNames: occupied, indexes, knownUniqueConstraints: knownUniqueConstraints(model, baseline.tables) } }),
      baseline: model, ...warnings, checkpoint, sqliteToken: baseline.review_token };
  }

  async function readPostgresComparison(connectionId: string, schema: number | null, checkpoint?: Checkpoint) {
    const baseline = await invoke<PostgresBaseline>("postgres_model_baseline", { projectId, id: connectionId, schema });
    const tables = postgresDiagramTables(baseline.diagram);
    const { model, omittedDefaults, ...warnings } = diagramModel(tables, "postgres");
    const blockedAdds = new Set<string>();
    const blockedDefaults = new Map<string, Set<string>>();
    const owned = new Set<string>();
    const occupiedBySchema = new Map(baseline.creation_scopes.map(scope => [scope.name, new Set(scope.occupied_names)]));
    const indexes = new Map(model.entities.map((entity, index) => {
      const table = tables[index].displayTable;
      const owned = table.can_apply_model && table.can_add_columns;
      return [entity.id, { create: owned && table.can_create_indexes, drop: owned,
        occupied: occupiedBySchema.get(table.schema) ?? new Set(table.indexes.map(index => index.name)),
        protectedNames: new Set(table.indexes.filter(index => !index.can_drop).map(index => index.name)) }];
    }));
    for (const [index, entity] of model.entities.entries()) {
      const table = tables[index];
      if (!table.displayTable.can_add_columns) blockedAdds.add(entity.id);
      if (table.displayTable.can_apply_model && table.displayTable.can_add_columns) owned.add(entity.id);
      blockedDefaults.set(entity.id, new Set(table.columns.filter(column => !column.can_change_default
        || omittedDefaults.get(entity.id)?.has(column.name)).map(column => column.name)));
    }
    const compared = compareSchemaModels(model, document, { sameModel: false,
      live: { blockedAdds, blockedDefaults, omittedDefaults, schema: baseline.schema ?? undefined,
        postgresCreationScopes: occupiedBySchema, indexes, knownUniqueConstraints: knownUniqueConstraints(model, tables),
        common: checkpoint?.document, limitedCatalog: true, unresolvedRelations: warnings.unresolved > 0, keyNamesKnown: true } });
    return { ...compared, baseline: model, ...warnings, checkpoint, postgresSession: connectionId,
      postgresScope: baseline.schema ?? "조회 가능한 전체 스키마", postgresToken: baseline.review_token,
      postgresApplyEntities: new Set([
        ...compared.matches.filter(match => owned.has(match.baseline)).map(match => match.current),
        ...compared.differences.flatMap(item => item.create ? [item.create.entity] : []),
      ]) };
  }

  async function readMysqlComparison(connectionId: string, database: string, checkpoint?: Checkpoint) {
    const snapshot = await invoke<MysqlBaseline>("mysql_model_baseline", { projectId, id: connectionId, database });
    const tables = mysqlDiagramTables(snapshot.tables);
    const { model, omittedDefaults, ...warnings } = diagramModel(tables, snapshot.engine);
    const indexes = new Map(model.entities.map((entity, index) => {
      const table = tables[index];
      const allowed = table.object.kind === "BASE TABLE" && table.object.engine === "InnoDB";
      return [entity.id, { create: allowed, drop: allowed,
        occupied: new Set(table.index_catalog.map(index => index.name.toLowerCase())),
        protectedNames: new Set(table.index_catalog.filter(index => !index.can_drop).map(index => index.name.toLowerCase())) }];
    }));
    const blockedDefaults = new Map(model.entities.map((entity, index) => [entity.id, new Set(tables[index].columns
      .filter(column => column.has_unmodeled_options || omittedDefaults.get(entity.id)?.has(column.name)).map(column => column.name))]));
    const compared = compareSchemaModels(model, document, { sameModel: false,
      live: { schema: database, blockedAdds: new Set(), blockedDefaults, omittedDefaults, indexes, common: checkpoint?.document,
        limitedCatalog: true, unresolvedRelations: warnings.unresolved > 0, keyNamesKnown: true,
        mysqlCreationScope: { caseInsensitive: snapshot.case_insensitive_names, occupiedNames: new Set(snapshot.occupied_names.map(name =>
          snapshot.case_insensitive_names ? name.toLowerCase() : name)) } } });
    const instantTables = new Set(model.entities.flatMap((entity, index) => {
      const table = tables[index];
      return table.schema === database && table.object.kind === "BASE TABLE" && table.object.engine === "InnoDB" ? [entity.id] : [];
    }));
    return { ...compared, baseline: model, ...warnings, checkpoint,
      mysqlApplyEntities: new Set([
        ...compared.matches.filter(match => instantTables.has(match.baseline)).map(match => match.current),
        ...compared.differences.flatMap(item => item.create ? [item.create.entity] : []),
      ]),
      mysqlSnapshot: { id: connectionId, database, fingerprint: snapshot.fingerprint } };
  }

  async function readSqlServerComparison(connectionId: string, schema: string | null, checkpoint?: Checkpoint) {
    const snapshot = await invoke<SqlServerBaseline>("sql_server_model_baseline", { projectId, id: connectionId, schema });
    const tables = sqlServerDiagramTables(snapshot.tables);
    const { model, omittedDefaults, ...warnings } = diagramModel(tables, "sql_server");
    const visibleDefinitions = new Set<string>();
    const unknownPrimaryKeys = new Set<string>();
    const unknownColumns = new Map<string, Set<string>>();
    const knownUnique = new Set<string>();
    const knownConstraints = new Set<string>();
    const changeableTables = new Set<string>();
    const blockedDefaults = new Map<string, Set<string>>();
    const indexes = new Map(model.entities.map((entity, index) => {
      const table = tables[index];
      const coverage = table.coverage;
      if (coverage?.definition_visible) {
        visibleDefinitions.add(entity.id);
        if (!table.unmodeled_unique_keys) {
          knownUnique.add(entity.id);
          if (!coverage.unknown_checks) knownConstraints.add(entity.id);
        }
      }
      if (coverage?.unknown_primary_key) unknownPrimaryKeys.add(entity.id);
      unknownColumns.set(entity.id, new Set(table.columns.filter(column => column.has_unmodeled_options).map(column => column.name)));
      const changeable = !!(coverage?.definition_visible && coverage.ordinary_table);
      if (changeable) changeableTables.add(entity.id);
      const ordinaryColumns = new Set(coverage?.ordinary_column_names);
      blockedDefaults.set(entity.id, new Set(table.columns.filter(column => !ordinaryColumns.has(column.name)
        || omittedDefaults.get(entity.id)?.has(column.name)).map(column => column.name)));
      return [entity.id, { create: changeable, drop: changeable,
        occupied: new Set(coverage?.occupied_index_names.map(name => name.toLowerCase())),
        protectedNames: new Set(coverage?.protected_index_names),
        unknownMissing: !coverage?.definition_visible }];
    }));
    const scoped = tables.filter(table => snapshot.schema === null || table.source.schema === snapshot.schema);
    const unresolvedRelations = warnings.unresolved > 0 || scoped.some(table => table.foreign_keys.some(key => key.disabled));
    const compared = compareSchemaModels(model, document, { sameModel: false,
      live: { schema: snapshot.schema ?? undefined, blockedAdds: new Set(), blockedDefaults, omittedDefaults, indexes,
        common: checkpoint?.document, limitedCatalog: true, unresolvedRelations, keyNamesKnown: true,
        knownUniqueConstraints: knownUnique, sqlServerCoverage: { visibleDefinitions, unknownPrimaryKeys, unknownColumns, knownConstraints,
          changeableTables, creationScopes: new Map(Object.entries(snapshot.creation_scopes).map(([schema, names]) =>
            [schema, new Set(names.map(name => name.toLowerCase()))])) } } });
    return { ...compared, baseline: model, ...warnings, checkpoint,
      unmodeledOptions: warnings.unmodeledColumns + warnings.unmodeledOptions,
      sqlServerSnapshot: { id: connectionId, scope: snapshot.schema, database: snapshot.database, fingerprint: snapshot.fingerprint } };
  }

  async function readOracleComparison(connectionId: string, schema: string, checkpoint?: Checkpoint) {
    const snapshot = await invoke<OracleBaseline>("oracle_model_baseline", { projectId, id: connectionId, schema });
    const tables = catalogDiagramTables(snapshot.tables);
    const { model, omittedDefaults, ...warnings } = diagramModel(tables, "oracle");
    const knownUnique = knownUniqueConstraints(model, tables);
    const unknownPrimaryKeys = new Set<string>();
    const unknownColumns = new Map<string, Set<string>>();
    const knownConstraints = new Set<string>();
    const changeableTables = new Set<string>();
    const hiddenColumns = new Map<string, Set<string>>();
    const occupiedIndexes = new Set(snapshot.scope?.occupied_indexes);
    const blockedDefaults = new Map<string, Set<string>>();
    const indexes = new Map(model.entities.map((entity, index) => {
      const table = tables[index];
      if (table.unknown_primary_key) unknownPrimaryKeys.add(entity.id);
      if (!table.unknown_checks && knownUnique.has(entity.id)) knownConstraints.add(entity.id);
      const unavailable = new Set(table.columns.filter(column => column.has_unmodeled_options).map(column => column.name));
      unknownColumns.set(entity.id, unavailable);
      blockedDefaults.set(entity.id, new Set([...unavailable, ...(omittedDefaults.get(entity.id) ?? [])]));
      const changeable = !!snapshot.scope && table.source.schema === schema && table.ordinary_table;
      if (changeable) {
        changeableTables.add(entity.id);
        hiddenColumns.set(entity.id, new Set(snapshot.scope?.hidden_columns[entity.name]));
      }
      return [entity.id, { create: changeable, drop: changeable,
        occupied: changeable ? occupiedIndexes : new Set<string>(),
        protectedNames: changeable ? new Set(snapshot.scope?.protected_indexes[entity.name]) : undefined,
        unknownMissing: !changeable && !!table.unmodeled_indexes }];
    }));
    const unresolvedRelations = warnings.unresolved > 0 || tables.some(table => table.source.schema === schema
      && Object.values(table.reference_states ?? {}).some(key => key.disabled || key.unmodeled));
    const compared = compareSchemaModels(model, document, { sameModel: false,
      live: { schema, blockedAdds: new Set(), blockedDefaults, omittedDefaults, indexes, knownUniqueConstraints: knownUnique,
        common: checkpoint?.document, limitedCatalog: true, unresolvedRelations, keyNamesKnown: true,
        oracleCoverage: { unknownPrimaryKeys, unknownColumns, knownConstraints, changeableTables, hiddenColumns,
          occupiedNames: snapshot.scope ? new Set(snapshot.scope.occupied_objects) : undefined } } });
    return { ...compared, baseline: model, ...warnings, checkpoint,
      unmodeledOptions: warnings.unmodeledColumns + warnings.unmodeledOptions,
      oracleSnapshot: { id: connectionId, schema, fingerprint: snapshot.fingerprint, canExport: !!snapshot.scope } };
  }

  async function readSnowflakeComparison(connectionId: string, schema: string, checkpoint?: Checkpoint): Promise<Result> {
    const snapshot = await invoke<SnowflakeBaseline>("snowflake_model_baseline", { projectId, id: connectionId, schema });
    const tables = snowflakeDiagramTables(snapshot.tables).map(table => {
      const unconfirmed = new Set(snapshot.coverage[table.id]?.unconfirmed_foreign_keys);
      return unconfirmed.size ? { ...table, foreign_keys: table.foreign_keys.map(key =>
        unconfirmed.has(key.id) ? { ...key, unmodeled: true } : key) } : table;
    });
    const { model, omittedDefaults, ...warnings } = diagramModel(tables, "snowflake");
    const unknownPrimaryKeys = new Set<string>();
    const unknownColumns = new Map<string, Set<string>>();
    const knownUnique = new Set<string>();
    const knownChecks = new Set<string>();
    const knownConstraints = new Set<string>();
    const unknownRelations = new Set<string>();
    const unknownTableKinds = new Set<string>();
    const completeDefinitions = new Set<string>();
    const indexes = new Map(model.entities.flatMap((entity, position) => {
      const table = tables[position];
      if (table.source.schema !== schema) return [];
      const coverage = snapshot.coverage[table.id];
      if (!coverage) throw new Error("Snowflake 테이블의 조회 범위를 확인할 수 없습니다.");
      if (!coverage.primary_key_known) unknownPrimaryKeys.add(entity.id);
      if (coverage.unique_keys_known) knownUnique.add(entity.id);
      if (coverage.checks_known) knownChecks.add(entity.id);
      if (coverage.unique_keys_known && coverage.checks_known) knownConstraints.add(entity.id);
      if (!coverage.foreign_keys_known) unknownRelations.add(entity.id);
      if (!coverage.table_kind_known) unknownTableKinds.add(entity.id);
      if (coverage.complete_definition) completeDefinitions.add(entity.id);
      unknownColumns.set(entity.id, new Set(table.columns.filter(column => column.has_unmodeled_options).map(column => column.name)));
      return [[entity.id, { create: coverage.complete_definition && table.hybrid, drop: false,
        occupied: new Set<string>(), unknownMissing: !coverage.indexes_known }] as const];
    }));
    const compared = compareSchemaModels(model, document, { sameModel: false,
      live: { schema, blockedAdds: new Set(), omittedDefaults, indexes, knownUniqueConstraints: knownUnique,
        common: checkpoint?.document, limitedCatalog: true, keyNamesKnown: true,
        snowflakeCoverage: { unknownPrimaryKeys, unknownColumns, knownConstraints, knownChecks,
          unknownRelations, unknownTableKinds, completeDefinitions,
          occupiedNames: snapshot.occupied_names ? new Set(snapshot.occupied_names) : undefined } } });
    return { ...compared, baseline: model, ...warnings, checkpoint,
      unmodeledOptions: warnings.unmodeledColumns + warnings.unmodeledOptions,
      snowflakeSnapshot: { id: connectionId, schema, database: snapshot.database, fingerprint: snapshot.fingerprint,
        incomplete: Object.keys(snapshot.coverage).length - completeDefinitions.size, canExport: !!snapshot.occupied_names } };
  }

  async function reportSchemaApplied(report: SchemaSyncReport, profileId: string) {
    const checkpoint = result?.checkpoint;
    clear();
    setReview(null);
    setApplied(report);
    onSchemaApplied(profileId);
    try { setResult(await readSqliteComparison(profileId, checkpoint)); }
    catch (cause) { setError(String(cause)); }
  }

  async function reportPostgresApplied(report: PostgresModelSyncReport, connectionId: string, schema: number | null, backupPath?: string) {
    const checkpoint = result?.checkpoint;
    clear();
    setPostgresReview(null);
    setApplied({ objects: report.objects, backup_path: backupPath ?? "", audit_warning: report.audit_warning ? "완료 작업 기록을 저장하지 못했습니다." : null });
    try { setResult(await readPostgresComparison(connectionId, schema, checkpoint)); }
    catch (cause) { setError(String(cause)); }
  }

  async function reportMysqlApplied(report: MysqlModelSyncReport, connectionId: string, database: string) {
    const checkpoint = result?.checkpoint;
    clear();
    setMysqlReview(null);
    setMysqlApplied(report);
    await run(async () => setResult(await readMysqlComparison(connectionId, database, checkpoint)));
  }

  async function reportStatements(review: StatementReview, outcome: StatementModelSyncReport | { error: string }) {
    const checkpoint = result?.checkpoint;
    const { connection, schema, engine } = review;
    clear();
    setStatementReview(null);
    if (!("error" in outcome)) setStatementApplied({ ...outcome, engine });
    await run(async () => {
      const failure = "error" in outcome ? `${outcome.error} 다시 실행하기 전에 최신 스키마에서 적용 여부를 확인하세요.` : "";
      try {
        const compared = engine === "snowflake"
          ? await readSnowflakeComparison(connection.id, schema, checkpoint)
          : await readOracleComparison(connection.id, schema, checkpoint);
        setResult(compared);
        if (failure) setError(failure);
      } catch (cause) {
        setError([failure, `변경 후 스키마를 다시 비교할 수 없습니다. ${String(cause)}`].filter(Boolean).join(" "));
      }
    });
    if (engine === "snowflake") connection.refreshCatalog?.();
  }

  async function reportSqlServerApplied(report: SqlServerModelSyncReport, target: NonNullable<Result["sqlServerSnapshot"]>, backupPath: string) {
    const checkpoint = result?.checkpoint;
    clear();
    setSqlServerReview(null);
    if (report.status === "succeeded") {
      setApplied({ objects: report.objects, backup_path: backupPath, audit_warning: report.audit_warning ? "완료 작업 기록을 저장하지 못했습니다." : null });
    } else {
      setSqlServerUnconfirmed(report);
    }
    await run(async () => setResult(await readSqlServerComparison(target.id, target.scope, checkpoint)));
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (pending.current || !canCompare) return;
    clear();
    void run(async () => {
      if (source === "model") {
        const baseline = await invoke<ModelDocument>("read_schema_model_version", { projectId, id: model, revision: version });
        setResult({ ...compareSchemaModels(baseline, document, { sameModel: model === id }), baseline, unresolved: 0, longDefaults: 0 });
        return;
      }
      const checkpoint = commonVersion ? { revision: commonVersion,
        document: await invoke<ModelDocument>("read_schema_model_version", { projectId, id, revision: commonVersion }) } : undefined;
      const expectedEngine = source === "mysql" ? mysql?.engine : source;
      if (checkpoint?.document.engine && checkpoint.document.engine !== expectedEngine) {
        throw new Error("비교할 연결과 같은 DB 엔진의 공통 기준 버전을 선택하세요.");
      }
      if (source === "sqlite") setResult(await readSqliteComparison(profile, checkpoint));
      else if (source === "mysql" && mysqlId && mysqlDatabase) setResult(await readMysqlComparison(mysqlId, mysqlDatabase, checkpoint));
      else if (source === "sql_server" && sqlServerId) setResult(await readSqlServerComparison(sqlServerId, sqlServerSchema, checkpoint));
      else if (source === "oracle" && oracleId && oracleSchema) setResult(await readOracleComparison(oracleId, oracleSchema, checkpoint));
      else if (source === "snowflake" && snowflakeId && snowflakeSchema) setResult(await readSnowflakeComparison(snowflakeId, snowflakeSchema, checkpoint));
      else if (source === "postgres" && postgresId) setResult(await readPostgresComparison(postgresId, postgresSchema, checkpoint));
    });
  }

  function toggle(change: ModelDdlChange, enabled: boolean) {
    setSql("");
    setSelectedChanges(previous => {
      const next = new Map(previous);
      if (enabled) next.set(changeKey(change), change);
      else next.delete(changeKey(change));
      return next;
    });
  }

  function toggleMerge(change: ModelMergeChange, enabled: boolean) {
    setMergePreview(null);
    setError("");
    setSelectedMerge(previous => {
      const next = new Set(previous);
      if (enabled) next.add(mergeKey(change));
      else next.delete(mergeKey(change));
      return next;
    });
  }

  const mergeItems = useMemo(() => {
    if (!result) return [];
    const items: MergeItem[] = [];
    if (result.kindChange) items.push({ change: { kind: "model_kind" }, label: "모델 유형", before: result.kindChange[0], after: result.kindChange[1] });
    for (const difference of result.differences) {
      if (difference.merge) items.push({ change: difference.merge, label: difference.name,
        before: difference.status === "removed" ? `엔터티와 열 ${difference.members.filter(member => member.category === "열").length}개` : null,
        after: difference.status === "added" ? "엔터티 제거" : null });
      for (const member of difference.members) if (member.merge) {
        items.push({ change: member.merge, label: `${difference.name} · ${member.category} · ${member.name}`, before: member.before, after: member.after });
      }
    }
    return items;
  }, [result]);

  function prepareMerge() {
    if (!result || !selectedMerge.size) return;
    setMergePreview(null);
    void run(async () => {
      const items = mergeItems.filter(item => selectedMerge.has(mergeKey(item.change)));
      const next = mergeSchemaModel(document, result.baseline, result.matches, items.map(item => item.change));
      await invoke("validate_schema_model_merge", { document: next.document });
      setMergePreview({ ...next, items });
    });
  }

  const engine = result?.engine;
  const eligible = result?.differences.flatMap(item => item.create ? [item.create]
    : item.members.flatMap(member => member.change ? [member.change] : [])) ?? [];
  const selectedSqlChanges = eligible.filter(change => selectedChanges.has(changeKey(change)));
  const canReviewPostgres = eligible.some(change => result?.postgresApplyEntities?.has(change.entity));
  const unsupportedPostgresSelection = selectedSqlChanges.some(change => !result?.postgresApplyEntities?.has(change.entity));
  const unsupportedMysqlSelection = selectedSqlChanges.some(change => !result?.mysqlApplyEntities?.has(change.entity));
  const mergeMode = mergeItems.length > 0 && (mode === "merge" || eligible.length === 0);
  const conflictCounts = new Map(result?.checkpoint ? result.differences.map(item => [item.id, countConflicts(item)]) : []);
  const conflicts = [...conflictCounts.values()].reduce((sum, count) => sum + count, 0);
  const items = result?.differences.filter(item => (!conflictsOnly || conflictCounts.get(item.id))
    && item.name.toLowerCase().includes(filter.trim().toLowerCase())) ?? [];
  const selected = items.find(item => item.id === selection) ?? items[0];
  const target = profiles.find(item => item.id === review?.profile);
  return <Dialog title="모델 비교" busy={busy || reviewBusy} onClose={onClose} className="schema-comparison-dialog">
    <div className="schema-compare-body" aria-busy={busy}>
      <p className="form-note">현재 편집 중인 모델 · <strong>{document.name}</strong></p>
      <form className="schema-compare-controls" onSubmit={submit}>
        <div className="field"><label htmlFor={field + "-source"}>비교 기준</label>
          <select id={field + "-source"} value={source} disabled={busy} onChange={event => {
          clear(); setSource(event.target.value as Source);
        }}>
          <option value="model">저장된 모델 버전</option>
          {(!document.engine || document.engine === "sqlite") && <option value="sqlite">SQLite 연결</option>}
          {(!document.engine || document.engine === "postgres") && <option value="postgres">PostgreSQL 연결</option>}
          {isMysqlModel(document.engine) && <option value="mysql">{modelEngines[document.engine]} 연결</option>}
          {(!document.engine || document.engine === "sql_server") && <option value="sql_server">SQL Server 연결</option>}
          {(!document.engine || document.engine === "oracle") && <option value="oracle">Oracle 연결</option>}
          {document.engine === "snowflake" && <option value="snowflake">Snowflake 연결</option>}
        </select></div>
        {source === "model" ? <>
          <div className="field"><label htmlFor={field + "-model"}>기준 모델</label>
            <select id={field + "-model"} value={model} disabled={busy || !models.length} onChange={event => { clear(); setModel(event.target.value); }}>
            {models.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></div>
          <div className="field"><label htmlFor={field + "-version"}>기준 버전</label>
            <select id={field + "-version"} value={versions?.model === model ? version : ""} disabled={busy || versions?.model !== model}
            onChange={event => { clear(); setVersion(Number(event.target.value)); }}>
            {(versions?.model === model ? versions.items : []).map(item => <option key={item.revision} value={item.revision}>v{item.revision} · {item.name}</option>)}
          </select></div>
        </> : source === "sqlite" ? <div className="field"><label htmlFor={field + "-profile"}>기준 SQLite 연결</label>
          <select id={field + "-profile"} value={profile} disabled={busy || !profiles.length}
          onChange={event => { clear(); setProfile(event.target.value); }}>
          {!profiles.length && <option value="">현재 프로젝트에 SQLite 연결이 없습니다</option>}
          {profiles.map(item => <option key={item.id} value={item.id}>{item.name} · {item.environment}</option>)}
        </select></div> : source === "mysql" ? <>
          <div className="field"><label htmlFor={field + "-mysql"}>기준 연결</label>
            <select id={field + "-mysql"} value={mysqlId ?? ""} disabled={busy || !mysqlId} onChange={event => {
              clear(); setConnection(event.target.value); setMysqlScope(null);
            }}>
              {!mysqlId && <option value="">연결된 데이터베이스가 없습니다</option>}
              {mysqlOptions.map(item => <option key={item.id} value={item.id}>{item.name} · {item.environment}</option>)}
            </select>
          </div>
          {mysqlId && <div className="field"><label htmlFor={field + "-mysql-database"}>기준 데이터베이스</label>
            <select id={field + "-mysql-database"} value={mysqlDatabase ?? ""} disabled={busy || !mysqlDatabase} onChange={event => {
              clear(); setMysqlScope({ connection: mysqlId, database: event.target.value });
            }}>
              {!mysqlDatabase && <option value="">{databases ? "조회 가능한 데이터베이스가 없습니다" : "데이터베이스를 불러오는 중…"}</option>}
              {databases?.map(database => <option key={database} value={database}>{database}</option>)}
            </select>
          </div>}
        </> : source === "sql_server" ? <>
          <div className="field"><label htmlFor={field + "-sql-server"}>기준 SQL Server 연결</label>
            <select id={field + "-sql-server"} value={sqlServerId ?? ""} disabled={busy || !sqlServerId} onChange={event => {
              clear(); setConnection(event.target.value); setSqlServerScope(null);
            }}>
              {!sqlServerId && <option value="">연결된 SQL Server 데이터베이스가 없습니다</option>}
              {sqlServerConnections.map(item => <option key={item.id} value={item.id}>{item.name} · {item.database} · {item.environment}</option>)}
            </select>
          </div>
          {sqlServerId && <div className="field"><label htmlFor={field + "-sql-server-scope"}>기준 스키마</label>
            <select id={field + "-sql-server-scope"} value={sqlServerSchema ?? ""} disabled={busy || !sqlServerSchemaItems}
              onChange={event => { clear(); setSqlServerScope({ connection: sqlServerId, schema: event.target.value || null }); }}>
              <option value="">{sqlServerSchemaItems ? "조회 가능한 전체 스키마" : "스키마를 불러오는 중…"}</option>
              {sqlServerSchemaItems?.map(schema => <option key={schema} value={schema}>{schema}</option>)}
            </select>
          </div>}
        </> : source === "oracle" ? <>
          <div className="field"><label htmlFor={field + "-oracle"}>기준 Oracle 연결</label>
            <select id={field + "-oracle"} value={oracleId ?? ""} disabled={busy || !oracleId} onChange={event => {
              clear(); setConnection(event.target.value); setOracleScope(null);
            }}>
              {!oracleId && <option value="">연결된 Oracle 데이터베이스가 없습니다</option>}
              {oracleConnections.map(item => <option key={item.id} value={item.id}>{item.name} · {item.service} · {item.environment}</option>)}
            </select>
          </div>
          {oracleId && <div className="field"><label htmlFor={field + "-oracle-scope"}>기준 스키마</label>
            <select id={field + "-oracle-scope"} value={oracleSchema ?? ""} disabled={busy || !oracleSchema}
              onChange={event => { clear(); setOracleScope({ connection: oracleId, schema: event.target.value }); }}>
              {!oracleSchema && <option value="">{oracleSchemaItems ? "조회 가능한 스키마가 없습니다" : "스키마를 불러오는 중…"}</option>}
              {oracleSchemaItems?.map(schema => <option key={schema} value={schema}>{schema}</option>)}
            </select>
          </div>}
        </> : source === "snowflake" ? <>
          <div className="field"><label htmlFor={field + "-snowflake"}>기준 Snowflake 연결</label>
            <select id={field + "-snowflake"} value={snowflakeId ?? ""} disabled={busy || !snowflakeId} onChange={event => {
              clear(); setConnection(event.target.value); setSnowflakeScope(null);
            }}>
              {!snowflakeId && <option value="">연결된 Snowflake 데이터베이스가 없습니다</option>}
              {snowflakeConnections.map(item => <option key={item.id} value={item.id}>{item.name} · {item.database} · {item.environment}</option>)}
            </select>
          </div>
          {snowflakeId && <div className="field"><label htmlFor={field + "-snowflake-scope"}>기준 스키마</label>
            <select id={field + "-snowflake-scope"} value={snowflakeSchema ?? ""} disabled={busy || !snowflakeSchema}
              onChange={event => { clear(); setSnowflakeScope({ connection: snowflakeId, schema: event.target.value }); }}>
              {!snowflakeSchema && <option value="">{snowflakeSchemaItems ? "조회 가능한 스키마가 없습니다" : "스키마를 불러오는 중…"}</option>}
              {snowflakeSchemaItems?.map(schema => <option key={schema} value={schema}>{schema}</option>)}
            </select>
          </div>}
        </> : <>
          <div className="field"><label htmlFor={field + "-postgres"}>기준 PostgreSQL 연결</label>
            <select id={field + "-postgres"} value={postgresId ?? ""} disabled={busy || !postgresId} onChange={event => {
              clear(); setConnection(event.target.value); setScope(null);
            }}>
              {!postgresId && <option value="">연결된 PostgreSQL 데이터베이스가 없습니다</option>}
              {postgresConnections.map(item => <option key={item.id} value={item.id}>{item.name} · {item.environment}</option>)}
            </select>
          </div>
          {postgresId && <div className="field"><label htmlFor={field + "-scope"}>기준 스키마</label>
            <select id={field + "-scope"} value={postgresSchema ?? ""} disabled={busy || !postgresSchemas} onChange={event => {
              clear(); setScope({ connection: postgresId, schema: event.target.value ? Number(event.target.value) : null });
            }}>
              <option value="">{postgresSchemas ? "조회 가능한 전체 스키마" : "스키마를 불러오는 중…"}</option>
              {postgresSchemas?.map(schema => <option key={schema.id} value={schema.id}>{schema.name}</option>)}
            </select>
          </div>}
        </>}
        {source !== "model" && <div className="field">
          <label htmlFor={field + "-common"}>공통 기준 버전</label>
          <select id={field + "-common"} value={commonVersion} disabled={busy || !commonVersions?.length}
            aria-describedby={field + "-common-help"}
            onChange={event => { clear(); setCommonVersion(Number(event.target.value)); }}>
            <option value={0}>DB와 현재 모델 비교</option>
            {commonVersions?.map(item => <option key={item.revision} value={item.revision}>v{item.revision} · {item.name}</option>)}
          </select>
        </div>}
        <button type="submit" className="primary" disabled={busy || !canCompare}>비교</button>
      </form>
      {source !== "model" && <p className="form-note" id={field + "-common-help"}>DB와 모델이 같았던 저장 버전을 선택하면 양쪽의 변경과 충돌을 구분할 수 있습니다.</p>}
      {source === "postgres" && !postgresId && <p className="form-note">데이터베이스 작업 공간에서 PostgreSQL에 연결한 뒤 비교할 수 있습니다.</p>}
      {source === "mysql" && !mysqlId && <p className="form-note">데이터베이스 작업 공간에서 모델과 같은 엔진에 연결한 뒤 데이터베이스를 선택하세요.</p>}
      {source === "sql_server" && !sqlServerId && <p className="form-note">데이터베이스 작업 공간에서 SQL Server에 연결한 뒤 비교할 수 있습니다.</p>}
      {source === "oracle" && !oracleId && <p className="form-note">데이터베이스 작업 공간에서 Oracle에 연결한 뒤 비교할 수 있습니다.</p>}
      {source === "snowflake" && !snowflakeId && <p className="form-note">데이터베이스 작업 공간에서 Snowflake에 연결한 뒤 비교할 수 있습니다.</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {applied && <div className="success-banner" role="status">
        <strong>테이블 {applied.objects}개 변경 적용 및 검증 완료</strong>
        {applied.backup_path && <span>사전 백업 {applied.backup_path}</span>}
        {applied.audit_warning && <span>{applied.audit_warning}</span>}
      </div>}
      {mysqlApplied && <section className="model-merge-preview" aria-label="모델 변경 적용 결과" aria-live="polite">
        <h3>모델 변경 적용 결과</h3>
        <ul>{mysqlApplied.tables.map(table => <li key={table.table}>
          <strong>{table.table}</strong> · {mysqlApplyState[table.state]}{table.detail && ` · ${table.detail}`}
        </li>)}</ul>
        {mysqlApplied.audit_warning && <p className="form-note" role="status">완료 작업 기록을 저장하지 못했습니다.</p>}
      </section>}
      {sqlServerUnconfirmed && <p className="form-error" role="alert">
        SQL Server의 변경 확정 응답을 받지 못했습니다. 최신 구조와 비교해 적용 여부를 확인하세요.
        {sqlServerUnconfirmed.audit_warning && " 완료 작업 기록을 저장하지 못했습니다."}
      </p>}
      {statementApplied && <StatementModelSyncResult report={statementApplied} />}
      {result && <>
        <p className="form-note model-compare-summary" role="status">
          <span>차이 {result.differences.length}개 · 같은 엔터티 {result.unchanged}개
            {result.kindChange && ` · 모델 유형 ${result.kindChange.join(" → ")}`}{result.postgresScope && ` · ${result.postgresScope}`}
            {result.mysqlSnapshot && ` · ${result.mysqlSnapshot.database}`}
            {result.sqlServerSnapshot && ` · ${result.sqlServerSnapshot.scope ?? "조회 가능한 전체 스키마"}`}
            {result.oracleSnapshot && ` · ${result.oracleSnapshot.schema}`}
            {result.snowflakeSnapshot && ` · ${result.snowflakeSnapshot.database}.${result.snowflakeSnapshot.schema}`}</span>
          {result.checkpoint && <strong>충돌 {conflicts}개</strong>}
        </p>
        {result.unresolved > 0 && <p className="form-note">기준에서 참조 대상을 확인할 수 없는 외래 키 {result.unresolved}개를 제외했습니다.</p>}
        {result.longDefaults > 0 && <p className="form-note">기준에서 길이 제한을 넘는 기본값 {result.longDefaults}개를 제외했습니다.</p>}
        {!!result.unmodeledIndexes && <p className="form-note">모델에서 표현할 수 없는 인덱스 {result.unmodeledIndexes}개를 비교에서 제외했습니다.</p>}
        {!!result.unmodeledUniqueKeys && <p className="form-note">모델에서 표현할 수 없는 UNIQUE 제약 {result.unmodeledUniqueKeys}개를 기준에서 제외했습니다.</p>}
        {result.mysqlSnapshot && <p className="form-note">현재 계정의 조회 범위에서 비교했습니다. 변경 SQL을 저장하거나 적용하기 전에 테이블 구조를 다시 확인합니다.</p>}
        {(result.sqlServerSnapshot || result.oracleSnapshot) && <p className="form-note">현재 계정에서 조회 가능한 테이블을 비교했습니다. DB에서 확인한 변경은 모델 초안에 병합할 수 있습니다.</p>}
        {result.snowflakeSnapshot && <p className="form-note">현재 역할이 볼 수 있는 정의를 비교했습니다.
          {result.snowflakeSnapshot.incomplete > 0 && ` 일부 정의를 확인할 수 없는 테이블 ${result.snowflakeSnapshot.incomplete}개.`}
          {!result.snowflakeSnapshot.canExport && " 객체 이름 목록을 확인할 수 없어 변경 SQL을 생성할 수 없습니다."}
        </p>}
        {result.oracleSnapshot && !result.oracleSnapshot.canExport && <p className="form-note">변경 SQL은 연결 계정이 소유하고 이름 목록을 확인할 수 있는 스키마에서 준비할 수 있습니다.</p>}
        {!!result.unmodeledOptions && <p className="form-note">기준 정의에서 표현 범위를 벗어나거나 확인이 필요한 세부 옵션 {result.unmodeledOptions}개를 발견했습니다.</p>}
        {!!eligible.length && !!mergeItems.length && <div className="model-actions model-compare-modes" role="group" aria-label="비교 후 작업">
          <button type="button" className="secondary small" aria-pressed={!mergeMode} disabled={busy} onClick={() => setMode("sql")}>변경 SQL</button>
          <button type="button" className="secondary small" aria-pressed={mergeMode} disabled={busy} onClick={() => setMode("merge")}>모델 병합</button>
        </div>}
        {(result.differences.length > 0 || mergeMode) && <div className={result.differences.length ? "schema-compare-grid" : undefined}>
          {!!result.differences.length &&
          <aside className="schema-compare-list" aria-label="차이가 있는 엔터티">
            <label className="field">엔터티 검색<input type="search" value={filter} onChange={event => setFilter(event.target.value)} /></label>
            {conflicts > 0 && <label className="files-check model-conflict-filter"><input type="checkbox" checked={conflictsOnly}
              onChange={event => setConflictsOnly(event.target.checked)} />충돌만 보기</label>}
            <ul>{items.map(item => <li key={item.id}><button type="button" aria-pressed={item.id === selected?.id} onClick={() => setSelection(item.id)}>
              <strong>{item.name}</strong><small>{conflictCounts.get(item.id) ? `충돌 ${conflictCounts.get(item.id)}개` : differenceStatus(item)}</small>
            </button></li>)}</ul>
            {!items.length && <p className="form-note">검색 결과가 없습니다.</p>}
          </aside>}
          <div className="model-compare-review">
            {selected && <Difference key={`${selected.id}-${conflictsOnly}`} item={selected} busy={busy} selected={selectedChanges} onSelect={toggle}
              checkpoint={result.checkpoint?.revision} conflictsOnly={conflictsOnly}
              mergeMode={mergeMode} selectedMerge={selectedMerge} onSelectMerge={toggleMerge} />}
            {mergeMode && <div className="model-compare-export">
              {result.kindChange && <label className="files-check"><input type="checkbox" disabled={busy}
                checked={selectedMerge.has(mergeKey({ kind: "model_kind" }))}
                onChange={event => toggleMerge({ kind: "model_kind" }, event.target.checked)} /> 기준 모델 유형 {result.kindChange[0]} 병합</label>}
              <p className="form-note">선택한 {source === "model" ? "기준" : "DB"} 값 {selectedMerge.size}개를 현재 초안에 병합합니다.</p>
              <button type="button" className="secondary small" disabled={busy || !selectedMerge.size} onClick={prepareMerge}>병합 미리보기</button>
              {mergePreview && <section className="model-merge-preview" aria-label="초안에 반영할 항목">
                <h3>초안에 반영할 항목</h3>
                <ul>{mergePreview.items.map(item => <li key={mergeKey(item.change)}>
                  <strong>{item.label}</strong> · {item.before ?? "제거"}
                </li>)}</ul>
                {mergePreview.warnings.length > 0 && <ul className="model-import-warnings">{mergePreview.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>}
                <button type="button" className="primary small" disabled={busy} onClick={() => void run(async () => {
                  const reviewed = result.snowflakeSnapshot;
                  if (reviewed) {
                    const current = await invoke<SnowflakeBaseline>("snowflake_model_baseline", {
                      id: reviewed.id, schema: reviewed.schema, projectId,
                    });
                    if (current.fingerprint !== reviewed.fingerprint) {
                      clear();
                      throw new Error("Snowflake 스키마 정의가 달라졌습니다. 다시 비교하세요.");
                    }
                  }
                  await onMerge(mergePreview.document);
                })}>초안에 반영</button>
              </section>}
            </div>}
            {!mergeMode && engine && eligible.length > 0 && <div className="model-compare-export">
              {result.snowflakeSnapshot ? <>
                <p className="form-note">미리보기 전에 {result.snowflakeSnapshot.database}.{result.snowflakeSnapshot.schema}의 정의를 다시 확인합니다.
                  {eligible.some(change => change.operation === "create_table") && " 현재 역할에 보이지 않는 객체와 이름이 겹칠 수 있습니다. 외래 키 참조 대상도 새로 만들 때는 함께 선택하세요."}
                  {eligible.some(change => change.operation === "set_index") && " 인덱스에 필요한 새 열도 함께 선택하세요. 같은 테이블의 인덱스는 앞선 작업이 끝나면 하나씩 생성하세요."}
                </p>
                {selectedSqlChanges.length > 0 && <p className="form-note">{schemaChangeImpact(selectedSqlChanges)}</p>}
              </> : <p className="form-note">{(sqliteToken || result.postgresToken || result.mysqlSnapshot || result.sqlServerSnapshot || result.oracleSnapshot) && "대상 DB에 없는 외래 키 참조 테이블은 함께 선택하세요. "}
                제약과 기본값 없이 NULL을 허용하는 열을 추가하는 SQL을 생성합니다.
                {(sqliteToken || result.postgresToken || result.mysqlSnapshot || result.sqlServerSnapshot || result.oracleSnapshot) && " 기존 테이블의 지원되는 인덱스는 추가·교체·삭제할 수 있습니다."}
                {(engine === "postgres" || result.mysqlSnapshot || result.sqlServerSnapshot || result.oracleSnapshot) && " 기존 열의 기본값도 변경할 수 있습니다."}
                {result.sqlServerSnapshot && ` 저장한 SQL을 실행하면 대상 DB가 ${result.sqlServerSnapshot.database}인지, 테이블이 비교 시점과 같은지 확인합니다.`}
                {result.mysqlSnapshot && " 실행 시 SQL 문마다 변경이 확정됩니다."}
                {result.oracleSnapshot && " 미리보기 전에 비교 범위를 다시 읽습니다. Oracle은 DDL 문장마다 변경을 확정하며 이전 문장은 후속 오류가 나도 유지됩니다."}</p>}
              <div className="model-actions">
                <button type="button" className="secondary small" disabled={busy || !selectedChanges.size} onClick={() => void run(async () => {
                  setSql("");
                  const target = result.mysqlSnapshot;
                  const sqlServerTarget = result.sqlServerSnapshot;
                  const oracleTarget = result.oracleSnapshot;
                  if (result.snowflakeSnapshot) {
                    const { id, schema, fingerprint } = result.snowflakeSnapshot;
                    setSql(await invoke<string>("preview_snowflake_model_changes", { id, projectId, schema, fingerprint, document, changes: selectedSqlChanges }));
                    return;
                  }
                  if (oracleTarget) {
                    const { id, schema, fingerprint } = oracleTarget;
                    setSql(await invoke<string>("preview_oracle_model_changes", { id, projectId, schema, fingerprint, document, changes: selectedSqlChanges }));
                    return;
                  }
                  if (sqlServerTarget) {
                    const { id, scope, fingerprint } = sqlServerTarget;
                    setSql(await invoke<string>("preview_sql_server_model_changes", {
                      id, projectId, schema: scope, fingerprint, document, changes: selectedSqlChanges,
                    }));
                    return;
                  }
                  setSql(target ? await invoke<string>("preview_mysql_model_changes", { projectId, ...target, document, changes: selectedSqlChanges })
                    : await invoke<string>("preview_schema_model_changes", { document, engine, changes: selectedSqlChanges }));
                })}>변경 DDL 미리보기{selectedChanges.size > 0 && ` (${selectedChanges.size}개)`}</button>
                {sqliteToken && <button type="button" className="secondary small" disabled={busy || !selectedChanges.size || selectedChanges.size > 32}
                  onClick={() => void run(async () => {
                    const plan = await invoke<SchemaSyncPreview>("preview_sqlite_model_sync", { baseline: sqliteToken, document, changes: selectedSqlChanges });
                    setReview({ plan, profile, impact: schemaChangeImpact(selectedSqlChanges) });
                  })}>SQLite 적용 검토</button>}
                {postgres && result.postgresToken && canReviewPostgres && <button type="button" className="secondary small"
                  disabled={busy || !selectedChanges.size || selectedChanges.size > 32 || unsupportedPostgresSelection}
                  onClick={() => void run(async () => {
                    const plan = await invoke<SchemaSyncPreview>("preview_postgres_model_sync", {
                      id: postgres.id, baseline: result.postgresToken, document, changes: selectedSqlChanges,
                    });
                    setPostgresReview({ plan, connection: postgres, schema: postgresSchema, name: result.postgresScope,
                      indexImpact: indexImpact(selectedSqlChanges) });
                  })}>PostgreSQL 적용 검토</button>}
                {mysql && result.mysqlSnapshot && <button type="button" className="secondary small"
                  disabled={busy || !selectedChanges.size || selectedChanges.size > 32 || unsupportedMysqlSelection}
                  onClick={() => void run(async () => {
                    const target = result.mysqlSnapshot;
                    if (!target) return;
                    const plan = await invoke<MysqlModelSyncPreview>("preview_mysql_model_sync", { projectId, ...target, document, changes: selectedSqlChanges });
                    setMysqlReview({ plan, connection: mysql, database: target.database, indexImpact: indexImpact(selectedSqlChanges) });
                  })}>{modelEngines[mysql.engine]} 적용 검토</button>}
                {sqlServer && result.sqlServerSnapshot && <button type="button" className="secondary small"
                  disabled={busy || !selectedChanges.size || selectedChanges.size > 32}
                  onClick={() => void run(async () => {
                    const target = result.sqlServerSnapshot;
                    if (!target) return;
                    const plan = await invoke<SchemaSyncPreview>("review_sql_server_model_changes", {
                      id: target.id, projectId, schema: target.scope, fingerprint: target.fingerprint, document, changes: selectedSqlChanges,
                    });
                    setSqlServerReview({ plan, connection: sqlServer, target, indexImpact: indexImpact(selectedSqlChanges) });
                  })}>SQL Server 적용 검토</button>}
                {oracle && result.oracleSnapshot?.canExport && <button type="button" className="secondary small"
                  disabled={busy || !selectedChanges.size || selectedChanges.size > 32}
                  onClick={() => void run(async () => {
                    const target = result.oracleSnapshot;
                    if (!target) return;
                    const { id, schema, fingerprint } = target;
                    const plan = await invoke<StatementModelSyncPreview>("review_oracle_model_changes", {
                      id, projectId, schema, fingerprint, document, changes: selectedSqlChanges,
                    });
                    const defaultImpact = selectedSqlChanges.some(change => change.operation === "change_default") ? "기본값 변경은 이후 입력에 적용됩니다." : "";
                    setStatementReview({ engine: "oracle", plan, connection: oracle, schema,
                      impact: [schemaChangeImpact(selectedSqlChanges), defaultImpact].filter(Boolean).join(" ") });
                  })}>Oracle 적용 검토</button>}
                {snowflake && result.snowflakeSnapshot?.canExport && <button type="button" className="secondary small"
                  disabled={busy || !selectedChanges.size || selectedChanges.size > 32}
                  onClick={() => void run(async () => {
                    const target = result.snowflakeSnapshot;
                    if (!target) return;
                    const { id, schema, database, fingerprint } = target;
                    const plan = await invoke<StatementModelSyncPreview>("review_snowflake_model_changes", {
                      id, projectId, schema, fingerprint, document, changes: selectedSqlChanges,
                    });
                    setStatementReview({ engine: "snowflake", plan, connection: { ...snowflake, database }, schema,
                      impact: schemaChangeImpact(selectedSqlChanges) });
                  })}>Snowflake 적용 검토</button>}
              </div>
              {(sqliteToken || canReviewPostgres || result.mysqlSnapshot || result.sqlServerSnapshot || result.oracleSnapshot?.canExport || result.snowflakeSnapshot?.canExport)
                && selectedChanges.size > 32 && <p className="form-note">한 번에 최대 32개 변경을 적용할 수 있습니다.</p>}
              {result.mysqlSnapshot && unsupportedMysqlSelection && <p className="form-note">직접 적용할 변경은 InnoDB 일반 테이블에서 선택하세요.</p>}
              {result.postgresToken && unsupportedPostgresSelection && <p className="form-note">기존 열을 변경하려면 일반 테이블의 소유 권한이 필요합니다.</p>}
              {sql && <ObjectDefinitionPanel text={sql} target={document.name} engine={modelEngines[engine]} title="변경 SQL" />}
            </div>}
          </div>
        </div>}
      </>}
    </div>
    {review && <Dialog title="SQLite 모델 변경 적용" className="model-ddl-preview" busy={reviewBusy} onClose={() => setReview(null)}>
      <div className="schema-compare-body">
        <SchemaSyncReviewForm review={review.plan} target={target ? `${target.name} · ${target.environment}` : "SQLite"}
          impact={review.impact}
          backup={backup} onBackup={setBackup}
          onBack={() => setReview(null)} onBusy={value => { setReviewBusy(value); onSchemaBusy(value); }}
          onApplied={report => reportSchemaApplied(report, review.profile)} />
      </div>
    </Dialog>}
    {postgresReview && <PostgresModelSyncReview review={postgresReview.plan} connection={postgresReview.connection} schema={postgresReview.schema}
      schemaName={postgresReview.name} indexImpact={postgresReview.indexImpact} unavailable={!postgresConnections.some(item => item.id === postgresReview.connection.id)}
      onBusy={value => { setReviewBusy(value); onSchemaBusy(value); }} onClose={() => setPostgresReview(null)}
      onApplied={(report, backup) => reportPostgresApplied(report, postgresReview.connection.id, postgresReview.schema, backup)} />}
    {mysqlReview && <MysqlModelSyncReview review={mysqlReview.plan} connection={mysqlReview.connection} database={mysqlReview.database} indexImpact={mysqlReview.indexImpact}
      unavailable={!mysqlConnections.some(item => item.id === mysqlReview.connection.id)}
      onBusy={value => { setReviewBusy(value); onSchemaBusy(value); }} onClose={() => setMysqlReview(null)}
      onApplied={report => reportMysqlApplied(report, mysqlReview.connection.id, mysqlReview.database)} />}
    {sqlServerReview && <SqlServerModelSyncReview review={sqlServerReview.plan} connection={sqlServerReview.connection} database={sqlServerReview.target.database}
      indexImpact={sqlServerReview.indexImpact} unavailable={!sqlServerConnections.some(item => item.id === sqlServerReview.connection.id)}
      onBusy={value => { setReviewBusy(value); onSchemaBusy(value); }} onClose={() => setSqlServerReview(null)}
      onApplied={(report, backupPath) => reportSqlServerApplied(report, sqlServerReview.target, backupPath)} />}
    {statementReview && <StatementModelSyncReview review={statementReview}
      unavailable={!(statementReview.engine === "snowflake" ? snowflakeConnections : oracleConnections)
        .some(item => item.id === statementReview.connection.id)}
      onBusy={value => { setReviewBusy(value); onSchemaBusy(value); }} onClose={() => setStatementReview(null)}
      onFinished={outcome => reportStatements(statementReview, outcome)} />}
  </Dialog>;
}

function schemaChangeImpact(changes: ModelDdlChange[]) {
  const tables = changes.filter(change => change.operation === "create_table").length;
  const columns = changes.filter(change => change.operation === "add_column").length;
  const comments = changes.filter(change => change.operation === "change_comment").length;
  return [tables && `테이블 ${tables}개 생성`, columns && `열 ${columns}개 추가. 기존 행은 새 열에서 NULL로 읽힙니다.`,
    comments && `열 주석 ${comments}개 변경`, indexImpact(changes)].filter(Boolean).join(" · ");
}

function indexImpact(changes: ModelDdlChange[]) {
  const added = changes.filter(change => change.operation === "set_index" && !change.replace).length;
  const replaced = changes.filter(change => change.operation === "set_index" && change.replace).length;
  const removed = changes.filter(change => change.operation === "drop_index").length;
  return [added && `인덱스 ${added}개 추가`, replaced && `인덱스 ${replaced}개 교체`, removed && `인덱스 ${removed}개 삭제`].filter(Boolean).join(" · ");
}

const changeKey = (change: ModelDdlChange) => JSON.stringify(change);
const mergeKey = (change: ModelMergeChange) => JSON.stringify(change);

function Difference({ item, busy, selected, onSelect, checkpoint, conflictsOnly, mergeMode, selectedMerge, onSelectMerge }: {
  item: ModelDifference; busy: boolean; selected: ReadonlyMap<string, ModelDdlChange>;
  onSelect: (change: ModelDdlChange, enabled: boolean) => void;
  checkpoint?: number; conflictsOnly: boolean;
  mergeMode: boolean; selectedMerge: ReadonlySet<string>; onSelectMerge: (change: ModelMergeChange, enabled: boolean) => void;
}) {
  const [page, setPage] = useState(0);
  const members = conflictsOnly ? item.members.filter(member => member.origin?.kind === "conflict") : item.members;
  const pages = Math.ceil(members.length / pageSize);
  const entityMerge = item.merge;
  const create = item.create;
  return <section className="schema-compare-details" aria-label="선택한 엔터티의 차이">
    <h3>{item.name}</h3>
    <p className="form-note">{differenceStatus(item)}</p>
    {!mergeMode && create && <label className="files-check"><input type="checkbox" disabled={busy}
      checked={selected.has(changeKey(create))} aria-label={`${item.name} 테이블 생성에 포함`}
      onChange={event => onSelect(create, event.target.checked)} /> 테이블 생성에 포함</label>}
    {mergeMode && entityMerge && <label className="files-check"><input type="checkbox" disabled={busy}
      checked={selectedMerge.has(mergeKey(entityMerge))} aria-label={`${item.name} 엔터티 병합에 포함`}
      onChange={event => onSelectMerge(entityMerge, event.target.checked)} />
      {item.status === "added" ? "현재 초안에서 엔터티 제거" : "기준의 엔터티와 열 가져오기"}</label>}
    <div className="table-wrap sql-result-differences" role="region" tabIndex={0} aria-label="엔터티 속성 차이 스크롤 영역">
      <table aria-label="엔터티 속성 차이" className={checkpoint ? "model-conflict-table" : undefined}><thead><tr>
        <th scope="col">속성</th>{checkpoint && <th scope="col">공통 기준 v{checkpoint}</th>}
        <th scope="col">{checkpoint ? "현재 DB" : "기준"}</th><th scope="col">현재 모델</th>
      </tr></thead>
        <tbody>{members.slice(page * pageSize, (page + 1) * pageSize).map((member, index) => {
          const change = member.change;
          const merge = member.merge;
          return <tr key={index}>
            <th scope="row">{member.category} · {member.name}
              {member.origin && <span className="model-change-origin" data-origin={member.origin.kind}>{changeOriginLabels[member.origin.kind]}</span>}
            </th>
            {checkpoint && <td><code>{member.origin?.common ?? "—"}</code></td>}
            <td><code>{member.before ?? "—"}</code>
              {mergeMode && merge && <label className="files-check"><input type="checkbox" disabled={busy}
                checked={selectedMerge.has(mergeKey(merge))} aria-label={`${item.name} ${member.name} 병합에 포함`}
                onChange={event => onSelectMerge(merge, event.target.checked)} /> {member.before === null ? "현재 초안에서 제거" : "병합에 포함"}</label>}</td>
            <td><code>{member.after ?? "—"}</code>{!mergeMode && change && <label className="files-check">
              <input type="checkbox" checked={selected.has(changeKey(change))} disabled={busy}
                aria-label={`${item.name} ${member.name} 변경 SQL에 포함`} onChange={event => onSelect(change, event.target.checked)} /> SQL에 포함
            </label>}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
    {pages > 1 && <div className="schema-compare-pages" role="group" aria-label="엔터티 속성 차이 페이지">
      <button type="button" className="secondary small" disabled={page === 0} onClick={() => setPage(value => value - 1)}>이전</button>
      <span role="status">{page + 1} / {pages}</span>
      <button type="button" className="secondary small" disabled={page + 1 === pages} onClick={() => setPage(value => value + 1)}>다음</button>
    </div>}
  </section>;
}
