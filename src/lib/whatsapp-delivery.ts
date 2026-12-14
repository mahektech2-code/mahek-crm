/* ---------------------------------------------------------------------------
 * How a WhatsApp message leaves MahekOne — the rules, and nothing that does I/O.
 *
 * PURE AND CLIENT-SAFE, like `account-types` and `customer-health` beside it,
 * because the screens that draw "Send" or "Copy" and the service that actually
 * sends have to agree about which one a message gets, and a second copy of the
 * rule typed into a screen drifts within a release.
 *
 * TWO ROUTES, AND THE MANUAL ONE NEVER GOES AWAY. The API route is an
 * improvement on copy-paste-confirm, not a replacement for it: a group cannot
 * be reached through the API at all, an edited message is no longer the text
 * Meta approved, and the whole service is off until the founder switches it
 * on. Every one of those falls back to the manual flow with the reason said,
 * so a telecaller is never left with a message and no way to send it.
 * ------------------------------------------------------------------------- */

export type DeliveryInput = {
  /** The founder's switch. Off means nothing goes through the API, whatever else is true. */
  serviceOn: boolean;
  /** Whether a Wati key is configured at all. */
  hasToken: boolean;
  destKind: "personal" | "group";
  /** The approved Wati template this CRM template is sent as, if anybody linked one. */
  watiTemplateName: string | null | undefined;
  /** A body the telecaller rewrote is not the text Meta approved. */
  edited: boolean;
};

export type DeliveryRoute =
  | { via: "api" }
  | { via: "manual"; why: string };

export function deliveryRoute(input: DeliveryInput): DeliveryRoute {
  if (!input.serviceOn) {
    return { via: "manual", why: "WhatsApp sending is switched off in HQ." };
  }
  if (!input.hasToken) {
    return { via: "manual", why: "No Wati key is configured, so nothing can go through the API." };
  }
  if (input.destKind === "group") {
    return { via: "manual", why: "A customer group cannot be reached through the API — paste it into the group." };
  }
  if (!input.watiTemplateName) {
    return { via: "manual", why: "This template is not linked to an approved Wati template yet." };
  }
  if (input.edited) {
    return { via: "manual", why: "An edited message is no longer the approved wording, so it goes the manual way." };
  }
  return { via: "api" };
}

/**
 * A number as WhatsApp wants it: country code, digits only, no plus. Null for
 * anything that is not recognisably an Indian mobile — sending to a guess is
 * how a payment reminder reaches a stranger.
 */
export function waNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 11 && d.startsWith("0")) d = d.slice(1);
  if (d.length === 10) d = `91${d}`;
  if (d.length !== 12 || !d.startsWith("91")) return null;
  // Indian mobiles start 6–9. A landline cannot receive WhatsApp.
  if (!/^91[6-9]\d{9}$/.test(d)) return null;
  return d;
}

/**
 * Wati's own parameter names mapped onto MahekOne's merge fields.
 *
 * A template written in Wati with `{{customer}}` and `{{outstanding}}` needs no
 * mapping at all — the names are the same. `name` is the one alias, because it
 * is the variable Wati itself suggests for the contact's name and somebody
 * writing a template there will reach for it first.
 */
const ALIASES: Record<string, string> = { name: "customer" };

export type ParamResolution = {
  params: Array<{ name: string; value: string }>;
  /** Parameters the template needs that this customer has no value for. */
  missing: string[];
  /** Parameters the template needs that MahekOne has no field for at all. */
  unknown: string[];
};

export function resolveWatiParams(
  paramNames: readonly string[],
  values: Record<string, string>,
  knownFields: readonly string[],
): ParamResolution {
  const params: Array<{ name: string; value: string }> = [];
  const missing: string[] = [];
  const unknown: string[] = [];
  for (const name of paramNames) {
    const field = ALIASES[name] ?? name;
    if (!knownFields.includes(field)) {
      unknown.push(name);
      continue;
    }
    const value = flattenForTemplate(values[field] ?? "");
    if (!value) missing.push(name);
    else params.push({ name, value });
  }
  return { params, missing, unknown };
}

