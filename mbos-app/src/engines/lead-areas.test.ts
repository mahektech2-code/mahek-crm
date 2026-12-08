import { test } from 'node:test';
import assert from 'node:assert/strict';
import { areaRule, hereChoice, matchPinArea } from './lead-areas';

test('an older server sends no areas, and the form stays free', () => {
  assert.deepEqual(areaRule(null), { kind: 'free' });
  assert.deepEqual(areaRule({ exempt: false }), { kind: 'free' });
});

test('nowhere allocated: a salesman may not raise a lead, a manager may', () => {
  assert.deepEqual(areaRule({ exempt: false, areas: [] }), { kind: 'none' });
  assert.deepEqual(areaRule({ exempt: true, areas: [] }), { kind: 'free' });
});

test('a city carries its state; a state leaves the town to be typed', () => {
  const rule = areaRule({
    exempt: true,
    areas: [
      { kind: 'region', value: 'Maharashtra', parent: null },
      { kind: 'city', value: 'Thane', parent: 'Maharashtra' },
      { kind: 'state', value: 'Maharashtra', parent: null },
    ],
  });
  assert.equal(rule.kind, 'pick');
  if (rule.kind !== 'pick') return;
  assert.deepEqual(
    rule.choices.map((c) => [c.label, c.city, c.state]),
    [
      ['Thane · Maharashtra', 'Thane', 'Maharashtra'],
      ['Maharashtra', null, 'Maharashtra'],
    ],
  );
});

test('a beat fills the town and the locality', () => {
  const rule = areaRule({ exempt: false, areas: [{ kind: 'beat', value: 'Sadar', parent: 'Nagpur' }] });
  assert.equal(rule.kind, 'pick');
  if (rule.kind !== 'pick') return;
  assert.deepEqual(rule.choices[0], { key: 'beat|sadar|nagpur', label: 'Sadar · Nagpur', city: 'Nagpur', area: 'Sadar', state: null });
});

test('a town fills itself and its state; a district asks for the town but knows the state', () => {
  const rule = areaRule({
    exempt: false,
    areas: [
      { kind: 'town', value: 'Kalyan', parent: 'Thane, Maharashtra' },
      { kind: 'district', value: 'Pune', parent: 'Maharashtra' },
    ],
  });
  assert.equal(rule.kind, 'pick');
  if (rule.kind !== 'pick') return;
  assert.deepEqual(
    rule.choices.map((c) => [c.label, c.city, c.state]),
    [
      ['Kalyan · Thane', 'Kalyan', 'Maharashtra'],
      ['Pune district · Maharashtra', null, 'Maharashtra'],
    ],
  );
});

test('a district chip names its district, so a town the office does not know is filed under it', () => {
  const rule = areaRule({ exempt: false, areas: [{ kind: 'district', value: 'Thane', parent: 'Maharashtra' }] });
  assert.equal(rule.kind, 'pick');
  if (rule.kind !== 'pick') return;
  assert.equal(rule.choices[0].district, 'Thane');
  assert.equal(rule.choices[0].city, null, 'the town is still typed');
});

/* ------------------------------------------------ where he is standing */

const konkan = areaRule({
  exempt: false,
  areas: [
    { kind: 'town', value: 'Malwan', parent: 'Sindhudurg, Maharashtra' },
    { kind: 'town', value: 'Kankavli', parent: 'Sindhudurg, Maharashtra' },
    { kind: 'district', value: 'Ratnagiri', parent: 'Maharashtra' },
  ],
});
const at = (town: string | null, district: string | null, onTree = true) => ({ state: 'Maharashtra', district, town, onTree });

test('THE PHONE PICKS HIS TOWN from where he stands, in the tree\'s own spelling', () => {
  const m = matchPinArea(konkan, at('Malwan', 'Sindhudurg'));
  assert.equal(m?.kind, 'area');
  if (m?.kind !== 'area') return;
  assert.equal(m.area.city, 'Malwan');
  assert.equal(m.town, null, 'a town chip fills its own town');
  assert.equal(m.area.inDistrict, 'Sindhudurg');
});

test('a village in his district picks the district chip and fills the village in', () => {
  const m = matchPinArea(konkan, at('Bhambed', 'Ratnagiri', false));
  assert.equal(m?.kind, 'area');
  if (m?.kind !== 'area') return;
  assert.equal(m.area.district, 'Ratnagiri');
  assert.equal(m.town, 'Bhambed');
});

test('a place outside his areas is said, not picked', () => {
  assert.deepEqual(matchPinArea(konkan, at('Kudal', 'Sindhudurg')), { kind: 'outside', town: 'Kudal' });
  /* A town of the same name in another district is not his town. */
  assert.deepEqual(matchPinArea(konkan, at('Malwan', 'Kolhapur')), { kind: 'outside', town: 'Malwan' });
});

test('no place, or no areas to pick from, says nothing', () => {
  assert.equal(matchPinArea(konkan, null), null);
  assert.equal(matchPinArea(areaRule(null), at('Malwan', 'Sindhudurg')), null);
});


test('where he stands is a choice of its own for a shop outside his areas', () => {
  assert.deepEqual(hereChoice(at('Kudal', 'Sindhudurg')), {
    key: 'here|kudal|sindhudurg',
    label: 'Kudal · Sindhudurg',
    city: 'Kudal',
    area: null,
    state: 'Maharashtra',
    district: 'Sindhudurg',
  });
  assert.equal(hereChoice(at(null, 'Sindhudurg')), null);
});
