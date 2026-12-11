/**
 * Multi-channel PIN delivery dispatcher.
 *
 * Channels:
 *   - Hostex thread (Airbnb / Booking.com / direct-site chat via sendMessage) — primary
 *   - Email (Mailgun, when configured)
 * WhatsApp is not a server-side channel: WAHA was removed (2026-10-08) and
 * WhatsApp Web is only reachable from the owner's Mac, not from Vercel.
 *
 * Each channel is independent — a failure in one doesn't block the others.
 * Results are recorded per-channel for the Nimda dashboard.
 */

import { sendEmail, isMailConfigured } from './mail';
import { sendMessage, getConversation } from './hostex-api';
import type { ChannelStatus, DeliveryChannel } from './guest-ops-store';

// ─── Key boxes ───────────────────────────────────────────────────────────────

/**
 * Key-box code for a unit, from env KEYBOX_CODES (JSON object keyed by unit
 * name, e.g. {"Giardino":"1234"}). The repo is public, so codes never live in
 * source. Matching ignores case and accents ("Paraíso" = "Paraiso").
 */
export function keyBoxCodeFor(propertyName: string, raw = process.env.KEYBOX_CODES): string | undefined {
  if (!raw || !propertyName) return undefined;
  let map: Record<string, unknown>;
  try { map = JSON.parse(raw); } catch { return undefined; }
  const norm = (x: string) => x.normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();
  const want = norm(propertyName);
  for (const [k, v] of Object.entries(map)) {
    if (norm(k) === want && (typeof v === 'string' || typeof v === 'number') && String(v).trim()) return String(v).trim();
  }
  return undefined;
}

// ─── Message templates ───────────────────────────────────────────────────────

/** Melody, who looks after the house: guests reach her for anything on site (Melody 28.11: guests did not have her number). */
export const HOUSE_MANAGER_WA = 'https://wa.me/5492254612897';

export interface PinMessageData {
  guestName: string;
  pin: number | string;
  propertyName: string;
  checkIn: string;
  checkOut: string;
  /** WhatsApp number for the guest to message us (for contact capture) */
  wabaNumber?: string;
  address?: string;
  /** Code of the unit's key box, when the unit has one */
  keyBoxCode?: string;
}

/** Host's 18-second clip of the front door: touch the panel, code, ↵, green light, handle down. */
export const DOOR_VIDEO_URL = 'https://www.youtube.com/shorts/pNSzziDel-w';
/** Melody's 1-minute walk-through: front door, suite key, key box (codes blurred; public/guest/arrival.mp4). */
export const ARRIVAL_VIDEO_URL = 'https://ilbuco.com.ar/guest/arrival.mp4';
/** Four-step picture of the same keypad with ↵ circled (public/images/door-keypad.jpg). */
export const DOOR_PICTURE_URL = 'https://ilbuco.com.ar/images/door-keypad.jpg';
/** The key box next to each unit's door (public/images/key-box.jpg); its code is per unit and permanent. */
export const KEYBOX_PICTURE_URL = 'https://ilbuco.com.ar/images/key-box.jpg';

/**
 * Build the PIN delivery message text (WhatsApp / Hostex thread).
 * Bilingual ES/EN since most guests are Spanish or English speakers.
 */
