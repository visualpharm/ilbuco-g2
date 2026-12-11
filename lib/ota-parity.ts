/**
 * Direct-site price parity (Ivan, 2026-12-11, q5526211 «Сайт как площадки» +
 * m5527461 «сайт на 10 % дешевле Airbnb и Booking — поделить комиссию»):
 * a night on the direct booking site costs at most the Airbnb price minus
 * DIRECT_DISCOUNT. The engine price stays the ceiling; the Airbnb price caps it.
 * Never below the price floor, never below `minByDate` (fiestas keep the
 * peak base), and manual overrides are left alone.
 */
import type { DayPriceEntry } from './pricing-engine';

/** Share of the Airbnb price the direct site is cheaper by. */
export const DIRECT_DISCOUNT = 0.10;

/** booking_site listing → Airbnb listing of the same unit (price reference). */
export const AIRBNB_REFERENCE: Record<string, string> = {
  '110800-13274': '1393460027877444232', // Giardino
  '110801-13274': '1422046866284999348', // Terrazzo
  '110802-13274': '1432871950272757223', // Paraiso
  '110803-13274': '1549282040142433091', // Penthouse
  '113182-13274': '1451107342117370508', // Whole house
};

/** The most a direct night may cost, or undefined when Airbnb has no price. */
function cap(ota: number | undefined, min: number): number | undefined {
  if (!ota || ota <= 0) return undefined;
  return Math.max(Math.round(ota * (1 - DIRECT_DISCOUNT)), min);
}

export function capToOta(
  schedule: DayPriceEntry[],
  otaPrice: Map<string, number> | undefined,
  minByDate: (date: string) => number,
): { schedule: DayPriceEntry[]; capped: number } {
  if (!otaPrice) return { schedule, capped: 0 };
  let capped = 0;
  const out = schedule.map(e => {
    if (e.overrideId) return e;
    const price = cap(otaPrice.get(e.date), minByDate(e.date));
    if (price === undefined || price >= e.price) return e;
    capped++;
    return { ...e, price };
  });
  return { schedule: out, capped };
}

export function capValueToOta(
  days: Array<{ date: string; value: number }>,
  otaPrice: Map<string, number> | undefined,
  minByDate: (date: string) => number,
): Array<{ date: string; value: number }> {
  if (!otaPrice) return days;
  return days.map(d => {
    const value = cap(otaPrice.get(d.date), minByDate(d.date));
    return value === undefined || value >= d.value ? d : { ...d, value };
  });
}
