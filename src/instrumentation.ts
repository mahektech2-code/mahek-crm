/**
 * Runs once when a server starts. It switches on the count of requests to
 * outside services (`lib/integration-usage.ts`), only on the Node runtime —
 * the edge runtime has no diagnostics channel.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { startUsageTracking } = await import("./lib/integration-usage");
  startUsageTracking();
}

/**
 * Every error the server catches — a screen that could not be drawn, a route
 * that threw, a Server Action that failed — kept with the code the person was
 * shown, so Admin Console → Server errors can look it up after a deploy has
 * replaced the container whose console held it (`lib/server-errors.ts`).
 */
export async function onRequestError(
  err: unknown,
  request: { path: string; method: string; headers: Record<string, string | string[] | undefined> },
  context: { routePath?: string; routeType?: string; renderSource?: string },
) {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { recordServerError } = await import("./lib/server-errors");
  await recordServerError(err, request, context);
}
