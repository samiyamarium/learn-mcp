import { z } from "zod";
import type { Cell } from "./db";

/** Helpers shared by the step 5 tools and the step 6 production tools. */

export type ResultRow = Record<string, Cell>;

export const cellSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);
export const rowsSchema = z.array(z.record(z.string(), cellSchema));

/** Escapes LIKE wildcards so a customer called "A_1" is not a pattern. */
export function likePattern(value: string): string {
  return `%${value.replace(/[\\%_]/g, "\\$&")}%`;
}

/** A calendar date in YYYY-MM-DD form; 2026-02-30 is rejected. */
export function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export const dateStringSchema = z
  .string()
  .trim()
  .refine(isCalendarDate, "Use a real calendar date in YYYY-MM-DD format, for example 2026-03-15.");

/** Today's date in UTC as YYYY-MM-DD. Used for schema descriptions only. */
export function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

export function formatCell(value: Cell | undefined): string {
  if (value === undefined || value === null) return "—";
  if (typeof value === "number") {
    return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }
  return String(value).replaceAll("|", "\\|");
}

export function markdownTable(rows: ResultRow[]): string {
  const first = rows[0];
  if (first === undefined) return "No rows.";

  const columns = Object.keys(first);
  const header = `| ${columns.join(" | ")} |`;
  const divider = `| ${columns.map(() => "---").join(" | ")} |`;
  const body = rows.map(
    (row) => `| ${columns.map((column) => formatCell(row[column])).join(" | ")} |`,
  );

  return [header, divider, ...body].join("\n");
}

export function formatNumber(value: number): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

/** Format a number as currency (USD). */
export function formatMoney(value: number): string {
  return `$${value.toLocaleString("en-US", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}
