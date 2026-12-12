const { randomBytes } = require('node:crypto');
const {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse
} = require('@simplewebauthn/server');

const lifetime = 300;
const userHandle = userId => Buffer.from('webbit:' + userId);
const challengeId = /^[a-f0-9]{64}$/;
const credentialId = /^[A-Za-z0-9_-]{1,1400}$/;

function installPasskeys(app, pool, limiter, { requireUser, verifyPassword, signIn }) {
  function relyingParty(req) {
    // The common write middleware already compared this Origin with the site's configured origin.
    const origin = req.get('origin');
    return { origin, rpID: new URL(origin).hostname };
  }

  async function issue(res, options, context) {
    const id = randomBytes(32).toString('hex');
    await limiter.saveChallenge(id, { ...context, challenge: options.challenge }, lifetime);
    res.json({ id, options });
  }

  async function consume(req, kind, origin) {
    if (typeof req.body.id !== 'string' || !challengeId.test(req.body.id)) return null;
    const saved = await limiter.takeChallenge(req.body.id);
    return saved?.kind === kind && saved.origin === origin ? saved : null;
  }

  const failed = res => res.status(400).json({ error: 'パスキーを確認できませんでした。もう一度お試しください。' });
  const registrationLimit = async (req, res, next) => {
    if (await limiter.enforce(req, res, 'passkey-register', req.user.id, 10, 900)) next();
  };

  app.post('/account/passkeys/options', requireUser, registrationLimit, async (req, res) => {
    const user = (await pool.query('SELECT login_id,password_hash FROM users WHERE id=$1', [req.user.id])).rows[0];
    if (!user || !await verifyPassword(req.body.password, user.password_hash)) {
      return res.status(400).json({ error: '現在のパスワードを確認してください。' });
    }
    const { origin, rpID } = relyingParty(req);
    const { rows } = await pool.query('SELECT credential_id FROM passkeys WHERE user_id=$1', [req.user.id]);
    const options = await generateRegistrationOptions({
      rpName: 'webbit',
      rpID,
      userID: userHandle(req.user.id),
      userName: user.login_id,
      timeout: 120000,
      excludeCredentials: rows.map(row => ({ id: row.credential_id })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' }
    });
    await issue(res, options, { kind: 'registration', origin, userId: req.user.id, session: res.locals.csrfToken });
  });

  app.post('/account/passkeys/verify', requireUser, async (req, res) => {
    const { origin, rpID } = relyingParty(req);
    const saved = await consume(req, 'registration', origin);
    if (!saved || saved.userId !== req.user.id || saved.session !== res.locals.csrfToken) return failed(res);
    let verification;
    try {
      verification = await verifyRegistrationResponse({
        response: req.body.response, expectedChallenge: saved.challenge,
        expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true
      });
    } catch { return failed(res); }
    if (!verification.verified) return failed(res);
    const { credential } = verification.registrationInfo;
    const inserted = await pool.query(
      'INSERT INTO passkeys (credential_id,user_id,public_key,signature_counter) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING credential_id',
      [credential.id, req.user.id, Buffer.from(credential.publicKey).toString('base64url'), credential.counter]
    );
    if (!inserted.rows.length) return failed(res);
    res.json({ ok: true });
  });

  app.post('/login/passkey/options', async (req, res) => {
    const { origin, rpID } = relyingParty(req);
    const options = await generateAuthenticationOptions({ rpID, timeout: 120000, userVerification: 'required' });
    await issue(res, options, { kind: 'authentication', origin });
  });

  app.post('/login/passkey/verify', async (req, res) => {
    const { origin, rpID } = relyingParty(req);
    const saved = await consume(req, 'authentication', origin);
    const response = req.body.response;
    if (!saved || typeof response?.id !== 'string' || !credentialId.test(response.id)) return failed(res);
    const stored = (await pool.query(
      'SELECT user_id,public_key,signature_counter FROM passkeys WHERE credential_id=$1', [response.id]
    )).rows[0];
    if (!stored || response.response?.userHandle !== userHandle(stored.user_id).toString('base64url')) return failed(res);
    let verification;
    try {
      verification = await verifyAuthenticationResponse({
        response, expectedChallenge: saved.challenge, expectedOrigin: origin, expectedRPID: rpID,
        requireUserVerification: true,
        credential: { id: response.id, publicKey: Buffer.from(stored.public_key, 'base64url'), counter: Number(stored.signature_counter) }
      });
    } catch { return failed(res); }
    if (!verification.verified) return failed(res);
    const updated = await pool.query(
      'UPDATE passkeys SET signature_counter=$1 WHERE credential_id=$2 AND signature_counter=$3 RETURNING user_id',
      [verification.authenticationInfo.newCounter, response.id, stored.signature_counter]
    );
    if (!updated.rows.length) return failed(res);
    await signIn(req, res, stored.user_id, { json: true });
  });
}

module.exports = { installPasskeys };
