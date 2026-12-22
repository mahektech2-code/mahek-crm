import { isShortFunnel } from "@/lib/engines/lead-gates";
import { canVerifyLeadById } from "@/lib/services/lead-verifier";
import { leadRow } from "@/lib/services/lead-service";
import Link from "next/link";
import { leadHref, type LeadWorkspace } from "@/lib/lead-workspace";
import { callRefusalFor } from "@/lib/services/qualification-call-gate";
import { notFound } from "next/navigation";
import { requireUser } from "@/lib/auth";
import { money } from "@/lib/format";
import { VERIFICATION_FINDINGS } from "@/lib/lead-labels";
import { DESK_FIELDS } from "@/lib/engines/lead-calling-desk";
import { buyerNeedsCheck } from "@/lib/verification-buyer";
import { isActiveFinding } from "@/lib/verification-form";
import { today } from "@/lib/recompute";
import { getConfig } from "@/lib/config/store";
import { leadRecord, managerCalls } from "@/lib/services/lead-console-service";
import { VerifyScreen, type Finding } from "@/components/leads/record/verify/verify-screen";
import { ShopVerifyScreen } from "@/components/leads/record/verify/shop-verify-screen";
import { RequestNotice } from "@/components/leads/calling-desk/request-notice";
import { prospectRequestFor } from "@/lib/services/lead-calling-desk-service";


/**
 * §8 — the verification call at full size, for the form a modal cannot hold.
 *
 * Nine findings and twelve questions is a scroll inside a modal, and this is
 * the one form in the funnel somebody fills in while the customer is on the
 * line. The modal on the record stays — a manager who only wants the twelve
 * should not have to leave the page — and both write through the same
 * `recordLeadValidationCall`, so the two doors cannot report different
 * histories for one lead.
 *
 * **The findings are assembled HERE, formatted.** Money is paise everywhere in
 * MahekOne and becomes rupees only in `lib/format.ts` on the way to a screen,
 * so the potential is turned into words on the server rather than shipped as an
 * integer for a client to divide by a hundred. The same reasoning as every
 * other figure on this dashboard.
 *
 * **`lands` names the column, or says there is none.** Three of these nine have
 * a column on `mbos_lead_validations` — the competitor, the monthly
 * requirement, the growth in it — and six do not. Guessing a column for the
 * other six would write the office's reading over the salesman's own, which is
 * the one thing §8 must never do, so they are marked null and the screen states
 * the gap in words.
 */