export function buildPinText(data: PinMessageData): string {
  const dateStr = (iso: string) => {
    const d = new Date(iso);
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };

  let msg = `🔑 *${data.propertyName} — Check-in*\n\n`;
  msg += `Hola ${data.guestName}! / Hi ${data.guestName}!\n\n`;
  msg += `Your door code: *${data.pin}*\n`;
  msg += `Tu código de puerta: *${data.pin}*\n`;
  if (data.keyBoxCode) {
    msg += `Key box (${data.propertyName}): *${data.keyBoxCode}*\n`;
    msg += `Caja de llaves (${data.propertyName}): *${data.keyBoxCode}*\n`;
    msg += `It is the box next to the door of ${data.propertyName} / Es la caja al costado de la puerta de ${data.propertyName}:\n`;
    msg += `🖼 ${KEYBOX_PICTURE_URL}\n`;
    msg += `Every time you go out, leave the key in the box / Cada vez que salgas, dejá la llave en la caja.\n`;
    msg += `🎥 Door, key and box / Puerta, llave y caja: ${ARRIVAL_VIDEO_URL}\n`;
  }
  msg += `\n`;
  msg += `How to open the front door: touch the black panel to light it up, type *${data.pin}* and press ↵ (bottom right). Green light → push the handle down.\n`;
  msg += `Cómo abrir la puerta principal: tocá el panel negro para que se encienda, marcá *${data.pin}* y apretá ↵ (abajo a la derecha). Luz verde → bajá la manija.\n`;
  msg += `🖼 ${DOOR_PICTURE_URL}\n`;
  msg += `🎥 ${DOOR_VIDEO_URL}\n`;
  msg += `\n`;
  msg += `Check-in: ${dateStr(data.checkIn)}\n`;
  msg += `Check-out: ${dateStr(data.checkOut)}\n`;
  if (data.address) {
    msg += `Address: ${data.address}\n`;
    msg += `Dirección: ${data.address}\n`;
  }
  msg += `\nThe code works during your stay only.\n`;
  msg += `El código funciona solo durante tu estadía.\n`;
  msg += `\n🍽️ Dishes and things from your suite go back to your suite after using them in the living room.\n`;
  msg += `La vajilla y las cosas de tu suite vuelven a tu suite después de usarlas en el living.\n`;
  msg += `\n🏠 House manager / Encargada de la casa: Melody, ${HOUSE_MANAGER_WA}\n`;
  if (data.wabaNumber) {
    msg += `\n📱 Questions? WhatsApp us: https://wa.me/${data.wabaNumber.replace(/[^\d]/g, '')}`;
  }
  return msg;
}

/**
 * Build the PIN delivery email HTML.
 */
