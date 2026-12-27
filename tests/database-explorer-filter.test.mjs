import assert from "node:assert/strict";
import { test } from "node:test";
import { allDatabases, databaseExplorerFilter } from "../src/databaseExplorerFilter.ts";

const network = (environment, project_id = "orders") => ({ project_id, settings: { environment } });
const profiles = {
  sqlite: [{ project_id: "orders", environment: "DEV" }],
  postgres: [network("PROD"), network("DEV"), network("STAGING", "other")],
  mysql: [network("PROD")], redis: [network("STAGING", "other")],
  mongo: [], sqlServer: [], oracle: [], snowflake: [],
};

test("engine and environment options only include available connections in this project", () => {
  const desktop = databaseExplorerFilter(profiles, "orders", true, allDatabases);
  assert.deepEqual([...desktop.engines], ["sqlite", "postgres", "mysql"]);
  assert.deepEqual([...desktop.environments], ["DEV", "PROD"]);
  assert.ok(desktop.matches("sqlite", profiles.sqlite[0]));
  assert.ok(!desktop.matches("postgres", profiles.postgres[2]));
  const preview = databaseExplorerFilter(profiles, "orders", false, allDatabases);
  assert.deepEqual([...preview.engines], ["sqlite", "postgres"]);
  assert.ok(!preview.matches("mysql", profiles.mysql[0]));
  const empty = databaseExplorerFilter(profiles, "empty", true, allDatabases);
  assert.equal(empty.environments.size + empty.engines.size, 0);
});

test("engine and environment intersect without removing choices when no profile matches", () => {
  const filter = (engine, environment) => databaseExplorerFilter(profiles, "orders", true, { engine, environment });
  const dev = filter("", "DEV");
  assert.ok(dev.matches("sqlite", profiles.sqlite[0]));
  assert.ok(dev.matches("postgres", profiles.postgres[1]));
  const pg = filter("postgres", "PROD");
  assert.ok(pg.matches("postgres", profiles.postgres[0]));
  assert.ok(!pg.matches("postgres", profiles.postgres[1]));
  assert.ok(!pg.matches("mysql", profiles.mysql[0]));
  const none = filter("sqlite", "PROD");
  assert.ok(!none.matches("sqlite", profiles.sqlite[0]));
  assert.ok(!none.matches("postgres", profiles.postgres[0]));
  assert.deepEqual(none.engines, dev.engines);
  assert.deepEqual(none.environments, dev.environments);
});
