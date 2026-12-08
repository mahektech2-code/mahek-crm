/**
 * WHERE A LEAD MAY BE RAISED, as the choices the lead form offers.
 *
 * Mahek's rule is that a salesman raises leads inside his own area, and the
 * office enforces it in `handleLead` — but refused there, the lead goes to
 * `/rejections` with the shop, the photograph and the pin behind it, so the
 * form asks the question first and offers only places that will be accepted.
 * The areas are the office's own list (`TerritoryState.areas`), and picking one
 * also says which STATE the shop is in, which is what puts the lead in a
 * territory at all: a lead filed under a town and no state matched none, and
 * reached nobody's Customers tab, its author's included.
 *
 * Pure, like every engine here, so the rule about what the form will and will
 * not let through can be tested without a phone.
 */

export type AreaRow = { kind: string; value: string; parent: string | null };

export type AreaChoice = {
  key: string;
  label: string;
  /** The town the lead is filed under, or null where he has to type it. */
  city: string | null;
  /** The locality, for a beat. */
  area: string | null;
  state: string | null;
  /**
   * The DISTRICT, on a district chip only — the town is typed beside it, and
   * the office files a town its tree does not know under this district rather
   * than refusing it as outside his area (`placeNewLead`).
   */
  district?: string;
  /**
   * The district a TOWN chip sits in — for matching where he stands, never
   * sent: the town names itself to the office, and `district` above means
   * "the town is typed beside this district chip".
   */
  inDistrict?: string;
};

/** What the form should do, given what the office last said about him. */
export type AreaRule =
  /* An older server that sends no areas, or a manager or admin whom nothing
     narrows: the form is as it always was. */
  | { kind: 'free' }
  /* Nowhere allocated: no lead can be raised, and the form says why. */
  | { kind: 'none' }
  | { kind: 'pick'; choices: AreaChoice[] };

export function areaRule(
  territory: { exempt: boolean; areas?: AreaRow[] } | null,
): AreaRule {
  if (!territory || !Array.isArray(territory.areas)) return { kind: 'free' };
  if (!territory.areas.length) return territory.exempt ? { kind: 'free' } : { kind: 'none' };

  const seen = new Set<string>();
  const choices: AreaChoice[] = [];
  for (const t of territory.areas) {
    const parent = t.parent?.trim() || null;
    /* A TOWN's parent is "District, State" and a DISTRICT's is its state —
       the reviewed location tree the office now allocates from. A town picks
       itself like a city; a district, like a state, still asks for the town.
       Read as a state, which is what an unknown kind fell through to, a
       district chip filed the lead in a state called "Thane". */
    const at = parent ? parent.lastIndexOf(',') : -1;
    const townState = parent && at >= 0 ? parent.slice(at + 1).trim() : null;
    const townDistrict = parent && at >= 0 ? parent.slice(0, at).trim() : parent;
    const choice: AreaChoice =
      t.kind === 'city'
        ? { key: '', label: parent ? `${t.value} · ${parent}` : t.value, city: t.value, area: null, state: parent }
        : t.kind === 'town'
          ? {
              key: '',
              label: townDistrict ? `${t.value} · ${townDistrict}` : t.value,
              city: t.value,
              area: null,
              state: townState,
              ...(townDistrict && townState ? { inDistrict: townDistrict } : {}),
            }
          : t.kind === 'district'
            ? { key: '', label: parent ? `${t.value} district · ${parent}` : `${t.value} district`, city: null, area: null, state: parent, district: t.value }
            : t.kind === 'beat'
              ? { key: '', label: parent ? `${t.value} · ${parent}` : t.value, city: parent, area: t.value, state: null }
              : { key: '', label: t.value, city: null, area: null, state: t.value };
    choice.key = `${t.kind}|${t.value}|${parent ?? ''}`.toLowerCase();
    /* A state allocated twice — once as his working area and once as a
       manager's region row — is one choice, not two identical chips. */
    const dedupe =
      choice.city === null && choice.area === null && t.kind !== 'district'
        ? `state|${t.value}`.toLowerCase()
        : choice.key;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    choices.push(choice);
  }
  /* Towns first, because a town picks itself and a state still asks one. */
  choices.sort((a, b) => Number(a.city === null) - Number(b.city === null) || a.label.localeCompare(b.label));
  return { kind: 'pick', choices };
}

/**
 * WHERE HE IS STANDING, read off the phone's location by the office
 * (`/api/mbos/place-at`) — our tree's names where it holds the town, Ola's
 * where it does not.
 */
export type PinPlace = {
  state: string | null;
  district: string | null;
  town: string | null;
  /** False where the town is a village our tree has never placed a shop in. */
  onTree: boolean;
};

export type PinAreaMatch =
  /* One of his areas — and, for a district or state area, the town to fill. */
  | { kind: 'area'; area: AreaChoice; town: string | null }
  /* He has areas and this place is in none of them: he picks one of his. */
  | { kind: 'outside'; town: string }
  /* Nothing to say — no place, or no areas to match against. */
  | null;

const sameWord = (a: string | null | undefined, b: string | null | undefined) =>
  !!a?.trim() && !!b?.trim() && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * WHICH OF HIS AREAS THE PHONE IS STANDING IN, narrowest first: his town
 * itself; then the district it lies in, with the town filled in; then the
 * state. The office answers in the tree's own spelling, so a town chip is
 * matched on its name and its district — Malwan in Sindhudurg, not some other
 * Malwan. It only ever SUGGESTS: the form pre-selects the answer and he may
 * pick any other area of his.
 */
export function matchPinArea(rule: AreaRule, place: PinPlace | null): PinAreaMatch {
  if (!place || rule.kind !== 'pick') return null;
  const town = place.town?.trim() || null;

  const byTown = town
    ? rule.choices.find(
        (a) =>
          a.city !== null &&
          a.area === null &&
          sameWord(a.city, town) &&
          (!a.state || !place.state || sameWord(a.state, place.state)) &&
          (!a.inDistrict || !place.district || sameWord(a.inDistrict, place.district)),
      )
    : undefined;
  if (byTown) return { kind: 'area', area: byTown, town: null };

  const byDistrict = place.district
    ? rule.choices.find(
        (a) => a.district && sameWord(a.district, place.district) && (!place.state || !a.state || sameWord(a.state, place.state)),
      )
    : undefined;
  if (byDistrict) return { kind: 'area', area: byDistrict, town };

  const byState = place.state
    ? rule.choices.find((a) => a.city === null && !a.district && sameWord(a.state, place.state))
    : undefined;
  if (byState) return { kind: 'area', area: byState, town };

  return town ? { kind: 'outside', town } : place.district ? { kind: 'outside', town: place.district } : null;
}

/**
 * WHERE HE STANDS, AS A CHOICE of its own — for the shop form, which opens a
 * delivery shop wherever the goods are going and is never refused for its
 * area. Offered first when the place is not one of his areas, so the shop is
 * filed where it actually is rather than where his list happens to reach. It
 * names the district so the office can file a village its tree does not know.
 */
export function hereChoice(place: PinPlace): AreaChoice | null {
  const town = place.town?.trim();
  if (!town) return null;
  const district = place.district?.trim() || null;
  return {
    key: `here|${town}|${district ?? ''}`.toLowerCase(),
    label: district ? `${town} · ${district}` : town,
    city: town,
    area: null,
    state: place.state?.trim() || null,
    ...(district ? { district } : {}),
  };
}
