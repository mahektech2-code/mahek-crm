import type { Metadata } from "next";
import Image from "next/image";
import { notFound } from "next/navigation";
import { Icon } from "@/components/shell/icons";
import { APP_TIMEZONE } from "@/lib/business-date";
import { cancelledOrder, publicOrderTracking, type OrderTrackingView } from "@/lib/erp/order-tracking";
import { daysTaken, longDay, shortDay } from "@/lib/erp/engines/order-tracking";
import { RatingCard } from "./rating-card";

/**
 * THE CUSTOMER'S ORDER TRACKING PAGE — the link in the order confirmation and
 * every message after it. No sign-in: the token is the key. It shows the order,
 * where it is, what has happened with the time of each step, and the invoice
 * and LR once they exist — never prices on the page, call notes, staff names
 * or an internal hold note, because a WhatsApp link gets forwarded. Sections: header →
 * current status card → transport → journey → products → documents.
 */
export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Track your order · Mahek Marketing India", robots: { index: false, follow: false } };

const WHEN = new Intl.DateTimeFormat("en-IN", { timeZone: APP_TIMEZONE, day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true });
const WHEN_SHORT = new Intl.DateTimeFormat("en-IN", { timeZone: APP_TIMEZONE, day: "numeric", month: "short", hour: "numeric", minute: "2-digit", hour12: true });
const when = (iso: string | null) => (iso ? WHEN.format(new Date(iso)).replace(/\b(am|pm)\b/, (m) => m.toUpperCase()) : "");
const whenShort = (iso: string | null) => (iso ? WHEN_SHORT.format(new Date(iso)).replace(/\b(am|pm)\b/, (m) => m.toUpperCase()) : "");
const day = (d: string | null) => (d ? longDay(d) : "");
const DAY_SHORT = new Intl.DateTimeFormat("en-IN", { timeZone: APP_TIMEZONE, weekday: "short", day: "numeric", month: "short" });
const dayShort = (iso: string) => DAY_SHORT.format(new Date(iso));

export default async function OrderTrackingPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const v = await publicOrderTracking(token);
  if (!v) {
    const gone = await cancelledOrder(token);
    if (!gone) notFound();
    return <Cancelled {...gone} />;
  }
  return <TrackView v={v} />;
}

function Cancelled({ orderNo, sent }: { orderNo: number; sent: boolean }) {
  return (
    <main className="grid min-h-screen place-items-center bg-canvas px-5">
      <section className="grid max-w-[420px] justify-items-center gap-2 text-center">
        <Image src="/brand/mahek-logo.png" alt="Mahek Marketing India" width={56} height={56} className="rounded-full" />
        <h1 className="text-xl font-semibold text-ink">{sent ? `The invoice for order ${orderNo} was cancelled` : `Order ${orderNo} was cancelled`}</h1>
        <p className="text-sm text-body">Questions? Reply to our WhatsApp message.</p>
      </section>
    </main>
  );
}

