import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesMongoAddress, matchesNetworkAddress, networkAddressText, parseQuickTarget } from "../src/quickConnect.ts";

test("infers host protocols and keeps explicit schemes authoritative", () => {
  assert.deepEqual(parseQuickTarget("Staging_Box.example:2200"), { kind: "ssh", host: "staging_box.example", port: 2200, username: "" });
  assert.deepEqual(parseQuickTarget("op@192.0.2.1:3389"), { kind: "rdp", host: "192.0.2.1", port: 3389, username: "op" });
  assert.deepEqual(parseQuickTarget("ssh://op@192.0.2.1:3389"), { kind: "ssh", host: "192.0.2.1", port: 3389, username: "op" });
  assert.deepEqual(parseQuickTarget("postgresql://data%20user@db.example/store%2Farchive"), {
    kind: "postgres", host: "db.example", port: 5432, username: "data user", database: "store/archive",
  });
  assert.deepEqual(parseQuickTarget("db.example:5432"), { kind: "postgres", host: "db.example", port: 5432, username: "", database: "" });
});

test("accepts bracketed and bare IPv6 and matches equivalent saved addresses", () => {
  const target = parseQuickTarget("ssh://op@[0:0:0:0:0:ffff:192.0.2.1]:2222");
  assert.deepEqual(target, { kind: "ssh", host: "::ffff:c000:201", port: 2222, username: "op" });
  assert.equal(networkAddressText(target), "[::ffff:c000:201]:2222");
  assert.equal(matchesNetworkAddress(target, { host: "::ffff:192.0.2.1", port: 2222, username: "op" }), true);
  assert.equal(matchesNetworkAddress(target, { host: "::ffff:192.0.2.1", port: 2222, username: "other" }), false);
  assert.equal(matchesNetworkAddress(parseQuickTarget("example.com"), { host: "192.0.2.999", port: 22, username: "op" }), false);
  assert.equal(parseQuickTarget("2001:db8::2").port, 22);
  assert.equal(parseQuickTarget("rdp://[2001:db8::2]:4444").port, 4444);
});

test("reads SQLite paths with literal or escaped spaces", () => {
  assert.deepEqual(parseQuickTarget("D:\\My Data\\작업.sqlite"), { kind: "sqlite", path: "D:\\My Data\\작업.sqlite", name: "작업.sqlite" });
  assert.deepEqual(parseQuickTarget("sqlite:///D:/My%20Data/local.sqlite"), { kind: "sqlite", path: "D:\\My Data\\local.sqlite", name: "local.sqlite" });
  assert.deepEqual(parseQuickTarget("/data/local.db"), { kind: "sqlite", path: "/data/local.db", name: "local.db" });
});

test("recognizes SFTP URLs with an optional username and an absolute remote folder", () => {
  assert.deepEqual(parseQuickTarget("sftp://operator@[2001:db8::3]:2222/home/shared%20files"), {
    kind: "sftp", host: "2001:db8::3", port: 2222, username: "operator", path: "/home/shared files",
  });
  assert.deepEqual(parseQuickTarget("sftp://files.example"), {
    kind: "sftp", host: "files.example", port: 22, username: "", path: "",
  });
  assert.equal(parseQuickTarget("sftp://files.example/").path, "/");
  assert.throws(() => parseQuickTarget("sftp://operator:discard-me@host/folder"), error => /암호/.test(error.message));
  assert.throws(() => parseQuickTarget("sftp://host/folder/%00"), /인코딩/);
});

test("prepares FTP and both FTPS modes without reading passwords from URLs", () => {
  assert.deepEqual(parseQuickTarget("ftpes://operator@[2001:db8::3]/shared%20files/2026"), {
    kind: "ftp", security: "explicit_tls", host: "2001:db8::3", port: 21, username: "operator", path: "/shared files/2026",
  });
  assert.deepEqual(parseQuickTarget("ftps://files.example"), {
    kind: "ftp", security: "implicit_tls", host: "files.example", port: 990, username: "", path: "",
  });
  assert.deepEqual(parseQuickTarget("ftp://files.example:2121/"), {
    kind: "ftp", security: "ftp", host: "files.example", port: 2121, username: "", path: "/",
  });
  assert.throws(() => parseQuickTarget("ftpes://operator:fixture-secret@host/folder"), /암호/);
  assert.throws(() => parseQuickTarget("ftp://host/folder/%00"), /인코딩/);
});

