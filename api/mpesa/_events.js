const {
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
} = require('./_shared');

function headers(extra = {}) {
  return {
    apikey: SUPABASE_SERVICE_ROLE_KEY,
    Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
    'Content-Type': 'application/json',
    ...extra
  };
}

function eventUrl(checkoutRequestId) {
  const url = new URL(
    `${SUPABASE_URL}/rest/v1/mpesa_callback_events`
  );

  url.searchParams.set(
    'checkout_request_id',
    `eq.${checkoutRequestId}`
  );

  return url;
}

async function readEvent(checkoutRequestId) {
  const url = eventUrl(checkoutRequestId);
  url.searchParams.set('limit', '1');

  const response = await fetch(url, {
    headers: headers(),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error('Could not read M-PESA callback event.');
  }

  const rows = await response.json();
  return rows[0] || null;
}

async function updateEvent(checkoutRequestId, values) {
  const response = await fetch(eventUrl(checkoutRequestId), {
    method: 'PATCH',
    headers: headers({
      Prefer: 'return=representation'
    }),
    body: JSON.stringify(values),
    signal: AbortSignal.timeout(15000)
  });

  if (!response.ok) {
    throw new Error('Could not update M-PESA callback event.');
  }

  const rows = await response.json();

  if (!Array.isArray(rows) || rows.length !== 1) {
    throw new Error('M-PESA callback event update did not affect exactly one row.');
  }

  return rows[0];
}

async function saveCallbackEvent(
  checkoutRequestId,
  resultCode,
  amount,
  receipt
) {
  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/mpesa_callback_events?on_conflict=checkout_request_id`,
    {
      method: 'POST',
      headers: headers({
        Prefer: 'resolution=ignore-duplicates,return=minimal'
      }),
      body: JSON.stringify({
        checkout_request_id: checkoutRequestId,
        result_code: resultCode
      }),
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    throw new Error('Could not save M-PESA callback event.');
  }

  if (
    Number.isFinite(amount) &&
    amount > 0 &&
    typeof receipt === 'string' &&
    receipt.trim()
  ) {
    await updateEvent(checkoutRequestId, {
      callback_amount: amount,
      callback_receipt: receipt.trim()
    });
  }

  const event = await readEvent(checkoutRequestId);

  if (!event) {
    throw new Error('M-PESA callback event could not be found after saving.');
  }

  return event;
}

async function processVerifiedEvent(checkoutRequestId) {
  const event = await readEvent(checkoutRequestId);

  if (
    !event ||
    !event.verified_at ||
    event.verified_result_code === null ||
    event.verified_result_code === undefined
  ) {
    return {
      processed: false,
      reason: 'not_verified'
    };
  }

  const response = await fetch(
    `${SUPABASE_URL}/rest/v1/rpc/process_mpesa_callback_event`,
    {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({
        p_checkout_request_id: checkoutRequestId
      }),
      signal: AbortSignal.timeout(15000)
    }
  );

  if (!response.ok) {
    throw new Error('M-PESA payment processing failed.');
  }

  const result = await response.json();

  return {
    processed: Boolean(result?.handled),
    reason: result?.reason || null,
    result
  };
}

module.exports = {
  saveCallbackEvent,
  updateEvent,
  readEvent,
  processVerifiedEvent
};
