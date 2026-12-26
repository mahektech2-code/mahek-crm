import "server-only";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { hireUserRoles } from "@/db/schema";
import { stamp } from "@/lib/format";
import { hireContext } from "@/lib/hire/access";
import { holdsScreen, type HireNavKey } from "@/lib/hire/roles";
import { candidateRecord } from "@/lib/hire/services/candidate";
import { boardRows, publishedBlueprints } from "@/lib/hire/services/pipeline";
import { addYmd, istYmd, mondayOf, toSchedule, weekEvents } from "@/lib/hire/services/schedule";
import { ToolError, capped, defineTool, entityId, isoDate } from "../tool";

/* ---------------------------------------------------------------------------
 * HIRING, read only: openings, the pipeline, one candidate and the week's
 * interviews.
 *
 * Every read goes through `hireContext()` and the services the Hire screens
 * call, so the Hire ROLE decides here exactly as it does there: who is in
 * scope (`scopeWhere`), and that an interviewer sees no earlier score.
 *
 * AN EXPLICIT HIRE ROLE IS REQUIRED. The Hire screens fall back to the level
 * when nobody set one, and an admin of any other app becomes Hire admin that
 * way. Candidate records must not leave for an assistant on that fallback.
 *
 * AN INTERVIEWER GETS THEIR OWN INTERVIEWS ONLY: no time, interviewer name,
 * date or score of a stage that the services do not tie to them by id.
 *
 * NEVER hold reasons, interview places, phone numbers, emails, gender, age,
 * CVs, profiles, messages, documents or what somebody answered. Each answer below is built field by field for that
 * reason: the services hand back whole records, and spreading one would send
 * all of it.
 * ------------------------------------------------------------------------- */

/** The person's place in Hire: a role somebody set, holding the screen this tool mirrors. */
async function hire(screen: HireNavKey) {
  const ctx = await hireContext();
  if (!ctx) throw new ToolError("Hire is not on your account.");
  const [set] = await db.select({ role: hireUserRoles.role }).from(hireUserRoles).where(eq(hireUserRoles.userId, ctx.user.id)).limit(1);
  if (!set || set.role !== ctx.role) throw new ToolError("No Hire role is set for you. Ask an administrator to choose one under Hire on the Access screen.");
  if (!holdsScreen(ctx.role, screen)) throw new ToolError(`Your Hire role (${ctx.roleLabel}) does not include this screen.`);
  return ctx;
}

const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const has = (value: string | null, needle: string | undefined) => !needle || (value ?? "").toLowerCase().includes(needle.toLowerCase());

export const hiringOpenings = defineTool({
  name: "hiring_openings",
  title: "Open positions",
  description: "The roles hiring is open for (published blueprints) and their locations.",
  apps: ["hire"],
  modules: { hire: ["hire.app"] },
  write: false,
  input: z.object({}),
  async run(_input, ctx) {
    await hire("candidates");
    const rows = await publishedBlueprints();
    const list = capped(rows.map((b) => ({ title: b.title, family: b.family, version: b.version, locations: b.locations })), ctx.maxRows);
    return { summary: `${plural(list.total, "open position")}.`, data: list };
  },
});

export const hiringCandidates = defineTool({
  name: "hiring_candidates",
  title: "Candidate pipeline",
  description:
    "Candidates this person may see: job, stage, status, time in stage and what is waiting. Filter by name, job or stage. In-progress and on-hold only unless include_closed. Get one candidate's journey with hiring_candidate.",
  apps: ["hire"],
  modules: { hire: ["hire.app"] },
  write: false,
  input: z.object({
    name: z.string().trim().max(100).optional().describe("Part of the candidate's name or code."),
    job: z.string().trim().max(100).optional().describe("Part of the job title."),
    stage: z.string().trim().max(100).optional().describe("Part of the stage name."),
    include_closed: z.boolean().optional().describe("Also hired, rejected and withdrawn."),
  }),
  async run(input, ctx) {
    const me = await hire("candidates");
    const interviewer = me.role === "interviewer";
    const rows = (await boardRows(me, { includeClosed: input.include_closed === true })).filter(
      (r) => (has(r.name, input.name) || has(r.code, input.name)) && has(r.blueprintTitle, input.job) && has(r.stageName, input.stage),
    );
    const list = capped(
      rows.map((r) => ({
        application_id: r.id,
        code: r.code,
        name: r.name,
        job: r.blueprintTitle,
        location: r.location,
        stage: r.stageName,
        status: r.status,
        applied_on: istYmd(Date.parse(r.appliedAt)),
        hours_in_stage: r.hoursInStage,
        past_time_limit: r.slaBreach,
        /* The board does not say who conducts it; hiring_interviews does, for their own. */
        interview_at: !interviewer && r.scheduledAt ? stamp(r.scheduledAt) : null,
        overall_score: r.overall,
        scores_to_review: interviewer ? null : r.toReview,
        recruiter: r.recruiterName,
        interviewer: r.interviewerName,
      })),
      ctx.maxRows,
    );
    return { summary: `${plural(list.total, "candidate")}${list.truncated ? ` (showing ${list.rows.length})` : ""}.`, data: list };
  },
});

