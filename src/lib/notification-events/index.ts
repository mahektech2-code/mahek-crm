/* The whole catalogue, one list. Each area keeps its own file so an app's
   events sit beside each other; see `types.ts` for what an event is. */

import { CUSTOMER_EVENTS } from "./customers";
import { ERP_EVENTS } from "./erp";
import { FIELD_EVENTS } from "./field";
import { HIRE_EVENTS } from "./hire";
import { HRMS_EVENTS } from "./hrms";
import { LEAD_EVENTS } from "./leads";
import { LOCKER_EVENTS } from "./locker";
import { ORDER_EVENTS } from "./orders";
import { PLATFORM_EVENTS } from "./platform";
import { PRICE_EVENTS } from "./prices";
import { SALES_EVENTS } from "./sales";
import { STUDIO_EVENTS } from "./studio";
import { TASK_EVENTS } from "./tasks";
import { WEBSITE_EVENTS } from "./website";
import type { NotificationEventDef } from "./types";

export const NOTIFICATION_EVENTS = [
  ...ORDER_EVENTS,
  ...ERP_EVENTS,
  ...CUSTOMER_EVENTS,
  ...LEAD_EVENTS,
  ...FIELD_EVENTS,
  ...SALES_EVENTS,
  ...PRICE_EVENTS,
  ...HRMS_EVENTS,
  ...TASK_EVENTS,
  ...HIRE_EVENTS,
  ...LOCKER_EVENTS,
  ...STUDIO_EVENTS,
  ...WEBSITE_EVENTS,
  ...PLATFORM_EVENTS,
] as const;

type AnyEvent = (typeof NOTIFICATION_EVENTS)[number];
export type EventKey = AnyEvent["key"];
/** The slots one event offers — a typo in a caller is a compile error. */
export type SlotOf<K extends EventKey> = Extract<AnyEvent, { key: K }>["slots"][number]["key"];

const BY_KEY = new Map<string, NotificationEventDef>(NOTIFICATION_EVENTS.map((e) => [e.key, e as NotificationEventDef]));

export function eventByKey(key: string): NotificationEventDef | undefined {
  return BY_KEY.get(key);
}

export * from "./types";