function TrackView({ v }: { v: OrderTrackingView }) {
  return (
    <main className="min-h-screen bg-canvas">
      <header className="bg-ink px-5 pt-6 pb-5 text-white">
        <div className="mx-auto max-w-[560px]">
          <div className="flex items-center gap-3">
            <Image src="/brand/mahek-logo.png" alt="" width={48} height={48} className="rounded-full bg-surface p-0.5" />
            <div className="text-xl leading-tight font-semibold uppercase">Mahek Marketing India</div>
          </div>
          <h1 className="mt-3 text-base leading-tight font-semibold tabular-nums">
            Order {v.orderNo}
            {v.billNo ? <span className="font-normal text-white/80"> | Bill No. {v.billNo}</span> : null}
          </h1>
          <div className="mt-1 text-sm text-white/80">
            {v.billingParty} · placed {day(v.orderDate)}
          </div>
        </div>
      </header>

      <div className="mx-auto grid max-w-[560px] gap-3 px-4 py-4">
        {v.delivery ? <DeliveryTimes d={v.delivery} /> : null}
        <CurrentStatus v={v} />
        {v.rating ? (
          <RatingCard
            /* A save re-reads the page; the key starts the card again from what was stored. */
            key={`${v.rating.mode}|${v.rating.stars}|${v.rating.reasons.join(",")}|${v.rating.comment}`}
            token={v.token}
            rating={v.rating}
            until={v.rating.editableUntil ? when(v.rating.editableUntil) : null}
            ratedOn={v.rating.ratedOn ? longDay(v.rating.ratedOn) : null}
          />
        ) : null}
        <Transport v={v} />

        <section className="rounded-card border border-line bg-surface px-4 py-3">
          <ol className="grid">
            {v.entries.map((e, i) => {
              const dot =
                e.type === "hold"
                  ? "bg-danger"
                  : e.type === "resolved" || e.type === "received"
                    ? "bg-success"
                    : e.state === "done"
                      ? "bg-success"
                      : e.state === "current"
                        ? "bg-warn"
                        : "bg-line";
              const strong = e.type === "hold" || (e.type === "step" && e.state === "current");
              const pending = e.type === "step" && e.state === "pending";
              return (
                <li key={i} className="grid grid-cols-[14px_1fr] gap-3 py-2">
                  <span aria-hidden className={`mt-1 h-3 w-3 rounded-full ${dot}`} />
                  <div className="min-w-0">
                    <div className={`text-sm leading-snug ${pending ? "text-muted" : "text-ink"} ${strong ? "font-semibold" : ""}`}>
                      {e.label}
                      {pending ? <span className="sr-only"> — pending</span> : null}
                    </div>
                    {e.type !== "received" && e.words && !(pending && !e.optional) ? <div className="text-xs text-body">{e.words}</div> : null}
                    {e.type === "step" && e.step === "in_transit" && !pending ? <Route v={v} /> : null}
                    {e.at ? <div className="text-xs text-muted">{whenShort(e.at)}</div> : null}
                    {"day" in e && e.day !== undefined ? <div className="text-xs text-muted">{e.day ? shortDay(e.day) : "Date not recorded"}</div> : null}
                  </div>
                </li>
              );
            })}
            {v.folded ? (
              <li className="grid grid-cols-[14px_1fr] gap-3 py-2">
                <span aria-hidden className="mt-1 h-3 w-3 rounded-full bg-line" />
                <div className="text-sm text-muted">Dispatched, delivered</div>
              </li>
            ) : null}
          </ol>
          {v.unreported.length ? <p className="mt-1 text-xs text-muted">The transporter did not report {v.unreported.map((s) => `“${s}”`).join(" or ")}.</p> : null}
        </section>

        <section className="rounded-card border border-line bg-surface px-4 py-3">
          <Products v={v} />
        </section>

        {v.pickup ? (
          <section role="status" className="grid gap-1 rounded-card border border-success-soft bg-success-soft px-4 py-3">
            <h2 className="text-base font-semibold text-success">Ready for you to collect</h2>
            <p className="text-sm text-ink">
              Collect from <span className="font-semibold">{v.pickup.point}</span>
              {v.transporter ? ` (${v.transporter})` : ""}.
            </p>
            {v.pickup.contact ? <p className="text-sm text-ink">Ask for: {v.pickup.contact}</p> : null}
            <p className="text-xs text-body">Please carry the LR number{v.lrNo ? ` — ${v.lrNo}` : ""} — the office asks for it.</p>
          </section>
        ) : null}

        {v.documents.invoice.available || v.documents.lr.available ? (
          <section className="rounded-card border border-line bg-surface px-4 py-3">
            <h2 className="mb-1 text-sm font-semibold text-ink">Documents</h2>
            <Doc token={v.token} kind="invoice" doc={v.documents.invoice} />
            <Doc token={v.token} kind="lr" doc={v.documents.lr} />
          </section>
        ) : null}

        <p className="text-xs text-muted">Updates on this page are entered by our team. It does not show the vehicle&apos;s live location. Questions? Reply to our WhatsApp message.</p>
      </div>
    </main>
  );
}

/** A delivered order: when it was received, when it arrived, and the calendar days between. */
function DeliveryTimes({ d }: { d: NonNullable<OrderTrackingView["delivery"]> }) {
  return (
    <section aria-label="Delivery time" className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 rounded-card border border-line bg-surface px-4 py-3">
      <div>
        <div className="text-xs text-muted">Order received</div>
        <div className="text-base font-semibold text-ink tabular-nums">{shortDay(d.receivedOn)}</div>
      </div>
      <span className={`rounded-full px-3 py-1 text-xs font-bold whitespace-nowrap ${d.days === null ? "bg-divider text-muted" : "bg-success-soft text-success"}`}>{d.days === null ? "Delivered" : daysTaken(d.days)}</span>
      <div className="text-right">
        <div className="text-xs text-muted">Delivered</div>
        <div className="text-base font-semibold text-ink tabular-nums">{d.deliveredOn ? shortDay(d.deliveredOn) : "Date not recorded"}</div>
      </div>
    </section>
  );
}

