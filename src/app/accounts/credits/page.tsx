import { checkCapability } from "@/lib/access-control";
import { stamp } from "@/lib/format";
import { issuedCreditNotes, pendingCreditNotes } from "@/lib/services/credit-note-service";
import { raisedCreditNotes, type CnRecord } from "@/lib/services/credit-note-raise-service";
import { CreditsScreen, type WaitingRow } from "./credits-screen";
import { IssuedCreditNotes } from "./issued-credit-notes";

export const metadata = { title: "Credit notes — Accounts — MahekOne" };

/** How many issued notes the list below the queue reads — a cap on the read, not a rule. */
const ISSUED_SHOWN = 200;

const row = (c: CnRecord): WaitingRow => ({
  complaintId: c.complaintId,
  customerId: c.customerId,
  customerName: c.customerName,
  status: c.status,
  reasonLabel: c.reasonLabel,
  remarks: c.remarks,
  amount: c.amount,
  raisedBy: c.raisedByName,
  raisedWhen: stamp(c.raisedAt),
  decidedBy: c.decidedByName,
  rejectReason: c.rejectReason,
  tallyStatus: c.tallyStatus,
  tallyNumber: c.tallyNumber,
  tallyError: c.tallyError,
  lines: c.lines,
});

export default async function Page() {
  const [raise, approve, waiting, rejected, requests, issued] = await Promise.all([
    checkCapability("creditnote.raise"),
    checkCapability("creditnote.issue"),
    raisedCreditNotes(["under_review", "approved"]),
    raisedCreditNotes(["rejected"], 20),
    pendingCreditNotes(),
    issuedCreditNotes(ISSUED_SHOWN),
  ]);

  return (
    <>
      <CreditsScreen
        canRaise={raise.allowed}
        canApprove={approve.allowed}
        waiting={waiting.map(row)}
        rejected={rejected.map(row)}
        requests={requests.map((c) => ({
          complaintId: c.complaintId,
          customerId: c.customerId,
          customerName: c.customerName,
          billId: c.billId,
          billNo: c.billNo,
          amount: c.amount,
          categoryLabel: c.categoryLabel,
          description: c.description,
          raisedBy: c.raisedByName,
          raisedWhen: stamp(c.raisedAt),
          photos: c.photos,
        }))}
      />
      <IssuedCreditNotes
        canCancel={approve.allowed}
        capped={issued.length >= ISSUED_SHOWN}
        rows={issued.map((c) => ({
          complaintId: c.complaintId,
          customerName: c.customerName,
          amount: c.amount,
          reference: c.reference,
          billNo: c.billNo,
          categoryLabel: c.categoryLabel,
          description: c.description,
          issuedWhen: c.issuedAt ? stamp(c.issuedAt) : "—",
          issuedByName: c.issuedByName,
        }))}
      />
    </>
  );
}
