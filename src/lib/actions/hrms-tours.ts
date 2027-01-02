"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { holdsScreen, hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenBySlug } from "@/lib/hrms/registry";
import * as service from "@/lib/hrms/services/tour-scheduler";
import * as money from "@/lib/services/tour-claim-service";
import { err, fromThrown, type Result } from "@/lib/result";

/* Every write of HRMS → Tours. A server action is a URL, so each one asks again
   whether this person holds the screen. */

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick the dates.");
const tourSchema = z.object({
  userId: z.string().min(1, "Pick the salesman."),
  from: day,
  to: day,
  cities: z.array(z.string().trim().min(1).max(120)).min(1, "Pick at least one city.").max(20),
  nights: z.array(z.object({ date: day, city: z.string().trim().max(120) })).max(31),
  travelMode: z.string().max(60).nullable(),
  advancePaise: z.number().int().nonnegative().max(100_000_000).nullable(),
  purpose: z.string().trim().min(1, "Say why.").max(500),
});
const amount = z.number().int().nonnegative().max(100_000_000).nullable();
const pastSchema = tourSchema.extend({
  leftAt: z.string(),
  backAt: z.string(),
  lateReason: z.string().max(500),
  extras: z
    .array(z.object({ date: day, travelPaise: amount, travelProofId: z.string().nullable(), hotelPaise: amount, hotelProofId: z.string().nullable() }))
    .max(31),
});

async function hr(): Promise<string | null> {
  const user = await requireUser();
  const ctx = await hrmsContext();
  const screen = hrmsScreenBySlug("tours");
  return screen && holdsScreen(ctx, screen) ? user.id : null;
}

async function run<S extends z.ZodType, T>(
  schema: S,
  input: unknown,
  fn: (actorId: string, data: z.output<S>) => Promise<Result<T>>,
  writes: boolean,
): Promise<Result<T>> {
  try {
    const actorId = await hr();
    if (!actorId) return err("Only HR can schedule tours.", "not_permitted");
    const parsed = schema.safeParse(input);
    if (!parsed.success) return err(parsed.error.issues[0]?.message ?? "Check the form.", "validation");
    const result = await fn(actorId, parsed.data);
    if (writes && result.ok) revalidatePath("/hrms/tours", "layout");
    return result;
  } catch (e) {
    return fromThrown(e);
  }
}

export async function scheduleTourAction(input: unknown) {
  return run(tourSchema, input, service.scheduleTour, true);
}

export async function editTourAction(tourId: string, input: unknown) {
  return run(tourSchema, input, (actor, data) => service.editTour(actor, tourId, data), true);
}

export async function cancelTourAction(tourId: string, reason: string) {
  return run(z.string().max(500), reason, (actor, why) => service.cancelTour(actor, tourId, why), true);
}

export async function previewPastTourAction(input: unknown) {
  return run(pastSchema, input, service.previewPastTour, false);
}

export async function savePastTourAction(input: unknown) {
  return run(pastSchema, input, service.savePastTour, true);
}

/* ------------------------------------------------ one tour's money */

const clock = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/, "Pick the date and time.");
const ist = (v: string) => new Date(`${v}:00+05:30`);

export async function setTourTimesAction(input: unknown) {
  return run(
    z.object({ tourId: z.string(), startedAt: clock, endedAt: clock.nullable(), reason: z.string().max(500) }),
    input,
    (actor, d) =>
      money.setTourTimes(actor, {
        tourId: d.tourId,
        startedAt: ist(d.startedAt),
        endedAt: d.endedAt ? ist(d.endedAt) : null,
        reason: d.reason,
      }),
    true,
  );
}

export async function setTourNightAction(input: unknown) {
  return run(
    z.object({
      tourId: z.string(),
      night: day,
      type: z.enum(["hotel", "train", "bus", "other"]),
      hotelName: z.string().max(200).nullable().optional(),
      city: z.string().max(120).nullable().optional(),
      exceptionReason: z.string().max(500).nullable().optional(),
    }),
    input,
    (actor, d) => money.setTourNight(actor, d, true),
    true,
  );
}

export async function decideTourClaimAction(input: unknown) {
  return run(
    z.object({
      expenseId: z.string(),
      decision: z.enum(["approved", "partially_approved", "rejected"]),
      approvedAmountPaise: amount.optional().transform((v) => v ?? undefined),
      note: z.string().max(500).optional(),
      exceptionReason: z.string().max(500).optional(),
    }),
    input,
    money.decideTourClaim,
    true,
  );
}

export async function approveTourClaimAction(tourId: string) {
  return run(z.string().min(1), tourId, money.approveTourClaim, true);
}

export async function decideTourAdvanceAction(input: unknown) {
  return run(
    z.object({
      advanceId: z.string(),
      approve: z.boolean(),
      amountPaise: z.number().int().positive().max(100_000_000).optional(),
      note: z.string().max(500).optional(),
    }),
    input,
    money.decideTourAdvance,
    true,
  );
}
