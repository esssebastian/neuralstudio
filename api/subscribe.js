// Email capture for the homepage forms (The Closing Gap).
// Validates the address, then adds the contact to the SendFox "Neural Studio" list.
// The delivery email with the Closing Gap link is a SendFox automation on that list.
// Needs SENDFOX_API_KEY in the environment (Vercel project env vars in production).

const SENDFOX = 'https://api.sendfox.com/contacts';
const LIST_ID = Number(process.env.SENDFOX_LIST_ID || 691603); // "Neural Studio"
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function readBody(req) {
  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  return body;
}

async function addContact({ email, name }) {
  if (process.env.SENDFOX_DRY_RUN === '1') {
    console.log('[sendfox] dry run', email, LIST_ID);
    return;
  }
  if (!process.env.SENDFOX_API_KEY) throw new Error('SENDFOX_API_KEY is not set');
  const r = await fetch(SENDFOX, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: 'Bearer ' + process.env.SENDFOX_API_KEY
    },
    body: JSON.stringify({ email, ...(name && { first_name: name }), lists: [LIST_ID] })
  });
  if (!r.ok) throw new Error('sendfox ' + r.status + ' ' + (await r.text()).slice(0, 200));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method' });
  }

  const body = readBody(req);

  // Honeypot: real people never fill the hidden "website" field. Pretend it worked.
  if (body.website) return res.status(200).json({ ok: true });

  const email = String(body.email || '').trim().toLowerCase();
  const name = String(body.name || '').trim().slice(0, 80);
  const source = String(body.source || 'unknown').slice(0, 60);

  if (email.length > 254 || !EMAIL.test(email)) {
    return res.status(400).json({ error: 'email' });
  }

  try {
    await addContact({ email, name });
  } catch (e) {
    console.error('[subscribe] failed for source=' + source + ':', e.message);
    return res.status(502).json({ error: 'subscribe' });
  }

  console.log('[subscribe] added, source=' + source);
  return res.status(200).json({ ok: true });
};
