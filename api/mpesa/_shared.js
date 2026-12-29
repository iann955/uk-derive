const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const PLANS = Object.freeze({
  pro_monthly: {
    name: 'Pro Monthly',
    amount: 999,
    days: 30
  },
  pro_annual: {
    name: 'Pro Annual',
    amount: 9999,
    days: 365
  }
});

function send(res, status, data) {
  return res.status(status).json(data);
}

async function getAuthenticatedUser(req) {
  const auth = req.headers.authorization || '';
  const match = auth.match(/^Bearer\s+(.+)$/i);

  if (!match) {
    const error = new Error('Please log in again.');
    error.statusCode = 401;
    throw error;
  }

  if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
    const error = new Error('Server authentication is not configured.');
    error.statusCode = 500;
    throw error;
  }

  const response = await fetch(
    `${SUPABASE_URL}/auth/v1/user`,
    {
      headers: {
        apikey: SUPABASE_SERVICE_ROLE_KEY,
        Authorization: `Bearer ${match[1]}`
      }
    }
  );

  if (!response.ok) {
    const error = new Error('Your login session could not be verified.');
    error.statusCode = [401, 403].includes(response.status) ? 401 : 503;
    throw error;
  }

  const user = await response.json();

  if (!user.id || !user.email_confirmed_at) {
    const error = new Error('A confirmed customer account is required.');
    error.statusCode = 403;
    throw error;
  }

  return user;
}

module.exports = {
  PLANS,
  send,
  getAuthenticatedUser,
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY
};
