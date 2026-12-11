import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capToOta, capValueToOta } from './ota-parity.ts';
import type { DayPriceEntry } from './pricing-engine.ts';

const e = (date: string, price: number, overrideId?: string): DayPriceEntry =>
  ({ date, tier: 'peak', engine: price, price, booked: false, overrideId });

test('direct price is capped 10 % under the Airbnb price', () => {
  const ota = new Map([['2027-01-15', 180]]);
  const { schedule, capped } = capToOta([e('2027-01-15', 240)], ota, () => 70);
  assert.equal(schedule[0].price, 162);
  assert.equal(capped, 1);
});

test('cheaper direct price, overrides and missing Airbnb nights stay as they are', () => {
  const ota = new Map([['2027-01-15', 180], ['2027-01-16', 180]]);
  const { schedule } = capToOta([e('2027-01-15', 150), e('2027-01-16', 240, 'ovr'), e('2027-01-17', 240)], ota, () => 70);
  assert.deepEqual(schedule.map(x => x.price), [150, 240, 240]);
});

test('the cap never goes under the minimum for the night (floor, fiestas base)', () => {
  const ota = new Map([['2026-12-28', 120]]);
  const { schedule } = capToOta([e('2026-12-28', 300)], ota, () => 190);
  assert.equal(schedule[0].price, 190);
  assert.deepEqual(capValueToOta([{ date: '2026-12-28', value: 1000 }], new Map([['2026-12-28', 200]]), () => 325), [{ date: '2026-12-28', value: 325 }]);
  assert.deepEqual(capValueToOta([{ date: '2027-01-20', value: 1000 }], new Map([['2027-01-20', 600]]), () => 325), [{ date: '2027-01-20', value: 540 }]);
});