export async function Body({
  workspace,
  params,
  searchParams,
}: {
  workspace: LeadWorkspace;
  params: Promise<{ id: string }>;
  searchParams?: Promise<{ review?: string }>;
}) {
  const { id } = await params;
  /* `?review=1` is the Sales Manager's review sending her here to ring the customer. */
  const forReview = (await searchParams)?.review === "1";
  const day = await today();
  const user = await requireUser();

  const record = await leadRecord(id, day);
  /* Null is both "no such lead" and "not in this manager's territory", and the
     two are one answer on purpose — see the record page. */
  if (!record) notFound();

  /* THE CALL COMES AFTER THE QUALIFICATION REVIEW IS SAVED. A bookmark or a typed
     address gets the same answer as the button: not yet, and where to go. The
     action refuses too — this page is only the courteous half. */
  const tooEarly = await callRefusalFor(id);
  if (tooEarly) {
    return (
      <div className="mx-auto max-w-[640px] px-5 py-10" data-testid="call-not-open">
        <h1 className="text-[18px] font-semibold text-ink">The verification call is not open yet</h1>
        <p className="mt-2 text-[14px] text-body">{tooEarly}</p>
        <Link
          href={leadHref(workspace, `leads/${id}/review`)}
          className="mt-4 inline-flex h-9 items-center rounded-[4px] border border-line bg-surface px-3 text-[13px] font-medium text-ink no-underline hover:no-underline"
        >
          Go to the review
        </Link>
      </div>
    );
  }

  if (record.submitHeld && record.stage === "prospect" && isShortFunnel(record.salesType)) {
    return (
      <div className="mx-auto max-w-[640px] px-5 py-10" data-testid="not-submitted">
        <h1 className="text-[18px] font-semibold text-ink">Not submitted for verification yet</h1>
        <p className="mt-2 text-[14px] text-body">
          {record.returnedAt
            ? "You returned this lead. It comes back once its owner corrects it and resubmits."
            : "Its owner has to press Submit for Verification first."}
        </p>
        <Link
          href={leadHref(workspace, `leads/${id}`)}
          className="mt-4 inline-flex h-9 items-center rounded-[4px] border border-line bg-surface px-3 text-[13px] font-medium text-ink no-underline hover:no-underline"
        >
          Back to the lead
        </Link>
      </div>
    );
  }

  const calls = await managerCalls(id);

  /*
   * §26's OWN list, read here rather than typed into the screen.
   *
   * The third outcome closes the lead as lost, and a loss demands one of the
   * configured codes — a manager who reworded "Wrong lead" last month must see
   * his own wording on this radio, or the two screens that close a lead would
   * be offering two different vocabularies for one column.
   */
  const config = await getConfig();
  const failureReasons = config["leads.verificationFailureReasons"];
  /* A calling-desk request this verification would settle, if there is one. */
  const request = await prospectRequestFor(id);
  const canVerify = await canVerifyLeadById(user, id, { designated: true });

  /*
   * A finding with nothing recorded against it is still LISTED. "He did not
   * establish what they use in a month" is a fact about the visit and one of
   * the things this call exists to find out; dropping the row would make a
   * report with six blanks look like a report with three answers.
   */
  /*
   * BUILT FROM `VERIFICATION_FINDINGS`, never listed again here.
   *
   * The nine ids, their words and which column each lands in are one constant
   * now, because three things read them: this page, the verify screen's rows,
   * and the action that validates a correction on its way to
   * `lead_verification_corrections`. Typed out here as well, a tenth finding
   * added to the screen and not to the validator would be a correction
   * silently dropped — which reads afterwards as a manager who never bothered.
   *
   * What stays here is the only part that is about THIS lead: what the
   * salesman actually reported, formatted. Money is paise everywhere in this
   * codebase and litres are litres, so the formatting belongs on the server
   * beside the record rather than in the client that draws the row.
   */
  const reported: Record<string, string | null> = {
    competitor: record.competitor,
    monthly_litres: record.monthlyLitres != null ? `${record.monthlyLitres} litres` : null,
    potential: record.potentialPaise != null ? money(record.potentialPaise) : null,
    required_product: record.requiredProductName,
    contact_person: record.contactPerson,
    decision_maker: record.decisionMaker,
    credit_days: record.creditDaysWanted != null ? `${record.creditDaysWanted} days` : null,
    application: record.application,
    /* The stored code is an enum value; the salesman and the manager both
       know it by the label the Calling Desk and the intake form draw. An
       unknown code is shown as it is rather than hidden. */
    customer_type: record.customerType
      ? (DESK_FIELDS.find((f) => f.key === "customerType")?.options?.find(
          (o) => o.value === record.customerType,
        )?.label ?? record.customerType)
      : null,
    buyer: record.buyer,
  };

  /* The buyer is a tenth finding only where it is somebody other than the
     decision maker — compared on the two STORED values, never on the labels
     drawn above. */
  const showBuyer = buyerNeedsCheck(record.buyer, record.decisionMaker);
  const findings: Finding[] = VERIFICATION_FINDINGS.filter((f) => isActiveFinding(f.id) && (f.id !== "buyer" || showBuyer)).map((f) => ({
    id: f.id,
    label: f.label,
    reported: reported[f.id] ?? null,
    lands: f.lands,
  }));

  const detail =
    [record.companyName, record.city].filter(Boolean).join(" · ") || record.mobile || "";

  if (isShortFunnel(record.salesType)) {
    const typeLabel = reported.customer_type;
    return (
      <ShopVerifyScreen
        key={record.customerId}
        customerId={record.customerId}
        leadName={record.name}
        detail={[record.name, record.contactPerson, record.mobile].filter(Boolean).join(" · ")}
        backHref={leadHref(workspace, `leads/${id}`)}
        rows={[
          { id: "customer_type", label: "Business type", value: typeLabel },
          { id: "monthly_litres", label: "Monthly requirement", value: reported.monthly_litres },
          { id: "potential", label: "Monthly potential", value: reported.potential },
          { id: "competitor", label: "Competitor", value: reported.competitor },
          { id: "required_product", label: "Required product", value: reported.required_product },
          { id: "contact_person", label: "Contact person", value: reported.contact_person },
          { id: "decision_maker", label: "Decision maker", value: reported.decision_maker },
          { id: null, label: "Next step", value: record.nextAction },
          { id: null, label: "Next step date", value: record.nextActionDate },
        ]}
        usingNow={record.competitor}
        gstin={record.gstin}
        gstVerified={record.gstVerified}
        canVerify={canVerify}
        viewerId={user.id}
        fastTrack={Boolean((await leadRow(id))?.leadFastTrack)}
        failureReasons={failureReasons}
      />
    );
  }

  return (
    <>
      {request && (request.state === "awaiting" || request.state === "followup") ? (
        <RequestNotice
          customerId={record.customerId}
          leadName={record.name}
          notice={request}
          reasonLabel={config["leads.prospectReasons"].find((r) => r.code === request.reasonCode)?.label ?? null}
          canVerify={canVerify}
        />
      ) : null}
    <VerifyScreen workspace={workspace}
      /* Keyed on the lead so moving between two of these remounts with a blank
         form rather than having an effect clear it — the React Compiler rules
         are on, and a half-cleared verification form is a call recorded against
         the wrong shop. */
      key={record.customerId}
      customerId={record.customerId}
      leadName={record.name}
      detail={detail}
      salesType={record.salesType}
      stage={record.stage}
      findings={findings}
      priorCalls={calls}
      failureReasons={failureReasons}
      canVerify={canVerify}
      forReview={forReview}
    />
    </>
  );
}
