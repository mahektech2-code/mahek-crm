import { z } from "zod";
import type { Visible } from "./policy";
import type { Tool } from "./tool";

/* ---------------------------------------------------------------------------
 * THE THREE TOOLS THAT NEVER CHANGE — pure.
 *
 * Claude and ChatGPT keep their own copy of our tool list and decide for
 * themselves when to read it again, so a tool added here could stay unseen
 * until the person refreshed. These three are the way round that: one says
 * what there is now, the other two run any of it by name.
 *
 * They add no power. `callTool` turns a call through them into a call to the
 * named tool before anything is checked, so access, limits, masking, previews
 * and the record are the named tool's own.
 *
 * THEIR NAMES AND INPUTS ARE A PROMISE to every assistant already connected:
 * changing one brings back the refresh they exist to avoid.
 * ------------------------------------------------------------------------- */

export const LIST_TOOL = "mahekone_tools";
export const READ_TOOL = "run_lookup";
export const WRITE_TOOL = "run_change";

/** A tool's input as JSON Schema. */
export function schemaOf(tool: Pick<Tool, "input">): Record<string, unknown> {
  const s = z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  delete s.$schema;
  return s.type === "object" ? s : { type: "object", properties: {} };
}

const runInput = (from: string) => ({
  type: "object",
  properties: {
    tool: { type: "string", description: `The tool's name, exactly as ${LIST_TOOL} gives it.` },
    arguments: { type: "object", description: `${from} Ask ${LIST_TOOL} with this tool's name for the fields it takes.`, additionalProperties: true },
  },
  required: ["tool"],
});

const annotations = (title: string, write: boolean) => ({
  title,
  readOnlyHint: !write,
  /* The change it runs may be one that closes or replaces something. */
  destructiveHint: write,
  idempotentHint: !write,
  openWorldHint: false,
});

/** The three, as `tools/list` sends them. A connection made for reading only has no use for the third. */
export function gatewayTools(canWrite: boolean) {
  const all = [
    {
      name: LIST_TOOL,
      title: "What MahekOne can do now",
      description:
        "Everything this person can do in MahekOne right now, straight from the server. MahekOne gains tools often and your own list of them may be old: call this before saying MahekOne cannot do something, or when none of the tools you have fits. With no names it lists every tool in a line; with names it gives the exact fields those tools take.",
      inputSchema: {
        type: "object",
        properties: { names: { type: "array", items: { type: "string" }, maxItems: 10, description: "Tools to describe in full, by name. Leave out to list them all." } },
      },
      annotations: annotations("What MahekOne can do now", false),
    },
    {
      name: READ_TOOL,
      title: "Look something up in MahekOne",
      description: `Run any read-only MahekOne tool by name — for one ${LIST_TOOL} lists that you do not have as a tool of your own. Call your own tool directly when you have it. Saves nothing and refuses tools that change something.`,
      inputSchema: runInput("What to ask that tool for."),
      annotations: annotations("Look something up in MahekOne", false),
    },
    {
      name: WRITE_TOOL,
      title: "Change something in MahekOne",
      description: `Run any MahekOne tool that changes something, by name — for one ${LIST_TOOL} lists that you do not have as a tool of your own. Tell the person exactly what will be saved and wait for them to agree first. If it answers NOT SAVED YET with a confirm_token, show them the preview, then send the same request again with confirm_token inside arguments.`,
      inputSchema: runInput("What that tool should save."),
      annotations: annotations("Change something in MahekOne", true),
    },
  ];
  return canWrite ? all : all.slice(0, 2);
}

export type Asked =
  | { kind: "list"; names: string[] }
  /** `expects` is the sort of tool the caller may run: null when called by its own name. */
  | { kind: "run"; name: string; args: unknown; expects: "read" | "write" | null };

/** What a `tools/call` is really asking for. */
export function askedFor(params: Record<string, unknown>): Asked {
  const name = typeof params.name === "string" ? params.name : "";
  const args = (params.arguments ?? {}) as Record<string, unknown>;
  if (name === LIST_TOOL) {
    return { kind: "list", names: Array.isArray(args.names) ? args.names.filter((n): n is string => typeof n === "string").slice(0, 10) : [] };
  }
  if (name !== READ_TOOL && name !== WRITE_TOOL) return { kind: "run", name, args, expects: null };
  let inner: unknown = args.arguments ?? {};
  /* Some assistants send a free-form object as its JSON text. */
  if (typeof inner === "string") {
    try {
      inner = JSON.parse(inner);
    } catch {
      /* Left as it is: the tool's own input check says what is wrong. */
    }
  }
  return { kind: "run", name: typeof args.tool === "string" ? args.tool.trim() : "", args: inner, expects: name === READ_TOOL ? "read" : "write" };
}

/** Why this tool may not run through the door it came by — or null. */
export function wrongDoor(tool: Pick<Tool, "name" | "write">, expects: "read" | "write" | null): string | null {
  if (expects === "read" && tool.write) return `${tool.name} changes something, so it cannot run through ${READ_TOOL}. Tell the person what will be saved, then use ${WRITE_TOOL}.`;
  if (expects === "write" && !tool.write) return `${tool.name} only reads. Use ${READ_TOOL}.`;
  return null;
}

/** The answer to `mahekone_tools`: what this person may use now, or some of it in full. */
export function catalogue(visible: readonly Visible[], names: readonly string[]): { summary: string; data: unknown } {
  const runWith = (t: Tool) => (t.write ? WRITE_TOOL : READ_TOOL);
  if (!names.length) {
    return {
      summary: `${visible.length} tools are open to this person now. Ask again with names for the fields a tool takes; then call it directly if you have it, or through ${READ_TOOL} or ${WRITE_TOOL}.`,
      data: { tools: visible.map(({ tool }) => ({ name: tool.name, title: tool.title, description: tool.description, changes_something: tool.write })) },
    };
  }
  const found = visible.filter((v) => names.includes(v.tool.name)).map((v) => v.tool);
  const missing = names.filter((n) => !found.some((t) => t.name === n));
  return {
    summary: `${found.length ? `The fields ${found.map((t) => t.name).join(", ")} take${found.length === 1 ? "s" : ""}.` : "None of those."}${missing.length ? ` Not open to this person: ${missing.join(", ")}.` : ""}`,
    data: { tools: found.map((t) => ({ name: t.name, title: t.title, description: t.description, changes_something: t.write, run_with: runWith(t), arguments: schemaOf(t) })) },
  };
}
