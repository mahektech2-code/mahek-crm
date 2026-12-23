import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayPartyName, findLookalikes, identifyingWords, lookalikeKind } from './party-match';

const shop = (id: string, name: string, city: string | null = null) => ({ id, name, city });

test('two shops with one name are lookalikes', () => {
  assert.equal(lookalikeKind('Anand Traders', 'ANAND TRADERS'), 'same');
});

test('case, punctuation, plurals and spaces do not matter', () => {
  assert.equal(lookalikeKind('Anand  Trader', 'anand traders.'), 'same');
  assert.equal(lookalikeKind('Laxmi Electricals', 'LAXMI ELECTRICAL'), 'same');
});

test('a shared first word is a lookalike even when the rest differs', () => {
  assert.equal(lookalikeKind('Anand Traders', 'Anand Paints'), 'same'); // only a generic word differs
  assert.equal(lookalikeKind('Anand Traders', 'Anand Enterprises'), 'same');
  assert.equal(lookalikeKind('Anand Traders', 'Anand Sai Traders'), 'similar'); // a further identifying word
  assert.equal(lookalikeKind('Laxmi Electrical', 'Laxmi Electrical & Hardware'), 'same');
  assert.equal(lookalikeKind('Laxmi - Sativali', 'Laxmi Electrical & Paint'), 'same');
});

test('shops sharing only generic words do not match', () => {
  assert.equal(lookalikeKind('Shree Traders', 'Krishna Traders'), null);
  assert.equal(lookalikeKind('Anand Paints', 'Sai Paints'), null);
  assert.equal(lookalikeKind('Aryan Hardware', 'Vikas Hardware'), null);
});

test('a name that is all generic words matches nothing', () => {
  assert.deepEqual(identifyingWords('Traders & Paints'), []);
  assert.equal(lookalikeKind('Traders', 'Traders'), null);
});

test('one typing slip in the first word still matches', () => {
  assert.equal(lookalikeKind('Bhawani Electricals', 'Bhavani Electricals'), 'similar');
  assert.equal(lookalikeKind('Bhawani Electricals', 'Bhawni Electricals'), 'similar');
  assert.equal(lookalikeKind('Anand Traders', 'Anant Traders'), null); // short words must be exact
});

test('colour and color are one word', () => {
  assert.equal(lookalikeKind('Krishna Colour Mart', 'Krishna Color Center'), 'same');
});

test('the picked shop is never its own lookalike, and a unique name finds none', () => {
  const picked = shop('a', 'Krishna Colour Mart', 'Kankavli');
  const pool = [picked, shop('b', 'Anand Traders', 'Kudal'), shop('c', 'Laxmi Paints', 'Pune')];
  assert.deepEqual(findLookalikes(picked, pool), { parties: [], total: 0 });
});

test('five Anand shops are all found, the same name and town first', () => {
  const picked = shop('1', 'Anand Traders', 'Kudal');
  const pool = [
    picked,
    shop('2', 'Anand Traders', 'Chinchwad'),
    shop('3', 'Anand Paints', 'Kudal'),
    shop('4', 'Anand Enterprises', 'Sawantwadi'),
    shop('5', 'Anand Hardware & Paints', 'Kolhapur'),
    shop('6', 'Sai Traders', 'Pune'),
  ];
  const out = findLookalikes(picked, pool);
  assert.equal(out.total, 4);
  assert.deepEqual(out.parties.map((p) => p.id), ['2', '3', '4', '5']);
});

test('a very common name is cut to the closest twelve and the total is said', () => {
  const picked = shop('p', 'Shree Ganesh Paints', 'Kudal');
  const pool = [picked];
  for (let i = 0; i < 40; i++) pool.push(shop('s' + i, 'Shree Shop ' + String.fromCharCode(97 + (i % 26)) + i, 'Pune'));
  const out = findLookalikes(picked, pool);
  assert.equal(out.parties.length, 12);
  assert.equal(out.total, 40);
});

test('display name: capitals and the town in brackets, never a guessed town', () => {
  assert.equal(displayPartyName('Anand Traders', 'Kudal'), 'ANAND TRADERS (Kudal)');
  assert.equal(displayPartyName('Anand Traders', null), 'ANAND TRADERS');
  assert.equal(displayPartyName('Anand Traders (Kudal)', 'Kudal'), 'ANAND TRADERS (KUDAL)');
});
