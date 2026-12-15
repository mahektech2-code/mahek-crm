import { APPS, hasWebScreen, type AppId } from "@/lib/apps";
import { hasScope } from "./oauth-rules";
import type { Tool } from "./tool";

/* ---------------------------------------------------------------------------
 * WHO MAY USE THE AI CONNECTOR, AND WHAT EACH TOOL NEEDS — pure.
 *
 * Everything here is answered from an `AccessSnapshot` read fresh on every
 * request (`access-snapshot.ts`), never from a cache that outlives an access
 * change. The /connector page draws "what your assistant can see" from the
 * same functions, so the person sees the truth the assistant gets.
 * ------------------------------------------------------------------------- */

export type Level = "associate" | "manager" | "admin";

export type AccessSnapshot = {
  userId: string;
  accessVersion: number;
  /** Apps held, as `listUserApps` answers. */
  held: readonly AppId[];
  /** The level held in each app. */
  levels: Partial<Record<AppId, Level>>;
  /** The screens (module keys) this person may open, per held app. */
  open: Partial<Record<AppId, ReadonlySet<string>>>;
  blocked: boolean;
  /** This person alone: changes allowed or refused whatever the organisation says. */
  writes: "default" | "allowed" | "denied";
};

export type McpSettings = {
  enabled: boolean;
  writesEnabled: boolean;
  audience: "granted" | "everyone";
  writesAudience: "nobody" | "managers" | "everyone";
  writeTools: ReadonlySet<string>;
};

/** Apps that never count as "has MahekOne on the web" — the handset, the factory floor, and the connector itself. */
const NOT_WEB: ReadonlySet<string> = new Set(["connector", "field", "factory"]);

/** The web apps a person holds. A Salesman App or factory account alone has none. */
export function webAppsHeld(held: readonly AppId[]): AppId[] {
  return held.filter((id) => !NOT_WEB.has(id) && APPS.some((a) => a.id === id && hasWebScreen(a) && !a.retiredInto));
}

