import Link from "next/link";
import { cx } from "@/components/ui/primitives";
import { calendarDate } from "@/lib/business-date";
import { clock, money, shortDate } from "@/lib/format";
import { expenseCategoryNames, tallyAccounts, tallyLedgerPurposes, tallyMoneyCompanies, tallyMovements } from "@/lib/services/tally-read-service";
import { isLedgerKind, LEDGER_KINDS, movementTotals, needsPurpose, type LedgerKind, type Purpose } from "@/lib/tally/ledger-map";
import { LedgerPurposes } from "./ledger-purposes";

/* ---------------------------------------------------------------------------
 * MONEY IN AND OUT, and WHAT LEDGERS ARE FOR — Tally's bank and cash, line by
 * line, named in Mahek's own expense categories. Read from the stored copy;
 * nothing here makes an expense or a payment. See "Money in and out" in
 * docs/agents/tally.md.
 * ------------------------------------------------------------------------- */

type Params = Record<string, string | undefined>;
const SHOW = 300;
const th = "border-b border-line bg-[#fafbfc] px-3 py-[9px] text-left text-[11px] font-bold tracking-[0.06em] whitespace-nowrap text-muted uppercase";
const td = "border-b border-divider px-3 py-2 text-[12.8px] whitespace-nowrap text-body";
const num = "text-right tabular-nums";
const input = "h-8 rounded-[8px] border border-line px-2.5 text-[12.5px] outline-none placeholder:text-faint focus:border-brand";
const day = (s: string | undefined) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);

/** Which company, said as chips — nothing to choose with only one. */
async function pickCompany(p: Params, view: string) {
  const companies = await tallyMoneyCompanies();
  const at = companies.find((c) => c.company === p.company) ?? companies[0] ?? null;
  const chips =
    companies.length > 1 ? (
      <div className="mb-3 flex flex-wrap gap-2">
        {companies.map((c) => (
          <Link
            key={c.company}
            href={`/accounts/tally?${new URLSearchParams({ view, company: c.company })}`}
            className={cx(
              "rounded-full border px-3 py-1 text-[12.5px] font-[650] no-underline hover:no-underline",
              c.company === at?.company ? "border-brand bg-[#f3f1ff] text-brand-deep" : "border-line bg-surface text-muted hover:text-ink",
            )}
          >
            {c.company}
          </Link>
        ))}
      </div>
    ) : null;
  return { at, chips };
}

const NotYet = () => (
  <div className="rounded-[12px] border border-line bg-surface px-5 py-6 text-[13px] text-body">
    <b className="text-ink">Bank and cash entries have not been read yet.</b> They come with the next read of Tally, while an office PC is on with Tally open.
  </div>
);

