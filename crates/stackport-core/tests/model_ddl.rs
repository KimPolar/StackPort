use serde_json::{json, Value};
use stackport_core::{
    preview_schema_model_changes, preview_schema_model_ddl, read_schema_model_ddl, ModelDdlChange,
    ModelDefinition, ModelEngine, SqlFileEncoding,
};
use std::fs;

#[test]
fn snowflake_generates_hybrid_keys_indexes_and_exact_identity_options() {
    let parent = uuid::Uuid::new_v4();
    let child = uuid::Uuid::new_v4();
    let standard = uuid::Uuid::new_v4();
    let parent_id = uuid::Uuid::new_v4();
    let parent_label = uuid::Uuid::new_v4();
    let child_parent = uuid::Uuid::new_v4();
    let child_id = uuid::Uuid::new_v4();
    let column = |id, name, primary| json!({
        "id": id, "name": name, "data_type": "NUMBER(18,0)", "required": primary, "primary_key": primary
    });
    let mut identity = column(parent_id, "ID", true);
    identity["identity"] = json!("by_default");
    identity["snowflake_identity"] = json!({"start":"9007199254740993", "increment":"-3", "ordered":true});
    let mut label = column(parent_label, "LABEL", false);
    label["data_type"] = json!("VARCHAR(40)");
    label["default_sql"] = json!("'O''Brien'");
    label["comment"] = json!("O'Brien \\ account");
    let mut standard_id = column(uuid::Uuid::new_v4(), "ID", true);
    standard_id["required"] = json!(false);
    let document: ModelDefinition = serde_json::from_value(json!({
        "format":2, "name":"Snowflake fixture", "kind":"physical", "engine":"snowflake",
        "entities":[
            {"id":child, "name":"Child", "schema":"Sales", "snowflake_hybrid":true,
             "columns":[column(child_id, "ID", true), column(child_parent, "PARENT_ID", false)]},
            {"id":parent, "name":"Parent", "schema":"Warehouse", "snowflake_hybrid":true,
             "columns":[identity, label],
             "constraints":[
                {"kind":"unique", "id":uuid::Uuid::new_v4(), "name":"UQ_LABEL", "columns":[parent_label]},
                {"kind":"check", "id":uuid::Uuid::new_v4(), "name":"CK_ID", "expression":"\"ID\" > 0"}
             ],
             "indexes":[{"id":uuid::Uuid::new_v4(), "name":"IX_LABEL", "columns":[{"column":parent_label}], "include":[parent_id]}]},
            {"id":standard, "name":"Orders", "columns":[standard_id]}
        ],
        "relationships":[{
            "id":uuid::Uuid::new_v4(), "name":"FK_PARENT", "source":child, "target":parent,
            "cardinality":"many_to_one", "identifying":false, "optional":true, "on_delete":"RESTRICT",
            "fields":[{"source":child_parent, "target":parent_id}]
        }]
    })).unwrap();
    let preview = serde_json::to_value(preview_schema_model_ddl(&document, ModelEngine::Snowflake).unwrap()).unwrap();
    let sql = preview["sql"].as_str().unwrap();
    let parent_statement = "CREATE HYBRID TABLE \"Warehouse\".\"Parent\"";
    let child_statement = "CREATE HYBRID TABLE \"Sales\".\"Child\"";
    assert!(sql.find(parent_statement).unwrap() < sql.find(child_statement).unwrap(), "{sql}");
    assert!(sql.contains("AUTOINCREMENT START 9007199254740993 INCREMENT -3 ORDER"), "{sql}");
    assert!(sql.contains("DEFAULT 'O''Brien' COMMENT 'O''Brien \\\\ account'"), "{sql}");
    assert!(sql.contains("CONSTRAINT \"CK_ID\" CHECK (\"ID\" > 0)"), "{sql}");
    assert!(sql.contains("INDEX \"IX_LABEL\" (\"LABEL\") INCLUDE (\"ID\")"), "{sql}");
    assert!(sql.contains("CONSTRAINT \"FK_PARENT\" FOREIGN KEY (\"PARENT_ID\") REFERENCES \"Warehouse\".\"Parent\" (\"ID\") ON DELETE RESTRICT"), "{sql}");
    assert!(sql.contains("CREATE TABLE \"PUBLIC\".\"Orders\""), "{sql}");
    assert!(!sql.contains("ALTER TABLE") && !sql.contains("BEGIN;"), "{sql}");
    assert!(preview["warnings"].to_string().contains("선언 전용"));
    let read_back = read(sql, ModelEngine::Snowflake).unwrap();
    assert_eq!(read_back["ignored_statements"], 0);
    assert_eq!(read_back["omitted_options"], 0);
    let parent = &read_back["tables"][0];
    let child = &read_back["tables"][1];
    assert_eq!(parent["source"], json!({"schema":"Warehouse", "name":"Parent"}));
    assert_eq!(parent["snowflake_hybrid"], true);
    assert_eq!(parent["columns"][0]["snowflake_identity"],
        json!({"start":"9007199254740993", "increment":"-3", "ordered":true}));
    assert_eq!(parent["columns"][1]["comment"], "O'Brien \\ account");
    assert_eq!(parent["columns"][1]["default_sql"], "'O''Brien'");
    assert_eq!(parent["indexes"][0]["include"], json!(["ID"]));
    assert_eq!(child["foreign_keys"][0]["target_table"], parent["name"]);
    assert_eq!(child["foreign_keys"][0]["to_column"], "ID");
    assert!(read_back["tables"][2].get("snowflake_hybrid").is_none());
    assert_eq!(read_back["tables"][2]["columns"][0]["not_null"], false);
}

