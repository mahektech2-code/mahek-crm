import { hrmsContext } from "@/lib/hrms/access";
import { componentsOf, myCards } from "@/lib/hrms/services/scorecard";
import { totalOf } from "@/lib/hrms/engines/scorecard";
import { ScorecardPage, type CardView } from "../_ui/scorecard";

export const dynamic = "force-dynamic";
export const metadata = { title: "My scorecard — HRMS — MahekOne" };

/** The signed-in person's own published scorecards, with what each part is made of, and an appeal. Always open: it is about their own record. */
export default async function Page() {
  const ctx = await hrmsContext();
  const mine = await myCards(ctx);
  const cards: CardView[] | null = mine
    ? mine.cards.map((c) => {
        const comps = componentsOf(c);
        const t = totalOf(comps);
        return {
          id: c.id,
          month: c.month,
          version: c.version,
          total: c.total,
          dropped: t.dropped,
          components: comps.map((k) => ({ key: k.key, label: k.label, weight: k.weight, score: k.score, source: k.source, evidence: k.evidence, corrected: k.corrected ? { score: k.corrected.score, reason: k.corrected.reason } : null })),
          appeals: mine.appeals.filter((a) => a.scorecardId === c.id).map((a) => ({ id: a.id, component: a.component, body: a.body, status: a.status, response: a.response, correctedScore: a.correctedScore, by: a.decidedByName })),
        };
      })
    : null;
  return <ScorecardPage cards={cards} />;
}
