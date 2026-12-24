import express from 'express';
import Razorpay from 'razorpay';
import crypto from 'crypto';
import Booking from '../models/Booking.js';

const router = express.Router();

/* =========================================================
   INIT RAZORPAY
   ========================================================= */

const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET,
});

/* =========================================================
   META CONVERSIONS API (CAPI) CONFIG
   ========================================================= */

const META_PIXEL_ID = process.env.META_PIXEL_ID || '1070343082147423';
const META_CAPI_ACCESS_TOKEN = process.env.META_CAPI_ACCESS_TOKEN || '';
const META_API_VERSION = process.env.META_API_VERSION || 'v19.0';
const META_TEST_EVENT_CODE = process.env.META_TEST_EVENT_CODE || '';

// Only send CAPI from production. Non-production can still test via
// META_TEST_EVENT_CODE if you want, but the Pixel ID is the prod one —
// so keep this gated to avoid polluting prod data.
function isProductionServer() {
  return (
    process.env.NODE_ENV === 'production' &&
    process.env.VERCEL_ENV !== 'preview' &&
    process.env.VERCEL_ENV !== 'development'
  );
}

function sha256(value) {
  if (!value) return undefined;
  return crypto.createHash('sha256').update(String(value).trim().toLowerCase()).digest('hex');
}

/* =========================================================
   SEND META CAPI PURCHASE
   ========================================================= */

async function sendMetaPurchaseCAPI({
  paymentId,
  orderId,
  amountRupees,
  currency,
  customer,
  attribution,
  eventSourceUrl,
  clientIp,
  clientUserAgent,
  testEventCode,
}) {
  if (!META_CAPI_ACCESS_TOKEN) {
    console.info('[Meta CAPI] Skipped: META_CAPI_ACCESS_TOKEN not configured.');
    return { skipped: true, reason: 'no_token' };
  }

  if (!isProductionServer() && !testEventCode) {
    console.info('[Meta CAPI] Skipped: non-production server and no testEventCode.');
    return { skipped: true, reason: 'non_production' };
  }

  const eventId = `purchase_${paymentId}`;
  const eventTime = Math.floor(Date.now() / 1000);

  const userData = {
    em: customer?.email ? [sha256(customer.email)] : undefined,
    ph: customer?.phone ? [sha256(customer.phone.replace(/\D/g, ''))] : undefined,
    fn: customer?.name ? [sha256(customer.name.split(' ')[0])] : undefined,
    ln: customer?.name && customer.name.split(' ').length > 1
      ? [sha256(customer.name.split(' ').slice(1).join(' '))]
      : undefined,
    fbc: attribution?.fbc || undefined,
    fbp: attribution?.fbp || undefined,
    client_ip_address: clientIp || undefined,
    client_user_agent: clientUserAgent || undefined,
  };

  // Remove undefined keys so Meta doesn't reject.
  Object.keys(userData).forEach((k) => {
    if (userData[k] === undefined) delete userData[k];
  });

  const payload = {
    data: [
      {
        event_name: 'Purchase',
        event_time: eventTime,
        event_id: eventId,
        action_source: 'website',
        event_source_url: eventSourceUrl || undefined,
        user_data: userData,
        custom_data: {
          value: amountRupees,
          currency: currency || 'INR',
          order_id: orderId,
          content_type: 'product',
          content_ids: [orderId || paymentId],
        },
      },
    ],
  };

  if (testEventCode) {
    payload.test_event_code = testEventCode;
  }

  const url = `https://graph.facebook.com/${META_API_VERSION}/${META_PIXEL_ID}/events?access_token=${encodeURIComponent(META_CAPI_ACCESS_TOKEN)}`;

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    const body = await res.json().catch(() => ({}));

    if (!res.ok) {
      console.error('[Meta CAPI] Send failed:', res.status, body);
      return { ok: false, status: res.status, body };
    }

    console.info('[Meta CAPI] Purchase sent:', eventId, body);
    return { ok: true, body };
  } catch (err) {
    console.error('[Meta CAPI] Network error:', err.message);
    return { ok: false, error: err.message };
  }
}

/* =========================================================
   HELPER — safe receipt (max 40 chars, alphanumeric only)
   ========================================================= */

