import { askAdvance, cancelAdvance, myHrRead, saveNominee, talkToHr } from '../sync/api';

/**
 * His own HR answer, as HRMS gives it (`lib/hrms/services/my-hr.ts` on the
 * server) — the shape the HRMS home draws on the web, so the phone and the
 * web cannot tell him different things about his pay or his advance.
 *
 * Read online while the screen is open. The last answer is kept for the
 * rest of the session so a screen opened again without signal still has
 * something true to show, with the time it was read.
 */
export type AdvanceVerdict =
  | { kind: 'no_salary' | 'no_joining_date'; capPaise: 0; roomPaise: 0 }
  | { kind: 'too_new'; capPaise: 0; roomPaise: 0; eligibleAfterMonths: number }
  | { kind: 'old_balance'; capPaise: number; roomPaise: 0 }
  | { kind: 'over' | 'ok'; capPaise: number; roomPaise: number };

export type MyRequest = { kind: 'Leave' | 'Help' | 'Advance' | 'Expense' | 'Correction'; id: string; date: string; what: string; status: string; tab: string; amountPaise?: number };

export type MyPayslip = {
  id: string;
  month: string;
  paidOn: string | null;
  inHandPaise: number;
  daysPaid: number;
  daysInMonth: number;
  basicPaise: number;
  conveyancePaise: number;
  specialPaise: number;
  incentivePaise: number;
  grossPaise: number;
  pfPaise: number;
  esicPaise: number;
  ptPaise: number;
  advancePaise: number;
  latePaise: number;
  otherPaise: number;
};

export type MyDocument = { key: string; label: string; status: 'checked' | 'missing'; detail: string | null };
export type MyAsset = { id: string; name: string; qty: number; issuedOn: string; status: string };

/* The newer fields are optional: a server from before them still answers,
   and the screens treat a missing one as "nothing to show". */
export type MyHr = {
  employee: { id: string; name: string; code: string; position: string | null; office: string | null; joined: string | null };
  openDays: number;
  leave?: { takenThisYear: number; waiting: number };
  payslip: MyPayslip | null;
  payslips?: MyPayslip[];
  bank?: string | null;
  advanceRepay?: { monthlyPaise: number; lastOn: string | null } | null;
  advanceOpen?: { id: string; reqNo: string; amountPaise: number; months: number; status: string; appliedOn: string } | null;
  documents?: MyDocument[];
  assets?: MyAsset[];
  openRequests?: number;
  claimsWaiting?: number;
  hrContact?: string | null;
  hrPhone?: string | null;
  managerName?: string | null;
  comingUp?: { date: string; label: string; kind: 'holiday' | 'leave' }[];
  salaryInProgress: { month: string; status: string } | null;
  advance: { joined: string | null; monthlyPaise: number | null; owedPaise: number; pendingPaise: number; maxMonths: number; verdict: AdvanceVerdict } | null;
  requests: MyRequest[];
  gaps: { key: string; label: string }[];
  recordChecks: number;
  nominee: { name: string; relation: string | null; mobile: string | null } | null;
  assetsWithMe: number;
};

let last: { me: MyHr; at: number } | null = null;

export async function loadMyHr(): Promise<{ me: MyHr | null; at: number | null; error: string | null }> {
  const r = await myHrRead();
  if (r.ok) {
    last = { me: r.me as MyHr, at: Date.now() };
    return { me: last.me, at: last.at, error: null };
  }
  return { me: last?.me ?? null, at: last?.at ?? null, error: r.error };
}

export function cachedMyHr(): MyHr | null {
  return last?.me ?? null;
}

export { askAdvance, cancelAdvance, saveNominee, talkToHr };

/** The verdict in his words — the same sentences the web says (`engines/advance.ts` verdictLine). */
export function verdictWords(v: AdvanceVerdict, money: (p: number) => string): string {
  switch (v.kind) {
    case 'no_salary':
      return 'HR has no monthly salary on your record yet, so your limit can’t be worked out. Ask HR to add it.';
    case 'no_joining_date':
      return 'HR has no joining date on your record yet, so your limit can’t be worked out. Ask HR to add it.';
    case 'too_new':
      return `Advances open after ${v.eligibleAfterMonths} months of service.`;
    case 'old_balance':
      return `What you still owe is at or above your limit of ${money(v.capPaise)}. A new advance opens once salaries bring it under.`;
    case 'over':
    case 'ok':
      return `Up to ${money(v.roomPaise)} is left of your ${money(v.capPaise)} limit.`;
  }
}
