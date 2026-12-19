import { founderLetter } from "@/lib/outreachPitch";
import { monthDay, monthYear, shortGreeting } from "./config";

export type Mail = { subject: string; text: string };

const SIGN = "Darrin Cohen\nFounder, Active 10\n800-636-4130";

// ── cold: the chiropractor letter (unchanged from the 9/8 batch — it's the one
// that earned replies, so it is reused word for word) ─────────────────────────
const CHIRO_PARAS = [
  "I'll keep this short because I know your day is booked back to back.",
  "My name is Darrin and I make Active 10, a topical pain relief cream. Chiropractors were our first real customers. Before we ever sold a single jar online, it was DCs using it on patients during adjustments and selling it at the front desk. Years later, that's still the heart of the business — hundreds of practices around the country carry it now.",
  "The short version of why it sticks: patients use it after their adjustment and between visits, they feel the difference, and they come back to your front desk asking for more. It sells itself once it's on the shelf, and the margins actually make it worth shelf space.",
  "But I'd rather you judge that yourself than take my word for it. Reply with your shipping address and I'll personally get samples in the mail to you this week. No catch, no sales call, no ten-email follow-up sequence. Try it on yourself, try it on a few patients, and see what they say.",
  "If it earns a spot in the practice, the first order is simple: our starter kit is 3 tubes, 3 roll-ons and 10 single-use sample packets for $99 shipped. That's about $120 at normal wholesale, and $240 of retail sitting on your front desk. Setting up the account takes two minutes at wholesale.getactive10.com.",
  "Either way, thanks for reading this far. I mean that.",
];

export function chiroFirst(greeting: string, business: string): Mail {
  return { subject: `Active 10 — samples for ${business}?`, text: [greeting, ...CHIRO_PARAS, SIGN].join("\n\n") };
}

export function clubFirst(name: string | null, business: string | null): Mail {
  const l = founderLetter({ type: "club", name, business });
  return { subject: l.subject, text: l.body };
}

/**
 * The second (and last) email anyone gets. Never a reminder: Darrin 10/10/26, "when people don't
 * respond the first time it means they're not interested" (110 reminder bumps → 0 orders). It reads
 * as a brand-new first note in a NEW thread, with a bigger offer than the first email. Right now that
 * is the clearance case (24 tubes at $8), the offer that got 6 orders from 29 emails on 10/5.
 */
export function secondOffer(kind: "chiro" | "club" | "customer", greeting: string): Mail {
  const who = kind === "club"
    ? "I'm Darrin, I make Active 10, a pain relief cream. A lot of tennis players use it for sore shoulders, elbows and knees."
    : kind === "chiro"
      ? "I'm Darrin, I make Active 10, a pain relief cream. A lot of chiropractors keep it at the front desk for patients."
      : "It's Darrin from Active 10.";
  const deal = kind === "customer"
    ? "We ended up with extra stock of our original 4oz tubes, so I'm offering a case of 24 at $8 a tube to the accounts that have carried us. That's $192 plus shipping, about half our normal wholesale. They retail for $24.95, so you'd make about $400 on the case. One thing to know: these are dated February 2027, so it's a fit if you'll get through a case by then."
    : "We ended up with extra stock of our original 4oz tubes, so for new accounts I'm doing one case of 24 at $8 a tube. That's $192 plus shipping. They retail for $24.95, so you'd make about $400 on the case. One thing to know: these are dated February 2027, so it's a fit if you'll get through a case by then.";
  return {
    subject: "a case of Active 10 for $8 a tube",
    text: `${greeting}\n\n${who}\n\n${deal}\n\nTo order, just reply "send a case" and I'll invoice you. Or set up a wholesale account at wholesale.getactive10.com.\n\nIt's only while this batch lasts.\n\n${SIGN}`,
  };
}

// ── customers ───────────────────────────────────────────────────────────────
/** Modeled on the Jarrett Chirico check-in: facts about THEIR cadence, no discount. */
export function restock(greeting: string, o: { lastDate: string; days: number; gapDays: number; lastOrder: string | null; portal: boolean }): Mail {
  const weeks = Math.round(o.days / 7);
  const ask = o.lastOrder
    ? `Last time you took ${o.lastOrder}. Want me to put the same together?`
    : "Want me to put your usual order together?";
  const how = o.portal
    ? "Just reply and I'll get it out to you this week, or reorder in a couple of clicks at wholesale.getactive10.com."
    : "Just reply and I'll get it out to you this week.";
  return {
    subject: "checking in from Active 10",
    text: `${greeting}\n\nIt's been about ${weeks} weeks since your last order (${monthDay(o.lastDate)}), and you usually reorder about every ${o.gapDays} days, so I wanted to check in rather than assume anything.\n\n${ask} ${how}\n\nAnd if something changed on your end, a different supplier or changes at the practice, I'd genuinely rather know than keep wondering.\n\nThanks,\nDarrin\nActive 10`,
  };
}