export function parseList(text: string): Set<string> {
  return new Set(
    text
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * Why this person may not use the connector at all, in words — or null.
 * Checked on every request, so a block, a lost app or the switch going off
 * is in force on the very next call.
 */
export function refusal(s: AccessSnapshot, settings: Pick<McpSettings, "enabled" | "audience">): string | null {
  if (!settings.enabled) return "The MahekOne AI assistant is switched off. An administrator can turn it on in Admin Console → Settings → AI.";
  if (s.blocked) return "An administrator has turned the AI assistant off for this account.";
  if (webAppsHeld(s.held).length === 0) return "The AI assistant is not available for this account yet — it works with MahekOne's web apps.";
  if (settings.audience === "granted" && !s.held.includes("connector")) {
    return "The AI assistant is not on this account yet. Ask an administrator to give it to you on the Access screen.";
  }
  return null;
}

/** Whether a tool's screen requirement is met in this app. */
export function screensAllow(tool: Tool, app: AppId, s: AccessSnapshot): boolean {
  const need = tool.modules[app];
  if (need === undefined) return false;
  if (need === "app") return true;
  const open = s.open[app];
  return !!open && need.some((k) => open.has(k));
}

/** Whether this person may make changes in this app, before the connection's own scope is asked. */
export function writesAllowedFor(s: AccessSnapshot, app: AppId | null, settings: Pick<McpSettings, "writesEnabled" | "writesAudience">): boolean {
  if (!settings.writesEnabled) return false;
  if (s.writes === "denied") return false;
  if (s.writes === "allowed") return true;
  if (settings.writesAudience === "everyone") return true;
  if (settings.writesAudience === "managers") {
    const level = app ? s.levels[app] : undefined;
    return level === "manager" || level === "admin";
  }
  return false;
}

export type Visible = { tool: Tool; app: AppId | null };
export type Hidden = { tool: Tool; why: string };

/**
 * Every tool, answered: offered (with the app it runs in), or not and why.
 * A tool runs in the first of its apps that the person holds AND whose
 * screens they may open there.
 */
export function toolAccess(tools: readonly Tool[], s: AccessSnapshot, scopes: string, settings: McpSettings): { visible: Visible[]; hidden: Hidden[] } {
  const visible: Visible[] = [];
  const hidden: Hidden[] = [];
  for (const tool of tools) {
    let app: AppId | null = null;
    if (tool.apps.length) {
      const heldApps = tool.apps.filter((a) => s.held.includes(a));
      if (!heldApps.length) {
        hidden.push({ tool, why: "needs an app you do not hold" });
        continue;
      }
      app = heldApps.find((a) => screensAllow(tool, a, s)) ?? null;
      if (!app) {
        hidden.push({ tool, why: "needs a screen your access does not include" });
        continue;
      }
    }
    if (tool.adminOnly && (!app || s.levels[app] !== "admin")) {
      hidden.push({ tool, why: "is for administrators only" });
      continue;
    }
    if (tool.write) {
      if (!settings.writeTools.has(tool.name)) {
        hidden.push({ tool, why: "this change is not offered through assistants" });
        continue;
      }
      if (!writesAllowedFor(s, app, settings)) {
        hidden.push({ tool, why: "changes through an assistant are not allowed for you" });
        continue;
      }
      if (!hasScope(scopes, "write")) {
        hidden.push({ tool, why: "you connected this assistant for reading only" });
        continue;
      }
    }
    visible.push({ tool, app });
  }
  return { visible, hidden };
}

export function visibleTools(tools: readonly Tool[], s: AccessSnapshot, scopes: string, settings: McpSettings): Visible[] {
  return toolAccess(tools, s, scopes, settings).visible;
}

/* -------------------------------------------------------------- masking */

const CONTACT_KEY = /(phone|mobile|whatsapp|email|contact_number|alternate)/i;
/* An Indian mobile written inside text: +91 or 0 if given, then ten digits
   starting 6-9, spaces or hyphens allowed between them — and not part of a
   longer run. Any looser ("eight digits joined by hyphens") took dates,
   order numbers and codes for phone numbers: "2026-12-01" became "20•••201". */
const PHONE_IN_TEXT = /(?<![\w-])(?:\+?91[\s-]?|0)?[6-9]\d(?:[\s-]?\d){8}(?![\w-])/g;
const EMAIL_IN_TEXT = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

export function maskPhone(v: string): string {
  const digits = v.replace(/\D/g, "");
  if (digits.length < 6) return "•••";
  return `${digits.slice(0, 2)}${"•".repeat(Math.max(3, digits.length - 5))}${digits.slice(-3)}`;
}

export function maskEmail(v: string): string {
  return v.replace(EMAIL_IN_TEXT, (_m, first: string, domain: string) => `${first}•••@${domain}`);
}

function maskValue(key: string, v: unknown): unknown {
  if (typeof v !== "string" || !v) return v;
  if (CONTACT_KEY.test(key)) return v.includes("@") ? maskEmail(v) : maskPhone(v);
  return maskEmail(v.replace(PHONE_IN_TEXT, (m) => maskPhone(m)));
}

function maskRow(row: unknown): unknown {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  return Object.fromEntries(Object.entries(row as Record<string, unknown>).map(([k, v]) => [k, typeof v === "string" ? maskValue(k, v) : v]));
}

/**
 * Hide phone numbers and email addresses in every list of `minRows` or more
 * — at any depth, so a SQL result and a nested list are covered alike. One
 * record's own fields (not in a list) are left as the screen shows them.
 */
export function maskLists(data: unknown, minRows: number): unknown {
  if (Array.isArray(data)) {
    const masked = data.length >= minRows ? data.map(maskRow) : data;
    return masked.map((x) => maskLists(x, minRows));
  }
  if (data && typeof data === "object") {
    return Object.fromEntries(Object.entries(data as Record<string, unknown>).map(([k, v]) => [k, maskLists(v, minRows)]));
  }
  return data;
}

export function shouldMask(level: Level | undefined, maskFor: string): boolean {
  if (maskFor === "everyone") return true;
  if (maskFor === "associates") return level !== "manager" && level !== "admin";
  return false;
}

/** The rows an answer carries: every record inside a list, at any depth. A list of plain words is not rows. */
export function countRows(data: unknown): number {
  if (Array.isArray(data)) {
    return data.reduce((n: number, x) => n + (x && typeof x === "object" && !Array.isArray(x) ? 1 : 0) + countRows(x), 0);
  }
  if (data && typeof data === "object") {
    return Object.values(data as Record<string, unknown>).reduce((n: number, v) => n + countRows(v), 0);
  }
  return 0;
}
