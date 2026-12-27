import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const hooks = registerHooks({ resolve(name, context, next) {
  return next(["./sqlTemplateMetadata", "./quickConnect", "./databaseCatalog"].includes(name) ? name + ".ts" : name, context);
} });
const { approveLinkTarget, linkTabIndex, linkUri, listLinkTargets, resolveLink, sameLinkTarget } = await import("../src/workspaceLink.ts");
hooks.deregister();

const projectId = "492ad915-c653-4314-b1ae-cc8e0e790d85";
const targetId = "75805aab-f131-457e-937c-8d890864ea56";
const other = "52d0b40f-a35f-4d57-8ed9-7a611e21ed95";
const route = kind => ({ kind, projectId, targetId: kind === "project" ? null : targetId });

function workspace() {
  const project = { id: projectId, name: "데이터 팀" };
  const profile = { id: targetId, project_id: projectId, name: "매출", environment: "DEV", path: "D:/private/data.sqlite" };
  const ssh = { id: targetId, project_id: projectId, name: "배포", host: "::1", username: "tester", port: 2222,
    environment: "PROD", revision: 3 };
  const query = { id: targetId, name: "합계", dialect: "postgres", folder: "월별", revision: 2 };
  const dashboard = { id: targetId, name: "추세", chart_count: 6, revision: 5 };
  const model = { id: targetId, name: "매출 모형", revision: 3, draft_stamp: "private-1", has_draft: true };
  const plan = { project_id: projectId, project_name: project.name, profile_id: targetId, profile_name: profile.name,
    environment: "DEV", engine: "SQLite", revision: 4, requires_review: false };
  const lists = {
    list_projects: [project], list_ssh_profiles: [ssh], list_profiles: [profile],
    list_database_exchange_candidates: [{ source: { engine: "sqlite", id: targetId, revision: null },
      name: profile.name, target: "data.sqlite", environment: profile.environment }],
    list_sql_templates: [query], list_dashboards: [dashboard], list_schema_models: [model], list_batch_backup_plans: [plan],
  };
  const calls = [];
  async function invoke(command, args) {
    calls.push([command, args]);
    assert.ok(Object.hasOwn(lists, command), "Link resolution only reads metadata catalogs");
    if (command === "list_projects" || command === "list_batch_backup_plans") {
      assert.equal(args, undefined);
      return lists[command];
    }
    assert.deepEqual(Object.keys(args), ["projectId"]);
    return args.projectId === projectId ? lists[command] : [];
  }
  return { project, profile, ssh, query, model, dashboard, plan, lists, calls, invoke };
}

test("workspace links carry only canonical local IDs and open no source during review", async () => {
  const { invoke, calls } = workspace();
  const base = "stackport://open/" + projectId;
  for (const [kind, detail, revision] of [
    ["project", "프로젝트"], ["ssh", "tester@[::1]:2222", 3], ["database", "D:/private/data.sqlite"],
    ["query", "PostgreSQL · 월별", 2], ["model", "보관된 초안 있음", 3], ["dashboard", "차트 6개", 5], ["backup", "D:/private/data.sqlite", 4],
  ]) {
    const link = route(kind);
    const target = await resolveLink(link, invoke);
    assert.deepEqual(target.link, link);
    assert.equal(target.detail, detail);
    assert.equal(target.revision, revision);
    assert.equal(target.projectName, "데이터 팀");
    assert.equal(linkUri({ ...target.link, ...target, password: "private" }),
      kind === "project" ? base : base + "/" + kind + "/" + targetId);
  }
  assert.deepEqual(calls.map(([command]) => command), [
    "list_projects", "list_projects", "list_ssh_profiles", "list_projects", "list_database_exchange_candidates", "list_profiles",
    "list_projects", "list_sql_templates", "list_projects", "list_schema_models", "list_projects", "list_dashboards",
    "list_projects", "list_database_exchange_candidates", "list_profiles", "list_batch_backup_plans",
  ]);
});