/** Lapsed wholesale accounts: 15% off one order, any size (Darrin, 9/10/26 — was 20%). */
export function winback(greeting: string, o: { lastDate: string; portal: boolean }): Mail {
  const online = o.portal
    ? " Or order online at wholesale.getactive10.com with code WELCOMEBACK."
    : "";
  return {
    subject: "15% off your next Active 10 order",
    text: `${greeting}\n\nYour last Active 10 order was back in ${monthYear(o.lastDate)}, so I wanted to reach out personally. We're still here, and my cofounder June and I still pack most orders ourselves.\n\nIf you'd like to restock, I'll take 15% off your next order, any size. Easiest way: reply with what you'd like and I'll send you an invoice.${online}\n\nAnd if it's no longer a fit, no hard feelings. A one-line reply telling me why would honestly help.\n\n${SIGN}`,
  };
}

/** In-thread reply the moment someone answers a sample letter with "yes" / their address. */
export function sampleConfirm(): string {
  return `Thanks so much! Got it, and we'll get your samples on the road in the next day or two.

Try one on yourself first, then hand a few of the packets to patients who come in sore and see what they say.

If it earns a spot at the front desk, just reply here and I'll get you set up.

${SIGN}`;
}

/** In-thread note the moment the samples are packed and handed to USPS. Business-formal on
 *  purpose (Darrin 12/9/26: the first version read "too casual and AI"). */
export function sampleShipped(tracking: string | null, eta: string, shippedOn = "today"): string {
  const lines = tracking
    ? `Tracking number: ${tracking}
Track your package: https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(tracking)}
Estimated delivery: ${eta}`
    : `Estimated delivery: ${eta}`;
  return `Hello,

Thank you for requesting samples of Active 10. Your package shipped ${shippedOn} via USPS.

${lines}

We recommend trying the product yourself first, and then with a few patients who present with muscle or joint soreness. I will follow up about two weeks after delivery to hear your feedback and answer any questions.

Best regards,

${SIGN}`;
}

/** In-thread note the day USPS shows the samples delivered (Darrin 12/12/26). Same formal voice.
 *  12/18/26: never offers a free resend. Shops (type "retail") have customers, not patients. */
export function sampleDelivered(type?: string | null): string {
  const shop = type === "retail";
  return `Hello,

USPS shows that your Active 10 samples were delivered.${shop ? "" : " If you do not see the package, please check with your front desk."}

I will follow up in about two weeks to hear how it worked for you and your ${shop ? "customers" : "patients"}.

Best regards,

${SIGN}`;
}

/** Second follow-up, two weeks after the first, in the same thread. */
export function sampleFollowup2(greeting: string): Mail {
  return {
    subject: "Following up on your Active 10 samples",
    text: `${greeting}

I wanted to check back in on the Active 10 samples. Have you had a chance to try them yourself or with any patients? Even a short note on what you thought would be helpful.

If you would like to carry it, either starter kit can be ordered by replying here or through https://wholesale.getactive10.com, and I am happy to answer any questions.

Best regards,

${SIGN}`,
  };
}

/** Third and last follow-up, two weeks after the second. */
export function sampleFollowup3(greeting: string): Mail {
  return {
    subject: "Following up on your Active 10 samples",
    text: `${greeting}

This is my last note about the Active 10 samples, as I do not want to fill your inbox. If the timing is not right, no problem at all. If you would like to try it in your office, just reply here and I will take care of the rest.

Thank you again for giving it a look.

Best regards,

${SIGN}`,
  };
}

/** After a sample went out and nothing came back. */
export function sampleFollowup(greeting: string): Mail {
  return {
    subject: "Following up on your Active 10 samples",
    text: `${greeting}

I am following up on the Active 10 samples we sent to your office. I hope they arrived safely, and I would value your feedback and that of your patients.

If you would like to carry Active 10, we offer it in two formulas:

Active 10 PLUS (our CBD formula): the starter kit includes 3 PLUS tubes, 3 PLUS roll-ons and 10 single-use sample packets for $99, shipping included. That is about $240 at retail.

Active 10 Original (our regular formula, no CBD): the starter kit includes 3 Original tubes, 3 Original roll-ons and 10 single-use sample packets for $79, shipping included. That is about $192 at retail.

You may reply to this email with the kit you prefer and I will send an invoice, or order either kit through our wholesale portal, where both are on your home page:
https://wholesale.getactive10.com

Thank you for trying Active 10.

Best regards,

${SIGN}`,
  };
}
