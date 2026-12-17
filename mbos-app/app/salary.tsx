import React from 'react';
import { Pressable, Text, View } from 'react-native';
import { router, useFocusEffect } from 'expo-router';
import { AppFrame, BackLink, useCameFrom } from '../src/components/shell/AppFrame';
import { Card, T } from '../src/components/ui/primitives';
import { CountUp, Stagger } from '../src/components/ui/motion';
import { color as C, weight, tabular, type as typeScale } from '../src/theme/tokens';
import { dmy, inrFromPaise, plural } from '../src/lib/format';
import { listSalary, type SalaryMonth } from '../src/data/salary';
import { cachedMyHr, loadMyHr, type MyPayslip } from '../src/data/my-hr';
import { payslipShareAvailable, sharePayslip } from '../src/data/payslip-pdf';
import { PillButton } from '../src/components/ui/v3';
import { useStore } from '../src/state/store';
import { GLYPH, Glyph, type GlyphShape } from '../src/components/me/kit';

/**
 * Salary — and now there IS one on this handset.
 *
 * This screen used to render a fully invented payslip, then a stub admitting
 * plainly that no channel carried real figures to it. `salaryFor` on the
 * server is that channel, arriving now. Two things this deliberately still
 * does NOT show, on purpose:
 *
 * **No incentive column.** MahekOne sets no monthly target for a field
 * salesman, so a figure computed from one would be an invention on the one
 * screen where a wrong number is least forgivable.
 *
 * **Reimbursements sit BESIDE the pay, never added to it.** A reimbursement
 * is money owed back for something already spent, not earnings — folding the
 * two into one total would answer a question nobody asked with a number that
 * looks like an answer to a different one.
 *
 * **The pay is the HR record's, said ONCE.** The office sends the employee
 * master's current figure against both months, and this drew it under each as
 * that month's "Net salary" — including the month still being worked, which
 * nobody has been paid for. It is one figure, the salary as HR holds it today,
 * and the months below it carry only what is genuinely per month.
 */
const monthName = (period: string) =>
  new Date(period + 'T00:00:00').toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });

