/** The Factory app's colours. One list: a screen names a colour from here or uses the design's own hex. */
export const C = {
  ink: "#1A1E28",
  ink2: "#3D4453",
  mute: "#6B7385",
  faint: "#9BA3B2",
  grey: "#C2C8D2",
  line: "#DDE1E8",
  line2: "#EDEFF3",
  line3: "#F3F4F7",
  bg: "#F7F8FA",
  white: "#FFFFFF",
  night: "#0E1016",
  violet: "#6835FB",
  violetInk: "#5223E0",
  violetDeep: "#3D14A8",
  violetTint: "#F1ECFF",
  violetTint2: "#F7F4FF",
  violetLine: "#DDD2FF",
  lime: "#C6FF34",
  red: "#B3261E",
  redTint: "#FCECEC",
  redLine: "#F6CFCF",
  green: "#1D7A45",
  greenTint: "#E9F5EE",
  greenLine: "#BFE3CD",
  amber: "#8A5C05",
  amberTint: "#FDF6E7",
  amberLine: "#F9E9C4",
  amberDot: "#B77B08",
} as const;

/** One colour per person, by their place in the roster. */
export const AVATAR = ["#5223E0", "#2B5CBF", "#1D7A45", "#8A5C05", "#B3261E", "#3D4453"];

/** The shadow under a raised surface. `size` is the blur the design asks for. */
export function shadow(color: string, y: number, size: number) {
  return { shadowColor: color, shadowOffset: { width: 0, height: y }, shadowRadius: size / 2, shadowOpacity: 1, elevation: Math.min(12, Math.round(size / 3)) };
}
