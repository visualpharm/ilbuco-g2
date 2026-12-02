import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isOtaRelayEmail, pinChannelsFor } from './messaging';

test('Booking, Airbnb and Expedia relay addresses are recognised', () => {
  assert.equal(isOtaRelayEmail('vbelu.123456@guest.booking.com'), true);
  assert.equal(isOtaRelayEmail('X@Guest.Booking.com '), true);
  assert.equal(isOtaRelayEmail('a@guest.airbnb.com'), true);
  assert.equal(isOtaRelayEmail('a@m.expediapartnercentral.com'), true);
});

test('real guest addresses and empty values are not relays', () => {
  assert.equal(isOtaRelayEmail('luciano@gmail.com'), false);
  assert.equal(isOtaRelayEmail('a@booking.com'), false);
  assert.equal(isOtaRelayEmail('a@notguest.booking.com.ar'), false);
  assert.equal(isOtaRelayEmail(undefined), false);
  assert.equal(isOtaRelayEmail(''), false);
});

test('a relay guest gets the PIN only through the Hostex thread', () => {
  assert.deepEqual(pinChannelsFor('x@guest.booking.com'), ['hostex']);
  assert.deepEqual(pinChannelsFor('x@gmail.com'), ['email', 'hostex']);
  assert.deepEqual(pinChannelsFor(undefined), ['email', 'hostex']);
});
