// One-off 12/9/26: distributor catalog campaign, first note (approved by Darrin "Send").
import { getGmailAccess, gmailSend } from "../src/lib/gmail";
const TO = ["service@meyerdc.com", "sales@discountmedicalsupplies.com"];
const SUBJECT = "Active 10 pain relief cream: who handles new products?";
const BODY = `Hi there,

I'm Darrin, and I run Active 10. We make a pain relief cream with 11 active ingredients, made in the USA, and we've been selling it to chiropractors since 2014. Over 100 chiropractors in all 50 states carry it today, and in our clinical trial 93.9% of patients had a reduction in pain.

Our chiropractors keep ordering direct from us, and I'd rather they be able to get it from you along with everything else they buy. We have a regular line and a CBD line (Active 10 PLUS), with distributor pricing already set.

Could you point me to the person who handles new topical products? I'm happy to send samples and our price file to whoever that is.

Thank you,
Darrin Cohen
CEO, Active Formulations Inc.
darrin@active10.net
800-636-4130`;
(async () => {
  const t = await getGmailAccess(); if (!t) throw new Error("no gmail token");
  const prof = await (await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", { headers: { Authorization: `Bearer ${t}` } })).json();
  console.log("mailbox:", prof.emailAddress);
  if (prof.emailAddress !== "activeformulations@gmail.com") throw new Error("wrong mailbox");
  for (const to of TO) console.log(to, await gmailSend(t, to, SUBJECT, BODY));
})();