export default function SalaryScreen() {
  const back = useCameFrom('more');
  const notify = useStore((s) => s.notify);
  const [months, setMonths] = React.useState<SalaryMonth[] | null>(null);
  /* Paid payslips, newest first — HRMS's own, read online, the last answer kept. */
  const [slips, setSlips] = React.useState<MyPayslip[]>(cachedMyHr()?.payslips ?? (cachedMyHr()?.payslip ? [cachedMyHr()!.payslip!] : []));
  const [bank, setBank] = React.useState<string | null>(cachedMyHr()?.bank ?? null);
  const [shown, setShown] = React.useState<string | null>(null);
  const [saving, setSaving] = React.useState(false);

  useFocusEffect(
    React.useCallback(() => {
      let live = true;
      void listSalary().then((rows) => {
        if (live) setMonths(rows);
      });
      void loadMyHr().then((r) => {
        if (!live || !r.me) return;
        setSlips(r.me.payslips ?? (r.me.payslip ? [r.me.payslip] : []));
        setBank(r.me.bank ?? null);
      });
      return () => {
        live = false;
      };
    }, []),
  );

  const slip = slips.find((p) => p.month === shown) ?? slips[0] ?? null;
  const tabs = slips.slice(0, 3).reverse();
  const current = months?.[0] ?? null;
  const hasFigures = current && (current.netSalaryPaise != null || current.employeeCode != null);

  const savePdf = async () => {
    if (!slip || saving) return;
    setSaving(true);
    try {
      const r = await sharePayslip(slip.id, monthName(slip.month + '-01'));
      if (!r.ok) notify(r.reason, 'error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <AppFrame
      title="Payslips"
      activeTab={null}
      onBack={back.go}
      hero={
        tabs.length > 1 ? (
          <View style={{ flexDirection: 'row', gap: 6, marginTop: 10 }}>
            {tabs.map((p) => {
              const on = p.month === slip?.month;
              return (
                <Pressable
                  key={p.month}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: on }}
                  onPress={() => setShown(p.month)}
                  style={{ height: 34, paddingHorizontal: 14, borderRadius: 17, justifyContent: 'center', backgroundColor: on ? C.navy : C.surface }}>
                  <T style={[{ fontSize: 13, color: on ? C.lime : C.lavenderInk }, weight(700)]}>
                    {on ? monthOnly(p.month) : monthOnly(p.month).slice(0, 3)}
                  </T>
                </Pressable>
              );
            })}
          </View>
        ) : null
      }
      contentStyle={{ padding: 16, paddingBottom: 28, gap: 14 }}>
      <BackLink label={back.label} onPress={back.go} />

      {slip ? (
        <>
          <Card style={{ borderRadius: 22 }}>
            <T style={{ fontSize: 13, color: C.muted }}>
              {slip.paidOn ? 'Reached your bank on ' + dmy(slip.paidOn) : monthName(slip.month + '-01') + ' · paid'}
            </T>
            <T style={[{ fontSize: 34, lineHeight: 40, color: C.ink, marginTop: 4, letterSpacing: -1 }, weight(800), tabular]}>{inrFromPaise(slip.inHandPaise)}</T>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {slip.daysInMonth ? <Chip text={`${num(slip.daysPaid)} of ${slip.daysInMonth} days paid`} /> : null}
              {bank ? <Chip text={bank} /> : null}
            </View>
          </Card>

          <Section title="You earned">
            <Line label="Basic" paise={slip.basicPaise} />
            <Line label="Conveyance" paise={slip.conveyancePaise} />
            <Line label="Special allowance" paise={slip.specialPaise} />
            <Line label="Incentive" paise={slip.incentivePaise} />
            <Line label="Salary" paise={slip.grossPaise} strong />
          </Section>

          <Section title="Taken out">
            <Line label="PF" note="your savings" paise={-slip.pfPaise} />
            <Line label="ESIC" note="your health cover" paise={-slip.esicPaise} />
            <Line label="Professional tax" paise={-slip.ptPaise} />
            <Line label="Advance repayment" paise={-slip.advancePaise} />
            <Line label="Late marks" paise={-slip.latePaise} />
            {slip.pfPaise + slip.esicPaise + slip.ptPaise + slip.advancePaise + slip.latePaise === 0 ? (
              <T style={{ fontSize: 13.5, color: C.muted, paddingVertical: 6 }}>Nothing taken out this month.</T>
            ) : null}
          </Section>

          {slip.otherPaise ? (
            <Section title="Paid back to you">
              <Line label="Bills and other payments" note={monthOnly(slip.month).slice(0, 3)} paise={slip.otherPaise} plus />
            </Section>
          ) : null}

          <View style={{ flexDirection: 'row', gap: 10 }}>
            <PillButton
              label="Something wrong?"
              variant="outline"
              height={52}
              onPress={() => router.push(`/talk-to-hr?from=salary&about=${encodeURIComponent('My ' + monthName(slip.month + '-01') + ' payslip: ')}`)}
              style={{ flex: 1 }}
            />
            {payslipShareAvailable ? (
              <PillButton label={saving ? 'Getting it…' : 'Save as PDF'} variant="navyLime" height={52} onPress={savePdf} disabled={saving} style={{ flex: 1 }} />
            ) : null}
          </View>
        </>
      ) : null}

      {/* What the phone itself holds — the HR record's figure and each month
          so far. The payslip above is the office's, online; these still show
          without signal and before the first salary is paid. */}
      {!months ? (
        slip ? null : (
          <Card style={{ paddingHorizontal: 16, paddingVertical: 32 }} padded={false}>
            <T s="small" style={{ color: C.muted, textAlign: 'center' }}>Loading…</T>
          </Card>
        )
      ) : months.length === 0 ? (
        slip ? null : (
          <Card style={{ paddingHorizontal: 16, paddingVertical: 32 }} padded={false}>
            <T style={[{ fontSize: 16, color: C.ink, textAlign: 'center' }, weight(600)]}>No salary on this phone yet</T>
            <T s="small" style={{ color: C.muted, textAlign: 'center', marginTop: 4 }}>It comes with the next update from the office.</T>
          </Card>
        )
      ) : !hasFigures ? (
        <Card style={{ paddingHorizontal: 16, paddingVertical: 32 }} padded={false}>
          <T style={[{ fontSize: 16, color: C.ink, textAlign: 'center' }, weight(600)]}>Your employee record is not linked yet</T>
          <T s="small" style={{ color: C.muted, textAlign: 'center', marginTop: 4 }}>
            The office links your pay to your email or work number. Ask them to check both are correct on your account.
          </T>
        </Card>
      ) : (
        <>
          <T style={[{ fontSize: 13, color: C.ink, marginHorizontal: 4, marginTop: 6 }, weight(700)]}>Month by month</T>
          <PayCard m={current!} />
          {months.map((m, i) => (
            <Stagger key={m.period} index={i}>
              <MonthCard m={m} />
            </Stagger>
          ))}
        </>
      )}
    </AppFrame>
  );
}

