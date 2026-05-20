const nodemailer = require('nodemailer');

const transporter = nodemailer.createTransport({
  host:   process.env.SMTP_HOST,
  port:   parseInt(process.env.SMTP_PORT, 10) || 587,
  secure: process.env.SMTP_SECURE === 'true',
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
});

// Verify SMTP connectivity on startup (non-blocking).
// Log a clear error if credentials are missing or wrong so it's visible in Docker logs.
if (process.env.SMTP_USER && process.env.SMTP_PASS) {
  transporter.verify().then(() => {
    console.log('[mailer] SMTP connection verified OK — emails will be sent');
  }).catch(err => {
    console.error('[mailer] SMTP connection FAILED — emails will NOT be sent:', err.message);
    console.error('[mailer] Check SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS env vars');
  });
} else {
  console.warn('[mailer] SMTP_USER or SMTP_PASS not set — email sending is DISABLED');
}

/**
 * Send an email. Skips silently if SMTP is not configured.
 * All errors are logged (not silently swallowed) so they appear in Docker logs.
 * @param {object} opts - { to, subject, text, html? }
 */
async function sendMail(opts) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) {
    console.warn('[mailer] Skipping email (SMTP not configured):', opts.subject);
    return;
  }
  try {
    const info = await transporter.sendMail({
      from: '"RaidCloud EventSnapAI" <noreply@raidcloud.in>',
      ...opts,
    });
    console.log('[mailer] Email sent OK:', opts.subject, '→', info.messageId);
  } catch (err) {
    // Throw so the caller can decide how to handle (e.g. log without crashing)
    console.error('[mailer] Failed to send email:', opts.subject, '|', err.message);
    throw err;
  }
}

module.exports = { sendMail };

/**
 * Send a payment received notification email.
 * To:  info@raidcloud.in (admin always)
 * CC:  manager email (if provided)
 * Subject: Payment Received | {N} Photos | {Manager Name} | {Event Name}
 *
 * @param {object} opts
 * @param {string} opts.eventName
 * @param {string} opts.managerName
 * @param {string|null} opts.managerEmail
 * @param {string} opts.clientName
 * @param {number} opts.photoCount
 * @param {number} opts.pricePerPhoto  (INR)
 * @param {number} opts.totalAmount    (INR)
 * @param {string} opts.razorpayOrderId
 * @param {string} opts.razorpayPaymentId
 * @param {string} opts.paidAt          (ISO string)
 */
async function sendPaymentNotificationEmail(opts) {
  const {
    eventName, managerName, managerEmail, clientName,
    photoCount, pricePerPhoto, totalAmount,
    razorpayOrderId, razorpayPaymentId, paidAt,
  } = opts;

  const formattedDate = new Date(paidAt).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const subject = `Payment Received | ${photoCount} Photo${photoCount !== 1 ? 's' : ''} | ${managerName} | ${eventName}`;

  const html = `
<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <style>
    body { font-family: 'Segoe UI', Arial, sans-serif; background: #f0f2f5; margin: 0; padding: 20px; }
    .card { background: #fff; border-radius: 12px; max-width: 560px; margin: 0 auto;
            box-shadow: 0 4px 20px rgba(0,0,0,0.08); overflow: hidden; }
    .header { background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
              padding: 28px 32px; text-align: center; }
    .header h1 { color: #4CAFE3; font-size: 22px; margin: 0; letter-spacing: 1px; }
    .header p  { color: rgba(255,255,255,0.6); font-size: 13px; margin: 6px 0 0; }
    .badge { display: inline-block; background: #22c55e; color: #fff;
             font-weight: 700; font-size: 11px; padding: 4px 12px; border-radius: 20px;
             margin-top: 12px; letter-spacing: 0.5px; }
    .body { padding: 28px 32px; }
    .section-title { font-size: 11px; font-weight: 700; color: #9ca3af;
                     text-transform: uppercase; letter-spacing: 1px; margin-bottom: 12px; }
    table { width: 100%; border-collapse: collapse; }
    td { padding: 10px 0; border-bottom: 1px solid #f3f4f6; font-size: 14px; color: #374151; }
    td:first-child { color: #6b7280; width: 45%; }
    .total-row td { font-size: 17px; font-weight: 700; color: #1a1a2e; border-bottom: none; padding-top: 14px; }
    .txn-box { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px;
               padding: 12px 16px; margin-top: 20px; font-size: 12px; color: #6b7280; word-break: break-all; }
    .txn-box strong { color: #374151; display: block; margin-bottom: 4px; font-size: 11px; text-transform: uppercase; }
    .footer { background: #f9fafb; border-top: 1px solid #e5e7eb;
              padding: 16px 32px; text-align: center; font-size: 12px; color: #9ca3af; }
  </style>
</head>
<body>
  <div class="card">
    <div class="header">
      <h1>⚡ EventSnapAI</h1>
      <p>by RaidCloud</p>
      <span class="badge">✓ PAYMENT RECEIVED</span>
    </div>
    <div class="body">
      <p class="section-title">Transaction Details</p>
      <table>
        <tr><td>Event</td><td><strong>${eventName}</strong></td></tr>
        <tr><td>Manager</td><td>${managerName}</td></tr>
        <tr><td>Client</td><td>${clientName}</td></tr>
        <tr><td>Photos Purchased</td><td>${photoCount}</td></tr>
        <tr><td>Price per Photo</td><td>₹${pricePerPhoto.toFixed(2)}</td></tr>
        <tr><td>Date &amp; Time</td><td>${formattedDate} IST</td></tr>
        <tr class="total-row"><td>Total Received</td><td>₹${totalAmount.toFixed(2)}</td></tr>
      </table>
      <div class="txn-box">
        <strong>Razorpay Order ID</strong>${razorpayOrderId}
      </div>
      <div class="txn-box" style="margin-top:8px">
        <strong>Razorpay Payment ID</strong>${razorpayPaymentId}
      </div>
    </div>
    <div class="footer">
      Powered by EventSnapAI · RaidCloud &nbsp;|&nbsp; This is an automated notification
    </div>
  </div>
</body>
</html>`;

  const text = `Payment Received — EventSnapAI\n\nEvent: ${eventName}\nManager: ${managerName}\nClient: ${clientName}\nPhotos: ${photoCount}\nPrice/Photo: ₹${pricePerPhoto.toFixed(2)}\nTotal: ₹${totalAmount.toFixed(2)}\nDate: ${formattedDate} IST\nOrder ID: ${razorpayOrderId}\nPayment ID: ${razorpayPaymentId}`;

  const mailOpts = {
    to:      'info@raidcloud.in',
    subject,
    html,
    text,
  };
  if (managerEmail) {
    mailOpts.cc = managerEmail;
  }

  try {
    await sendMail(mailOpts);
  } catch (err) {
    // Log but don't throw — webhook must succeed even if email fails
    console.error('[mailer] Payment notification email failed:', err.message);
  }
}

module.exports = { sendMail, sendPaymentNotificationEmail };

