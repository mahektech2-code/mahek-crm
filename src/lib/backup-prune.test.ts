import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

/* ---------------------------------------------------------------------------
 * WHICH BACKUPS THE SPACE RULE DELETES (`deploy/backup.sh`, `plan_prune`).
 *
 * It is the one part of the backup that destroys backups, it runs unattended
 * at two in the morning, and what it got wrong is found on the day somebody
 * needs a copy. So it is asked here with lists nobody would want to wait a
 * year to see. The rule lives in the shell script because that file is copied
 * to the server on its own; this runs the script itself, not a likeness.
 * ------------------------------------------------------------------------- */

const SCRIPT = join(new URL("../..", import.meta.url).pathname, "deploy/backup.sh");
const GB = 1_000_000_000;
const LIMIT = 9 * GB;

type Copy = { path: string; bytes: number };

function prune(copies: Copy[], today: string, other = 0) {
  const r = spawnSync("bash", [SCRIPT, "--plan-prune", today, String(LIMIT), String(other)], {
    input: copies.map((c) => `${c.bytes}\t${c.path}\n`).join(""),
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const gone = r.stdout.split("\n").filter(Boolean);
  return { gone, kept: copies.filter((c) => !gone.includes(c.path)), total: Number(r.stderr.trim()) };
}

const dayOf = (start: string, n: number) => new Date(Date.parse(`${start}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
const nightly = (day: string, bytes: number): Copy[] => [
  { path: `daily/mahekone_${day}_2045.sql.gz.gpg`, bytes },
  { path: `daily/db-mahek_website_${day}_2045.sql.gz.gpg`, bytes: 90_000 },
];
const count = (c: Copy[], prefix: string) => c.filter((x) => x.path.startsWith(prefix)).length;

describe("which copies the space rule deletes", () => {
  test("with room to spare, thirty nightlies stay and older ones go", () => {
    const copies = Array.from({ length: 45 }, (_, i) => nightly(dayOf("2027-01-01", i), 0.1 * GB)).flat();
    const { kept } = prune(copies, "2027-02-14");
    const days = kept.filter((c) => c.path.startsWith("daily/mahekone_")).map((c) => c.path.slice(15, 25));
    for (let i = 0; i <= 30; i++) assert.ok(days.includes(dayOf("2027-01-15", i)), "all thirty days are there");
    assert.equal(days.length, 32, `and one older, the fifth week's: ${days}`);
    assert.equal(count(kept, "daily/db-"), days.length, "the website's copy goes with its night and not before");
  });

  test("short of room, the oldest nightlies go first and the week never does", () => {
    const copies = Array.from({ length: 30 }, (_, i) => nightly(dayOf("2027-03-01", i), 0.3 * GB)).flat();
    const { kept, total } = prune(copies, "2027-03-30", 4 * GB);
    assert.ok(total <= LIMIT);
    const days = kept.filter((c) => c.path.startsWith("daily/mahekone_")).map((c) => c.path.slice(15, 25));
    for (let i = 0; i < 7; i++) assert.ok(days.includes(dayOf("2027-03-24", i)), `the last week is whole: ${days}`);
    assert.ok(days[0]! <= "2027-03-08", `and a month back is still there: ${days}`);
  });

  test("over the limit with only protected copies left, it deletes none of them", () => {
    const copies = [
      ...Array.from({ length: 7 }, (_, i) => nightly(dayOf("2027-05-01", i), 1 * GB)).flat(),
      { path: "intraday/mahekone_2027-05-07_1445_intraday.sql.gz.gpg", bytes: GB },
      { path: "monthly/mahekone_2027-05-01_2045.sql.gz.gpg", bytes: GB },
    ];
    const { gone, total } = prune(copies, "2027-05-07", 6 * GB);
    assert.deepEqual(gone, []);
    assert.ok(total > LIMIT, "and says so, for the warning");
  });

  test("three evenings and three months are kept", () => {
    const copies = [
      ...["01", "02", "03", "04", "05"].map((d) => ({ path: `intraday/mahekone_2027-06-${d}_1445_intraday.sql.gz.gpg`, bytes: 10 })),
      ...["02", "03", "04", "05"].map((m) => ({ path: `monthly/mahekone_2027-${m}-01_2045.sql.gz.gpg`, bytes: 10 })),
      { path: "monthly/mahekone_2026-12-01_2045.sql.gz", bytes: 10 },
    ];
    assert.deepEqual(prune(copies, "2027-06-05").gone.sort(), [
      "intraday/mahekone_2027-06-01_1445_intraday.sql.gz.gpg",
      "intraday/mahekone_2027-06-02_1445_intraday.sql.gz.gpg",
      "monthly/mahekone_2026-12-01_2045.sql.gz",
      "monthly/mahekone_2027-02-01_2045.sql.gz.gpg",
    ]);
  });

  test("a name it cannot read is counted and never deleted", () => {
    const { gone, total } = prune([{ path: "daily/by-hand.sql.gz", bytes: 20 * GB }, { path: "mahekone_2025-01-01_2045.sql.gz", bytes: 5 }], "2027-06-05");
    assert.deepEqual(gone, []);
    assert.equal(total, 20 * GB + 5);
  });

  test("night after night for a year, it stays inside while photographs grow", () => {
    let copies: Copy[] = [];
    for (let i = 0; i < 365; i += 1) {
      const day = dayOf("2027-01-23", i);
      copies.push(...nightly(day, 0.2 * GB));
      if (day.endsWith("-01")) copies.push({ path: `monthly/mahekone_${day}_2045.sql.gz.gpg`, bytes: 0.2 * GB });
      copies.push({ path: `intraday/mahekone_${day}_1445_intraday.sql.gz.gpg`, bytes: 0.2 * GB });
      const photos = GB + (i / 30) * 0.25 * GB;
      const r = prune(copies, day, photos);
      copies = r.kept;
      if (i > 40) {
        assert.ok(r.total <= LIMIT, `${day}: ${r.total}`);
        const nights = copies.filter((c) => c.path.startsWith("daily/mahekone_")).map((c) => c.path.slice(15, 25)).sort();
        assert.ok(nights.length >= 11, `${day}: ${nights.length} nightlies`);
        const back = (Date.parse(day) - Date.parse(nights[0]!)) / 86_400_000;
        assert.ok(back >= 27, `${day}: goes back only ${back} days`);
      }
    }
  });
});