/** Where the order stands, above everything: readable without the timeline. */
function CurrentStatus({ v }: { v: OrderTrackingView }) {
  const c = v.card;
  const tone = v.status.delivered ? "bg-success-soft text-success" : "bg-warn-soft text-warn-ink";
  return (
    <section role="status" className="grid grid-cols-[44px_1fr] gap-3 rounded-card border border-line bg-surface px-4 py-4">
      <span aria-hidden className={`flex h-11 w-11 items-center justify-center rounded-full ${tone}`}>
        <Icon name={c.icon} size={24} />
      </span>
      <div className="min-w-0">
        <h2 className="text-lg leading-6 font-semibold text-ink">{c.heading}</h2>
        {c.text ? <p className="mt-1 text-sm text-body">{c.text}</p> : null}
        {c.notice ? <p className="mt-1 text-sm text-warn-ink">{c.notice}</p> : null}
        {c.expectedOn ? (
          <p className="mt-2 text-sm font-semibold text-ink">
            Expected {v.pickup ? "ready to collect" : "Delivery"}: {day(c.expectedOn)}
          </p>
        ) : null}
        {c.revisedOn ? <p className="text-sm text-ink">Revised Expected Delivery: {day(c.revisedOn)}</p> : null}
        {c.delayedDays ? (
          <p className="mt-1 text-sm font-semibold text-danger">
            Delivery Delayed — {c.delayedDays} {c.delayedDays === 1 ? "Day" : "Days"}
          </p>
        ) : null}
      </div>
    </section>
  );
}

/** Who is carrying it and where it has got to — only what Logistics recorded, and nothing before it leaves us. */
function Transport({ v }: { v: OrderTrackingView }) {
  if (!v.transporter && !v.route.length && !v.destination) return null;
  const reached = v.route.filter((r) => !r.from).at(-1);
  const blocks = [
    ["Transporter", v.transporter],
    ["LR No.", v.lrNo],
    ["Reached", reached?.city ?? null],
    ["Going To", v.destination],
  ].filter((b): b is [string, string] => !!b[1]);
  if (!blocks.length) return null;
  return (
    <section className="rounded-card border border-line bg-surface px-4 py-3">
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2 sm:grid-cols-4">
        {blocks.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted">{label}</dt>
            <dd className="text-sm font-semibold break-words text-ink">{value}</dd>
          </div>
        ))}
      </dl>
      {v.status.lastUpdated ? <p className="mt-2 text-xs text-muted">Last updated {when(v.status.lastUpdated)}</p> : null}
    </section>
  );
}

/** The cities the goods have passed, under In Transit on the timeline. */
function Route({ v }: { v: OrderTrackingView }) {
  if (!v.route.length && !v.destination) return null;
  return (
    <ul className="mt-0.5 text-xs text-body">
      {v.route.map((r) => (
        <li key={`${r.at}${r.city}`}>
          {r.from ? `Dispatched from ${r.city}` : `Reached ${r.city}`} — {dayShort(r.at)}
        </li>
      ))}
      {v.destination ? <li className="text-muted">Going to {v.destination}</li> : null}
    </ul>
  );
}

function Products({ v }: { v: OrderTrackingView }) {
  return (
    <>
      <table className="w-full text-sm">
        <thead className="sr-only">
          <tr>
            <th>Product</th>
            <th>Quantity</th>
          </tr>
        </thead>
        <tbody>
          {v.products.map((p, i) => (
            <tr key={i} className="border-t border-divider first:border-t-0">
              <td className="py-2 pr-3 align-top">
                <div className="text-ink">{p.name}</div>
              </td>
              <td className="py-2 text-right align-top whitespace-nowrap">
                <div className="text-ink tabular-nums">
                  {p.qty} {p.unit}
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="mt-2 text-xs text-muted">Delivering to {v.deliverTo}</p>
    </>
  );
}

function Doc({ token, kind, doc }: { token: string; kind: "invoice" | "lr"; doc: { available: boolean; label: string; detail: string | null } }) {
  return (
    <div className="grid grid-cols-[34px_1fr_auto] items-center gap-3 border-t border-divider py-2.5 first-of-type:border-t-0">
      <span aria-hidden className={`flex h-10 w-[34px] items-center justify-center rounded-sm border text-2xs font-bold ${doc.available ? "border-brand-softer bg-brand-soft text-brand" : "border-line bg-canvas text-muted"}`}>
        {kind === "lr" ? "LR" : "PDF"}
      </span>
      <div className="min-w-0">
        <div className="text-sm font-medium text-ink">{doc.label}</div>
        <div className="text-xs text-muted">{doc.detail ?? (doc.available ? "" : "Will appear here when available")}</div>
      </div>
      {doc.available ? (
        <a href={`/t/${token}/doc/${kind}`} target="_blank" rel="noreferrer" className="rounded-control border border-line bg-surface px-3 py-1.5 text-sm font-semibold text-ink hover:bg-canvas">
          View
        </a>
      ) : (
        <span />
      )}
    </div>
  );
}