const monthOnly = (month: string) => new Date(month + '-01T00:00:00').toLocaleDateString('en-GB', { month: 'long' });
const num = (n: number) => (n % 1 === 0 ? String(n) : n.toFixed(1));

function Chip({ text }: { text: string }) {
  return (
    <View style={{ height: 26, paddingHorizontal: 10, borderRadius: 13, backgroundColor: C.canvas, justifyContent: 'center' }}>
      <T style={[{ fontSize: 12, color: C.body }, weight(600)]}>{text}</T>
    </View>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <View>
      <T style={[{ fontSize: 13, color: C.ink, marginHorizontal: 4, marginBottom: 8 }, weight(700)]}>{title}</T>
      <Card style={{ borderRadius: 20, paddingVertical: 6 }}>{children}</Card>
    </View>
  );
}

/** One line of the payslip. A zero line is not drawn — a payslip lists what happened. */
function Line({ label, note, paise, strong, plus }: { label: string; note?: string; paise: number; strong?: boolean; plus?: boolean }) {
  if (!paise) return null;
  const v = paise < 0 ? '− ' + inrFromPaise(-paise) : (plus ? '+ ' : '') + inrFromPaise(paise);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', minHeight: 38, borderTopWidth: strong ? 1 : 0, borderColor: C.hairline, marginTop: strong ? 4 : 0 }}>
      <T style={[{ flex: 1, fontSize: 14.5, color: strong ? C.ink : C.body }, weight(strong ? 700 : 400)]}>
        {label}
        {note ? <T style={{ fontSize: 12.5, color: C.muted }}>{' · ' + note}</T> : null}
      </T>
      <T style={[{ fontSize: 14.5, color: plus ? C.success : C.ink }, weight(strong ? 800 : 600), tabular]}>{v}</T>
    </View>
  );
}

const TICK: GlyphShape[] = [{ p: 'M5 12l5 5 9-10' }];

function PayCard({ m }: { m: SalaryMonth }) {
  return (
    <View style={{ backgroundColor: C.navy, borderRadius: 24, padding: 18 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <T style={[{ flex: 1, fontSize: 13, color: C.onNavyMuted }, weight(700)]}>Your salary, as HR holds it</T>
        {m.employeeCode ? (
          <View style={{ flexShrink: 1, minHeight: 26, paddingVertical: 3, paddingHorizontal: 10, borderRadius: 13, backgroundColor: 'rgba(255,255,255,0.10)', justifyContent: 'center' }}>
            <T style={[{ fontSize: 12, color: C.onNavy }, weight(700)]}>
              {m.employeeCode}
              {m.employeeStatus ? ' · ' + m.employeeStatus : ''}
            </T>
          </View>
        ) : null}
      </View>

      {/* Not from zero: a salary is a statement, not a reveal. It counts only
          if a later sync corrects the figure, which is the one time movement
          is the news. */}
      <View accessible accessibilityLabel={`Net salary a month ${m.netSalaryPaise != null ? inrFromPaise(m.netSalaryPaise) : 'not known'}`} style={{ marginTop: 10 }}>
        {m.netSalaryPaise != null ? (
          <CountUp
            value={m.netSalaryPaise}
            format={(n) => inrFromPaise(Math.round(n))}
            style={[typeScale.body, { fontSize: 36, lineHeight: 42, letterSpacing: -1, color: C.onNavy }, weight(800), tabular]}
          />
        ) : (
          <T style={[{ fontSize: 36, lineHeight: 42, color: C.onNavy }, weight(800), tabular]}>—</T>
        )}
        <T style={{ fontSize: 12, color: C.onNavyMuted }}>net a month</T>
      </View>

      {m.conveyancePaise != null || m.otherSalaryPaise != null ? (
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 14 }}>
          {m.conveyancePaise != null ? <NavyFigure label="Conveyance" value={inrFromPaise(m.conveyancePaise)} /> : null}
          {m.otherSalaryPaise != null ? <NavyFigure label="Other" value={inrFromPaise(m.otherSalaryPaise)} /> : null}
        </View>
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 12 }}>
        <Glyph shapes={GLYPH.info} size={13} color={C.onNavyMuted} />
        <Text
          accessibilityLabel="This is the figure on your HR record, not a payslip for a month."
          style={[{ flex: 1, fontSize: 12, lineHeight: 17, color: C.onNavyMuted }, weight(400)]}>
          The HR record figure, not a month’s payslip
        </Text>
      </View>
    </View>
  );
}

