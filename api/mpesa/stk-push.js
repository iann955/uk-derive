const crypto = require('crypto');
const {
  PLANS,
  send,
  getAuthenticatedUser,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
} = require('./_shared');

const { processVerifiedEvent } = require('./_events');

function normalisePhone(value) {
  let phone = String(value || '').replace(/[\s()+-]/g, '');

  if (/^0[17]\d{8}$/.test(phone)) {
    phone = '254' + phone.slice(1);
  } else if (/^[17]\d{8}$/.test(phone)) {
    phone = '254' + phone;
  }

  return /^254[17]\d{8}$/.test(phone) ? phone : null;
}

function nairobiTimestamp() {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(new Date());

  const values = {};
  for (const part of parts) {
    if (part.type !== 'literal') values[part.type] = part.value;
  }

  return `${values.year}${values.month}${values.day}${values.hour}${values.minute}${values.second}`;
}

async function updatePayment(reference, values) {
  return fetch(
    `${SUPABASE_URL}/rest/v1/payment_transactions?provider=eq.mpesa&provider_reference=eq.${encodeURIComponent(reference)}&status=eq.pending`,
    {
      method: 'PATCH',
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation'
      },
      body: JSON.stringify(values),
      signal: AbortSignal.timeout(10000)
    }
  );
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'Method not allowed.' });
  }

  let attemptReference = null;
  let stkRequestStarted = false;

  try {
    const user = await getAuthenticatedUser(req);
    const planId = req.body?.plan;
    const phone = normalisePhone(req.body?.phone);
    const plan = PLANS[planId];

    if (!plan) {
      return send(res, 400, {
        error: 'Choose a valid subscription plan.'
      });
    }

    if (!phone) {
      return send(res, 400, {
        error: 'Enter a valid Kenyan Safaricom number, for example 0712345678.'
      });
    }

    const {
      MPESA_CONSUMER_KEY,
      MPESA_CONSUMER_SECRET,
      MPESA_PASSKEY,
      MPESA_SHORTCODE,
      MPESA_CALLBACK_URL
    } = process.env;

    if (
      !MPESA_CONSUMER_KEY ||
      !MPESA_CONSUMER_SECRET ||
      !MPESA_PASSKEY ||
      !MPESA_SHORTCODE ||
      !MPESA_CALLBACK_URL ||
      !SUPABASE_URL ||
      !SUPABASE_SERVICE_ROLE_KEY
    ) {
      return send(res, 500, {
        error: 'Payment service is not fully configured.'
      });
    }

    if (!MPESA_CALLBACK_URL.startsWith('https://')) {
      return send(res, 500, {
        error: 'Secure callback URL is required.'
      });
    }

    attemptReference = crypto.randomUUID();

    const payment = {
      user_id: user.id,
      provider: 'mpesa',
      provider_reference: attemptReference,
      amount: plan.amount,
      currency: 'KES',
      status: 'pending',
      plan_name: planId
    };

    const saveResponse = await fetch(
      `${SUPABASE_URL}/rest/v1/payment_transactions`,
      {
        method: 'POST',
        headers: {
          apikey: SUPABASE_SERVICE_ROLE_KEY,
          Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
          'Content-Type': 'application/json',
          Prefer: 'return=minimal'
        },
        body: JSON.stringify(payment),
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!saveResponse.ok) {
      return send(res, 500, {
        error: 'Could not prepare your payment record. Please try again.'
      });
    }

    const credentials = Buffer.from(
      `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`
    ).toString('base64');

    let tokenResponse;

    try {
      tokenResponse = await fetch(
        'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
        {
          headers: {
            Authorization: `Basic ${credentials}`
          },
          signal: AbortSignal.timeout(15000)
        }
      );
    } catch (error) {
      // OAuth did not submit an STK payment request.
      await updatePayment(attemptReference, { status: 'failed' });
      return send(res, 502, {
        error: 'Could not connect to M-PESA Sandbox. Please try again.'
      });
    }

    const tokenData = await tokenResponse.json();

    if (!tokenResponse.ok || !tokenData.access_token) {
      await updatePayment(attemptReference, { status: 'failed' });
      return send(res, 502, {
        error: 'Could not authenticate with M-PESA Sandbox.'
      });
    }

    const timestamp = nairobiTimestamp();
    const password = Buffer.from(
      `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`
    ).toString('base64');

    let stkResponse;

    // From this point onward, a network error can mean Safaricom
    // received the request even if our server did not receive a reply.
    stkRequestStarted = true;

    try {
      stkResponse = await fetch(
        'https://sandbox.safaricom.co.ke/mpesa/stkpush/v1/processrequest',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenData.access_token}`,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            BusinessShortCode: MPESA_SHORTCODE,
            Password: password,
            Timestamp: timestamp,
            TransactionType: 'CustomerPayBillOnline',
            Amount: plan.amount,
            PartyA: phone,
            PartyB: MPESA_SHORTCODE,
            PhoneNumber: phone,
            CallBackURL: MPESA_CALLBACK_URL,
            AccountReference: 'UKDERIVE',
            TransactionDesc: plan.name
          }),
          signal: AbortSignal.timeout(20000)
        }
      );
    } catch (error) {
      return send(res, 202, {
        success: false,
        pending: true,
        message: 'The M-PESA request outcome is not yet known. Do not retry or pay again. Contact support if no prompt or confirmation arrives.'
      });
    }

    let stkData;

    try {
      stkData = await stkResponse.json();
    } catch (error) {
      return send(res, 202, {
        success: false,
        pending: true,
        message: 'M-PESA returned an unreadable response. Do not retry or pay again until this request is checked.'
      });
    }

    if (!stkResponse.ok) {
      // HTTP rejection is not treated as proof that no transaction exists.
      return send(res, 202, {
        success: false,
        pending: true,
        message: 'M-PESA did not provide a confirmed outcome. Do not retry this payment yet.'
      });
    }

    if (stkData.ResponseCode !== '0') {
      // A structured Daraja rejection means the STK request was not accepted.
      await updatePayment(attemptReference, { status: 'failed' });

      return send(res, 502, {
        error: stkData.errorMessage ||
          stkData.ResponseDescription ||
          'M-PESA did not accept the payment request.'
      });
    }

    if (
      typeof stkData.CheckoutRequestID !== 'string' ||
      !stkData.CheckoutRequestID.trim()
    ) {
      return send(res, 202, {
        success: false,
        pending: true,
        message: 'M-PESA accepted the request but did not return a checkout reference. Do not retry this payment yet.'
      });
    }

    const linkResponse = await updatePayment(attemptReference, {
      provider_reference: stkData.CheckoutRequestID
    });

    if (!linkResponse.ok) {
      return send(res, 503, {
        error: 'M-PESA request started, but payment linking needs support attention. Do not retry this payment yet.'
      });
    }

    const linkedRows = await linkResponse.json();

    if (!Array.isArray(linkedRows) || linkedRows.length !== 1) {
      return send(res, 503, {
        error: 'M-PESA request started, but payment linking could not be confirmed. Do not retry this payment yet.'
      });
    }

    // Retry processing in case the callback arrived before payment linking.
    try {
      await processVerifiedEvent(stkData.CheckoutRequestID);
    } catch (error) {
      return send(res, 202, {
        success: true,
        pending: true,
        checkoutRequestId: stkData.CheckoutRequestID,
        amount: plan.amount,
        currency: 'KES',
        message: 'M-PESA prompt sent. Payment confirmation is still pending. Do not pay again.'
      });
    }

    return send(res, 200, {
      success: true,
      message: 'Check your phone and approve the M-PESA payment prompt.',
      checkoutRequestId: stkData.CheckoutRequestID,
      amount: plan.amount,
      currency: 'KES'
    });
  } catch (error) {
    // Never mark an uncertain STK request failed.
    if (attemptReference && !stkRequestStarted) {
      try {
        await updatePayment(attemptReference, { status: 'failed' });
      } catch (ignored) {}
    }

    const statusCode = stkRequestStarted
      ? 202
      : (Number.isInteger(error.statusCode) ? error.statusCode : 500);

    const safeMessage = stkRequestStarted
      ? 'The M-PESA request outcome is not yet known. Do not retry or pay again.'
      : ([401, 403].includes(statusCode)
          ? error.message
          : statusCode === 503
            ? 'Authentication service is temporarily unavailable. Please try again.'
            : 'Payment request failed. Please try again or contact support.');

    return send(res, statusCode, { error: safeMessage });
  }
};
