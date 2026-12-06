import { test } from 'node:test';
import assert from 'node:assert/strict';
import { keyBoxCodeFor, buildPinText, buildPinEmail } from './messaging';

const RAW = JSON.stringify({ Giardino: '1111', Paraíso: '2222', Penthouse: 3333 });

test('key box code matches unit name ignoring case and accents', () => {
  assert.equal(keyBoxCodeFor('Paraiso', RAW), '2222');
  assert.equal(keyBoxCodeFor('giardino', RAW), '1111');
  assert.equal(keyBoxCodeFor('Penthouse', RAW), '3333');
});

test('no code without env, with bad JSON or unknown unit', () => {
  assert.equal(keyBoxCodeFor('Giardino', undefined), undefined);
  assert.equal(keyBoxCodeFor('Giardino', '{bad'), undefined);
  assert.equal(keyBoxCodeFor('Il Buco entero', RAW), undefined);
});

test('check-in text carries the key box code only when present', () => {
  const base = { guestName: 'Ana', pin: 4821, propertyName: 'Giardino', checkIn: '2026-11-06', checkOut: '2026-11-08' };
  assert.ok(!buildPinText(base).includes('Caja de llaves'));
  const t = buildPinText({ ...base, keyBoxCode: '1111' });
  assert.ok(t.includes('Caja de llaves (Giardino): *1111*'));
  assert.ok(t.includes('Tu código de puerta: *4821*'));
  assert.ok(t.includes('ilbuco.com.ar/images/key-box.jpg'));
  assert.ok(!buildPinText(base).includes('key-box.jpg'));
});

test('key box photo sits next to its code in the email, only when the unit has a box', () => {
  const base = { guestName: 'Ana', pin: 4821, propertyName: 'Paraíso', checkIn: '2026-11-06', checkOut: '2026-11-08' };
  const { html } = buildPinEmail({ ...base, keyBoxCode: '2222' });
  const code = html.indexOf('>2222<');
  const img = html.indexOf('<img src="https://ilbuco.com.ar/images/key-box.jpg"');
  assert.ok(code > 0 && img > code && img - code < 400);
  assert.ok(html.includes('Al costado de la puerta de Paraíso'));
  assert.ok(!buildPinEmail(base).html.includes('key-box.jpg'));
});

test('door code message says how to enter it: panel, code, ↵, video', () => {
  const base = { guestName: 'Ana', pin: 4821, propertyName: 'Giardino', checkIn: '2026-11-08T15:00:00Z', checkOut: '2026-11-10T15:00:00Z' };
  const t = buildPinText(base);
  assert.ok(t.includes('marcá *4821* y apretá ↵'));
  assert.ok(t.includes('type *4821* and press ↵'));
  assert.ok(t.includes('youtube.com/shorts/pNSzziDel-w'));
  const { html } = buildPinEmail(base);
  assert.ok(html.includes('apretá <b>↵</b>'));
  assert.ok(html.includes('pNSzziDel-w'));
  assert.ok(t.includes('ilbuco.com.ar/images/door-keypad.jpg'));
  assert.ok(html.includes('<img src="https://ilbuco.com.ar/images/door-keypad.jpg"'));
});

test('check-in message gives the house manager contact', () => {
  const base = { guestName: 'Ana', pin: 4821, propertyName: 'Giardino', checkIn: '2026-11-06', checkOut: '2026-11-08' };
  assert.ok(buildPinText(base).includes('wa.me/5492254612897'));
  assert.ok(buildPinEmail(base).html.includes('wa.me/5492254612897'));
});

test('a check-in message with the same code in the thread blocks a repeat', async () => {
  const { pinAlreadyInThread } = await import('./messaging');
  const sent = { sender_role: 'host', content: '🔑 *Paraiso — Check-in*\n\nCódigo: 4821#\n' };
  assert.equal(pinAlreadyInThread([sent], 4821), true);
  assert.equal(pinAlreadyInThread([sent], '4821'), true);
  assert.equal(pinAlreadyInThread([sent], 482), false);           // not a substring match
  assert.equal(pinAlreadyInThread([sent], 9999), false);          // a new code is sent
  assert.equal(pinAlreadyInThread([{ ...sent, sender_role: 'guest' }], 4821), false);
  assert.equal(pinAlreadyInThread([{ sender_role: 'host', content: 'tu reserva 4821' }], 4821), false);
  assert.equal(pinAlreadyInThread([], 4821), false);
});

test('check-out reminder: time, key box only where there is one, asks when they leave', async () => {
  const { buildCheckoutReminderText, checkoutReminderInThread } = await import('./messaging');
  const t = buildCheckoutReminderText({ guestName: 'Ana', propertyName: 'Giardino', keyBoxCode: '1111' });
  assert.match(t, /hasta las 11:00/);
  assert.match(t, /caja de llaves al lado de la puerta de Giardino/);
  assert.match(t, /A qué hora/);
  assert.doesNotMatch(t, /1111/);                                   // the box code is not repeated
  assert.doesNotMatch(buildCheckoutReminderText({ guestName: 'Ana', propertyName: 'Il Buco entero' }), /caja/);
  const now = Date.parse('2026-12-06T22:00:00Z');
  const msg = { sender_role: 'host', content: t, created_at: '2026-12-06T21:30:00Z' };
  assert.equal(checkoutReminderInThread([msg], now), true);
  assert.equal(checkoutReminderInThread([{ ...msg, created_at: '2026-11-20T21:30:00Z' }], now), false); // earlier stay
  assert.equal(checkoutReminderInThread([{ ...msg, sender_role: 'guest' }], now), false);
});
