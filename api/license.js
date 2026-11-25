// License server for the Mac apps sold on AppSumo.
//
// An AppSumo code IS the license key. The app posts the code here, this checks it against
// the licenses table in Supabase and binds it to one Mac. There is no account to create and
// nothing secret ships inside the app: the only credential is the Supabase service role key,
// which stays on the server.
//
// Codes are stored hashed, so this never sees or keeps a plain code at rest.
//
// POST /api/license
//   { action: "validate", app, key, fingerprint }        -> { meta: { valid, code, detail }, data }
//   { action: "activate", app, key, fingerprint, name }  -> 201 { data: { id } }
//   { action: "machine",  app, key, fingerprint }        -> { data: { id } } | 404
//   { action: "release",  app, key, machineId }          -> 204
//
// The response shapes mirror what the app already parses, so the client stayed small.

const crypto = require('crypto');

const APPS = ['ghost-notes', 'mochi-days', 'nerd-squirrel'];
const KEY_SHAPE = /^[A-Z0-9-]{10,64}$/;
const FINGERPRINT_SHAPE = /^[A-Za-z0-9:_.-]{8,128}$/;
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const hash = (key) => crypto.createHash('sha256').update(key, 'utf8').digest('hex');

function supabase(path, { method = 'GET', body, prefer } = {}) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return Promise.reject(new Error('supabase env missing'));

  const headers = {
    apikey: key,
    Authorization: `Bearer ${key}`,
    'Content-Type': 'application/json'
  };
  if (prefer) headers.Prefer = prefer;

  return fetch(`${base.replace(/\/$/, '')}/rest/v1/${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
}

async function rows(response) {
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`supabase ${response.status}: ${text.slice(0, 300)}`);
  }
  const text = await response.text();
  return text ? JSON.parse(text) : [];
}

const verdict = (res, status, valid, code, detail, data = null) =>
  res.status(status).json({ meta: { valid, code, detail }, data });

const refuse = (res, status, code, detail) =>
  res.status(status).json({ errors: [{ code, detail }] });

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ errors: [{ code: 'METHOD_NOT_ALLOWED', detail: 'Use POST.' }] });
  }

  let body = req.body || {};
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }

  const action = String(body.action || '');
  const app = String(body.app || '');
  const key = String(body.key || '').trim().toUpperCase();
  const fingerprint = String(body.fingerprint || '').trim();
  const machineName = String(body.name || '').trim().slice(0, 120) || null;

  if (!APPS.includes(app)) return refuse(res, 400, 'APP_INVALID', 'Unknown app.');
  if (!KEY_SHAPE.test(key)) {
    // Malformed input is not a licensing answer, but for validate it is friendlier to say
    // "that is not a code" than to return a 400 the app would show as a server error.
    if (action === 'validate') {
      return verdict(res, 200, false, 'NOT_FOUND', 'That code was not recognized.');
    }
    return refuse(res, 400, 'KEY_INVALID', 'That code was not recognized.');
  }
  if (action !== 'release' && !FINGERPRINT_SHAPE.test(fingerprint)) {
    return refuse(res, 400, 'FINGERPRINT_INVALID', 'Missing machine fingerprint.');
  }

  try {
    const codeHash = hash(key);
    const found = await rows(await supabase(
      `licenses?app=eq.${encodeURIComponent(app)}&code_hash=eq.${codeHash}&select=*`
    ));
    const license = found[0];

    // A code for a different app of ours is still "not found" here, which is the honest
    // answer: it is not a code for this app.
    if (!license) {
      if (action === 'validate') {
        return verdict(res, 200, false, 'NOT_FOUND', 'That code was not recognized.');
      }
      return refuse(res, 404, 'NOT_FOUND', 'That code was not recognized.');
    }

    if (license.status === 'refunded') {
      const detail = 'This code was refunded and is no longer active.';
      return action === 'validate'
        ? verdict(res, 200, false, 'REFUNDED', detail)
        : refuse(res, 403, 'REFUNDED', detail);
    }
    if (license.status === 'suspended') {
      const detail = 'This code has been suspended. Contact support.';
      return action === 'validate'
        ? verdict(res, 200, false, 'SUSPENDED', detail)
        : refuse(res, 403, 'SUSPENDED', detail);
    }

    if (action === 'validate') {
      if (!license.machine_id) {
        return verdict(res, 200, false, 'NO_MACHINE', 'This code has not been activated on a Mac yet.', { id: license.id });
      }
      if (license.machine_fingerprint !== fingerprint) {
        return verdict(res, 200, false, 'FINGERPRINT_SCOPE_MISMATCH', 'This code is in use on another Mac.', { id: license.id });
      }
      // Best effort: a failed timestamp write must not fail an otherwise valid check.
      supabase(`licenses?id=eq.${license.id}`, {
        method: 'PATCH',
        body: { last_validated_at: new Date().toISOString() },
        prefer: 'return=minimal'
      }).catch(() => {});
      return verdict(res, 200, true, 'VALID', 'is valid', { id: license.id });
    }

    if (action === 'machine') {
      if (license.machine_id && license.machine_fingerprint === fingerprint) {
        return res.status(200).json({ data: { id: license.machine_id } });
      }
      return refuse(res, 404, 'NOT_FOUND', 'This Mac is not activated against that code.');
    }

    if (action === 'activate') {
      // Already this Mac: hand back the same machine id so a retry is harmless.
      if (license.machine_id && license.machine_fingerprint === fingerprint) {
        return res.status(201).json({ data: { id: license.machine_id } });
      }
      if (license.machine_id) {
        return refuse(res, 422, 'MACHINE_LIMIT_EXCEEDED', 'This code is already in use on another Mac.');
      }

      const machineId = crypto.randomUUID();
      // Conditional on machine_id still being null, so two Macs racing the same code cannot
      // both win: the second update matches no row.
      const claimed = await rows(await supabase(
        `licenses?id=eq.${license.id}&machine_id=is.null&select=id,machine_id`,
        {
          method: 'PATCH',
          prefer: 'return=representation',
          body: {
            machine_id: machineId,
            machine_fingerprint: fingerprint,
            machine_name: machineName,
            activated_at: new Date().toISOString(),
            last_validated_at: new Date().toISOString()
          }
        }
      ));
      if (!claimed.length) {
        return refuse(res, 422, 'MACHINE_LIMIT_EXCEEDED', 'This code is already in use on another Mac.');
      }
      return res.status(201).json({ data: { id: machineId } });
    }

    if (action === 'release') {
      const machineId = String(body.machineId || '');
      if (!UUID_SHAPE.test(machineId)) return refuse(res, 400, 'MACHINE_INVALID', 'Missing machine id.');
      // Already released, or never this machine: either way the caller wanted it gone.
      if (license.machine_id !== machineId) return res.status(404).end();

      await rows(await supabase(`licenses?id=eq.${license.id}&machine_id=eq.${machineId}`, {
        method: 'PATCH',
        prefer: 'return=minimal',
        body: { machine_id: null, machine_fingerprint: null, machine_name: null, activated_at: null }
      }));
      return res.status(204).end();
    }

    return refuse(res, 400, 'ACTION_INVALID', 'Unknown action.');
  } catch (e) {
    console.error('[license]', action, app, e.message);
    return refuse(res, 500, 'SERVER_ERROR', 'The licensing server had a problem. Please try again.');
  }
};
