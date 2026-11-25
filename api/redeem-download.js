// Direct installer link for people who already paid on AppSumo. The newsletter gate in
// /api/download exists to earn an email in exchange for a free app; a buyer has already
// given AppSumo their money, so making them sign up before they can install would be a
// second toll on the same purchase. Same DOWNLOADS env var, no email required.
const APPS = ['ghost-notes', 'mochi-days', 'nerd-squirrel'];

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');

  const app = String((req.query && req.query.app) || '');
  if (!APPS.includes(app)) return res.status(404).json({ error: 'app' });

  let links = {};
  try { links = JSON.parse(process.env.DOWNLOADS || '{}'); } catch (e) {}
  if (!links[app]) return res.status(404).json({ error: 'app' });

  res.setHeader('Location', links[app]);
  return res.status(302).end();
};
