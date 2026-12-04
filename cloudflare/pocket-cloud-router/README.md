# `pocket-cloud-router` (Cloudflare Worker + D1 Registry)

Stateless domain router and subdomain handle registry for `*.pocket-cloud.dev`.

## Architecture Principles

- **Zero user credentials on Cloudflare:** Users authenticate exclusively against their own Pocket Cloud cluster (`https://<handle>.pocket-cloud.dev`), which runs behind `cloudflared` + the local loopback lockdown gateway (`127.0.0.1:8089`).
- **Browser origin isolation:** Every cluster gets its own subdomain origin (`<handle>.pocket-cloud.dev`) using host-only `__Host-pc_remote` cookies (never `Domain=.pocket-cloud.dev`).
- **Invite-gated onboarding:** Claiming a new subdomain requires an invite code (`./scripts/clusterctl remote connect --handle <name> --invite <code>`) or BYO `cloudflared` CNAME target.

## Self-Hosting / Deployment

1. Copy `wrangler.example.toml` to `wrangler.toml` (git-ignored) and fill in your D1 ID, Account ID, and Zone ID.
2. Apply schema to D1:
   `wrangler d1 execute pocket-cloud-registry --remote --file=schema.sql`
3. Upload scoped secrets:
   - `CF_PROVISION_TOKEN` (Tunnel Read/Write + Zone DNS Read/Write for your domain)
   - `ADMIN_API_SECRET` (random 32-byte hex secret)
4. Deploy Worker and bind routes `<domain>/*` and `www.<domain>/*`.