export const hiringCandidate = defineTool({
  name: "hiring_candidate",
  title: "One candidate",
  description: "One candidate's progress: job, stage, each step of the journey, scores this person may see and the decisions taken. Takes application_id from hiring_candidates.",
  apps: ["hire"],
  modules: { hire: ["hire.app"] },
  write: false,
  input: z.object({ application_id: entityId }),
  async run({ application_id }) {
    const me = await hire("candidates");
    const rec = await candidateRecord(me, application_id);
    /* Out of scope and missing answer alike. */
    if (!rec) throw new ToolError("No candidate with that id.");
    const { app, candidate, blueprint, stage } = rec.bundle;
    const interviewer = me.role === "interviewer";
    const current = app.status === "hired" ? "Hired" : (stage?.name ?? app.stageKey);
    return {
      summary: `${candidate.fullName}, ${blueprint.title}: ${current} (${app.status}).`,
      data: {
        application_id: app.id,
        code: candidate.code,
        name: candidate.fullName,
        job: blueprint.title,
        location: app.location,
        stage: current,
        status: app.status,
        do_not_contact: candidate.doNotContact,
        overall_score: rec.overall,
        people: rec.people,
        journey: rec.journey.map((s) => ({
          stage: s.name,
          type: s.type,
          state: s.state,
          outcome: s.outcome,
          score: interviewer ? null : s.score,
          by: interviewer ? null : s.who,
          on: !interviewer && s.when ? istYmd(Date.parse(s.when)) : null,
        })),
        decisions: rec.decisions.filter((d) => !d.superseded).map((d) => ({ point: d.point, decision: d.decision, by: d.by, on: istYmd(Date.parse(d.at)) })),
      },
    };
  },
});

export const hiringInterviews = defineTool({
  name: "hiring_interviews",
  title: "Interviews",
  description: "Interviews booked in one week (Monday to Sunday, India time) and, for those who book them, candidates still waiting for a time. An interviewer gets their own interviews only.",
  apps: ["hire"],
  modules: { hire: ["hire.app"] },
  write: false,
  input: z.object({ week_of: isoDate.optional().describe("Any date in the week. This week if left out.") }),
  async run({ week_of }, ctx) {
    const me = await hire("calendar");
    const monday = mondayOf(week_of ?? ctx.today);
    const [events, waiting] = await Promise.all([weekEvents(me, monday), me.can("addCandidate") ? toSchedule(me, Date.now()) : Promise.resolve([])]);
    const own = me.role === "interviewer" ? events.filter((e) => e.mine) : events;
    const booked = capped(
      own.map((e) => ({ application_id: e.applicationId, name: e.name, job: e.role, stage: e.stage, at: stamp(e.startIso), minutes: e.minutes, interviewer: e.interviewer, status: e.status, mine: e.mine })),
      ctx.maxRows,
    );
    const toBook = capped(
      waiting.map((w) => ({ application_id: w.applicationId, name: w.name, job: w.role, stage: w.stage, location: w.location, waiting_hours: w.waitingHours })),
      ctx.maxRows,
    );
    return {
      summary: `${plural(booked.total, "interview")} from ${monday} to ${addYmd(monday, 6)}${toBook.total ? `; ${toBook.total} waiting to be booked` : ""}.`,
      data: { booked, to_book: toBook },
    };
  },
});

export const HIRE_TOOLS = [hiringOpenings, hiringCandidates, hiringCandidate, hiringInterviews];
