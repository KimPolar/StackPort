import type { ReactNode } from "react";
import { databaseStatCell, type DatabaseStatValue, type StatEngine } from "./databaseStatCell";
import { GridStatistics } from "./GridStatisticsDialog";
import { BiLaunch } from "./BiLaunch";
import { GridFindButton, SearchableGrid, type GridFindRef } from "./GridFindBar";
import { RelationButton } from "./RelationBrowser";
import type { RelationSource } from "./relationNavigation";

export type DatabasePreviewValue = { text: string; encoding: "utf8" | "hex"; bytes: number | null; truncated: boolean };

export function DatabaseStatistics({ find, engine, data, offset, selected, disabled, snapshot }: {
  find: GridFindRef;
  engine: StatEngine;
  data: { columns: { name: string; data_type: string }[]; rows: DatabaseStatValue[][] };
  offset?: number;
  selected?: ReadonlySet<number>;
  disabled?: boolean;
  snapshot?: object;
}) {
  const { columns, rows } = data;
  if (!columns.length) return null;
  return <>
    {rows.length > 0 && <GridFindButton find={find} disabled={disabled} />}
    <GridStatistics columns={columns.map(column => column.name)} rowCount={rows.length} disabled={disabled}
      selected={selected} snapshot={snapshot ?? rows}
      readCell={(row, column) => databaseStatCell(engine, columns[column].data_type, rows[row][column])} />
    <BiLaunch snapshot={snapshot ?? rows} disabled={disabled} source={{
      title: { postgres: "PostgreSQL", mysql: "MySQL · MariaDB", sql_server: "SQL Server", oracle: "Oracle", snowflake: "Snowflake" }[engine],
      columns: columns.map(column => column.name), count: rows.length, offset, selected,
      read: (row, column) => databaseStatCell(engine, columns[column].data_type, rows[row][column]),
    }} />
  </>;
}

export function DatabasePreviewGrid({ find, columns, rows, label, rowAction, source, snapshot, offset }: {
  find: GridFindRef; snapshot?: object; offset?: number;
  columns: { name: string; data_type: string }[]; rows: (DatabasePreviewValue | null)[][]; label: string;
  rowAction?: (row: number) => ReactNode;
  source?: RelationSource;
}) {
  const actions = Boolean(source || rowAction);
  return <SearchableGrid find={find} className="mysql-table" label={`${label} 스크롤`}
    columns={columns.map(field => field.name)} count={rows.length} snapshot={snapshot ?? rows} offset={offset}
    read={(row, col) => rows[row][col]?.text ?? null}>
    <table aria-label={label}>
      <thead><tr>{columns.map((column, index) => <th scope="col" key={index} title={column.data_type}>{column.name || `열 ${index + 1}`}</th>)}
        {actions && <th scope="col">작업</th>}</tr></thead>
      <tbody>{rows.map((row, index) => <tr key={index}>{row.map((cell, position) => <td key={position}>{cell ? <>
        {cell.encoding === "hex" && <small>HEX </small>}<code>{cell.text || "(빈 값)"}{cell.truncated && "…"}</code>
        {cell.truncated && cell.bytes !== null && <small> {cell.bytes} B</small>}
      </> : <span className="cell-null">NULL</span>}</td>)}
        {actions && <td><span className="relation-actions">
          {source && <RelationButton number={(offset ?? 0) + index + 1} read={() => ({
            source, columns: columns.map(column => column.name),
            cells: row.map(value => ({ kind: !value ? "null" : value.encoding === "hex" ? "blob" : "text",
              display: value?.text ?? "", truncated: value?.truncated ?? false })),
          })} />}
          {rowAction?.(index)}
        </span></td>}
      </tr>)}</tbody>
    </table>
  </SearchableGrid>;
}