#[test]
fn snowflake_imports_scoped_metadata_and_alter_definitions_without_reserializing_literals() {
    let sql = r#"
        USE DATABASE demo;
        CREATE SCHEMA IF NOT EXISTS demo."Sales";
        CREATE OR REPLACE HYBRID TABLE account (
            id NUMBER(38,0) IDENTITY(9,-2) NOORDER PRIMARY KEY,
            name VARCHAR(60) DEFAULT CONCAT('배송; ', ('C:\\new\\' || 'a')),
            "Name" TEXT,
            CHECK (length(name) > 0)
        );
        CREATE HYBRID TABLE demo."Sales".event (id INT PRIMARY KEY, sender INT);
        ALTER TABLE event ADD CONSTRAINT fk_sender FOREIGN KEY(sender) REFERENCES demo."Sales".account(id);
        ALTER TABLE event ADD COLUMN stage VARCHAR(18) DEFAULT 'pending';
        ALTER TABLE event MODIFY (stage NOT NULL, COLUMN stage TYPE VARCHAR(24), stage COMMENT '배차 상태');
        COMMENT ON COLUMN account."Name" IS 'Quoted \\ label';
        CREATE INDEX by_name ON account (name) INCLUDE (id);
        CREATE INDEX replaced ON account ("Name");
        DROP INDEX demo."Sales".account.replaced;
        USE demo."Archive";
        CREATE TABLE "Entry" (ID INTEGER);
        INSERT INTO "Entry" VALUES (10);
    "#;
    let snapshot = read(sql, ModelEngine::Snowflake).unwrap();
    let accounts = &snapshot["tables"][0];
    let events = &snapshot["tables"][1];
    assert_eq!(snapshot["omitted_options"], 0);
    assert_eq!(snapshot["ignored_statements"], 1);
    assert_eq!(accounts["source"], json!({"schema":"Sales", "name":"ACCOUNT"}));
    assert_eq!(accounts["columns"][0]["snowflake_identity"], json!({"start":"9","increment":"-2","ordered":false}));
    assert_eq!(accounts["columns"][1]["default_sql"], r#"CONCAT('배송; ', ('C:\\new\\' || 'a'))"#);
    assert_eq!(accounts["columns"][2]["name"], "Name");
    assert_eq!(accounts["columns"][2]["comment"], "Quoted \\ label");
    assert_eq!(accounts["indexes"][0]["name"], "BY_NAME");
    assert_eq!(accounts["indexes"][0]["include"], json!(["ID"]));
    assert_eq!(accounts["indexes"].as_array().unwrap().len(), 1);
    assert_eq!(events["columns"][2]["default_sql"], "'pending'");
    assert_eq!(events["columns"][2]["not_null"], true);
    assert_eq!(events["columns"][2]["declared_type"], "VARCHAR(24)");
    assert_eq!(events["columns"][2]["comment"], "배차 상태");
    assert_eq!(events["foreign_keys"][0]["name"], "FK_SENDER");
    assert_eq!(events["foreign_keys"][0]["target_table"], accounts["name"]);
    assert_eq!(snapshot["tables"][2]["source"], json!({"schema":"Archive", "name":"Entry"}));
}

#[test]
fn snowflake_ddl_rejects_unresolved_changes_that_could_leave_a_stale_model() {
    let source = "CREATE TABLE demo.sales.orders (id NUMBER);";
    for statement in [
        "ALTER TABLE demo.sales.orders RENAME COLUMN id TO account_id;",
        "CREATE OR REPLACE TABLE demo.sales.orders CLONE demo.sales.old_orders;",
        "DROP TABLE demo.sales.orders;",
        "CREATE OR REPLACE SCHEMA demo.sales;",
        "ALTER SCHEMA demo.sales RENAME TO archive;",
        "DECLARE result NUMBER; BEGIN CREATE TABLE secret (id NUMBER); END;",
    ] {
        let failure = read(&format!("{source}\n{statement}"), ModelEngine::Snowflake).unwrap_err();
        assert!(failure.contains("2행"), "{failure}");
    }
    let failure = read(&format!("{source}\nCREATE TABLE other.sales.orders (id NUMBER);"), ModelEngine::Snowflake).unwrap_err();
    assert!(failure.contains("데이터베이스별"), "{failure}");
}

fn read(sql: &str, engine: ModelEngine) -> Result<Value, String> {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("schema.sql");
    fs::write(&file, sql).unwrap();
    read_schema_model_ddl(file.to_str().unwrap(), engine, None)
        .map(|snapshot| serde_json::to_value(snapshot).unwrap())
        .map_err(|error| error.to_string())
}

#[test]
fn sqlite_preserves_composite_keys_and_resolves_case_insensitively() {
    let ddl = r#"
        CREATE TABLE Child (code TEXT, revision INTEGER,
            FOREIGN KEY(code, revision) REFERENCES parent ON DELETE CASCADE ON UPDATE SET NULL);
        CREATE TABLE Parent (Revision INTEGER, [Code] TEXT NOT NULL DEFAULT 'New',
            PRIMARY KEY([code], revision), CHECK (Revision > 0));
        ALTER TABLE Child ADD COLUMN active INTEGER NOT NULL DEFAULT 1;
        CREATE INDEX child_code ON Child(code);
        INSERT INTO Parent VALUES (1, 'demo');
    "#;
    let snapshot = read(ddl, ModelEngine::Sqlite).unwrap();
    assert_eq!(snapshot["ignored_statements"], 1);
    assert_eq!(snapshot["omitted_options"], 0);
    let parent = &snapshot["tables"][1];
    assert_eq!(parent["source"], json!({"name": "Parent"}));
    assert_eq!(
        parent["constraints"],
        json!([{ "kind": "check", "expression": "Revision > 0" }])
    );
    assert_eq!(parent["columns"][0]["primary_key_position"], 2);
    assert_eq!(parent["columns"][1]["primary_key_position"], 1);
    assert_eq!(parent["columns"][1]["default_sql"], "'New'");
    let child = &snapshot["tables"][0];
    assert_eq!(child["indexes"], json!([{"name": "child_code", "unique": false, "columns": [{"column": "code", "descending": false}]}]));
    assert_eq!(child["columns"][2]["not_null"], true);
    assert_eq!(child["columns"][2]["default_sql"], "1");
    let keys = child["foreign_keys"].as_array().unwrap();
    assert_eq!(keys.len(), 2);
    for (sequence, key) in keys.iter().enumerate() {
        assert_eq!(key["target_table"], parent["name"]);
        assert_eq!(key["sequence"], sequence);
        assert_eq!(key["on_delete"], "CASCADE");
        assert_eq!(key["on_update"], "SET NULL");
        assert!(key["to_column"].is_null());
    }
}

#[test]
fn postgres_reads_dump_markers_schemas_quoted_names_and_alter_table() {
    let ddl = r#"
\restrict Sample12
        SET statement_timeout = 0;
        SELECT pg_catalog.set_config('search_path', '', false);
        CREATE SCHEMA sales;
        SET search_path TO sales, public;
        CREATE TABLE Orders (customer_id bigint, notes text DEFAULT $$first
\unrestrict PreserveThisLiteral
last$$);
        CREATE TABLE sales."Customer" ("ID" bigint);
        ALTER TABLE ONLY sales."Customer" ADD CONSTRAINT customer_pk PRIMARY KEY ("ID");
        ALTER TABLE ONLY sales.orders ADD CONSTRAINT order_customer FOREIGN KEY (customer_id)
            REFERENCES "Customer"("ID") ON DELETE RESTRICT;
        ALTER TABLE ONLY sales.orders ALTER COLUMN customer_id SET NOT NULL;
        ALTER TABLE ONLY sales.orders ALTER COLUMN customer_id SET DEFAULT 5;
\unrestrict Sample12
    "#;
    let snapshot = read(ddl, ModelEngine::Postgres).unwrap();
    assert_eq!(snapshot["ignored_statements"], 3);
    let orders = &snapshot["tables"][0];
    assert_eq!(
        orders["source"],
        json!({"schema": "sales", "name": "orders"})
    );
    assert_eq!(orders["columns"][0]["not_null"], true);
    assert_eq!(orders["columns"][0]["default_sql"], "5");
    assert!(orders["columns"][1]["default_sql"]
        .as_str()
        .unwrap()
        .contains("\\unrestrict PreserveThisLiteral"));
    let customer = &snapshot["tables"][1];
    assert_eq!(customer["label"], "sales.\"Customer\"");
    assert_eq!(customer["columns"][0]["primary_key_position"], 1);
    assert_eq!(customer["columns"][0]["not_null"], true);
    assert_eq!(orders["foreign_keys"][0]["target_table"], customer["name"]);
    assert_eq!(orders["foreign_keys"][0]["to_column"], "ID");
    assert_eq!(orders["foreign_keys"][0]["on_delete"], "RESTRICT");
}

#[test]
fn mysql_family_reads_scoped_dump_definitions_without_rewriting_literal_escapes() {
    let ddl = r#"
        /*M!999999\- enable the sandbox mode */
        /*!40101 SET @OLD_CHARACTER_SET_CLIENT=@@CHARACTER_SET_CLIENT */;
        CREATE DATABASE /*!32312 IF NOT EXISTS*/ `archive` /*!40100 DEFAULT CHARACTER SET utf8mb4 */;
        USE `archive`;
        DROP TABLE IF EXISTS `Parent`;
        CREATE TABLE `Parent` (
            `Part` BIGINT UNSIGNED AUTO_INCREMENT,
            `Tenant` INT NOT NULL,
            `Path` VARCHAR(64) DEFAULT 'C:\\reports\'draft' COMMENT 'C:\\reports\'note',
            `Status` ENUM('a\\b','it\'s') DEFAULT 'a\\b',
            PRIMARY KEY (`PART`),
            UNIQUE KEY `uq_tenant_part` (`tenant`, `part` DESC),
            KEY `by_path_prefix` (`Path`(8)),
            CONSTRAINT `ck_path` CHECK (Path <> 'C:\\skip')
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
        USE `operations`;
        CREATE TABLE `Parent` (`part` BIGINT UNSIGNED PRIMARY KEY);
        CREATE TABLE `archive`.`local_child` (`part` BIGINT UNSIGNED,
            CONSTRAINT `fk_local` FOREIGN KEY (`part`) REFERENCES `Parent` (`part`));
        DROP TABLE IF EXISTS `Event`;
        CREATE TABLE `Event` (`id` INT PRIMARY KEY, `TenantRef` INT, `PartRef` BIGINT UNSIGNED,
            KEY `by_ref` (`tenantref`, `partref` DESC),
            CONSTRAINT `fk_event` FOREIGN KEY (`tenantref`, `partref`) REFERENCES `archive`.`Parent` (`tenant`, `part`) ON UPDATE CASCADE);
        DROP TABLE IF EXISTS `event_summary`;
        /*!50001 DROP VIEW IF EXISTS `event_summary`*/;
        /*!50001 CREATE VIEW `event_summary` AS SELECT 1 AS `id`*/;
        /*!50001 CREATE ALGORITHM=UNDEFINED */ /*!50001 VIEW `event_summary` AS SELECT id FROM `Event` */;
        INSERT INTO `Event` (id) VALUES (1);
    "#;
    for engine in [ModelEngine::Mysql, ModelEngine::MariaDb] {
        let snapshot = read(ddl, engine).unwrap();
        assert_eq!(snapshot["ignored_statements"], 7);
        assert_eq!(snapshot["tables"].as_array().unwrap().len(), 4);
        assert_eq!(snapshot["omitted_options"], 2);
        let parent = &snapshot["tables"][0];
        assert_eq!(parent["source"], json!({"schema": "archive", "name": "Parent"}));
        assert_eq!(parent["columns"][0]["identity"], "by_default");
        assert_eq!(parent["columns"][0]["not_null"], true);
        assert_eq!(parent["columns"][2]["default_sql"], r#"'C:\\reports\'draft'"#);
        assert_eq!(parent["columns"][2]["comment"], r#"C:\reports'note"#);
        assert_eq!(parent["columns"][3]["declared_type"], r#"ENUM('a\\b', 'it\'s')"#);
        assert!(parent["constraints"][0]["expression"].as_str().unwrap().contains(r#"'C:\\skip'"#));
        assert_eq!(parent["indexes"], json!([{"name":"uq_tenant_part","unique":true,"columns":[
            {"column":"Tenant","descending":false}, {"column":"Part","descending":true}
        ]}]));
        let child = &snapshot["tables"][2];
        assert_eq!(child["foreign_keys"][0]["target_table"], parent["name"]);
        assert_eq!(child["foreign_keys"][0]["to_column"], "Part");
        let event = &snapshot["tables"][3];
        assert_eq!(event["source"]["schema"], "operations");
        assert_eq!(event["indexes"][0]["columns"][1]["column"], "PartRef");
        assert_eq!(event["foreign_keys"][0]["target_table"], parent["name"]);
        assert_eq!(event["foreign_keys"][0]["from_column"], "TenantRef");
        assert_eq!(event["foreign_keys"][1]["on_update"], "CASCADE");
    }
}

#[test]
fn mysql_family_requires_a_known_final_table_shape() {
    assert!(read("DROP TABLE IF EXISTS stale; CREATE TABLE fresh (id INT);", ModelEngine::Mysql)
        .unwrap_err().contains("같은 테이블의 CREATE TABLE"));
    assert!(read("CREATE TABLE t (id INT); DROP TABLE IF EXISTS t;", ModelEngine::MariaDb)
        .unwrap_err().contains("이미 읽은 테이블"));
    assert!(read("CREATE TABLE t(id INT, KEY ix(id) /*!80000 INVISIBLE */);", ModelEngine::Mysql)
        .unwrap_err().contains("버전에 따라 달라지는"));
    assert!(read("/*!40101 SET SQL_MODE='ANSI_QUOTES' */; CREATE TABLE \"t\" (id INT);", ModelEngine::MariaDb)
        .unwrap_err().contains("표준 인용"));
}

#[test]
fn reads_the_explicit_file_encoding() {
    let folder = tempfile::tempdir().unwrap();
    let file = folder.path().join("schema.sql");
    let text = "CREATE TABLE 고객 (이름 TEXT);";
    fs::write(
        &file,
        text.encode_utf16()
            .flat_map(u16::to_le_bytes)
            .collect::<Vec<_>>(),
    )
    .unwrap();
    let result = read_schema_model_ddl(
        file.to_str().unwrap(),
        ModelEngine::Sqlite,
        Some(SqlFileEncoding::Utf16Le),
    )
    .unwrap();
    assert_eq!(
        serde_json::to_value(result).unwrap()["tables"][0]["label"],
        "고객"
    );
}

#[test]
fn refuses_stale_table_shapes_and_reports_parse_errors_without_sql_text() {
    let rename = read(
        "CREATE TABLE t(id integer); ALTER TABLE t RENAME COLUMN id TO key;",
        ModelEngine::Sqlite,
    );
    assert!(rename.unwrap_err().contains("ALTER TABLE"));
    let drop = read(
        "CREATE TABLE t(id integer); DROP TABLE t;",
        ModelEngine::Postgres,
    );
    assert!(drop.unwrap_err().contains("삭제하는 DDL"));
    let syntax = read(
        "CREATE TABLE t (id integer,\n 'private-value');",
        ModelEngine::Postgres,
    )
    .unwrap_err();
    assert!(syntax.contains("2행"));
    assert!(!syntax.contains("private-value"));
}

fn manual_model() -> ModelDefinition {
    serde_json::from_value(json!({
        "format": 1,
        "name": "DDL fixture",
        "kind": "physical",
        "entities": [{
            "id": "01db49a0-ccec-4d4d-b404-d05d9ad082d9",
            "name": "Order",
            "columns": [{
                "id": "7f3fb33c-f181-429e-ba24-ac91dd0d707c",
                "name": "Key\"Name",
                "data_type": "INTEGER",
                "required": false,
                "primary_key": true
            }]
        }],
        "relationships": []
    }))
    .unwrap()
}

#[test]
fn sql_server_generates_schemas_columns_indexes_and_ordered_dependencies() {
    let entity = |name, schema, columns| json!({ "id": uuid::Uuid::new_v4(), "name": name, "schema": schema, "columns": columns });
    let column = |name, data_type, required| json!({ "id": uuid::Uuid::new_v4(), "name": name, "data_type": data_type,
        "primary_key": false, "required": required });
    let mut id = column("id", "decimal(19,0)", false);
    id["primary_key"] = json!(true);
    id["identity"] = json!("by_default");
    let tenant = column("tenant", "int", true);
    let code = column("code", "int", true);
    let mut note = column("note", "nvarchar(40)", false);
    note["default_sql"] = json!(r"N'경로\archive''draft'");
    note["comment"] = json!("초안 '보관'\n두 번째 줄");
    let mut parent = entity("batch", "archive's", vec![id, tenant.clone(), code.clone(), note.clone()]);
    parent["primary_key_name"] = json!("pk_batch");
    parent["indexes"] = json!([
        { "id": uuid::Uuid::new_v4(), "name": "uq_reference", "unique": true, "columns": [
            { "column": tenant["id"], "descending": false }, { "column": code["id"], "descending": true }] },
        { "id": uuid::Uuid::new_v4(), "name": "ix_note", "unique": false, "columns": [
            { "column": note["id"], "descending": false }], "where_sql": "([note] IS NOT NULL)" },
    ]);
    let mut child_id = column("id", "int", false);
    child_id["primary_key"] = json!(true);
    let child_tenant = column("tenant_ref", "int", false);
    let child_code = column("code_ref", "int", false);
    let mut child = entity("order]line", "dbo", vec![child_id, child_tenant.clone(), child_code.clone()]);
    child["constraints"] = json!([{ "id": uuid::Uuid::new_v4(), "kind": "check", "name": "ck_id", "expression": "[id] > 0" }]);
    let mut document = json!({ "format": 2, "name": "SQL Server DDL", "kind": "physical", "engine": "sql_server",
        "entities": [child, parent], "relationships": [{ "id": uuid::Uuid::new_v4(), "name": "fk_batch", "source": child["id"], "target": parent["id"],
            "cardinality": "many_to_one", "optional": true, "identifying": false, "on_delete": "SET NULL", "on_update": "RESTRICT", "fields": [
                { "source": child_code["id"], "target": code["id"] }, { "source": child_tenant["id"], "target": tenant["id"] }
            ] }] });
    let preview = |value: Value| -> Result<Value, String> {
        let model = serde_json::from_value(value).unwrap();
        preview_schema_model_ddl(&model, ModelEngine::SqlServer).map(|preview| serde_json::to_value(preview).unwrap())
    };
    let output = preview(document.clone()).unwrap();
    let sql = output["sql"].as_str().unwrap();
    assert_eq!(output["schemas"], 1);
    assert_eq!(output["foreign_keys"][0]["source_columns"], json!(["tenant_ref", "code_ref"]));
    assert_eq!(output["foreign_keys"][0]["target_columns"], json!(["tenant", "code"]));
    assert!(output["warnings"].as_array().unwrap().iter().any(|warning| warning.as_str().unwrap().contains("NO ACTION")));
    assert!(sql.contains("IF SCHEMA_ID(N'archive''s') IS NULL\n    EXEC sys.sp_executesql N'CREATE SCHEMA [archive''s];';"));
    assert!(sql.contains("[id] decimal(19,0) IDENTITY(1, 1) NOT NULL"));
    assert!(sql.contains("CREATE TABLE [dbo].[order]]line]"));
    assert!(sql.contains("CONSTRAINT [ck_id] CHECK ([id] > 0)"));
    assert!(sql.contains(r"[note] nvarchar(40) NULL DEFAULT (N''경로\archive''''draft'')"), "{sql}");
    assert!(sql.contains("@value=N'초안 ''보관''\n두 번째 줄'"));
    assert!(sql.contains("SET NUMERIC_ROUNDABORT OFF;\nCREATE NONCLUSTERED INDEX [ix_note]"));
    assert!(sql.contains("FOREIGN KEY ([tenant_ref], [code_ref]) REFERENCES [archive''s].[batch] ([tenant], [code]) ON DELETE SET NULL ON UPDATE NO ACTION;"));
    assert!(sql.find("CREATE UNIQUE NONCLUSTERED INDEX").unwrap() < sql.find("ADD CONSTRAINT [fk_batch]").unwrap());
    assert!(sql.contains("SET IMPLICIT_TRANSACTIONS OFF;\n\nBEGIN TRY"));
    assert!(sql.contains("IF XACT_STATE() <> 0 ROLLBACK TRANSACTION;\n    IF @stackport_implicit_transactions = 2 SET IMPLICIT_TRANSACTIONS ON;\n    THROW;"));
    assert!(sql.ends_with("END CATCH;\n\nIF @stackport_implicit_transactions = 2 SET IMPLICIT_TRANSACTIONS ON;\n"));
    let reopened = read(sql, ModelEngine::SqlServer).unwrap();
    assert_eq!(reopened["tables"][0]["source"], json!({"schema": "dbo", "name": "order]line"}));
    assert_eq!(reopened["tables"][0]["foreign_keys"][0]["target_table"], reopened["tables"][1]["name"]);
    assert_eq!(reopened["tables"][0]["foreign_keys"][0]["on_delete"], "SET NULL");
    assert_eq!(reopened["tables"][1]["source"]["schema"], "archive's");
    assert_eq!(reopened["tables"][1]["columns"][0]["identity"], "by_default");
    assert_eq!(reopened["tables"][1]["columns"][3]["comment"], "초안 '보관'\n두 번째 줄");
    assert_eq!(reopened["tables"][1]["indexes"][1]["where_sql"], "([note] IS NOT NULL)");

    document["entities"][0]["columns"][1]["required"] = json!(true);
    assert!(preview(document.clone()).unwrap_err().contains("SET NULL"));
    document["relationships"][0]["on_delete"] = json!("NO ACTION");
    document["entities"][1]["columns"][0]["data_type"] = json!("decimal(19,2)");
    assert!(preview(document.clone()).unwrap_err().contains("IDENTITY"));
    document["entities"][1]["columns"][0]["data_type"] = json!("bigint");
    document["entities"][1]["columns"][3]["default_sql"] = json!("0; SELECT 1");
    assert!(preview(document).unwrap_err().contains("기본값 표현식"));
}

#[test]
fn sql_server_imports_ssms_batches_keys_defaults_and_filtered_indexes() {
    let ddl = r#"
USE [ModelFixture]
GO
SET ANSI_NULLS ON
GO
SET QUOTED_IDENTIFIER ON
GO
CREATE TABLE [dbo].[Customer](
 [Tenant] [int] NOT NULL,
 [ID] [bigint] IDENTITY(1,1) NOT NULL,
 [label]]text] [nvarchar](40) NULL,
 CONSTRAINT [PK_Customer] PRIMARY KEY CLUSTERED ([Tenant] ASC, [ID] DESC)
 WITH (PAD_INDEX = OFF, FILLFACTOR = 80) ON [PRIMARY],
 CONSTRAINT [UQ_Label] UNIQUE NONCLUSTERED ([label]]text] ASC),
 CONSTRAINT [CK_Customer] CHECK ([label]]text] <> N'없음')
) ON [PRIMARY]
Go -- table separator
CREATE TABLE [Orders] ([Tenant] [int] NULL, [CustomerID] [bigint] NULL, [Other] [int] IDENTITY(7,2) NOT FOR REPLICATION NOT NULL)
GO
ALTER TABLE [dbo].[Orders] WITH CHECK ADD CONSTRAINT [FK_Customer]
 FOREIGN KEY ([Tenant], [CustomerID]) REFERENCES [dbo].[Customer] ([Tenant], [ID]) ON DELETE SET NULL
GO
ALTER TABLE [dbo].[Orders] CHECK CONSTRAINT [FK_Customer]
GO
ALTER TABLE [dbo].[Customer] ADD CONSTRAINT [DF_Label] DEFAULT (N'경로:\backup''draft
GO
둘째 줄') FOR [label]]text]
GO
CREATE NONCLUSTERED INDEX [IX_Label] ON [dbo].[Customer] ([label]]text] DESC)
 INCLUDE ([Tenant]) WHERE ([label]]text] IS NOT NULL) WITH (FILLFACTOR = 90) ON [PRIMARY]
