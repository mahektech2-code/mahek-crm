import { test } from 'node:test';
import assert from 'node:assert/strict';
import { litresLabel, orderTotals } from './order-totals';

test('counts products, cans and litres', () => {
  assert.deepEqual(
    orderTotals([
      { cans: 3, millilitresPerCan: 500 },
      { cans: 20, millilitresPerCan: 5000 },
    ]),
    { items: 2, cans: 23, litres: 101.5 },
  );
});

test('a line with no quantity is not on the order', () => {
  assert.deepEqual(orderTotals([{ cans: 0, millilitresPerCan: null }]), { items: 0, cans: 0, litres: 0 });
});

test('an unknown pack size leaves litres unsaid rather than short', () => {
  assert.equal(orderTotals([{ cans: 2, millilitresPerCan: 1000 }, { cans: 1, millilitresPerCan: null }]).litres, null);
});

test('litres keep one decimal only where there is one', () => {
  assert.equal(litresLabel(1.5), '1.5 L');
  assert.equal(litresLabel(20), '20 L');
});
