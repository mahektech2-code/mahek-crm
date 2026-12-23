/*
 * WHICH SHOPS LOOK LIKE THIS ONE — the check behind "Similar Party Names Found".
 *
 * Two shops can carry one name: ANAND TRADERS in Kudal and ANAND TRADERS in
 * Chinchwad are both real, both on the book, and a salesman choosing "Anand
 * Traders" from a list can put an order on the wrong one without a thing on the
 * screen saying so. This answers one question — is there another record this
 * could be mistaken for — and nothing else.
 *
 * PURE, like every engine here: no database, no clock. The caller hands it the
 * shop picked and the shops to compare against, and the caller is responsible
 * for handing it only shops of the SAME KIND. A lead is checked against leads
 * and a customer against customers; the two are never mixed, because a lead and
 * a customer with one name are not the confusion this guards against.
 *
 * THE MATCHING RULE, in the order the specification gives it:
 *  - Case, punctuation, stray spaces and singular/plural do not matter.
 *  - A word every shop has — Traders, Paints, Enterprises, Hardware — is not an
 *    identifying word, so two shops sharing ONLY those do not match.
 *  - Two shops match when their identifying words are the same set, or when
 *    they start with the same identifying word ("Anand Traders", "Anand
 *    Paints"), or when the first words are one typing slip apart ("Bhawani" and
 *    "Bhavani").
 *
 * THE WORD LIST IS A CONSTANT HERE, deliberately and for now. MahekOne's
 * registry has no key for it and an `mbos.*` key the server never sends is a
 * setting somebody can see and cannot change, which is worse than an honest
 * constant. Moving it into configuration is the follow-up; `genericWords` is a
 * parameter so that move changes nothing in this file.
 */

/** Words that name a kind of shop and not WHICH shop. Already in folded form. */
export const GENERIC_WORDS: readonly string[] = [
  'trader',
  'paint',
  'enterprise',
  'hardware',
  'electrical',
  'electronic',
  'agency',
  'store',
  'stationery',
  'center',
  'color',
  'sale',
  'mart',
  'house',
  'shop',
  'company',
  'corporation',
  'corp',
  'co',
  'and',
  'the',
  'm',
  's',
  'ms',
  'pvt',
  'ltd',
  'limited',
  'private',
];

/** How many lookalikes the pop-up lists. The rest are counted, not drawn. */
export const MAX_LOOKALIKES = 12;

/** The part of a name before a " - Town" suffix: "Laxmi - Sativali" is "Laxmi". */
function beforeTownSuffix(name: string): string {
  const cut = name.search(/\s[-–—]\s/);
  return cut > 0 ? name.slice(0, cut) : name;
}

/** One word, folded so spelling and number variants compare equal. */
function foldWord(word: string): string {
  let w = word;
  w = w.replace(/colour/g, 'color').replace(/centre/g, 'center');
  if (w.length > 3 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
  else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
  return w;
}

/** Every word of a name, folded, in order, generic ones included. */
export function nameWords(name: string): string[] {
  return beforeTownSuffix(name)
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\u0900-\u097f]+/g, ' ')
    .split(' ')
    .filter(Boolean)
    .map(foldWord);
}

/** The words that say WHICH shop, in order. Empty where a name is all generic. */
export function identifyingWords(name: string, genericWords: readonly string[] = GENERIC_WORDS): string[] {
  const generic = new Set(genericWords);
  return nameWords(name).filter((w) => w.length >= 2 && !generic.has(w));
}

/** Whether two words are the same or one typing slip apart (words of six letters or more only). */
function closeEnough(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length < 6 || b.length < 6 || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1); // one letter changed
  const [long, short] = a.length > b.length ? [a, b] : [b, a];
  return long.slice(i + 1) === short.slice(i); // one letter missing
}

export type LookalikeKind = 'same' | 'similar';

/** How two names relate, or null where they are not lookalikes. */
export function lookalikeKind(
  a: string,
  b: string,
  genericWords: readonly string[] = GENERIC_WORDS,
): LookalikeKind | null {
  const wa = identifyingWords(a, genericWords);
  const wb = identifyingWords(b, genericWords);
  if (!wa.length || !wb.length) return null;
  if (wa.length === wb.length && wa.every((w, i) => w === wb[i])) return 'same';
  if (closeEnough(wa[0], wb[0])) return 'similar';
  return null;
}

type Named = { id: string; name: string; city?: string | null };

/**
 * The shops in `pool` that `picked` could be mistaken for, closest first, cut to
 * `cap`. `total` is how many matched before the cut, which is what the pop-up
 * prints beside "the closest 12".
 *
 * `picked` itself is never in the result and is the caller's to add back: the
 * pop-up lists it among the others, unselected.
 */
export function findLookalikes<T extends Named>(
  picked: Named,
  pool: readonly T[],
  cap: number = MAX_LOOKALIKES,
  genericWords: readonly string[] = GENERIC_WORDS,
): { parties: T[]; total: number } {
  const here = (picked.city ?? '').trim().toLowerCase();
  const found: { row: T; rank: number }[] = [];
  for (const row of pool) {
    if (row.id === picked.id) continue;
    const kind = lookalikeKind(picked.name, row.name, genericWords);
    if (!kind) continue;
    const sameTown = here !== '' && (row.city ?? '').trim().toLowerCase() === here;
    // The very same name first, then the same identifying words, then a close
    // spelling; within each, the same town before another one.
    const identical = nameWords(picked.name).join(' ') === nameWords(row.name).join(' ');
    const tier = identical ? 0 : kind === 'same' ? 1 : 2;
    found.push({ row, rank: tier * 2 + (sameTown ? 0 : 1) });
  }
  found.sort((x, y) => x.rank - y.rank || x.row.name.localeCompare(y.row.name));
  return { parties: found.slice(0, cap).map((f) => f.row), total: found.length };
}

/**
 * The name as a picker draws it: capitals, then the verified town in brackets.
 * A label ONLY — never written back to the shop's own name. No town means the
 * name alone, never a guessed one.
 */
export function displayPartyName(name: string, city?: string | null): string {
  const base = name.replace(/\s+/g, ' ').trim().toUpperCase();
  const where = (city ?? '').replace(/\s+/g, ' ').trim();
  if (!where) return base;
  if (base.endsWith(`(${where.toUpperCase()})`)) return base;
  return `${base} (${where})`;
}