GO
EXEC [sys].[sp_addextendedproperty] @name=N'MS_Description', @value=N'라벨 ''설명''',
 @level0type=N'SCHEMA', @level0name=N'dbo', @level1type=N'TABLE', @level1name=N'Customer',
 @level2type=N'COLUMN', @level2name=N'label]text'
GO
CREATE PROCEDURE [dbo].[example] AS BEGIN
 SELECT 1;
 CREATE TABLE [dbo].[Unexecuted] ([id] [int]);
END
GO
"#;
    let snapshot = read(ddl, ModelEngine::SqlServer).unwrap();
    assert_eq!(snapshot["tables"].as_array().unwrap().len(), 2);
    let customer = &snapshot["tables"][0];
    assert_eq!(customer["label"], "[dbo].[Customer]");
    assert_eq!(customer["primary_key_name"], "PK_Customer");
    assert_eq!(customer["columns"][1]["identity"], "by_default");
    assert_eq!(customer["columns"][1]["declared_type"], "bigint");
    assert_eq!(customer["columns"][1]["primary_key_position"], 2);
    assert_eq!(customer["columns"][2]["name"], "label]text");
    assert_eq!(customer["columns"][2]["declared_type"], "nvarchar(40)");
    assert_eq!(customer["columns"][2]["default_sql"], r"(N'경로:\backup''draft
GO
둘째 줄')");
    assert_eq!(customer["columns"][2]["comment"], "라벨 '설명'");
    assert_eq!(snapshot["tables"][1]["columns"][2]["has_unmodeled_options"], true);
    assert!(snapshot["tables"][1]["columns"][2]["identity"].is_null());
    assert_eq!(customer["constraints"][0]["columns"], json!(["label]text"]));
    assert_eq!(customer["constraints"][1]["expression"], "[label]]text] <> N'없음'");
    assert_eq!(customer["indexes"][0]["columns"], json!([{"column": "label]text", "descending": true}]));
    assert_eq!(customer["indexes"][0]["where_sql"], "([label]]text] IS NOT NULL)");
    assert_eq!(snapshot["tables"][1]["foreign_keys"][0]["target_table"], customer["name"]);
    assert_eq!(snapshot["tables"][1]["foreign_keys"][0]["on_delete"], "SET NULL");
    assert_eq!(snapshot["tables"][1]["foreign_keys"][1]["to_column"], "ID");
    assert!(snapshot["omitted_options"].as_u64().unwrap() >= 7);
}

