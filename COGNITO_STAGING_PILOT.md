# Cognito staging proof of fit

The pilot uses Amazon Cognito Essentials in London with native, operator-invited synthetic users. Zyra still owns local accounts, business memberships, roles and sessions. Use the existing managed identity migration and exact issuer and subject links. Email, provider groups and invitation delivery never grant a business membership.

## Cost and access gate

The template provisions a user pool, one confidential app client and an AWS-managed sign-in domain. It adds no SES, SMS, Lambda, custom domain or AWS support plan. Expect a two-account pilot to fall within the usual eligible Essentials monthly active user allowance if available to the AWS account. As a planning estimate, public Essentials pricing has listed 10,000 eligible native monthly active users free and USD 0.015 per eligible user above that allowance. Confirm current London rates, allowance eligibility and any account-level costs in the AWS console before creating resources. Account billing and live pricing were unavailable during preparation. Do not enable extras for this pilot. [AWS Cognito pricing](https://aws.amazon.com/cognito/pricing/)

Use an organisation-controlled AWS sandbox account and a short-lived operator role restricted to the pilot resources in eu-west-2. Use AWS SSO or an existing trusted credential mechanism. Keep the app client secret in Railway staging variables. Keep invitations, temporary passwords, authenticator QR codes, tokens and browser cookies out of chat, screenshots, shell history and logs.

## Provisioning sequence

1. Verify the intended AWS account ID with `aws sts get-caller-identity` and check the current London pricing. From the repository root, validate and review the stack before creating it. Choose a unique AWS-managed domain prefix beginning with `zyra-staging-`.

   ```sh
   aws cloudformation validate-template \
     --region eu-west-2 \
     --template-body file://deploy/staging/cognito.json
   ```

   Once the account and cost check pass, apply the reviewed template in the sandbox account.

   ```sh
   aws cloudformation deploy \
     --region eu-west-2 \
     --stack-name zyra-staging-owner-cognito \
     --template-file deploy/staging/cognito.json \
     --parameter-overrides DomainPrefix=zyra-staging-REPLACE-ME
   ```

2. Check the deployed pool configuration before issuing invitations. Expect Essentials, admin-only creation, required MFA with software token MFA as the sole factor, password as the sole first factor, and admin-only recovery. Confirm the client has OAuth code flow, the native Cognito provider, the exact staging callback, and Managed Login v2. Take the issuer from stack outputs. Check discovery advertises S256 and test the actual authorization code exchange using `client_secret_basic`. A discovery or exchange failure keeps the rollout blocked.

3. In Railway project `faithful-love`, environment `staging`, deploy the reviewed staging changes with managed sign-in disabled. Verify the database points to the private `Postgres-iCy9` service, take a staging backup and verify that the existing managed identity migration has not already run. If needed, apply [the migration](db/owner-managed-identity.sql) using the staging internal network. Verify `owner_identities`, `owner_oidc_attempts`, and the cascading `owner_sessions.owner_identity_id` foreign key. Use only the two previously provisioned synthetic accounts for the pilot. Verify their labels, business slug and roles before linking.

4. In the verified London pool, use Cognito admin invitations for two distinct controlled synthetic inboxes. Assign distinct usernames. Inspect each user through the Cognito admin console and record its immutable `sub` against the intended local account and role. Verify that pairing with the operator receiving the invite. Insert the exact issuer and subject for that existing account using the managed identity procedure in [the dashboard plan](BUSINESS_OWNER_DASHBOARD_PLAN.md). Treat a duplicate link as a reason to stop and reconcile. Avoid overwriting a link automatically. Invalidate existing pilot codes and sessions for the synthetic accounts with the private staging database operator workflow before enabling managed sign-in. Check for any other active pilot credentials and resolve them before cutover.

5. Set these on the **staging backend only**. Verify the built-in `RAILWAY_ENVIRONMENT_NAME=staging` and that the owner dashboard remains enabled. Store the client secret directly as a Railway variable and retrieve it only through the approved operator workflow.

   ```dotenv
   OWNER_OIDC_ENABLED=true
   OWNER_OIDC_PROFILE=cognito-staging
   OWNER_OIDC_ORIGIN=https://reliable-patience-staging.up.railway.app
   OWNER_OIDC_ISSUER=https://cognito-idp.eu-west-2.amazonaws.com/eu-west-2_REPLACE_ME
   OWNER_OIDC_CLIENT_ID=REPLACE_ME
   OWNER_LOGIN_CODES_ENABLED=false
   ```

   Add `OWNER_OIDC_CLIENT_SECRET` separately. Check that the managed sign-in option is visible and the pilot-code option is unavailable. Prefer a private browsing context for each role.

## Local verification

All 46 automated tests passed with disposable PostgreSQL 18.7. The Cognito-shaped OIDC fixture uses signed tokens and mocked provider endpoints. It verifies staff contact and edit denials, cross-business isolation, and that unlinking and linking a replacement staff identity preserves membership and revokes the original session. The CloudFormation template passed `cfn-lint` for `eu-west-2`. Live AWS creation, hosted login, invitations, MFA enrollment and recovery remain unverified.

## London staging account preflight

The operator verified the dedicated staging account identity in CloudShell and CloudFormation accepted the Cognito staging template in `eu-west-2`. No AWS resources were created. The project-based Free plan remains unchanged. The Cognito console opened the pool setup form without exposing an Essentials selection, so tier eligibility remains open. The Cognito API model exposes neither a tier-entitlement operation nor a dry-run parameter for pool creation. Obtain account-specific confirmation from AWS before provisioning. The staging operator submitted an AWS support case about Essentials eligibility in London under the existing Free plan. AWS estimates a response within 24 hours. Provisioning remains pending that response. At approximately 12:13 UK time on 20 December 2026, the operator checked the case and found no human response.

## Live acceptance

- **Invitation and MFA.** Verify public signup is unavailable. Redeem the staff invite, replace the temporary password, and attempt to abandon TOTP enrollment. Verify the Zyra application remains unauthorized. Finish TOTP enrollment, then start a fresh managed login. Verify rejection with an incorrect TOTP and success with the authenticator. Verify the original temporary password no longer works. Repeat first login and MFA for the owner.
- **Business isolation.** Compare the local business list against the intended role and tenant. Request another synthetic business's calendar directly and expect denial. Use the owner session for contact access and permitted edits against a disposable booking. With staff, verify calendar reads, direct contact denial and direct mutation denial. Reuse the existing staging regression assertions where applicable. The legacy runners create pilot login codes, so run their authorization assertions with managed sessions or follow the equivalent browser/API steps. Keep pilot codes disabled.
- **Local session control.** Log out and verify the previous Zyra session receives HTTP 401. Re-sign in, remove the exact staff identity link and verify the existing session receives HTTP 401. Verify fresh Cognito authentication with that unlinked subject returns the Zyra access-denied outcome. Verify owner access and local memberships remain intact. A provider sign-out alone does not revoke Zyra's local session.
- **Lost-factor recovery.** Simulate loss for the synthetic staff user. Verify self-service password recovery is unavailable. Use the operator recovery procedure below. Test that the original identity cannot access Zyra and that the replacement invite requires new credentials and TOTP enrollment. Confirm the staff role and original tenant survive, and repeat direct access denials.

## Recovery and rollback

For the pilot, recover a lost factor by verifying the synthetic identity out of band, unlinking its exact old identity and revoking the account's existing Zyra sessions and pilot codes. Disable the old Cognito user and revoke provider sessions. Issue a new invite with a distinct Cognito username. Verify its new subject directly with the operator and create a fresh link to the same local account. Preserve memberships and booking history. Record the operator, time, target account and outcome without credential material.

If staging verification fails, turn off `OWNER_OIDC_ENABLED` and keep `OWNER_LOGIN_CODES_ENABLED=false`. Revoke the pilot's local sessions and unlink its synthetic subjects. Leave the additive migration in place. Disable the Cognito synthetic users and verify the public owner API denies unauthenticated access. Any return to pilot-code sign-in is an explicit staging access decision. The pool has deletion protection to prevent accidental removal. After pilot retirement and approval, disable deletion protection only on the verified staging pool and remove the stack.

Public launch still requires verified PostgreSQL TLS certificates and hostname validation, all existing [mandatory release controls](RAILWAY_STAGING_ROLLOUT.md), production-ready recovery and provisioning controls, and the AWS privacy and billing review.
