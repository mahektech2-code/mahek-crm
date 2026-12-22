/* Pure and client-safe: what the merge screen draws and what the server must see typed. */

/** The words the Admin must type, and the server must see. */
export const mergeConfirmationFor = (loserCode: string) => `MERGE ${loserCode}`;

export type MergeSide = {
  id: string;
  code: string;
  name: string;
  kind: "lead" | "customer";
  thirdParty: boolean;
  classification: "direct" | "third_party";
  status: string;
  dead: boolean;
  stage: string | null;
  phone: string;
  gstin: string | null;
  city: string;
  salesperson: string | null;
  telecaller: string | null;
  backOffice: string | null;
  salesManager: string | null;
  relationshipOwner: string | null;
  distributor: string | null;
  isDistributor: boolean;
  createdOn: string;
  counts: Record<string, number>;
  totals: { outstandingPaise: number; billedPaise: number; paidPaise: number; orderValuePaise: number; receiptsConfirmedPaise: number };
};

export type MergePreview = {
  a: MergeSide;
  b: MergeSide;
  conflicts: Array<{ field: string; label: string; a: string; b: string }>;
  warnings: string[];
  needsClassificationChoice: boolean;
  needsDeadAcknowledgement: boolean;
  clashRules: Array<{ table: string; column: string; rule: string }>;
};

export type MergeReport = {
  mergeId: string;
  survivorId: string;
  loserId: string;
  moved: Record<string, number>;
  clashes: Record<string, number>;
  totals: { loserBefore: MergeSide["totals"]; survivorBefore: MergeSide["totals"]; survivorAfter: MergeSide["totals"] };
};
