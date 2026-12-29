const {
  send,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
} = require('./_shared');

const {
  saveCallbackEvent,
  updateEvent,
  processVerifiedEvent
} = require('./_events');

function getMetadata(items, name) {
  if (!Array.isArray(items)) return null;
  const item = items.find(x => x.Name === name);
  return item ? item.Value : null;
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

async function querySafaricom(checkoutRequestId) {
  const {
    MPESA_CONSUMER_KEY,
    MPESA_CONSUMER_SECRET,
    MPESA_PASSKEY,
    MPESA_SHORTCODE
  } = process.env;

  if (
    !MPESA_CONSUMER_KEY ||
    !MPESA_CONSUMER_SECRET ||
    !MPESA_PASSKEY ||
    !MPESA_SHORTCODE
  ) {
    throw new Error('M-PESA query is not configured.');
  }

  const credentials = Buffer.from(
    `${MPESA_CONSUMER_KEY}:${MPESA_CONSUMER_SECRET}`
  ).toString('base64');

  const tokenResponse = await fetch(
    'https://sandbox.safaricom.co.ke/oauth/v1/generate?grant_type=client_credentials',
    {
      headers: {
        Authorization: `Basic ${credentials}`
      },
      signal: AbortSignal.timeout(15000)
    }
  );

  const tokenData = await tokenResponse.json();

  if (!tokenResponse.ok || !tokenData.access_token) {
    throw new Error('M-PESA authentication failed.');
  }

  const timestamp = nairobiTimestamp();
  const password = Buffer.from(
    `${MPESA_SHORTCODE}${MPESA_PASSKEY}${timestamp}`
  ).toString('base64');

  const queryResponse = await fetch(
    'https://sandbox.safaricom.co.ke/mpesa/stkpushquery/v1/query',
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
        CheckoutRequestID: checkoutRequestId
      }),
      signal: AbortSignal.timeout(15000)
    }
  );

  const queryData = await queryResponse.json();

  if (!queryResponse.ok || queryData.ResponseCode !== '0') {
    throw new Error('M-PESA transaction query was not accepted.');
  }

  if (
    queryData.CheckoutRequestID &&
    queryData.CheckoutRequestID !== checkoutRequestId
  ) {
    throw new Error('M-PESA transaction reference mismatch.');
  }

  const resultCode = Number(queryData.ResultCode);

  if (!Number.isInteger(resultCode) || resultCode === 4999) {
    return null;
  }

  return resultCode;
}

module.exports = async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { error: 'Method not allowed.' });
  }

  try {
    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      return send(res, 500, {
        error: 'Payment service unavailable.'
      });
    }

    const callback = req.body?.Body?.stkCallback;
    const checkoutRequestId = callback?.CheckoutRequestID;

    if (
      typeof checkoutRequestId !== 'string' ||
      !checkoutRequestId.trim() ||
      checkoutRequestId.length > 200
    ) {
      return send(res, 400, {
        error: 'Invalid payment callback.'
      });
    }

    const metadata = callback.CallbackMetadata?.Item || [];
    const rawAmount = getMetadata(metadata, 'Amount');
    const rawReceipt = getMetadata(metadata, 'MpesaReceiptNumber');

    const callbackAmount = Number(rawAmount);
    const callbackReceipt =
      typeof rawReceipt === 'string' ? rawReceipt.trim() : '';

    const hasValidDetails =
      rawAmount !== null &&
      rawAmount !== undefined &&
      Number.isFinite(callbackAmount) &&
      callbackAmount > 0 &&
      callbackReceipt.length > 0;

    // Persist callback before contacting Safaricom.
    const rawResultCode = callback.ResultCode;
    const callbackResultCode =
      rawResultCode !== null &&
      rawResultCode !== undefined &&
      Number.isInteger(Number(rawResultCode))
        ? Number(rawResultCode)
        : null;

    await saveCallbackEvent(
      checkoutRequestId,
      callbackResultCode,
      hasValidDetails ? callbackAmount : null,
      hasValidDetails ? callbackReceipt : null
    );

    // Raw callback data never activates a subscription.
    let verifiedResultCode;

    try {
      verifiedResultCode = await querySafaricom(checkoutRequestId);
    } catch (error) {
      return send(res, 200, {
        ResultCode: 0,
        ResultDesc: 'Received'
      });
    }

    // Query still pending or unresolved.
    if (verifiedResultCode === null) {
      return send(res, 200, {
        ResultCode: 0,
        ResultDesc: 'Received'
      });
    }

    // Only Safaricom's query result is trusted for processing.
    await updateEvent(checkoutRequestId, {
      verified_result_code: verifiedResultCode,
      verified_at: new Date().toISOString()
    });

    const processing = await processVerifiedEvent(checkoutRequestId);

    if (!processing.processed) {
      // The payment may not have been linked yet.
      // STK Push handler will retry after linking it.
      return send(res, 200, {
        ResultCode: 0,
        ResultDesc: 'Received'
      });
    }

    return send(res, 200, {
      ResultCode: 0,
      ResultDesc: 'Accepted'
    });
  } catch (error) {
    return send(res, 503, {
      error: 'Payment verification is temporarily unavailable.'
    });
  }
};