export function buildPinEmail(data: PinMessageData): { subject: string; html: string; text: string } {
  const dateStr = (iso: string) =>
    new Date(iso).toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });

  const subject = `🔑 Your door code for ${data.propertyName} / Tu código de acceso`;
  const text = buildPinText(data);

  const html = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, sans-serif; max-width: 480px; margin: 0 auto; padding: 24px;">
      <h2 style="color: #1e293b;">🔑 ${data.propertyName}</h2>
      <p style="color: #475569; font-size: 16px;">Hola ${data.guestName}! / Hi ${data.guestName}!</p>
      <div style="background: #f1f5f9; border-radius: 12px; padding: 24px; text-align: center; margin: 16px 0;">
        <p style="color: #64748b; font-size: 14px; margin: 0 0 8px;">Your door code / Tu código</p>
        <p style="font-size: 36px; font-weight: bold; letter-spacing: 8px; color: #0f172a; margin: 0;">${data.pin}</p>
      </div>
      <p style="color: #0f172a; font-size: 16px; line-height: 1.5;">
        Touch the black panel to light it up, type <b>${data.pin}</b> and press <b>↵</b> (bottom right). Green light → push the handle down.<br>
        Tocá el panel negro para que se encienda, marcá <b>${data.pin}</b> y apretá <b>↵</b> (abajo a la derecha). Luz verde → bajá la manija.<br>
        <a href="${DOOR_VIDEO_URL}">🎥 Video</a>
      </p>
      <img src="${DOOR_PICTURE_URL}" alt="1 Tocá el panel · 2 Marcá tu código · 3 Apretá ↵ · 4 Luz verde: bajá la manija" width="432" style="width: 100%; max-width: 432px; height: auto; border-radius: 12px; display: block; margin: 8px 0 16px;">
      ${data.keyBoxCode ? `<div style="background: #f1f5f9; border-radius: 12px; padding: 16px; text-align: center; margin: 16px 0;">
        <p style="color: #334155; font-size: 14px; margin: 0 0 8px;">Key box / Caja de llaves — ${data.propertyName}</p>
        <p style="font-size: 28px; font-weight: bold; letter-spacing: 6px; color: #0f172a; margin: 0 0 12px;">${data.keyBoxCode}</p>
        <img src="${KEYBOX_PICTURE_URL}" alt="Key box next to the door of ${data.propertyName} / Caja de llaves al costado de la puerta de ${data.propertyName}" width="200" style="width: 200px; max-width: 100%; height: auto; border-radius: 12px; display: block; margin: 0 auto;">
        <p style="color: #334155; font-size: 14px; margin: 8px 0 0;">Next to the door of ${data.propertyName} / Al costado de la puerta de ${data.propertyName}</p>
      </div>` : ''}
      <table style="width: 100%; color: #475569; font-size: 14px;">
        <tr><td style="padding: 4px 0;">Check-in:</td><td style="font-weight: 600;">${dateStr(data.checkIn)}</td></tr>
        <tr><td style="padding: 4px 0;">Check-out:</td><td style="font-weight: 600;">${dateStr(data.checkOut)}</td></tr>
        ${data.address ? `<tr><td style="padding: 4px 0;">Address:</td><td style="font-weight: 600;">${data.address}</td></tr>` : ''}
      </table>
      <p style="color: #94a3b8; font-size: 12px; margin-top: 24px;">
        The code works during your stay only. El código funciona solo durante tu estadía.
      </p>
      <p style="color: #0f172a; font-size: 16px;">🏠 House manager / Encargada de la casa: <a href="${HOUSE_MANAGER_WA}">Melody</a></p>
      ${data.wabaNumber ? `<p style="color: #64748b; font-size: 14px;"><a href="https://wa.me/${data.wabaNumber.replace(/[^\d]/g, '')}">📱 Questions? WhatsApp us</a></p>` : ''}
    </div>
  `;

  return { subject, html, text };
}

// ─── Delivery ────────────────────────────────────────────────────────────────

export interface DeliveryResult {
  channel: DeliveryChannel;
  sent: boolean;
  error?: string;
}

// ─── Check-out reminder (evening before) ────────────────────────────────────

export const CHECKOUT_REMINDER_MARK = '🧳';

/** Evening-before reminder: check-out time, key back in its box, and when they leave (housekeeping plans by it). */
export function buildCheckoutReminderText(d: { guestName: string; propertyName: string; keyBoxCode?: string }): string {
  const key = d.keyBoxCode
    ? `Please leave the key in the key box next to the door of ${d.propertyName}.\n` +
      `Dejá la llave en la caja de llaves al lado de la puerta de ${d.propertyName}.\n\n`
    : '';
  return `${CHECKOUT_REMINDER_MARK} *${d.propertyName} — Check-out*\n\n` +
    `Hola ${d.guestName}! / Hi ${d.guestName}!\n\n` +
    `Mañana el check-out es hasta las 11:00. / Check-out tomorrow is by 11:00.\n\n` +
    key +
    `¿A qué hora piensan salir? Así organizamos la limpieza.\n` +
    `What time do you plan to leave? It helps us plan the cleaning.\n\n` +
    `¿Quieren quedarse más? Escribinos. / Want to stay longer? Message us.`;
}

/** Sent in the last 36 h (a repeat guest's thread keeps reminders of earlier stays). */
export function checkoutReminderInThread(
  messages: Array<{ sender_role?: string; content?: string | null; created_at?: string }>,
  now = Date.now(),
): boolean {
  return messages.some(m => m.sender_role === 'host'
    && (m.content ?? '').startsWith(`${CHECKOUT_REMINDER_MARK} *`)
    && (!m.created_at || now - new Date(m.created_at).getTime() < 36 * 3600_000));
}

/** A check-in message with this exact code is already in the host's side of the thread. */
export function pinAlreadyInThread(
  messages: Array<{ sender_role?: string; content?: string | null }>,
  pin: string | number,
): boolean {
  const code = String(pin);
  const re = new RegExp(`(^|\\D)${code}(\\D|$)`);
  return messages.some(m =>
    m.sender_role === 'host' && (m.content ?? '').includes('🔑') && re.test(m.content ?? ''));
}

/**
 * Attempt to deliver the PIN via a single channel.
 */
async function deliverViaChannel(
  channel: DeliveryChannel,
  data: PinMessageData,
  opts: { conversationId?: string }
): Promise<DeliveryResult> {
  try {
    switch (channel) {
      case 'whatsapp':
        return { channel, sent: false, error: 'WhatsApp is not available from the server' };

      case 'email':
        // Sent by deliverPin() once it has the guest's address; reaching here means it could not.
        return { channel, sent: false, error: isMailConfigured() ? 'No guest email' : 'Mailgun not configured' };

      case 'hostex': {
        if (!opts.conversationId) return { channel, sent: false, error: 'No conversation ID' };
        // The thread is the ledger: concurrent cron jobs can overwrite the "sent" flag in the
        // stored state (David Calvelo got the same code 4 times, 2026-12-05) — never repeat it.
        const thread = await getConversation(opts.conversationId).catch(() => null);
        if (thread && pinAlreadyInThread(thread.messages ?? [], data.pin)) return { channel, sent: true };
        await sendMessage(opts.conversationId, buildPinText(data));
        return { channel, sent: true };
      }

      default:
        return { channel, sent: false, error: `Unknown channel: ${channel}` };
    }
  } catch (err) {
    return { channel, sent: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * OTA relay addresses (Booking guest.booking.com, Airbnb, Expedia) drop mail from senders
 * not approved in the extranet — Booking bounced the PIN emails on 2026-12-02 while we counted
 * them as sent. The Hostex thread reaches these guests, so they get no email channel.
 */
const OTA_RELAY_DOMAINS = ['guest.booking.com', 'guest.airbnb.com', 'm.expediapartnercentral.com'];
export function isOtaRelayEmail(addr?: string | null): boolean {
  const d = (addr ?? '').trim().toLowerCase().split('@')[1] ?? '';
  return OTA_RELAY_DOMAINS.some(x => d === x || d.endsWith('.' + x));
}

/** Channels worth trying for this guest: no email to an OTA relay address. */
export function pinChannelsFor(guestEmail?: string | null): DeliveryChannel[] {
  return isOtaRelayEmail(guestEmail) ? ['hostex'] : ['email', 'hostex'];
}

export interface DeliverPinOptions {
  guestEmail?: string;
  conversationId?: string;
  /** Which channels to try. Default: email + hostex. */
  channels?: DeliveryChannel[];
}

/**
 * Deliver the PIN across all configured channels.
 * Returns per-channel results. Each channel is independent.
 */
export async function deliverPin(
  data: PinMessageData,
  opts: DeliverPinOptions
): Promise<ChannelStatus[]> {
  const channels = (opts.channels ?? ['email', 'hostex']).filter(ch => ch !== 'email' || !isOtaRelayEmail(opts.guestEmail));
  const results: ChannelStatus[] = [];

  // Run all channels in parallel — they're independent
  const deliveries = channels.map(async (channel) => {
    const result = await deliverViaChannel(channel, data, {
      conversationId: opts.conversationId,
    });

    // Special case: email needs guestEmail injected from opts
    if (channel === 'email' && opts.guestEmail && isMailConfigured()) {
      try {
        const email = buildPinEmail(data);
        await sendEmail({ to: opts.guestEmail, ...email });
        return {
          channel: 'email' as const,
          sent: true,
          sentAt: new Date().toISOString(),
        } satisfies ChannelStatus;
      } catch (err) {
        return {
          channel: 'email' as const,
          sent: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies ChannelStatus;
      }
    }

    return {
      channel: result.channel,
      sent: result.sent,
      sentAt: result.sent ? new Date().toISOString() : undefined,
      error: result.error,
    } satisfies ChannelStatus;
  });

  const settled = await Promise.all(deliveries);
  results.push(...settled);

  return results;
}
