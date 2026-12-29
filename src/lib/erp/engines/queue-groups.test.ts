import assert from "node:assert/strict";
import { test } from "node:test";
import { groupQueue } from "./queue-groups";

const row = (orderNo: number, transporter: string | null, vehicleNo: string | null = null) => ({ orderNo, transporter, vehicleNo });
const read = (rows: ReturnType<typeof row>[]) => {
  const { ours, groups } = groupQueue(rows);
  return { ours: ours.map((r) => r.orderNo), groups: groups.map((g) => [g.heading, g.rows.map((r) => r.orderNo)]) };
};

test("our vehicle has no heading, a transporter groups by name, a Porter by vehicle number", () => {
  assert.deepEqual(
    read([
      row(101, "Porter", "MH 04 AB 1111"),
      row(102, "VRL Logistics"),
      row(103, "Porter", "MH 05 CD 2222"),
      row(104, "Mahek Vehicle", "MH 04 ZZ 9999"),
      row(105, "porter", "mh-04-ab-1111"),
      row(106, "Porter"),
      row(107, "vrl  logistics"),
      row(108, null),
    ]),
    {
      ours: [104],
      groups: [
        ["VRL Logistics", [102, 107]],
        ["MH 04 AB 1111", [101, 105]],
        ["MH 05 CD 2222", [103]],
        ["Porter · no vehicle number", [106]],
        ["No transporter", [108]],
      ],
    },
  );
});

test("an empty queue has no groups", () => {
  assert.deepEqual(read([]), { ours: [], groups: [] });
});