function buildReceipt(bookingId) {
  const cleanId = String(bookingId || '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .slice(0, 30);

  const stamp = Date.now().toString().slice(-8);
  const receipt = `bk_${cleanId || stamp}`;

  return receipt.slice(0, 40);
}

/* =========================================================
   CREATE ORDER
   POST /api/razorpay/create-order
   ========================================================= */

router.post('/create-order', async (req, res, next) => {
  try {
    const {
      amount,
      currency = 'INR',
      receipt,
      notes = {},
    } = req.body || {};

    const amountNum = Number(amount);

    if (!Number.isInteger(amountNum) || amountNum < 100) {
      return res.status(400).json({
        message: 'Invalid amount. Must be an integer >= 100 paise.',
      });
    }

    const ALLOWED_AMOUNTS = [19900]; // ₹199

    if (!ALLOWED_AMOUNTS.includes(amountNum)) {
      return res.status(400).json({
        message: 'Amount not permitted for this service.',
      });
    }

    if (currency !== 'INR') {
      return res.status(400).json({
        message: 'Only INR is supported.',
      });
    }

    const safeReceipt =
      typeof receipt === 'string' && receipt.trim().length > 0
        ? receipt.trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40)
        : `rcpt_${Date.now()}`;

    const order = await razorpay.orders.create({
      amount: amountNum,
      currency,
      receipt: safeReceipt,
      notes: {
        ...notes,
        source: 'trigyaans-tapowon-web',
      },
    });

    res.json({
      order_id: order.id,
      amount: order.amount,
      currency: order.currency,
      key_id: process.env.RAZORPAY_KEY_ID,
    });
  } catch (err) {
    console.error('[Razorpay create-order] error:', err);

    const rzpMessage =
      err?.error?.description ||
      err?.message ||
      'Unable to create payment order.';

    return res.status(400).json({
      message: rzpMessage,
    });
  }
});

/* =========================================================
   VERIFY PAYMENT
   POST /api/razorpay/verify
   ========================================================= */