/**
 * A template parameter may not carry a newline, a tab or four spaces in a row —
 * Meta refuses the whole message. `{{bills_list}}` is one bill per line, so it
 * is joined with a separator a reader can still follow.
 */
export function flattenForTemplate(value: string): string {
  return value
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" | ")
    .replace(/\t/g, " ")
    .replace(/ {4,}/g, "   ");
}

/* ------------------------------------------------------------ the webhooks */

/**
 * A status event names our message by `localMessageId` when we sent a template,
 * and only by WhatsApp's id (`providerRef`) when it was a free-text session
 * reply — at least one of the two is always present.
 */
export type WatiEvent =
  | { kind: "sent" | "delivered" | "read"; localMessageId: string | null; providerRef: string | null; waId: string | null }
  | { kind: "failed"; localMessageId: string | null; providerRef: string | null; waId: string | null; reason: string }
  | {
      kind: "reply";
      providerMessageId: string;
      waId: string;
      senderName: string | null;
      text: string;
      /** What they sent when it was not words, and Wati's path to the file. */
      media: ReplyMedia | null;
    }
  | { kind: "ignored"; why: string };

const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;

/* ------------------------------------------------------------ their files */

export type MediaType = "image" | "document" | "video" | "audio" | "sticker";
export type ReplyMedia = { type: MediaType; path: string };

/** WhatsApp's message types that carry a file, and the kind each is kept as. */
const MEDIA_TYPES: Record<string, MediaType> = {
  image: "image",
  document: "document",
  video: "video",
  audio: "audio",
  voice: "audio",
  ptt: "audio",
  sticker: "sticker",
};

/** The words a file is shown with where there is no caption — a list preview, a search. */
export const MEDIA_LABEL: Record<MediaType, string> = {
  image: "Photo",
  document: "Document",
  video: "Video",
  audio: "Voice note",
  sticker: "Sticker",
};

/**
 * Wati's path to a file, from whatever `data` carries.
 *
 * It is a bare path in the message history (`data/images/<uuid>.jpg`) and may
 * be a full `showFile?fileName=…` address on the webhook. Only the path is
 * kept, and only one of Wati's own shape: it is later handed back to Wati to
 * fetch the bytes, so a value that is anything else — another host, a `..` —
 * is refused here rather than trusted there.
 */
export function watiMediaPath(data: unknown): string | null {
  let value = str(data);
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).searchParams.get("fileName") ?? "";
    } catch {
      return null;
    }
  }
  value = value.replace(/^\/+/, "");
  return /^data\/[a-z]+\/[A-Za-z0-9._-]+$/.test(value) && !value.includes("..") ? value : null;
}

/** The kind of file a WhatsApp message type carries, or null for words. */
export function mediaKind(type: unknown): MediaType | null {
  return MEDIA_TYPES[(str(type) ?? "").toLowerCase()] ?? null;
}

/** A message's file, if it carries one. */
export function replyMedia(type: unknown, data: unknown): ReplyMedia | null {
  const kind = mediaKind(type);
  const path = kind ? watiMediaPath(data) : null;
  return kind && path ? { type: kind, path } : null;
}

/**
 * The text a message is shown with. Rows written before files were kept read
 * "[image]"; those, and a file sent with no caption, are given the file's own
 * word rather than a bracketed type.
 */
export function replyText(text: string, mediaType: string | null): string {
  const placeholder = /^\[(\w+)\]$/.exec(text.trim());
  const kind = (mediaType ?? (placeholder ? MEDIA_TYPES[placeholder[1].toLowerCase()] : null)) as MediaType | null;
  if (kind && (!text.trim() || placeholder)) return MEDIA_LABEL[kind] ?? text;
  return text;
}

const digitsOnly = (v: string | null): string | null => {
  const d = (v ?? "").replace(/\D/g, "");
  return d.length >= 10 ? d : null;
};

/**
 * The number inside WhatsApp's message id. A `wamid.` is base64 of a small
 * binary record that opens with the recipient's number as text
 * ("wamid.HBgMOTE5…" decodes to 91…), so a status event that names no
 * number still says whose message it was. Null when it does not decode to one.
 */