#[test]
fn sql_server_import_rejects_ambiguous_batch_and_schema_changes() {
    for (script, error) in [
        ("CREATE TABLE dbo.orders(id int)\nGO 2", "반복 횟수"),
        ("USE [first]\nGO\nCREATE TABLE dbo.orders(id int)\nGO\nUSE [second]", "같은 데이터베이스"),
        ("CREATE TABLE dbo.orders(id int)\nGO\nIF 1=1 CREATE TABLE dbo.other(id int)", "최종 CREATE TABLE"),
        ("CREATE TABLE dbo.orders(id int)\nGO\nDROP TABLE dbo.orders", "최종 테이블 정의"),
        ("CREATE TABLE dbo.orders(id int)\nGO\nCREATE TABLE dbo.broken(PRIVATE_VALUE int", "3행"),
    ] {
        let message = read(script, ModelEngine::SqlServer).unwrap_err();
        assert!(message.contains(error), "{message}");
        assert!(!message.contains("PRIVATE_VALUE"));
    }
}

#[test]
fn oracle_imports_metadata_style_ddl_and_preserves_column_declarations() {
    let script = r#"
SET DEFINE OFF
REM SQL Developer export
PROMPT Creating structure
ALTER SESSION SET CURRENT_SCHEMA = App;
CREATE TABLE invoice (
    id NUMBER(20,0) GENERATED BY DEFAULT AS IDENTITY MINVALUE 1 MAXVALUE 99999999
        INCREMENT BY 1 START WITH 1 CACHE 20 NOORDER NOCYCLE NOT NULL ENABLE,
    "라벨" VARCHAR2(80 CHAR) DEFAULT q'[O'Brien; &Tax]' NOT NULL ENABLE,
    ADJUSTMENT NUMBER(*,-2),
    STAMP TIMESTAMP(9) WITH LOCAL TIME ZONE,
    PAYLOAD CLOB,
    CONSTRAINT inv_pk PRIMARY KEY(id) USING INDEX PCTFREE 10 STORAGE(INITIAL 65536) TABLESPACE "USERS" ENABLE,
    CONSTRAINT inv_check CHECK (id > 0) ENABLE,
    CONSTRAINT inv_old CHECK (id < 5) DISABLE NOVALIDATE
) SEGMENT CREATION IMMEDIATE PCTFREE 10 STORAGE(INITIAL 65536)
TABLESPACE "USERS" LOB (PAYLOAD) STORE AS SECUREFILE (TABLESPACE "USERS");
CREATE TABLE other.parent (code NUMBER(8,0) CONSTRAINT uq_parent UNIQUE);
ALTER TABLE invoice ADD (
    parent_code NUMBER(8,0),
    CONSTRAINT inv_parent FOREIGN KEY (parent_code) REFERENCES other.parent(code) ON DELETE SET NULL ENABLE VALIDATE
);
ALTER TABLE invoice MODIFY ("라벨" VARCHAR2(100 CHAR) DEFAULT q'[새; / &Tax]');
COMMENT ON COLUMN invoice."라벨" IS q'[담당자's 메모]';
CREATE INDEX inv_label ON invoice ("라벨" DESC) TABLESPACE "USERS";
CREATE INDEX inv_invisible ON invoice (PARENT_CODE) INVISIBLE;
ALTER SESSION SET CURRENT_SCHEMA = Other;
CREATE TABLE invoice (code NUMBER(8,0), FOREIGN KEY (code) REFERENCES parent(code));
BEGIN
    NULL;