test("identifies each registered database engine by scheme or known port and preserves its destination", () => {
  assert.deepEqual(parseQuickTarget("mariadb://reader@db.example:3307/orders"), {
    kind: "mysql", host: "db.example", port: 3307, username: "reader", database: "orders",
  });
  assert.equal(parseQuickTarget("db.example:3306/reports").kind, "mysql");
  assert.deepEqual(parseQuickTarget("mssql://reader@db.example/reporting"), {
    kind: "sqlServer", host: "db.example", port: 1433, username: "reader", database: "reporting",
  });
  assert.equal(parseQuickTarget("db.example:1433").kind, "sqlServer");
  assert.deepEqual(parseQuickTarget("oracle+tcp://reader@db.example/FREEPDB1"), {
    kind: "oracle", host: "db.example", port: 1521, username: "reader", service: "FREEPDB1", transport: "tcp",
  });
  assert.equal(parseQuickTarget("db.example:2484/service").kind, "oracle");
  assert.deepEqual(parseQuickTarget("rediss://reader@cache.example/0"), {
    kind: "redis", host: "cache.example", port: 6379, username: "reader", database: 0, tls: true,
  });
  assert.equal(parseQuickTarget("redis://cache.example/4294967295").database, 4294967295);
  assert.equal(parseQuickTarget("cache.example:6379").database, null);
  assert.deepEqual(parseQuickTarget("snowflake://Example_Team/WAREHOUSE_DB"), {
    kind: "snowflake", host: "example-team.snowflakecomputing.com", database: "WAREHOUSE_DB",
  });
  assert.equal(parseQuickTarget("example-team.snowflakecomputing.com").kind, "snowflake");
  assert.equal(parseQuickTarget("db.example:27017").kind, "mongo");
});

test("keeps MongoDB authentication separate and matches single, replica and SRV endpoints", () => {
  const target = parseQuickTarget("mongodb://fixture%40example@DB.example,[2001:db8::1]:27018/metrics");
  assert.deepEqual(target, { kind: "mongo", username: "fixture@example", uri: "mongodb://db.example:27017,[2001:db8::1]:27018/metrics" });
  assert.equal(matchesMongoAddress(target, {
    username: "fixture@example", uri: "mongodb://db.example,[2001:0db8::1]:27018/metrics?replicaSet=rs0",
  }), true);
  assert.equal(matchesMongoAddress(target, {
    username: "fixture@example", uri: "mongodb://db.example,[2001:db8::1]:27018/admin",
  }), false);
  assert.deepEqual(parseQuickTarget("mongodb+srv://db.example/metrics"), {
    kind: "mongo", username: "", uri: "mongodb+srv://db.example/metrics",
  });
  for (const input of [
    "mongodb+srv://db.example:27017", "mongodb+srv://127.0.0.1", "mongodb+srv://db.example,other.example",
    "mongodb://db.example/metrics%2Fother", "mongodb://reader:discard-me@db.example",
  ]) {
    assert.throws(() => parseQuickTarget(input), error => !error.message.includes("discard-me"), input);
  }
});

test("rejects credential strings, unsupported options and malformed coordinates", () => {
  for (const input of ["postgres://user:secret@db.test/base", "ssh://user%3Asecret@host", "user:secret@host"]) {
    assert.throws(() => parseQuickTarget(input), error => /암호/.test(error.message) && !error.message.includes("secret"));
  }
  for (const input of ["https://host", "host:0", "host:65536", "127.1", "256.0.0.1", "[host]:22", "ssh://2001:db8::1",
    "rdp://host/path", "postgres://host/a/b", "postgres://host/base?sslmode=disable", "postgres://host/x%00",
    "sqlite://server/local.sqlite", "host\nother", "-user@host", "%20user@host", "redis://cache/-1", "redis://cache/4294967296",
    "snowflake://token@account", "snowflake://account:444", "oracle://host/service?password=discard-me"]) {
    assert.throws(() => parseQuickTarget(input), Error, input);
  }
});