function NavyFigure({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: 'rgba(255,255,255,0.06)', borderRadius: 16, paddingVertical: 10, paddingHorizontal: 12 }}>
      <T style={{ fontSize: 11, lineHeight: 15, color: C.onNavyMuted }}>{label}</T>
      <T style={[{ marginTop: 4, fontSize: 17, lineHeight: 22, color: C.onNavy }, weight(800), tabular]}>{value}</T>
    </View>
  );
}

function MonthCard({ m }: { m: SalaryMonth }) {
  return (
    <Card style={{ borderRadius: 22 }}>
      <T style={[{ fontSize: 17, lineHeight: 22, color: C.ink }, weight(800)]}>{monthName(m.period)}</T>
      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
        <Figure
          icon={TICK}
          iconColor={C.success}
          value={m.daysWorked != null ? plural(m.daysWorked, 'day') : '—'}
          valueColor={m.daysWorked != null ? C.ink : C.faint}
          label="worked"
          a11y="Days worked"
        />
        {m.daysOnLeave ? (
          <Figure icon={GLYPH.cal} iconColor={C.primaryDeep} value={plural(m.daysOnLeave, 'day')} label="on leave" a11y="Days on leave" />
        ) : null}
        {/* Beside the pay, never added to it — money owed back is not earnings.
            And APPROVED is all the office can say: approved to pay back is not
            the same as already in his account. */}
        {m.reimbursedPaise ? (
          <Figure
            icon={GLYPH.receipt}
            iconColor={C.success}
            value={inrFromPaise(m.reimbursedPaise)}
            valueColor={C.success}
            label="expenses approved to pay back"
            a11y="Expenses approved to pay back"
          />
        ) : null}
        {/* Three columns always, so a month with one figure lines up with one
            carrying three. */}
        {!m.daysOnLeave ? <View style={{ flex: 1 }} /> : null}
        {!m.reimbursedPaise ? <View style={{ flex: 1 }} /> : null}
      </View>
      {/* WHAT WAS ACTUALLY PAID BACK, off the payouts ledger — the half
          "approved to pay back" could never say. A transfer covers a week, so
          it is the month's money handed over, not one expense's. */}
      {m.paidBackPaise != null && (m.paidBackPaise > 0 || (m.reimbursedPaise ?? 0) > 0) ? (
        <T
          style={{ fontSize: 12.5, lineHeight: 17, color: m.paidBackPaise > 0 ? C.success : C.muted, marginTop: 10 }}>
          {m.paidBackPaise > 0
            ? 'Paid back to you this month: ' + inrFromPaise(m.paidBackPaise)
            : 'Nothing paid back to you yet this month'}
        </T>
      ) : null}
    </Card>
  );
}

function Figure({
  icon,
  iconColor,
  value,
  valueColor = C.ink,
  label,
  a11y,
}: {
  icon: GlyphShape[];
  iconColor: string;
  value: string;
  valueColor?: string;
  label: string;
  a11y: string;
}) {
  return (
    <View style={{ flex: 1 }} accessible accessibilityLabel={`${a11y}: ${value}`}>
      <Glyph shapes={icon} size={16} color={iconColor} />
      <T style={[{ fontSize: 19, lineHeight: 25, color: valueColor }, weight(800), tabular]}>{value}</T>
      <T style={{ marginTop: 4, fontSize: 11, lineHeight: 15, color: C.muted }}>{label}</T>
    </View>
  );
}
