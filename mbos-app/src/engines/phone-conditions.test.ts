import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  carrierFrom,
  cellGenFrom,
  dndFromFilter,
  networkFrom,
  readingFrom,
  ringerFrom,
  speedFrom,
} from './phone-conditions';

test('netinfo generations become the office spelling; anything else is null', () => {
  assert.equal(cellGenFrom('4g'), '4G');
  assert.equal(cellGenFrom('2g'), '2G');
  assert.equal(cellGenFrom('5G'), '5G');
  assert.equal(cellGenFrom(null), null);
  assert.equal(cellGenFrom('6g'), null);
});

test('Do Not Disturb: all is off, the three stricter filters are on, unknown says nothing', () => {
  assert.equal(dndFromFilter('all'), false);
  assert.equal(dndFromFilter('priority'), true);
  assert.equal(dndFromFilter('alarms'), true);
  assert.equal(dndFromFilter('none'), true);
  assert.equal(dndFromFilter('unknown'), null);
  assert.equal(dndFromFilter(undefined), null);
});

test('ringer: unknown is null, never silent', () => {
  assert.equal(ringerFrom('silent'), 'silent');
  assert.equal(ringerFrom('vibrate'), 'vibrate');
  assert.equal(ringerFrom('unknown'), null);
});

test('network: a reading may honestly say none', () => {
  assert.equal(networkFrom('cellular', true), 'cellular');
  assert.equal(networkFrom('wifi', true), 'wifi');
  assert.equal(networkFrom('cellular', false), 'none');
  assert.equal(networkFrom('none', null), 'none');
  assert.equal(networkFrom('unknown', true), null);
});

test('carrier is trimmed and bounded; blank is null', () => {
  assert.equal(carrierFrom('  Jio  4G '), 'Jio 4G');
  assert.equal(carrierFrom(''), null);
  assert.equal(carrierFrom('x'.repeat(60))?.length, 40);
});

test('speed: -1, NaN and absurd values are null', () => {
  assert.equal(speedFrom(12.345), 12.35);
  assert.equal(speedFrom(0), 0);
  assert.equal(speedFrom(-1), null);
  assert.equal(speedFrom(Number.NaN), null);
  assert.equal(speedFrom(400), null);
  assert.equal(speedFrom(null), null);
});

test('a reading leaves out what could not be read, and a generation only rides cellular', () => {
  assert.deepEqual(readingFrom(1000, { batteryPercent: 44, ringer: null, dnd: null }), { at: 1000, batteryPercent: 44 });
  assert.deepEqual(readingFrom(1000, { network: 'wifi', cellGen: '4G', signalLevel: 3 }), {
    at: 1000,
    network: 'wifi',
    signalLevel: 3,
  });
  assert.deepEqual(readingFrom(1000, { network: 'cellular', cellGen: '2G', dnd: false, batteryPercent: 140 }), {
    at: 1000,
    network: 'cellular',
    cellGen: '2G',
    dnd: false,
  });
});
