import "server-only";
import { notFound } from "next/navigation";
import { hometownTree } from "@/lib/services/hometown-service";
import { STANDARD_GUIDELINES, STANDARD_POLICY } from "@/lib/expense-policy-standard";
import { ruleToDraft } from "@/lib/expense-policy-sets";
import {
  listPolicySets,
  policyChoices,
  policyPeople,
  policySetRevisions,
  readPolicySet,
} from "@/lib/services/expense-policy-set-service";
import { PoliciesScreen } from "./policies-screen";
import { PolicyEditor } from "./policy-editor";

/**
 * The expense policies, as one page two apps draw: the Admin Console and
 * HRMS, where the HR team keeps them.
 *
 * With no policy id it is the list of policies and who is on which; with one
 * (an id starting `xpol`) it is that policy's editor. Anything else — the old
 * rule builder's tab addresses (`/rules`, `/versions`, …) — lands on the list.
 *
 * Who may draw it is the calling page's question; whether they may WRITE is
 * `mayWriteExpensePolicy`, asked by the page and again by every action.
 */
export async function ExpensePolicyRoute({
  policyId,
  tab,
  canWrite,
  base,
}: {
  policyId: string | undefined;
  tab: string | undefined;
  canWrite: boolean;
  /** The list's address in the app drawing it; a policy is one segment below. */
  base: string;
}) {
  if (policyId && policyId.startsWith("xpol")) {
    const set = await readPolicySet(policyId);
    if (!set) notFound();
    const [choices, revisions, people] = await Promise.all([
      policyChoices(),
      policySetRevisions(set.id),
      policyPeople(),
    ]);
    const standardCount = people.filter((p) => p.active && (!p.setId || p.setInactive)).length;
    return (
      /* Keyed on the revision, so a save (or somebody else's) remounts the
         editor with the rules as they now stand rather than a stale draft. */
      <PolicyEditor
        key={`${set.id}:${set.revision}`}
        set={{
          id: set.id,
          name: set.name,
          description: set.description,
          isStandard: set.isStandard,
          active: set.active,
          revision: set.revision,
          unreadable: set.unreadable,
          updatedAt: set.updatedAt,
          updatedByName: set.updatedByName,
          clonedFromName: set.clonedFromName,
          guidelines: set.guidelines,
        }}
        defaultGuidelines={set.isStandard ? [...STANDARD_GUIDELINES] : null}
        drafts={set.rules.map(ruleToDraft)}
        defaults={set.isStandard ? STANDARD_POLICY.rules.map(ruleToDraft) : null}
        choices={choices}
        revisions={revisions}
        members={people
          .filter((p) => p.setId === set.id)
          .map((p) => ({ userId: p.userId, name: p.name, position: p.position }))}
        standardCount={standardCount}
        canWrite={canWrite}
        base={base}
      />
    );
  }

  const [sets, people, towns] = await Promise.all([listPolicySets(), policyPeople(), hometownTree()]);
  return (
    <PoliciesScreen
      sets={sets.map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
        isStandard: s.isStandard,
        active: s.active,
        ruleCount: s.rules.length,
        memberCount: s.memberCount,
        revision: s.revision,
        updatedAt: s.updatedAt,
        updatedByName: s.updatedByName,
        clonedFromName: s.clonedFromName,
      }))}
      people={people}
      towns={towns}
      canWrite={canWrite}
      initialTab={tab === "people" ? "people" : "policies"}
      base={base}
    />
  );
}
