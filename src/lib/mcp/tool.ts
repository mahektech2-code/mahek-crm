import { z } from "zod";
import type { AppId } from "@/lib/apps";
import type { User } from "@/db/schema";
import type { Level } from "./policy";

/* ---------------------------------------------------------------------------
 * ONE AI-CONNECTOR TOOL.
 *
 * A tool is a thin adapter over a read or an action that already exists: no
 * business rule lives here. It names the app it belongs to — the first of
 * `apps` the person holds is the one it runs in, so their level IN THAT APP
 * decides scope and capabilities — and whether it changes anything.
 *
 * `write` tools are listed only to a connection the person allowed changes
 * on, only while `mcp.writesEnabled` is on, and they run behind the workday
 * lock and the duplicate-change window. Every one is recorded.
 * ------------------------------------------------------------------------- */

export type ToolContext = {
  user: User;
  userId: string;
  userName: string;
  /** The app this call runs in — the first of the tool's `apps` the person holds. */
  app: AppId | null;
  /** Every app the person holds. */
  held: readonly AppId[];
  /** Their level in `app`. */
  level: Level | undefined;
  /** The screens they may open, per held app — for a tool that answers differently by screen. */
  open: Partial<Record<AppId, ReadonlySet<string>>>;
  grantId: string;
  maxRows: number;
  /** Today's business date, Asia/Kolkata. */
  today: string;
};

/** What a tool returns: one line for a person, and the data for the assistant. */
export type ToolResult = { summary: string; data?: unknown };

export type Tool<I = unknown> = {
  name: string;
  title: string;
  description: string;
  /** Candidate apps, in order of preference; the person must hold one. Empty = needs no app beyond the connector. */
  apps: readonly AppId[];
  /**
   * THE SCREENS IT MIRRORS, per app in `apps`: the person must be able to open
   * at least one of them there, exactly as the page would demand. "app" means
   * the app alone is enough — an always-open screen, or a tool that narrows
   * itself by the person's screens (the SQL tools). `mcp-tools.test.ts` fails a
   * tool that leaves an app out or names a screen that does not exist.
   */
  modules: Partial<Record<AppId, readonly string[] | "app">>;
  write: boolean;
  /** Only for somebody who is an administrator in the app it runs in. */
  adminOnly?: boolean;
  /** A write that changes or closes something already there, rather than adding. */
  destructive?: boolean;
  input: z.ZodType<I>;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
  /**
   * A money-like change: called first WITHOUT `confirm_token`, the server runs
   * `preview` instead of `run`, saves nothing, and hands back a token bound to
   * these exact arguments. Only the same arguments with that token, within
   * `mcp.confirmMinutes`, are saved. The input must accept `confirm_token`.
   */
  preview?(input: I, ctx: ToolContext): Promise<ToolResult>;
};

export function defineTool<S extends z.ZodType>(t: Omit<Tool<z.infer<S>>, "input"> & { input: S }): Tool {
  return t as unknown as Tool;
}

/** A refusal meant for the person, in words — shown as the tool's error. */
export class ToolError extends Error {}

/** An action's `Result`, unwrapped: its data, or its sentence as a ToolError. */
export function unwrap<T>(r: { ok: true; data: T } | { ok: false; error: string }): T {
  if (!r.ok) throw new ToolError(r.error === "NEXT_REDIRECT" ? "Your MahekOne session ended. Reconnect the assistant." : r.error);
  return r.data;
}

/** A list cut to the connection's row limit, saying so. */
export function capped<T>(rows: readonly T[], max: number): { rows: T[]; truncated: boolean; total: number } {
  return { rows: rows.slice(0, max), truncated: rows.length > max, total: rows.length };
}

export const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date as YYYY-MM-DD.");
export const entityId = z.string().trim().min(1).max(80);

/** The token a confirmed change carries back. */
export const confirmToken = z
  .string()
  .max(100)
  .optional()
  .describe("Leave out the first time: you get a preview to show the person and this token. Send the same request again with it, once they agree.");
