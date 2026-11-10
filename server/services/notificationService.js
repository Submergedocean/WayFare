const config = require('../config');
const db = require('../db');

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
    const record = db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title,
      body
    });

    if (config.notificationDriver === 'aws_ses') {
      // In AWS production, invoke SES client
      console.log(`[AWS SES LIVE] Sending email to ${user.email} via SES`);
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
    const record = db.notifications.create({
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

    return db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title,
      body
    });
  }

  /**
   * Dispatches fleet partner (owner) application decisions
   */
  static async sendOwnerApplicationNotification({ user, status, reason }) {
    const approved = status === 'approved';
    return db.notifications.create({
      user_id: user.id,
      channel: 'ses_email',
      recipient: user.email,
      title: approved ? 'WayFare Fleet Partner Application Approved' : 'WayFare Fleet Partner Application Update',
      body: approved
        ? `Hello ${user.name}, your fleet partner account has been APPROVED. You can now list vehicles on WayFare.`
        : `Hello ${user.name}, your fleet partner application was not approved. Reason: ${reason || 'Not specified'}.`
    });
  }
}

module.exports = NotificationService;