router.post('/verify', async (req, res, next) => {
  try {
    const {
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
      customer = {},
      bookingId,
      metaAttribution = {},
    } = req.body || {};

    if (
      !razorpay_order_id ||
      !razorpay_payment_id ||
      !razorpay_signature
    ) {
      return res.status(400).json({
        success: false,
        message: 'Missing payment verification fields.',
      });
    }

    // HMAC signature verification.
    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    let isValid = false;

    try {
      isValid = crypto.timingSafeEqual(
        Buffer.from(expectedSignature, 'hex'),
        Buffer.from(razorpay_signature, 'hex')
      );
    } catch {
      isValid = false;
    }

    if (!isValid) {
      console.warn('[Razorpay verify] Invalid signature', {
        razorpay_order_id,
        razorpay_payment_id,
      });

      return res.status(400).json({
        success: false,
        message: 'Payment verification failed (invalid signature).',
      });
    }

    // Fetch payment details from Razorpay.
    let paymentDetails = null;

    try {
      paymentDetails = await razorpay.payments.fetch(
        razorpay_payment_id
      );
    } catch (fetchErr) {
      console.warn(
        '[Razorpay verify] Could not fetch payment:',
        fetchErr.message
      );
    }

    // Confirm order match and payment status.
    if (paymentDetails) {
      if (paymentDetails.order_id !== razorpay_order_id) {
        return res.status(400).json({
          success: false,
          message: 'Order ID mismatch.',
        });
      }

      if (
        paymentDetails.status !== 'captured' &&
        paymentDetails.status !== 'authorized'
      ) {
        return res.status(400).json({
          success: false,
          message: `Payment not completed. Status: ${paymentDetails.status}`,
        });
      }
    }

    const amountPaise = Number(paymentDetails?.amount ?? 19900);
    const amountRupees = amountPaise / 100;

    const paidAt = paymentDetails?.created_at
      ? new Date(paymentDetails.created_at * 1000)
      : new Date();

    // Update the existing booking record.
    let savedBooking = null;

    if (bookingId) {
      try {
        savedBooking = await Booking.findByIdAndUpdate(
          bookingId,
          {
            $set: {
              paymentStatus: 'paid',
              razorpayOrderId: razorpay_order_id,
              razorpayPaymentId: razorpay_payment_id,
              amountPaid: amountPaise,
              paidAt,
              // ✅ Persist attribution for CAPI / audit.
              metaFbc: metaAttribution?.fbc || '',
              metaFbp: metaAttribution?.fbp || '',
              metaFbclid: metaAttribution?.fbclid || '',
            },
          },
          {
            new: true,
          }
        );
      } catch (dbErr) {
        console.error(
          '[Razorpay verify] Booking update failed:',
          dbErr
        );
      }
    }

    // Return verified payment and customer details to the frontend.
    const bookingCustomer = savedBooking
      ? {
          name: savedBooking.name || customer.name || '',
          email: savedBooking.email || customer.email || '',
          phone: savedBooking.phone || customer.phone || '',
        }
      : {
          name: customer.name || '',
          email: customer.email || '',
          phone: customer.phone || '',
        };

    // ✅ Send server-side Meta CAPI Purchase (dedups with browser via event_id).
    // Only fires here — after signature + Razorpay status verified.
    const attribution = {
      fbc: metaAttribution?.fbc || savedBooking?.metaFbc || '',
      fbp: metaAttribution?.fbp || savedBooking?.metaFbp || '',
    };

    const clientIp =
      (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
      req.socket?.remoteAddress ||
      '';

    const eventSourceUrl = req.headers['referer'] || req.headers['origin'] || '';

    // Guard against duplicate CAPI if /verify is retried.
    let alreadySent = false;
    if (savedBooking?.purchaseCapiSentAt) {
      alreadySent = true;
    }

    if (!alreadySent) {
      const capiResult = await sendMetaPurchaseCAPI({
        paymentId: razorpay_payment_id,
        orderId: razorpay_order_id,
        amountRupees,
        currency: paymentDetails?.currency || 'INR',
        customer: bookingCustomer,
        attribution,
        eventSourceUrl,
        clientIp,
        clientUserAgent: req.headers['user-agent'] || '',
        testEventCode: META_TEST_EVENT_CODE || undefined,
      });

      if (capiResult.ok && savedBooking?._id) {
        try {
          await Booking.findByIdAndUpdate(savedBooking._id, {
            $set: { purchaseCapiSentAt: new Date() },
          });
        } catch (e) {
          console.warn('[Meta CAPI] Could not mark sent:', e.message);
        }
      }
    } else {
      console.info('[Meta CAPI] Skipped duplicate send for', razorpay_payment_id);
    }

    return res.json({
      success: true,
      message: 'Payment verified successfully.',
      paymentStatus: 'paid',
      paymentId: razorpay_payment_id,
      orderId: razorpay_order_id,
      amountPaise,
      amountRupees,
      currency: paymentDetails?.currency || 'INR',
      paidAt: paidAt.toISOString(),
      bookingId: bookingId || '',
      customer: bookingCustomer,
    });
  } catch (err) {
    console.error('[Razorpay verify] error:', err);

    return res.status(500).json({
      success: false,
      message: 'Payment verification failed. Please contact support.',
    });
  }
});

/* =========================================================
   WEBHOOK
   POST /api/razorpay/webhook
   ========================================================= */

router.post('/webhook', async (req, res) => {
  try {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

    if (!webhookSecret) {
      return res.status(500).json({
        message: 'Webhook secret not configured',
      });
    }

    const receivedSignature = req.headers['x-razorpay-signature'];

    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(req.body)
      .digest('hex');

    if (receivedSignature !== expectedSignature) {
      console.warn('[Razorpay webhook] Invalid signature');

      return res.status(400).json({
        message: 'Invalid signature',
      });
    }

    const event = JSON.parse(req.body.toString());

    console.log('[Razorpay webhook] Event:', event.event);

    if (event.event === 'payment.captured') {
      const payment = event.payload.payment.entity;

      try {
        const booking = await Booking.findOneAndUpdate(
          {
            razorpayOrderId: payment.order_id,
          },
          {
            $set: {
              paymentStatus: 'paid',
              razorpayPaymentId: payment.id,
              amountPaid: payment.amount,
              paidAt: new Date(),
            },
          },
          { new: true }
        );

        // ✅ Fallback CAPI: if browser /verify never ran (e.g. user closed tab),
        // send Purchase from webhook. Same event_id guarantees dedup.
        if (booking && !booking.purchaseCapiSentAt) {
          const capiResult = await sendMetaPurchaseCAPI({
            paymentId: payment.id,
            orderId: payment.order_id,
            amountRupees: Number(payment.amount) / 100,
            currency: payment.currency || 'INR',
            customer: {
              name: booking.name || '',
              email: booking.email || '',
              phone: booking.phone || '',
            },
            attribution: {
              fbc: booking.metaFbc || '',
              fbp: booking.metaFbp || '',
            },
            eventSourceUrl: '',
            clientIp: '',
            clientUserAgent: '',
            testEventCode: META_TEST_EVENT_CODE || undefined,
          });

          if (capiResult.ok) {
            try {
              await Booking.findByIdAndUpdate(booking._id, {
                $set: { purchaseCapiSentAt: new Date() },
              });
            } catch (e) {
              console.warn('[Meta CAPI webhook] Could not mark sent:', e.message);
            }
          }
        }
      } catch (e) {
        console.error(
          '[webhook payment.captured] DB failed:',
          e
        );
      }
    } else if (event.event === 'payment.failed') {
      const payment = event.payload.payment.entity;

      try {
        await Booking.findOneAndUpdate(
          {
            razorpayOrderId: payment.order_id,
          },
          {
            $set: {
              paymentStatus: 'failed',
            },
          }
        );
      } catch (e) {
        console.error(
          '[webhook payment.failed] DB failed:',
          e
        );
      }
    }

    res.json({
      status: 'ok',
    });
  } catch (err) {
    console.error('[Razorpay webhook] error:', err);

    res.status(500).json({
      message: 'Webhook processing failed',
    });
  }
});

export default router;