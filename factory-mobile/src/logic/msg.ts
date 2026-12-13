/** Something said to the worker on the screen they are on, and how it should look. */
export type Tone = "warn" | "bad" | "ok" | "info";
export type Msg = { t: string; tone: Tone };
export const msg = (t: string, tone: Tone = "info"): Msg => ({ t, tone });