END;
/
"#;
    let value = read(script, ModelEngine::Oracle).unwrap();
    assert_eq!(value["tables"].as_array().unwrap().len(), 3);
    let invoice = &value["tables"][0];
    assert_eq!(invoice["source"], json!({"schema": "APP", "name": "INVOICE"}));
    assert_eq!(invoice["primary_key_name"], "INV_PK");
    assert_eq!(invoice["columns"][0]["identity"], "by_default");
    assert_eq!(invoice["columns"][0]["declared_type"], "NUMBER(20,0)");
    assert_eq!(invoice["columns"][1]["declared_type"], "VARCHAR2(100 CHAR)");
    assert_eq!(invoice["columns"][1]["not_null"], true);
    assert_eq!(invoice["columns"][1]["default_sql"], "Q'[새; / &Tax]'");
    assert_eq!(invoice["columns"][1]["comment"], "담당자's 메모");
    assert_eq!(invoice["columns"][2]["declared_type"], "NUMBER(*,-2)");
    assert_eq!(invoice["columns"][3]["declared_type"], "TIMESTAMP(9) WITH LOCAL TIME ZONE");
    assert_eq!(invoice["constraints"].as_array().unwrap().len(), 1);
    assert_eq!(invoice["constraints"][0]["name"], "INV_CHECK");
    assert_eq!(invoice["indexes"], json!([{"name": "INV_LABEL", "unique": false,
        "columns": [{"column": "라벨", "descending": true}]}]));
    let parent = &value["tables"][1];
    assert_eq!(parent["constraints"][0]["columns"], json!(["CODE"]));
    assert_eq!(invoice["foreign_keys"][0]["target_table"], parent["name"]);
    assert_eq!(invoice["foreign_keys"][0]["on_delete"], "SET NULL");
    assert_eq!(value["tables"][2]["source"], json!({"schema": "OTHER", "name": "INVOICE"}));
    assert_eq!(value["tables"][2]["foreign_keys"][0]["target_table"], parent["name"]);
    assert!(value["ignored_statements"].as_u64().unwrap() >= 4);
    assert!(value["omitted_options"].as_u64().unwrap() >= 6);
}

