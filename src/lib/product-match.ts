/* THE ONE PRODUCT-NAME MATCH — pure. Words in any order, pack size included,
   and "500 ml" is "0.5 liter". Mirrored at mbos-app/src/lib/product-match.ts. */
export function productWords(text: string): string {
  return text
    .toLowerCase()
    .replace(/(\d+(?:\.\d+)?)\s*ml\b/g, (_, n) => `${Number(n) / 1000} l `)
    .replace(/(\d)\s*(?:liters?|litres?|ltr)\b/g, "$1 l ")
    .replace(/(\d)\s*l\b/g, "$1 l ")
    .replace(/\b0+(\d)/g, "$1")
    .replace(/[^a-z0-9.]+/g, " ")
    .trim();
}

export function productMatches(query: string, haystack: string): boolean {
  const hay = ` ${productWords(haystack)}`;
  const words = productWords(query).split(" ").filter(Boolean);
  return words.every((w, i) => {
    /* A number must start a word, so "5 l" does not find "0.5 l". */
    if (/^\d/.test(w)) return hay.includes(` ${w}`);
    /* A lone letter is a word of its own ("N C"), not any letter anywhere;
       the one still being typed may be the start of a longer word. */
    if (w.length === 1) return i === words.length - 1 ? hay.includes(` ${w}`) : `${hay} `.includes(` ${w} `);
    return hay.includes(w);
  });
}
