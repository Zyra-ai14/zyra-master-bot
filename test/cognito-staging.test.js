import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { createOwnerIdentityProvider } from "../owner-oidc.js";

const env = {
  OWNER_OIDC_ENABLED: "true",
  OWNER_OIDC_PROFILE: "cognito-staging",
  RAILWAY_ENVIRONMENT_NAME: "staging",
  OWNER_OIDC_ORIGIN: "https://reliable-patience-staging.up.railway.app",
  OWNER_OIDC_ISSUER: "https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_Fixture",
  OWNER_OIDC_CLIENT_ID: "fixture",
  OWNER_OIDC_CLIENT_SECRET: "fixture",
  OWNER_LOGIN_CODES_ENABLED: "false",
};

test("the Cognito profile fails closed outside the exact staging configuration", () => {
  assert.ok(createOwnerIdentityProvider(env));
  for (const [key, value] of [
    ["RAILWAY_ENVIRONMENT_NAME", "production"],
    ["RAILWAY_ENVIRONMENT_NAME", undefined],
    ["OWNER_OIDC_ORIGIN", "https://production.example"],
    ["OWNER_OIDC_ISSUER", "https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_Fixture"],
    ["OWNER_OIDC_ISSUER", env.OWNER_OIDC_ISSUER + "/"],
    ["OWNER_LOGIN_CODES_ENABLED", "true"],
    ["OWNER_LOGIN_CODES_ENABLED", undefined],
  ]) {
    assert.throws(() => createOwnerIdentityProvider({ ...env, [key]: value }), /Cognito pilot/, key);
  }
});

test("Cognito staging infrastructure pins native invites and required TOTP to the exact OIDC callback", async () => {
  const { Resources, Outputs } = JSON.parse(
    await readFile(new URL("../deploy/staging/cognito.json", import.meta.url), "utf8")
  );
  const pool = Resources.OwnerPool.Properties;
  const client = Resources.OwnerClient.Properties;
  assert.equal(pool.UserPoolTier, "ESSENTIALS");
  assert.equal(pool.AdminCreateUserConfig.AllowAdminCreateUserOnly, true);
  assert.equal(pool.MfaConfiguration, "ON");
  assert.deepEqual(pool.EnabledMfas, ["SOFTWARE_TOKEN_MFA"]);
  assert.deepEqual(pool.Policies.SignInPolicy.AllowedFirstAuthFactors, ["PASSWORD"]);
  assert.deepEqual(pool.AccountRecoverySetting.RecoveryMechanisms, [{ Name: "admin_only", Priority: 1 }]);
  assert.equal(client.GenerateSecret, true);
  assert.deepEqual(client.SupportedIdentityProviders, ["COGNITO"]);
  assert.deepEqual(client.AllowedOAuthFlows, ["code"]);
  assert.deepEqual(client.AllowedOAuthScopes, ["openid"]);
  assert.deepEqual(client.CallbackURLs, [env.OWNER_OIDC_ORIGIN + "/owner/api/auth/oidc/callback"]);
  assert.equal(Resources.OwnerDomain.Properties.ManagedLoginVersion, 2);
  assert.ok(Object.keys(Outputs).every((key) => !key.toLowerCase().includes("secret")));
});