function remote(engine = "postgres", label = "PostgreSQL", command = "list_postgres_profiles") {
  const state = workspace();
  const { lists, plan, profile } = state;
  plan.engine = label;
  const candidate = lists.list_database_exchange_candidates[0];
  candidate.source = { engine, id: targetId, revision: 2 };
  candidate.target = engine === "mongodb" ? "mongodb+srv://private@db.test/private?option=private" : "db.test:5432 / sales";
  lists.list_profiles = [];
  const row = { project_id: projectId, id: targetId, revision: 2,
    settings: { name: profile.name, environment: profile.environment, ca_path: "private.pem" } };
  lists[command] = [row];
  return { ...state, row, candidate };
}

test("network review only reads summaries, then fetches the selected profile after approval", async () => {
  for (const [engine, label, command, pane] of [
    ["postgres", "PostgreSQL", "list_postgres_profiles", "postgres"],
    ["mysql", "MySQL · MariaDB", "list_mysql_profiles", "mysql"],
    ["redis", "Redis", "list_redis_profiles", "redis"],
    ["mongodb", "MongoDB", "list_mongo_profiles", "mongo"],
    ["sql_server", "SQL Server", "list_sql_server_profiles", "sqlServer"],
    ["oracle", "Oracle", "list_oracle_profiles", "oracle"],
    ["snowflake", "Snowflake", "list_snowflake_profiles", "snowflake"],
  ]) {
    for (const kind of ["database", "backup"]) {
      const { invoke, calls, row } = remote(engine, label, command);
      if (engine === "snowflake" && kind === "backup") {
        await assert.rejects(resolveLink(route(kind), invoke), /링크 대상/);
        continue;
      }
      const review = await resolveLink(route(kind), invoke);
      assert.equal(review.engine, engine);
      assert.equal(review.revision, kind === "backup" ? 4 : 2);
      assert.equal(review.connectionRevision, 2);
      assert.doesNotMatch(JSON.stringify(review), /private/);
      assert.equal(review.detail, engine === "mongodb" ? "db.test" : "db.test:5432 / sales");
      assert.ok(calls.every(([key]) => key !== command));
      const approved = await approveLinkTarget(review, invoke);
      assert.deepEqual(approved.network, { engine: pane, profile: row });
      assert.equal(calls.at(-1)[0], command);
      assert.equal(linkUri(approved.link), "stackport://open/" + projectId + "/" + kind + "/" + targetId);
    }
  }
});

test("a plan approval cannot outlive its profile revision or a conflicting catalog row", async () => {
  for (const mutate of [
    ({ candidate }) => { candidate.source.revision++; },
    ({ candidate }) => { candidate.target = "other.test:5432 / sales"; },
    ({ plan }) => { plan.revision++; },
    ({ plan }) => { plan.engine = "Redis"; },
    ({ row }) => { row.revision++; },
    ({ row }) => { row.settings.environment = "PROD"; },
    ({ row }) => { row.settings.name = "다른 연결"; },
    ({ row }) => { row.project_id = other; },
    ({ lists, row }) => lists.list_postgres_profiles.push(row),
    ({ lists, candidate }) => lists.list_database_exchange_candidates.push({
      ...candidate, source: { ...candidate.source, engine: "redis" },
    }),
  ]) {
    const state = remote();
    const review = await resolveLink(route("backup"), state.invoke);
    mutate(state);
    await assert.rejects(approveLinkTarget(review, state.invoke), /다시 확인|링크 대상/);
  }
});

test("tab link creation honors the exact owner, ID, engine, name and known revision", async () => {
  for (const [kind, state] of [["database", remote()], ["database", workspace()], ["ssh", workspace()]]) {
    const item = await resolveLink(route(kind), state.invoke);
    const source = { kind, projectId, id: targetId, name: item.name, revision: item.revision, engine: item.engine };
    const entries = [{ ...item, link: { ...item.link, targetId: other } }, item];
    assert.equal(linkTabIndex(entries, source), 1);
    assert.throws(() => linkTabIndex(entries.slice(0, 1), source), /탭/);
    for (const change of [{ projectId: other }, { name: "바뀐 이름" }, { revision: 12 }]) {
      assert.throws(() => linkTabIndex(entries, { ...source, ...change }), /탭/);
    }
    if (kind === "database") assert.throws(() => linkTabIndex(entries, { ...source, engine: "mysql" }), /탭/);
    if (kind === "ssh") assert.equal(linkTabIndex(entries, { ...source, revision: undefined }), 1);
  }
});