#[test]
fn oracle_reimports_generated_physically_named_tables() {
    let id = uuid::Uuid::new_v4();
    let field = uuid::Uuid::new_v4();
    let model: ModelDefinition = serde_json::from_value(json!({
        "format": 2, "name": "Oracle round trip", "engine": "oracle", "kind": "physical",
        "entities": [{"id": id, "schema": "App Data", "name": "Items", "columns": [
            { "id": field, "name": "ID", "data_type": "NUMBER(12)", "required": true, "primary_key": true, "identity": "always" },
            { "id": uuid::Uuid::new_v4(), "name": "Caption", "data_type": "VARCHAR2(60 CHAR)", "required": false, "primary_key": false,
              "default_sql": "q'[A & B; /]'", "comment": "인용문 '구조'\n/" }
        ], "indexes": [{"id": uuid::Uuid::new_v4(), "name": "IX_ITEMS", "columns": [{"column": field, "descending": true}]}]}],
        "relationships": []
    })).unwrap();
    let preview = serde_json::to_value(preview_schema_model_ddl(&model, ModelEngine::Oracle).unwrap()).unwrap();
    let sql = preview["sql"].as_str().unwrap();
    let value = read(sql, ModelEngine::Oracle).unwrap();
    assert_eq!(value["ignored_statements"], 0);
    assert_eq!(value["omitted_options"], 0);
    let table = &value["tables"][0];
    assert_eq!(table["source"], json!({"schema": "App Data", "name": "Items"}));
    assert_eq!(table["columns"][0]["identity"], "always");
    assert_eq!(table["columns"][0]["primary_key_position"], 1);
    assert_eq!(table["columns"][1]["default_sql"], "Q'[A & B; /]'");
    assert_eq!(table["columns"][1]["comment"], "인용문 '구조'\n/");
    assert_eq!(table["indexes"][0]["columns"][0]["descending"], true);
}

#[test]
fn oracle_rejects_external_scripts_and_unrepresented_structural_changes() {
    for (script, expected) in [
        ("CREATE TABLE t(id NUMBER);\n@another.sql", "2행"),
        ("CREATE TABLE t(id NUMBER);\nALTER TABLE t DROP COLUMN id;", "최종 테이블 정의"),
        ("CREATE TABLE t(id NUMBER);\nALTER TABLE t RENAME TO old_t;", "최종 테이블 정의"),
        ("SET DEFINE ON\nCREATE TABLE t(id NUMBER DEFAULT '&fallback');", "치환 변수"),
        ("CREATE TABLE t(id NUMBER DEFAULT q'[broken);", "닫히지 않은"),
    ] {
        let error = read(script, ModelEngine::Oracle).unwrap_err();
        assert!(error.contains(expected), "{error}");
    }
}

#[test]
fn foreign_key_uses_the_full_unique_key_and_keeps_column_pairs() {
    let column = |name: &str| json!({ "id": uuid::Uuid::new_v4(), "name": name, "data_type": "INTEGER", "required": false, "primary_key": false });
    let parent_id = uuid::Uuid::new_v4();
    let child_id = uuid::Uuid::new_v4();
    let parent_part = column("part");
    let parent_tenant = column("tenant");
    let child_part = column("part_ref");
    let child_tenant = column("tenant_ref");
    let mut model = json!({
        "format": 2, "name": "Alternate references", "kind": "physical",
        "entities": [
            { "id": child_id, "name": "child", "columns": [child_tenant, child_part],
              "constraints": [{ "id": uuid::Uuid::new_v4(), "kind": "unique", "columns": [child_tenant["id"], child_part["id"]] }] },
            { "id": parent_id, "name": "parent", "columns": [parent_tenant, parent_part],
              "indexes": [{ "id": uuid::Uuid::new_v4(), "name": "uq_parent_parts", "unique": true, "columns": [
                  { "column": parent_part["id"], "descending": true }, { "column": parent_tenant["id"], "descending": false }
              ] }] }
        ],
        "relationships": [{ "id": uuid::Uuid::new_v4(), "source": child_id, "target": parent_id,
            "cardinality": "one_to_one", "identifying": false, "optional": true, "fields": [
                { "source": child_tenant["id"], "target": parent_tenant["id"] },
                { "source": child_part["id"], "target": parent_part["id"] }
            ] }]
    });
    let document = serde_json::from_value(model.clone()).unwrap();
    for engine in [ModelEngine::Sqlite, ModelEngine::Postgres, ModelEngine::Mysql, ModelEngine::MariaDb] {
        let preview = serde_json::to_value(preview_schema_model_ddl(&document, engine).unwrap()).unwrap();
        let sql = preview["sql"].as_str().unwrap();
        if matches!(engine, ModelEngine::Mysql | ModelEngine::MariaDb) {
            assert!(sql.contains("FOREIGN KEY (`part_ref`, `tenant_ref`) REFERENCES `parent` (`part`, `tenant`)"), "{sql}");
        } else {
            assert!(sql.contains("FOREIGN KEY (\"tenant_ref\", \"part_ref\") REFERENCES"), "{sql}");
            assert!(sql.contains("(\"tenant\", \"part\")"), "{sql}");
        }
        assert!(preview["warnings"].as_array().unwrap().iter().all(|warning| !warning.as_str().unwrap().contains("카디널리티")));
        if engine == ModelEngine::Sqlite {
            let db = rusqlite::Connection::open_in_memory().unwrap();
            db.execute_batch(sql).unwrap();
            db.execute_batch("INSERT INTO parent VALUES (1, 2); INSERT INTO child VALUES (1, 2);").unwrap();
            assert!(db.execute("INSERT INTO child VALUES (2, 1)", []).is_err());
        }
    }
    model["entities"][1]["indexes"][0]["where_sql"] = json!("part > 0");
    let partial = serde_json::from_value(model).unwrap();
    assert!(preview_schema_model_ddl(&partial, ModelEngine::Sqlite).err().unwrap().contains("전체 기본 키 또는 UNIQUE 키"));
}

#[test]
fn model_indexes_preserve_order_and_partial_predicates_in_supported_engines() {
    let mut document = serde_json::to_value(manual_model()).unwrap();
    document["entities"][0]["columns"].as_array_mut().unwrap().push(json!({
        "id": "81d484e7-8b0d-4b13-9152-bcc6073bd5af", "name": "amount",
        "data_type": "INTEGER", "required": true, "primary_key": false
    }));
    document["entities"][0]["indexes"] = json!([{
        "id": "bc35bd48-71cd-463f-98f6-04694dbb306b", "name": "positive_amount", "unique": true,
        "columns": [{"column": "81d484e7-8b0d-4b13-9152-bcc6073bd5af", "descending": true}], "where_sql": "amount > 0"
    }]);
    let model: ModelDefinition = serde_json::from_value(document.clone()).unwrap();
    for engine in [ModelEngine::Sqlite, ModelEngine::Postgres] {
        let result = serde_json::to_value(preview_schema_model_ddl(&model, engine).unwrap()).unwrap();
        let sql = result["sql"].as_str().unwrap();
        assert!(sql.contains("(\"amount\" DESC) WHERE amount > 0"), "{sql}");
        let parsed = read(sql, engine).unwrap();
        assert_eq!(parsed["tables"][0]["indexes"], json!([{
            "name": "positive_amount", "unique": true, "where_sql": "amount > 0",
            "columns": [{"column": "amount", "descending": true}]
        }]));
        if engine == ModelEngine::Sqlite {
            let database = rusqlite::Connection::open_in_memory().unwrap();
            database.execute_batch(sql).unwrap();
            database.execute_batch("INSERT INTO \"Order\" (amount) VALUES (-1), (-1), (1);").unwrap();
            assert!(database.execute("INSERT INTO \"Order\" (amount) VALUES (1)", []).is_err());
        }
    }
    for engine in [ModelEngine::Mysql, ModelEngine::MariaDb] {
        assert!(preview_schema_model_ddl(&model, engine).err().unwrap().contains("WHERE"));
    }
    let removed = read("CREATE TABLE t (id INT); CREATE INDEX ix ON t (id); DROP INDEX ix;", ModelEngine::Sqlite).unwrap();
    assert!(removed["tables"][0]["indexes"].is_null());
    let unsupported = read("CREATE TABLE t (id TEXT); CREATE INDEX ix ON t ((lower(id)));", ModelEngine::Postgres).unwrap();
    assert!(unsupported["tables"][0]["indexes"].is_null());
    assert_eq!(unsupported["omitted_options"], 1);
    document["entities"][0]["indexes"][0]["name"] = json!("Order");
    let collision: ModelDefinition = serde_json::from_value(document).unwrap();
    assert!(preview_schema_model_ddl(&collision, ModelEngine::Postgres).err().unwrap().contains("중복"));
}

