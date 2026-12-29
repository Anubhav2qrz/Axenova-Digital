/**
 * Axenova Digital — Free 24/7 Serverless Gmail UPI Credit Observer
 *
 * Runs completely free inside Google Apps Script (no PC, no VPS, no credit card).
 * Polls your bank-alert Gmail inbox every 1 minute for incoming UPI credit emails
 * and forwards them to your Netlify webhook (`POST /api/upi/observer`).
 *
 * Setup (2 minutes):
 * 1. Open https://script.google.com -> New Project.
 * 2. Paste this entire file and replace OBSERVER_SECRET with the exact same value
 *    you added as `UPI_OBSERVER_SECRET` in Netlify Environment Variables.
 * 3. Run `checkUpiCreditEmails()` once manually to grant Gmail permission.
 * 4. Click Triggers (clock icon) -> Add Trigger:
 *      Function: checkUpiCreditEmails
 *      Event source: Time-driven
 *      Type: Minutes timer -> Every minute
 */

const WEBHOOK_URL = "https://axenovadigital.in/api/upi/observer";
const OBSERVER_SECRET = "REPLACE_WITH_YOUR_UPI_OBSERVER_SECRET";
const PROCESSED_LABEL = "axenova_upi_processed";

function checkUpiCreditEmails() {
  let label = GmailApp.getUserLabelByName(PROCESSED_LABEL);
  if (!label) label = GmailApp.createLabel(PROCESSED_LABEL);

  const query =
    'newer_than:1d (credited OR "received" OR "UPI") (INR OR Rs OR "₹") -label:' +
    PROCESSED_LABEL;
  const threads = GmailApp.search(query, 0, 20);

  for (const thread of threads) {
    const messages = thread.getMessages();
    const latest = messages[messages.length - 1];
    const bodyText =
      (latest.getSubject() || "") + "\n" + (latest.getPlainBody() || "");

    const payload = {
      source: "GMAIL",
      text: bodyText.slice(0, 2000),
    };

    try {
      const res = UrlFetchApp.fetch(WEBHOOK_URL, {
        method: "post",
        contentType: "application/json",
        headers: {
          "X-Observer-Secret": OBSERVER_SECRET,
        },
        payload: JSON.stringify(payload),
        muteHttpExceptions: true,
      });

      if (res.getResponseCode() >= 200 && res.getResponseCode() < 300) {
        thread.addLabel(label);
      }
    } catch (err) {
      console.error("Webhook forward failed:", err);
    }
  }
}