test("invalid route shapes and noncanonical IDs fail before any metadata read", async () => {
  const { invoke, calls } = workspace();
  const link = route("query");
  for (const change of [
    { projectId: projectId.toUpperCase() }, { projectId: "private" }, { projectId: projectId + "/.." },
    { targetId: targetId + "\n" }, { targetId: targetId + "?run=true" }, { targetId: ["private"] },
    { targetId: null }, { targetId: undefined }, { kind: "project" }, { kind: "__proto__" }, { kind: "ssh/.." },
  ]) {
    assert.throws(() => linkUri({ ...link, ...change }), /올바른 StackPort/);
    await assert.rejects(resolveLink({ ...link, ...change }, invoke), /올바른 StackPort/);
  }
  await assert.rejects(listLinkTargets(projectId, "execute", invoke));
  assert.deepEqual(calls, []);
});

test("archived projects and inaccessible targets never fall back to another project or the first item", async () => {
  const { lists, invoke, calls, profile, ssh } = workspace();
  lists.list_projects.splice(0, 1);
  await assert.rejects(resolveLink(route("ssh"), invoke), /프로젝트/);
  assert.deepEqual(calls, [["list_projects", undefined]]);
  lists.list_projects.push({ id: projectId, name: "데이터 팀" }, { id: other, name: "데이터 팀" });
  for (const kind of ["ssh", "query", "database", "dashboard", "backup", "model"]) {
    await assert.rejects(resolveLink({ ...route(kind), projectId: other }, invoke), /링크 대상/);
    await assert.rejects(resolveLink({ ...route(kind), targetId: other }, invoke), /링크 대상/);
  }
  profile.project_id = other;
  ssh.project_id = other;
  for (const kind of ["database", "backup", "ssh"]) assert.deepEqual(await listLinkTargets(projectId, kind, invoke), []);
  await assert.rejects(resolveLink(route("project"), async () => { throw new Error("private folder"); }),
    error => !error.message.includes("private") && error.message.includes("목록"));
});

test("a backup link requires an unambiguous plan matching the reviewed engine, profile and project", async () => {
  const { lists, invoke, plan } = workspace();
  for (const change of [
    { engine: "PostgreSQL" }, { project_id: other }, { profile_id: other }, { project_name: "이전 프로젝트" },
    { profile_name: "이전 연결" }, { environment: "PROD" },
  ]) {
    lists.list_batch_backup_plans = [{ ...plan, ...change }];
    await assert.rejects(resolveLink(route("backup"), invoke), /링크 대상/);
  }
  lists.list_batch_backup_plans = [plan, { ...plan, revision: 5 }];
  await assert.rejects(resolveLink(route("backup"), invoke), /링크 대상/);
});

test("review snapshots distinguish changes to identity, destination, revision and production status", async () => {
  for (const [kind, source, changes] of [
    ["project", "project", { name: "재무팀" }], ["database", "profile", { path: "D:/changed.sqlite" }],
    ["ssh", "ssh", { environment: "DEV" }], ["ssh", "ssh", { revision: 4 }], ["ssh", "ssh", { port: 22 }],
    ["query", "query", { revision: 8 }], ["query", "query", { dialect: "tsql" }],
    ["model", "model", { draft_stamp: "private-2" }], ["model", "model", { draft_stamp: null }],
    ["model", "model", { revision: 4 }],
    ["dashboard", "dashboard", { chart_count: 7 }], ["dashboard", "dashboard", { name: "새 이름" }],
    ["backup", "plan", { revision: 9 }], ["backup", "plan", { requires_review: true }],
    ["backup", "plan", { requires_desktop_tunnel: true }],
  ]) {
    const state = workspace();
    const link = route(kind);
    const before = await resolveLink(link, state.invoke);
    assert.ok(sameLinkTarget(before, await resolveLink(link, state.invoke)));
    for (const field of ["projectId", "targetId", "kind"]) {
      assert.ok(!sameLinkTarget(before, { ...before, link: { ...link, [field]: other } }));
    }
    Object.assign(state[source], changes);
    assert.ok(!sameLinkTarget(before, await resolveLink(link, state.invoke)), kind + " " + JSON.stringify(changes));
  }
});