#[test]
fn forward_ddl_preserves_column_identity_modes_and_checks_engine_requirements() {
    let mut document = serde_json::to_value(manual_model()).unwrap();
    document["entities"][0]["primary_key_name"] = json!("order_key");
    document["entities"][0]["columns"][0]["identity"] = json!("by_default");
    let model: ModelDefinition = serde_json::from_value(document.clone()).unwrap();
    for (engine, identity) in [
        (ModelEngine::Sqlite, "CONSTRAINT \"order_key\" PRIMARY KEY AUTOINCREMENT"),
        (ModelEngine::Postgres, "GENERATED BY DEFAULT AS IDENTITY"),
        (ModelEngine::Mysql, "NOT NULL AUTO_INCREMENT"),
        (ModelEngine::MariaDb, "NOT NULL AUTO_INCREMENT"),
    ] {
        let result = serde_json::to_value(preview_schema_model_ddl(&model, engine).unwrap()).unwrap();
        let sql = result["sql"].as_str().unwrap();
        assert!(sql.contains(identity), "{sql}");
        if matches!(engine, ModelEngine::Sqlite | ModelEngine::Postgres) {
            let imported = read(sql, engine).unwrap();
            assert_eq!(imported["tables"][0]["columns"][0]["identity"], "by_default");
        }
    }
    let imported = read("CREATE TABLE ids (id BIGINT GENERATED ALWAYS AS IDENTITY (START WITH 50));", ModelEngine::Postgres).unwrap();
    assert_eq!(imported["tables"][0]["columns"][0]["identity"], "always");
    assert_eq!(imported["omitted_options"], 1);
    let altered = read("CREATE TABLE ids (id BIGINT); ALTER TABLE ONLY ids ALTER COLUMN id ADD GENERATED BY DEFAULT AS IDENTITY;", ModelEngine::Postgres).unwrap();
    assert_eq!(altered["tables"][0]["columns"][0]["identity"], "by_default");
    assert_eq!(altered["omitted_options"], 0);

    for (property, value, engine, error) in [
        ("data_type", json!("INT"), ModelEngine::Sqlite, "INTEGER 기본 키"),
        ("data_type", json!("TEXT"), ModelEngine::Postgres, "SMALLINT"),
        ("identity", json!("always"), ModelEngine::Mysql, "항상 생성"),
        ("default_sql", json!("7"), ModelEngine::Postgres, "기본값"),
    ] {
        let mut invalid = document.clone();
        invalid["entities"][0]["columns"][0][property] = value;
        let model: ModelDefinition = serde_json::from_value(invalid).unwrap();
        let cause = preview_schema_model_ddl(&model, engine).err().unwrap();
        assert!(cause.contains(error), "{cause}");
    }
}

#[test]
fn generated_unique_and_check_constraints_round_trip_and_reject_bad_fragments() {
    let mut document = serde_json::to_value(manual_model()).unwrap();
    let entity = &mut document["entities"][0];
    entity["columns"].as_array_mut().unwrap().push(json!({
        "id": "81d484e7-8b0d-4b13-9152-bcc6073bd5af", "name": "amount",
        "data_type": "INTEGER", "required": true, "primary_key": false
    }));
    entity["constraints"] = json!([
        {"id": "f0700c11-9999-4ac6-8a66-de31307371c2", "kind": "unique", "name": "amount_key",
         "columns": ["81d484e7-8b0d-4b13-9152-bcc6073bd5af"]},
        {"id": "4c45cf46-e77a-4765-8089-057340cf5fbb", "kind": "check", "name": "amount_positive",
         "expression": "amount > 0"}
    ]);
    let model: ModelDefinition = serde_json::from_value(document.clone()).unwrap();
    for engine in [ModelEngine::Sqlite, ModelEngine::Postgres] {
        let preview =
            serde_json::to_value(preview_schema_model_ddl(&model, engine).unwrap()).unwrap();
        let imported = read(preview["sql"].as_str().unwrap(), engine).unwrap();
        assert_eq!(
            imported["tables"][0]["constraints"],
            json!([
                {"kind": "unique", "name": "amount_key", "columns": ["amount"]},
                {"kind": "check", "name": "amount_positive", "expression": "amount > 0"}
            ])
        );
    }
    let sqlite = read(
        "CREATE TABLE t (a INTEGER CONSTRAINT a_key UNIQUE, b INTEGER CHECK (b >= 0));",
        ModelEngine::Sqlite,
    )
    .unwrap();
    assert_eq!(
        sqlite["tables"][0]["constraints"],
        json!([
            {"kind": "unique", "name": "a_key", "columns": ["a"]},
            {"kind": "check", "expression": "b >= 0"}
        ])
    );
    let postgres = read(
        "CREATE TABLE t (a INTEGER, UNIQUE NULLS NOT DISTINCT (a));",
        ModelEngine::Postgres,
    )
    .unwrap();
    assert_eq!(postgres["omitted_options"], 1);
    assert!(postgres["tables"][0]["constraints"].is_null());
    for condition in [
        "amount > 0; SELECT 1",
        "(SELECT 1) = 1",
        "amount > 0 -- comment",
    ] {
        document["entities"][0]["constraints"][1]["expression"] = json!(condition);
        let invalid = serde_json::from_value(document.clone()).unwrap();
        assert!(preview_schema_model_ddl(&invalid, ModelEngine::Sqlite)
            .err()
            .unwrap()
            .contains("CHECK"));
    }
}