export function numberFromWamid(wamid: string | null | undefined): string | null {
  if (!wamid?.startsWith("wamid.")) return null;
  try {
    const raw = atob(wamid.slice(6));
    return raw.match(/\d{10,15}/)?.[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * One Wati webhook body, read into the only facts MahekOne acts on.
 *
 * Wati names its events with version suffixes (`sentMessageDELIVERED_v2`,
 * `templateMessageSent_v2_bsuid`), so the match is on the stem rather than the
 * exact string: a new suffix is the same event, and refusing it would silently
 * stop delivery ticks the day Wati renamed one.
 */
export function parseWatiEvent(body: unknown): WatiEvent {
  if (!body || typeof body !== "object") return { kind: "ignored", why: "not an object" };
  const b = body as Record<string, unknown>;
  const type = (str(b.eventType) ?? "").toLowerCase();
  const local = str(b.localMessageId);
  const ref = str(b.whatsappMessageId);

  const incoming =
    type === "message" || type.startsWith("message_") || type.startsWith("newcontactmessage");
  if (incoming) {
    // An incoming message. `owner: true` is one WE sent, echoed back.
    if (b.owner === true) return { kind: "ignored", why: "our own message echoed" };
    const waId = str(b.waId);
    const id = ref ?? str(b.id);
    if (!waId || !id) return { kind: "ignored", why: "reply without a sender or id" };
    const media = replyMedia(b.type, b.data);
    const text =
      str(b.text) ??
      str((b.buttonReply as Record<string, unknown> | null)?.text) ??
      str((b.listReply as Record<string, unknown> | null)?.title) ??
      (media ? MEDIA_LABEL[media.type] : `[${str(b.type) ?? "message"}]`);
    return { kind: "reply", providerMessageId: id, waId, senderName: str(b.senderName), text, media };
  }

  // A free-text reply we sent comes back with WhatsApp's id and none of ours;
  // with neither there is nothing to match it to.
  if (!local && !ref) return { kind: "ignored", why: `${type || "unknown"} without a localMessageId` };
  // Whose number the message went to — Wati's field, or failing that the
  // number WhatsApp's own id carries. A template's ticks need it: they arrive
  // without our id (see `linkedLocalId`).
  const waId = digitsOnly(str(b.waId)) ?? numberFromWamid(ref);

  // A reply is also delivered as its own `message` event, which is the one
  // acted on; the "replied" status tick carries nothing that one does not.
  if (type.includes("replied")) return { kind: "ignored", why: "reply tick" };
  if (type.includes("failed")) {
    const detail = [str(b.failedCode), str(b.failedDetail)].filter(Boolean).join(" — ");
    return { kind: "failed", localMessageId: local, providerRef: ref, waId, reason: detail || "Wati reported the message failed." };
  }
  if (type.includes("read")) return { kind: "read", localMessageId: local, providerRef: ref, waId };
  if (type.includes("delivered")) return { kind: "delivered", localMessageId: local, providerRef: ref, waId };
  if (type.includes("sent")) return { kind: "sent", localMessageId: local, providerRef: ref, waId };
  return { kind: "ignored", why: `unhandled event ${type}` };
}

/**
 * Status only moves FORWARD. Webhooks arrive out of order — a read receipt
 * can beat the delivery tick — and a late "delivered" must not demote a
 * message somebody has already read. Failed is the exception: it can land on
 * a message we had recorded as sent, because the send was only ever Wati
 * accepting it, never WhatsApp delivering it.
 */
const RANK: Record<string, number> = { queued: 1, sent: 2, delivered: 3, read: 4 };

export function advancedStatus(
  current: string,
  event: "sent" | "delivered" | "read" | "failed",
): string | null {
  if (event === "failed") {
    return current === "delivered" || current === "read" ? null : "failed";
  }
  if (current === "failed" || current === "cancelled" || current === "sent_manually") return null;
  const from = RANK[current] ?? 0;
  return RANK[event] > from ? event : null;
}
