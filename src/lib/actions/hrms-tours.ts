"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { requireUser } from "@/lib/auth";
import { holdsScreen, hrmsContext } from "@/lib/hrms/access";
import { hrmsScreenBySlug } from "@/lib/hrms/registry";
import * as service from "@/lib/hrms/services/tour-scheduler";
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
    if (writes && result.ok) revalidatePath("/hrms/tours");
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