#[test]
fn forward_ddl_reads_legacy_models_and_recreates_sqlite_defaults() {
    let mut model = manual_model();
    model.entities[0].columns.push(
        serde_json::from_value(json!({
            "id": "b27f60e1-0695-41bd-b12f-eeabbfdd7f26",
            "name": "Default Value",
            "data_type": "INTEGER",
            "required": false,
            "primary_key": false,
            "default_sql": "40 + 2"
        }))
        .unwrap(),
    );
    let preview =
        serde_json::to_value(preview_schema_model_ddl(&model, ModelEngine::Sqlite).unwrap())
            .unwrap();
    let database = rusqlite::Connection::open_in_memory().unwrap();
    database
        .execute_batch(preview["sql"].as_str().unwrap())
        .unwrap();
    database
        .execute_batch("INSERT INTO \"Order\" DEFAULT VALUES;")
        .unwrap();
    let values: (i64, i64) = database
        .query_row(
            "SELECT \"Key\"\"Name\", \"Default Value\" FROM \"Order\"",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    assert_eq!(values, (1, 42));
}

#[test]
fn forward_ddl_checks_target_types_identifiers_and_default_fragments() {
    let mut model = manual_model();
    model.entities[0].columns[0].data_type = "INTEGER NOT NULL".into();
    assert!(preview_schema_model_ddl(&model, ModelEngine::Postgres)
        .err()
        .unwrap()
        .to_string()
        .contains("자료형"));
    model.entities[0].columns[0].data_type = "INTEGER".into();
    model.entities[0].columns[0].default_sql = Some("1, 2".into());
    assert!(preview_schema_model_ddl(&model, ModelEngine::Postgres)
        .err()
        .unwrap()
        .to_string()
        .contains("기본값"));
    model.entities[0].columns[0].default_sql = None;
    model.entities[0].name = "이".repeat(22);
    assert!(preview_schema_model_ddl(&model, ModelEngine::Postgres)
        .err()
        .unwrap()
        .to_string()
        .contains("63바이트"));
    assert!(preview_schema_model_ddl(&model, ModelEngine::Sqlite).is_ok());
}

#[test]
fn mysql_family_generation_validates_fragments_and_innodb_actions() {
    for engine in [ModelEngine::Mysql, ModelEngine::MariaDb] {
        let mut model = manual_model();
        let table = &mut model.entities[0];
        table.name = "order`entry".into();
        table.schema = Some("sales".into());
        table.columns[0].name = "key_id".into();
        table.columns[0].data_type = "BIGINT UNSIGNED".into();
        let preview = |model: &ModelDefinition| -> Value {
            serde_json::to_value(preview_schema_model_ddl(model, engine).unwrap()).unwrap()
        };
        let output = preview(&model);
        let sql = output["sql"].as_str().unwrap();
        assert!(sql.contains("CREATE DATABASE IF NOT EXISTS `sales`"));
        assert!(sql.contains("CREATE TABLE `sales`.`order``entry`"));
        assert!(sql.contains("BIGINT UNSIGNED NOT NULL"));
        assert!(!sql.contains("SET SESSION sql_mode"));
        assert!(!sql.contains("BEGIN;"));

        let table_id = model.entities[0].id;
        let column_id = model.entities[0].columns[0].id;
        model.relationships.push(serde_json::from_value(json!({
            "id": uuid::Uuid::new_v4(), "source": table_id, "target": table_id,
            "cardinality": "one_to_one", "identifying": true, "optional": false,
            "fields": [{"source": column_id, "target": column_id}], "on_delete": "SET DEFAULT"
        })).unwrap());
        assert!(preview_schema_model_ddl(&model, engine).err().unwrap().contains("SET DEFAULT"));
        model.relationships[0].on_delete = Some("SET NULL".into());
        assert!(preview_schema_model_ddl(&model, engine).err().unwrap().contains("NULL을 허용"));
        model.relationships[0].on_delete = None;
        let output = preview(&model);
        let sql = output["sql"].as_str().unwrap();
        assert!(sql.find("CREATE TABLE").unwrap() < sql.find("ALTER TABLE").unwrap());
        model.entities[0].columns[0].default_sql = Some("1, 2".into());
        assert!(preview_schema_model_ddl(&model, engine).err().unwrap().contains("기본값"));
    }
}

#[test]
fn change_ddl_validates_selected_column_additions_and_defaults() {
    let mut model = manual_model();
    let entity = model.entities[0].id;
    let column = model.entities[0].columns[0].id;
    let add = [ModelDdlChange::AddColumn { entity, column }];
    assert!(preview_schema_model_changes(&model, ModelEngine::Sqlite, &add).is_err());
    model.entities[0].columns[0].primary_key = false;
    let database = rusqlite::Connection::open_in_memory().unwrap();
    database
        .execute_batch("CREATE TABLE \"Order\" (id INTEGER); INSERT INTO \"Order\" VALUES (7);")
        .unwrap();
    database
        .execute_batch(&preview_schema_model_changes(&model, ModelEngine::Sqlite, &add).unwrap())
        .unwrap();
    let row: (i64, Option<i64>) = database
        .query_row("SELECT id, \"Key\"\"Name\" FROM \"Order\"", [], |row| {
            Ok((row.get(0)?, row.get(1)?))
        })
        .unwrap();
    assert_eq!(row, (7, None));
    model.entities[0].columns[0].data_type = "serial /* implicit sequence */".into();
    assert!(
        preview_schema_model_changes(&model, ModelEngine::Postgres, &add)
            .err()
            .unwrap()
            .to_string()
            .contains("자동 증가")
    );
    model.entities[0].columns[0].data_type = "INTEGER".into();
    model.entities[0].columns[0].default_sql = Some("5".into());
    let change = [ModelDdlChange::ChangeDefault { entity, column }];
    assert!(preview_schema_model_changes(&model, ModelEngine::Sqlite, &change).is_err());
    assert!(
        preview_schema_model_changes(&model, ModelEngine::Postgres, &change)
            .unwrap()
            .contains("SET DEFAULT (5)")
    );
}

#[test]
fn mysql_family_change_ddl_adds_nullable_columns_and_sets_or_drops_defaults() {
    for engine in [ModelEngine::Mysql, ModelEngine::MariaDb] {
        let mut model = manual_model();
        let table = &mut model.entities[0];
        table.schema = Some("sales".into());
        table.columns[0].name = "value".into();
        table.columns[0].primary_key = false;
        table.columns[0].required = false;
        let entity = table.id;
        let column = table.columns[0].id;
        let add = [ModelDdlChange::AddColumn { entity, column }];
        let alter = [ModelDdlChange::ChangeDefault { entity, column }];
        let sql = preview_schema_model_changes(&model, engine, &add).unwrap();
        assert!(sql.contains("ALTER TABLE `sales`.`Order` ADD COLUMN `value` INTEGER NULL;"));
        assert!(!sql.contains("BEGIN;"));
        assert!(preview_schema_model_changes(&model, engine, &alter).unwrap().contains("ALTER COLUMN `value` DROP DEFAULT;"));
        model.entities[0].columns[0].default_sql = Some("7".into());
        assert!(preview_schema_model_changes(&model, engine, &alter).unwrap().contains("ALTER COLUMN `value` SET DEFAULT 7;"));
        assert!(preview_schema_model_changes(&model, engine, &add).is_err());
    }
}

#[test]
fn mysql_family_groups_each_index_replacement_in_one_alter_statement() {
    for engine in [ModelEngine::Mysql, ModelEngine::MariaDb] {
        let mut document = manual_model();
        let table = &mut document.entities[0];
        table.schema = Some("sales".into());
        table.columns[0].name = "amount".into();
        table.columns[0].primary_key = false;
        table.columns[0].required = false;
        let entity = table.id;
        let column = table.columns[0].id;
        let index = uuid::Uuid::new_v4();
        table.indexes = serde_json::from_value(serde_json::json!([
            { "id": index, "name": "idx_amount", "unique": true, "columns": [{ "column": column, "descending": true }] }
        ])).unwrap();
        let sql = preview_schema_model_changes(&document, engine, &[
            ModelDdlChange::SetIndex { entity, index, replace: true },
            ModelDdlChange::AddColumn { entity, column },
            ModelDdlChange::DropIndex { entity, name: "legacy".into() },
        ]).unwrap();
        assert_eq!(sql.matches("ALTER TABLE").count(), 1);
        assert!(sql.contains("ADD COLUMN `amount` INTEGER NULL,\n  DROP INDEX `idx_amount`,\n  ADD UNIQUE KEY `idx_amount` (`amount` DESC),\n  DROP INDEX `legacy`,\n  ALGORITHM=INPLACE;"));
        assert!(sql.contains("SET SESSION foreign_key_checks = 1;"));
        assert!(preview_schema_model_changes(&document, engine, &[ModelDdlChange::DropIndex { entity, name: "PRIMARY".into() }]).is_err());
    }
}
