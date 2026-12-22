---
name: verify
description: Build and exercise the website Worker locally with the reset-only D1 baseline and real GitHub authentication.
---

# Verifying website changes locally

## Launch

Use the pinned Node and Bun versions. Create a gitignored `.dev.vars` with
strong development secrets and GitHub OAuth credentials. The local URL is fixed
to `http://localhost:4321` in `cloudflare.config.ts`, so that port must be free.
Then run:

```bash
export GITHUB_USERNAME="your-github-username"
export LOCAL_DB="00000000-0000-4000-8000-000000000001"
fnm exec --using=$(cat .node-version) bunx astro build --mode development
fnm exec --using=$(cat .node-version) bunx cf d1 migrations apply "$LOCAL_DB" --local
fnm exec --using=$(cat .node-version) bunx cf d1 raw "$LOCAL_DB" --local \
  --sql "INSERT INTO signup_settings (id, signup_limit, version, updated_by, updated_at) VALUES (1, 10, 1, NULL, cast(unixepoch('subsecond') * 1000 as integer)) ON CONFLICT(id) DO UPDATE SET signup_limit = excluded.signup_limit, version = signup_settings.version + 1, updated_at = excluded.updated_at;"
fnm exec --using=$(cat .node-version) bunx astro preview --port 4321
```

Sign-ups stay closed until a limit exists. The insert opens 10 spots, so the
first GitHub sign-in creates your account.

The GitHub OAuth callback must be
`http://localhost:4321/api/auth/callback/github`. Credential sign-up/sign-in and
Better Auth's direct user-deletion routes are intentionally disabled.

## Authenticated checks

Sign in through GitHub at `http://localhost:4321`, then use the resulting
`better-auth.session_token` cookie for API calls. Every mutating request should
send `Origin: http://localhost:4321`.

To grant the local user admin access after the first sign-in:

```bash
fnm exec --using=$(cat .node-version) bunx cf d1 raw "$LOCAL_DB" --local \
  --sql "UPDATE user SET role = 'admin' WHERE username = lower('${GITHUB_USERNAME}');"
```

As an administrator, change the sign-up limit under **Admin → People →
Sign-ups**, and revoke or delete test accounts from the Users tab.

Use a dedicated local state directory (`--persist-to`) when isolation matters. Never
reuse or directly delete production users: user rows own hosts and run history,
and cleanup must go through the application lifecycle.
