import type { SqlHistoryLanguage } from "./sqlHistory";

export type SqlTemplateDialect = "common" | SqlHistoryLanguage;

export const sqlTemplateDialects: Record<SqlTemplateDialect, { label: string; parameter?: string }> = {
  common: { label: "공통 SQL" },
  sqlite: { label: "SQLite", parameter: ":value" },
  postgres: { label: "PostgreSQL", parameter: "$1" },
  mysql: { label: "MySQL · MariaDB", parameter: "?" },
  tsql: { label: "SQL Server", parameter: "@P1" },
  oracle: { label: "Oracle Database", parameter: ":value" },
  snowflake: { label: "Snowflake", parameter: "?" },
};

export type SqlTemplateSummary = {
  id: string;
  name: string;
  folder: string;
  favorite: boolean;
  revision: number;
  dialect: SqlTemplateDialect;
};
