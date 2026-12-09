const config = require('../config');
const db = require('../db');

// ---------------------------------------------------------------------
// How email notifications go out:
//   NOTIFICATION_DRIVER=mock     (default) every notification is saved in the database only: the user sees it in the
//                                notification bell and admins in the log. Nothing leaves the server.
//   NOTIFICATION_DRIVER=aws_ses  email notifications (channel 'ses_email') are ALSO sent to the recipient's inbox
//                                through Amazon SES, from AWS_SES_SENDER_EMAIL.
// The database record always comes first, so the bell and the admin log work whether or not the email arrives.
// Sending is best effort: a failed or slow email never fails the booking, review or return that triggered it.
// ---------------------------------------------------------------------
const useSes = config.notificationDriver === 'aws_ses';

let SES = null;
let ses = null;
if (useSes) {
  SES = require('@aws-sdk/client-sesv2');
  // No keys in the code or .env: on EC2 the SDK picks up the server's IAM role automatically
  ses = new SES.SESv2Client({ region: config.aws.region });
}

// Emails a saved 'ses_email' notification (its title becomes the subject, its body the plain-text message).
// It runs after the surrounding transaction commits (db.onCommit; at once when there is none), so a slow network call
// never holds the database, and the request does not wait for it. A failure is logged in one line, nothing more.
function deliverEmail(record) {
  if (!useSes || !record || record.channel !== 'ses_email' || !record.recipient) return;
  db.onCommit(() => {
    try {
      ses.send(new SES.SendEmailCommand({
        FromEmailAddress: config.aws.sesSender,
        Destination: { ToAddresses: [record.recipient] },
        Content: {
          Simple: {
            Subject: { Data: record.title, Charset: 'UTF-8' },
            Body: { Text: { Data: record.body, Charset: 'UTF-8' } }
          }
        }
      }))
        .then(() => console.log(`[AWS SES] Emailed "${record.title}" to ${record.recipient}`))
        .catch(err => console.error(`[AWS SES] Could not email ${record.recipient} ("${record.title}"): ${err.name}: ${err.message}`));
    } catch (err) {
      console.error(`[AWS SES] Could not email ${record.recipient} ("${record.title}"): ${err.message}`);
    }
  });
}

class NotificationService {
  /**
   * Dispatches booking confirmation email via AWS SES (or local mock logger)
   */
  static async sendBookingConfirmation({ user, booking, car }) {
    const title = `WayFare Booking Confirmed: ${booking.id}`;
    const body = `Dear ${user.name},
Your reservation for ${car.title} (Plate: ${car.plate_number}) is CONFIRMED.
Pickup: ${booking.pickup_location} on ${booking.start_date}
Return: ${booking.dropoff_location} on ${booking.end_date}
Duration: ${booking.days} Day(s)
Total Rental: PKR ${booking.total_price.toLocaleString()}
Refundable Deposit: PKR ${booking.security_deposit.toLocaleString()}
Booking ID: ${booking.id}

Thank you for choosing WayFare!`;

    // Persist notification log
    const record = await db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title,
      body
    });

    if (useSes) {
      deliverEmail(record);
    } else {
      console.log(`[AWS SES Mock] Sent confirmation email to ${user.email} for booking ${booking.id}`);
    }

    return record;
  }

  /**
   * Dispatches SMS alert via AWS SNS (or local mock logger)
   */
  static async sendSmsAlert({ user, phone, message }) {
    const title = 'WayFare SMS Alert';
    const record = await db.notifications.create({
      user_id: user ? user.id : 'system',
      channel: 'sns_sms',
      recipient: phone,
      title,
      body: message
    });

    if (config.notificationDriver === 'aws_sns') {
      console.log(`[AWS SNS LIVE] Sending SMS to ${phone} via SNS`);
    } else {
      console.log(`[AWS SNS Mock] Sent SMS to ${phone}: "${message}"`);
    }

    return record;
  }

  /**
   * Dispatches KYC status updates
   */
  static async sendKYCNotification({ user, status, reason }) {
    const title = status === 'verified' ? 'WayFare KYC Verification Approved' : 'WayFare KYC Verification Action Required';
    const body = status === 'verified'
      ? `Hello ${user.name}, your government CNIC and Driving License verification has been APPROVED. You can now book any car seamlessly on WayFare!`
      : `Hello ${user.name}, your KYC documents could not be verified. Reason: ${reason || 'Document unreadable or invalid'}. Please re-upload your valid CNIC front, back and driving license.`;

    const record = await db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title,
      body
    });
    deliverEmail(record);
    return record;
  }

  /**
   * Tells the customer the car's return was recorded and what happens to the deposit
   */
  static async sendReturnSettlement({ user, booking, car }) {
    const rs = n => `Rs ${Number(n || 0).toLocaleString('en-US')}`;
    const lines = [`Hello ${user.name}, the return of ${car.title} (booking ${booking.id}) was recorded on ${booking.returned_on}.`];
    if (booking.late_days > 0) lines.push(`Late return: ${booking.late_days} day(s), ${rs(booking.late_fee)}.`);
    if (booking.excess_km > 0) lines.push(`Extra kilometres: ${booking.excess_km} km, ${rs(booking.excess_km_charge)}.`);
    if (booking.damage_charge > 0) lines.push(`Damage: ${rs(booking.damage_charge)}${booking.return_notes ? ` (${booking.return_notes})` : ''}.`);
    lines.push(booking.deposit_deductions > 0
      ? `Deposit refunded: ${rs(booking.deposit_refund_amount)} of ${rs(booking.security_deposit)}.`
      : `Your full deposit of ${rs(booking.security_deposit)} has been refunded.`);
    if (booking.amount_due > 0) lines.push(`Amount still due: ${rs(booking.amount_due)}. WayFare will contact you.`);

    const record = await db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title: `WayFare: car returned, deposit settled (${booking.id})`,
      body: lines.join('\n')
    });
    deliverEmail(record);
    return record;
  }

  /**
   * Dispatches fleet partner (owner) application decisions
   */
  static async sendOwnerApplicationNotification({ user, status, reason }) {
    const approved = status === 'approved';
    const record = await db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title: approved ? 'WayFare Fleet Partner Application Approved' : 'WayFare Fleet Partner Application Update',
      body: approved
        ? `Hello ${user.name}, your fleet partner account has been APPROVED. You can now list vehicles on WayFare.`
        : `Hello ${user.name}, your fleet partner application was not approved. Reason: ${reason || 'Not specified'}.`
    });
    deliverEmail(record);
    return record;
  }

  /**
   * Tells a customer their confirmed booking had to be cancelled by the platform and refunded in full
   */
  static async sendBookingCancellation({ user, booking, car, reason }) {
    const rs = n => `Rs ${Number(n || 0).toLocaleString('en-US')}`;
    const carLabel = car ? `${car.title} (${car.plate_number})` : booking.car_id;
    const record = await db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title: `WayFare Booking Cancelled & Refunded: ${booking.id}`,
      body: `Hello ${user.name}, your booking ${booking.id} for ${carLabel} (${booking.start_date} to ${booking.end_date}) had to be cancelled: ${reason} Your rental payment (${rs(booking.total_price)}) and security deposit (${rs(booking.security_deposit)}) have been marked for full refund.`
    });
    deliverEmail(record);
    return record;
  }
}

module.exports = NotificationService;