export async function MoneyInAndOut({ p, seesBalances }: { p: Params; seesBalances: boolean }) {
  const { at, chips } = await pickCompany(p, "money");
  if (!at?.linesReadAt)
    return (
      <>
        {chips}
        {at?.linesError ? <div className="mb-3 rounded-[12px] border border-danger bg-danger-soft/40 px-4 py-3 text-[13px] text-body">Tally was asked and refused: {at.linesError}</div> : null}
        <NotYet />
      </>
    );

  const today = calendarDate(new Date());
  const from = day(p.from) ?? `${today.slice(0, 7)}-01`;
  const to = day(p.to) ?? today;
  const [all, accounts, subs] = await Promise.all([tallyMovements(at.company, from, to), tallyAccounts(at.company), expenseCategoryNames()]);
  const subName = new Map(subs.map((s) => [s.code, s]));
  const kind: LedgerKind | null = p.kind && isLedgerKind(p.kind) ? p.kind : null;
  const q = (p.q ?? "").trim().toUpperCase();
  const rows = all.filter(
    (m) =>
      (!p.account || m.account === p.account) &&
      (!kind || (kind === "unknown" ? needsPurpose(m) : m.other.some((o) => o.kind === kind))) &&
      (!q || [m.narration, m.reference, m.voucher.number, ...m.other.map((o) => o.ledger)].some((s) => s?.toUpperCase().includes(q))),
  );
  const totals = movementTotals(rows);
  const waiting = all.filter(needsPurpose).length;

  const say = (o: Purpose) => {
    const s = o.subcategory ? subName.get(o.subcategory) : null;
    return s ? `${s.category} › ${s.name}` : o.kind === "expense" ? "Expense, not sorted yet" : LEDGER_KINDS[o.kind];
  };
  const link = (over: Params) => {
    const u = new URLSearchParams();
    for (const [k, v] of Object.entries({ view: "money", company: at.company, from, to, account: p.account, kind: p.kind, q: p.q, ...over })) if (v) u.set(k, v);
    return `/accounts/tally?${u}`;
  };

  return (
    <>
      {chips}
      <div className="mb-3 text-[12.5px] text-muted">
        {at.company} · entries read {calendarDate(at.linesReadAt) === today ? "today" : shortDate(at.linesReadAt)}, {clock(at.linesReadAt)}. These are entries made in Tally; they do not show the money has cleared the bank.
        {at.linesError ? <b className="ml-1 text-danger">{at.linesError}.</b> : null}
      </div>

      {seesBalances && accounts.length ? (
        <div className="mb-3.5 flex flex-wrap gap-2.5">
          {accounts.map((a) => (
            <Link
              key={a.guid}
              href={link({ account: p.account === a.name ? undefined : a.name })}
              className={cx("min-w-[190px] rounded-[12px] border bg-surface px-4 py-3 no-underline hover:bg-[#f7f9fc] hover:no-underline", p.account === a.name ? "border-brand" : "border-line")}
            >
              <div className="text-[11.5px] font-semibold text-muted">{a.name}</div>
              <div className="text-[17px] font-[750] text-heading tabular-nums">
                {a.closingPaise < 0 ? "−" : ""}
                {money(Math.abs(a.closingPaise))}
              </div>
              <div className={cx("text-[11.5px]", a.diffPaise ? "text-danger" : "text-success")}>
                {a.diffPaise ? `${money(Math.abs(a.diffPaise))} off from the entries read` : "Entries add up to Tally's balance"}
              </div>
            </Link>
          ))}
        </div>
      ) : null}

      <div className="mb-3.5 flex overflow-hidden rounded-[12px] border border-line bg-surface">
        {(
          [
            ["Money in", money(totals.inPaise), null],
            ["Money out", money(totals.outPaise), null],
            ["Between our own accounts", money(totals.transferPaise), null],
            ["Purpose not known", waiting.toLocaleString("en-IN"), link({ kind: kind === "unknown" ? undefined : "unknown" })],
          ] as Array<[string, string, string | null]>
        ).map(([label, value, href], i) => {
          const body = (
            <>
              <div className="text-[11.5px] font-semibold text-muted">{label}</div>
              <div className="text-[19px] font-[750] text-heading tabular-nums">{value}</div>
            </>
          );
          const cls = cx("flex-1 px-4 py-3", i < 3 && "border-r border-divider");
          return href ? (
            <Link key={label} href={href} className={cx(cls, "no-underline hover:bg-[#f7f9fc] hover:no-underline", kind === "unknown" && "bg-[#f3f1ff]")}>
              {body}
            </Link>
          ) : (
            <div key={label} className={cls}>
              {body}
            </div>
          );
        })}
      </div>

      <div className="overflow-x-auto rounded-[12px] border border-line bg-surface">
        <form className="flex flex-wrap items-center gap-2 border-b border-divider px-3 py-2.5" action="/accounts/tally">
          <input type="hidden" name="view" value="money" />
          <input type="hidden" name="company" value={at.company} />
          <input type="date" name="from" defaultValue={from} className={input} aria-label="From" />
          <input type="date" name="to" defaultValue={to} className={input} aria-label="To" />
          <select name="account" defaultValue={p.account ?? ""} className={input} aria-label="Account">
            <option value="">Every account</option>
            {accounts.map((a) => (
              <option key={a.guid}>{a.name}</option>
            ))}
          </select>
          <select name="kind" defaultValue={kind ?? ""} className={input} aria-label="What for">
            <option value="">Everything</option>
            {(Object.keys(LEDGER_KINDS) as LedgerKind[]).map((k) => (
              <option key={k} value={k}>
                {k === "money" ? "Between our own accounts" : k === "unknown" ? "Purpose not known" : LEDGER_KINDS[k]}
              </option>
            ))}
          </select>
          <input name="q" defaultValue={p.q ?? ""} placeholder="Name, note or reference…" className={cx(input, "w-[220px]")} />
          <button type="submit" className="h-8 rounded-[8px] border border-brand bg-brand px-3 text-[12.5px] font-[650] text-white">
            Show
          </button>
          <span className="ml-auto text-[12px] text-muted tabular-nums">{rows.length.toLocaleString("en-IN")} entries</span>
        </form>
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={th}>Date</th>
              <th className={th}>Account</th>
              <th className={th}>Paid to / received from</th>
              <th className={th}>What for</th>
              <th className={th}>Reference</th>
              <th className={cx(th, "text-right")}>In</th>
              <th className={cx(th, "text-right")}>Out</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, SHOW).map((m) => (
              <tr key={m.key} className="align-top">
                <td className={td}>
                  {shortDate(m.voucher.date)}
                  <div className="text-[11.5px] text-muted">
                    {m.voucher.type}
                    {m.voucher.number ? ` ${m.voucher.number}` : ""}
                  </div>
                </td>
                <td className={td}>{m.account}</td>
                <td className={cx(td, "max-w-[300px] overflow-hidden text-ellipsis")} title={m.narration ?? undefined}>
                  {m.other.slice(0, 4).map((o, i) => (
                    <div key={i} className="overflow-hidden text-ellipsis">
                      <b className="font-[650] text-ink">{o.ledger}</b>
                      {m.other.length > 1 ? <span className="text-muted tabular-nums"> {money(Math.abs(o.paise))}</span> : null}
                    </div>
                  ))}
                  {m.other.length > 4 ? <div className="text-[11.5px] text-muted">and {m.other.length - 4} more</div> : null}
                  {m.other.length === 0 ? <span className="text-muted">—</span> : null}
                  {m.narration ? <div className="overflow-hidden text-[11.5px] text-ellipsis text-muted">{m.narration}</div> : null}
                </td>
                <td className={td}>
                  {m.other.slice(0, 4).map((o, i) => (
                    <div key={i} className={cx((o.kind === "unknown" || (o.kind === "expense" && !o.subcategory)) && "text-warn")}>
                      {o.kind === "money" ? "Between our own accounts" : say(o)}
                    </div>
                  ))}
                </td>
                <td className={cx(td, "font-mono text-[12px]")}>
                  {m.reference ?? "—"}
                  {m.clearedOn ? <div className="font-sans text-[11.5px] text-success">Cleared {shortDate(m.clearedOn)}</div> : null}
                </td>
                <td className={cx(td, num, "text-success")}>{m.paise > 0 ? money(m.paise) : ""}</td>
                <td className={cx(td, num)}>{m.paise < 0 ? money(-m.paise) : ""}</td>
              </tr>
            ))}
            {rows.length === 0 ? (
              <tr>
                <td className={cx(td, "py-6 text-center text-muted")} colSpan={7}>
                  Nothing between {shortDate(from)} and {shortDate(to)}.
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        {rows.length > SHOW ? <div className="px-3 py-2.5 text-[12px] text-muted">Showing the newest {SHOW}. Narrow by dates, account or search.</div> : null}
      </div>
    </>
  );
}

export async function WhatLedgersAreFor({ p, canConfirm }: { p: Params; canConfirm: boolean }) {
  const { at, chips } = await pickCompany(p, "ledgers");
  if (!at) return <NotYet />;
  const [ledgers, subs] = await Promise.all([tallyLedgerPurposes(at.company), expenseCategoryNames()]);
  return (
    <>
      {chips}
      <LedgerPurposes
        key={at.company}
        company={at.company}
        canConfirm={canConfirm}
        subs={subs}
        rows={ledgers.map((l) => ({
          guid: l.guid,
          name: l.name,
          group: l.parent,
          payments: l.payments,
          kind: l.role.kind,
          subcategory: l.role.subcategory,
          confirmed: l.confirmed ? `${l.confirmed.by ?? "Somebody"}, ${shortDate(l.confirmed.at)}` : null,
        }))}
      />
    </>
  );
}
