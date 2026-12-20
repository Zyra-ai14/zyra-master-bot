import { randomBytes } from "node:crypto";
import * as oidc from "openid-client";
import { ownerTokenDigest, ownerTokenShape } from "./owner-access.js";

const loginCookie = "__Host-zyra-oidc";
const loginCookieOptions = { httpOnly: true, secure: true, sameSite: "lax", path: "/" };
const callbackPath = "/owner/api/auth/oidc/callback";
const cognitoStagingOrigin = "https://reliable-patience-staging.up.railway.app";
const londonCognitoIssuer = /^https:\/\/cognito-idp\.eu-west-2\.amazonaws\.com\/eu-west-2_[A-Za-z0-9]+$/;

function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new Error("Owner OIDC URLs must use HTTPS without credentials, query parameters or fragments.");
  }
  return url;
}

export function createOwnerIdentityProvider(env, fetchImplementation) {
  if (env.OWNER_OIDC_ENABLED !== "true") return;
  if (!env.OWNER_OIDC_CLIENT_ID || !env.OWNER_OIDC_CLIENT_SECRET) throw new Error("Owner OIDC client settings are required.");
  const origin = httpsUrl(env.OWNER_OIDC_ORIGIN);
  const issuer = httpsUrl(env.OWNER_OIDC_ISSUER);
  if (origin.pathname !== "/") throw new Error("Owner OIDC origin must contain only a host and port.");
  const cognitoStaging = env.OWNER_OIDC_PROFILE === "cognito-staging";
  if (env.OWNER_OIDC_PROFILE && !cognitoStaging) throw new Error("Unknown owner OIDC profile.");
  if (cognitoStaging && (env.RAILWAY_ENVIRONMENT_NAME !== "staging" ||
      origin.origin !== cognitoStagingOrigin || !londonCognitoIssuer.test(issuer.href) ||
      env.OWNER_LOGIN_CODES_ENABLED !== "false")) {
    throw new Error("The Cognito pilot requires the staging origin, a London issuer and disabled pilot codes.");
  }
  const redirectUri = new URL(callbackPath, origin);
  let config;
  const discovery = () => {
    config ??= oidc.discovery(issuer, env.OWNER_OIDC_CLIENT_ID,
      { client_secret: env.OWNER_OIDC_CLIENT_SECRET },
      oidc.ClientSecretBasic(env.OWNER_OIDC_CLIENT_SECRET),
      {
        timeout: 5,
        execute: [oidc.enableNonRepudiationChecks],
        ...(fetchImplementation ? { [oidc.customFetch]: fetchImplementation } : {}),
      })
      .then((configuration) => {
        if (!configuration.serverMetadata().code_challenge_methods_supported?.includes("S256")) {
          throw new Error("The owner identity provider must support PKCE S256.");
        }
        return configuration;
      })
      .catch((error) => {
        config = undefined;
        throw error;
      });
    return config;
  };

  return {
    async authorize({ state, verifier, nonce }) {
      const [configuration, challenge] = await Promise.all([discovery(), oidc.calculatePKCECodeChallenge(verifier)]);
      return oidc.buildAuthorizationUrl(configuration, {
        redirect_uri: redirectUri.href, scope: "openid", state, nonce,
        code_challenge: challenge, code_challenge_method: "S256",
        ...(cognitoStaging ? { prompt: "login" } : {}),
      }).href;
    },
    async redeem(search, { state, verifier, nonce }) {
      const configuration = await discovery();
      const callback = new URL(redirectUri);
      callback.search = search;
      const tokens = await oidc.authorizationCodeGrant(configuration, callback, {
        pkceCodeVerifier: verifier, expectedState: state, expectedNonce: nonce, idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims || claims.iss !== configuration.serverMetadata().issuer || typeof claims.sub !== "string" ||
          claims.sub.length < 1 || claims.sub.length > 255 ||
          (cognitoStaging && claims.token_use !== "id")) throw new Error("Owner OIDC identity was invalid.");
      return { issuer: claims.iss, subject: claims.sub };
    },
  };
}

function stateCookie(req) {
  const prefix = loginCookie + "=";
  return req.headers.cookie?.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(prefix))?.slice(prefix.length);
}

export function registerOwnerIdentity(api, { pool, identityProvider, sameOrigin, setSessionCookie, onboarding = false }) {
  api.post("/auth/oidc/start", sameOrigin, async (_req, res, next) => {
    try {
      const state = oidc.randomState();
      const verifier = oidc.randomPKCECodeVerifier();
      const nonce = oidc.randomNonce();
      const authorizationUrl = await identityProvider.authorize({ state, verifier, nonce });
      await pool.query(
        `INSERT INTO owner_oidc_attempts (state_digest, verifier, nonce, expires_at)
         VALUES ($1, $2, $3, clock_timestamp() + interval '5 minutes')`,
        [ownerTokenDigest(state), verifier, nonce]
      );
      res.cookie(loginCookie, state, { ...loginCookieOptions, maxAge: 5 * 60 * 1000 }).json({ authorizationUrl });
    } catch (error) { next(error); }
  });

  api.get("/auth/oidc/callback", async (req, res, next) => {
    const state = stateCookie(req);
    if (!ownerTokenShape.test(state || "") || req.query.state !== state) return res.sendStatus(400);
    res.clearCookie(loginCookie, loginCookieOptions);
    try {
      const { rows: [attempt] } = await pool.query(
        `DELETE FROM owner_oidc_attempts WHERE state_digest = $1 AND expires_at > clock_timestamp()
         RETURNING verifier, nonce`,
        [ownerTokenDigest(state)]
      );
      if (!attempt) return res.sendStatus(400);
      let identity;
      try {
        const queryIndex = req.originalUrl.indexOf("?");
        identity = await identityProvider.redeem(req.originalUrl.slice(queryIndex), { state, ...attempt });
      } catch {
        return res.redirect(303, "/owner/?signin=failed");
      }

      const token = randomBytes(32).toString("base64url");
      const { rowCount } = await pool.query(
        `INSERT INTO owner_sessions (token_digest, account_id, expires_at, owner_identity_id)
         SELECT $1, i.account_id, clock_timestamp() + interval '8 hours', i.id
         FROM owner_identities i JOIN owner_accounts a ON a.id = i.account_id
         WHERE i.issuer = $2 AND i.subject = $3
           AND (EXISTS (SELECT 1 FROM owner_memberships m WHERE m.account_id = i.account_id) OR
                ($4::boolean AND coalesce((to_jsonb(a)->>'business_setup_slots')::int, 0) > 0))`,
        [ownerTokenDigest(token), identity.issuer, identity.subject, onboarding]
      );
      if (!rowCount) return res.redirect(303, "/owner/?signin=access");
      setSessionCookie(res, token).redirect(303, "/owner/");
    } catch (error) { next(error); }
  });
}

export async function expireOwnerIdentityAttempts(pool) {
  await pool.query(
    `WITH expired AS (
       SELECT state_digest FROM owner_oidc_attempts WHERE expires_at <= clock_timestamp()
       ORDER BY expires_at LIMIT 500 FOR UPDATE SKIP LOCKED
     ) DELETE FROM owner_oidc_attempts a USING expired WHERE a.state_digest = expired.state_digest`
  );
}
