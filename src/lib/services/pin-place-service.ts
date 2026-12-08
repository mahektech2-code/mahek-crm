import "server-only";
import { reverseGeocode } from "./ola-reverse-geocode-service";
import { loadPlaceIndex } from "./place-tree-service";
import { parsePlace } from "@/lib/place-parse";
import { matchPinPlace, placeNames, type PlaceIds } from "@/lib/place-tree";

/**
 * A PIN TO A PLACE ON OUR TREE, in the moment — the one call that answers
 * "which town is this shop in" from where somebody is standing.
 *
 * The batch pair (`lookupPlaces`, `resolvePlaces`) does this for the whole
 * book overnight and BUILDS the tree from the answers; this only MATCHES an
 * answer onto the tree as it is, never adding a node, so a live request can
 * never put a new spelling of a town into every list's filters.
 *
 * Null wherever it cannot help — no Ola key, a pin outside India, Ola slow or
 * down, a state the tree does not hold. Every caller has a fallback, because a
 * lead is never lost to a map service.
 */
export type PinPlace = {
  ids: PlaceIds;
  names: { state: string | null; district: string | null; town: string | null; area: string | null };
  /** What Ola itself called the place, for a screen to show when our tree stops short. */
  said: { district: string; town: string; area: string };
};

export async function placeAtPin(lat: number, lng: number): Promise<PinPlace | null> {
  const answer = await reverseGeocode(lat, lng);
  if (!answer) return null;
  const parsed = parsePlace(answer);
  const index = await loadPlaceIndex();
  const ids = matchPinPlace(index, parsed);
  if (!ids.state) return null;
  return {
    ids,
    names: placeNames(index, ids),
    said: { district: parsed.district, town: parsed.city || parsed.area, area: parsed.area },
  };
}
