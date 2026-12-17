# Kick Engagement Automation

Small Node.js webhook service that subscribes to Kick events and posts throttled, deduplicated messages directly through Kick’s chat API.

It handles:

- follows
- raids
- new subscriptions
- chat keyword matches such as `#ask` and `@me`
- secondary-stream links
- webhook signature validation
- OAuth token refresh
- in-memory duplicate suppression
- outbound message throttling

It does not use Streamlabs Desktop or Streamlabs Cloudbot for engagement logic. It also does not use TTS because Kick’s chat API accepts text only.

## Local validation

```bash
npm install
npm run check
cp .env.example .env
npm start
```

Never commit `.env`. Use Render/Railway environment variables for deployment.

## Kick configuration

1. Create an app at https://dev.kick.com/.
2. Save the Client ID and Client Secret.
3. Configure OAuth with the scopes required by your app, including `chat:write` and `events:subscribe`.
4. Obtain a user access token and refresh token.
5. Configure the app’s webhook URL after deployment:

```text
https://YOUR-SERVICE-DOMAIN/webhooks/kick
```

Kick’s public API exposes event subscriptions at `/public/v1/events/subscriptions` and chat posting at `/public/v1/chat`.

## Render deployment

1. Push this repository to GitHub.
2. Open https://render.com/.
3. Create **New → Web Service**.
4. Connect the repository.
5. Build command: `npm install`.
6. Start command: `npm start`.
7. Choose the Free instance for testing.
8. Add every variable from `.env.example` in Render’s Environment panel.
9. Deploy.
10. Verify `https://YOUR-SERVICE.onrender.com/health`.

Render Free services spin down after 15 minutes without inbound traffic and are not suitable for guaranteed low-latency production webhooks. Use a paid always-on service when delivery latency matters.

## Register event subscriptions

After deployment, configure the webhook URL in the Kick Developer Portal, then call the protected registration endpoint:

```bash
curl -X POST "https://YOUR-SERVICE.onrender.com/admin/subscribe" \
  -H "x-admin-key: YOUR_ADMIN_KEY"
```

If Kick shows different event names or versions in the developer portal, update `KICK_EVENTS` before registering.

## Test

1. Confirm `/health` returns `ok: true`.
2. Follow the channel from a test account.
3. Send `#ask` in chat.
4. Confirm the deployment log shows the webhook and outgoing message.
5. Repeat the same webhook and confirm the duplicate is ignored.
6. Trigger several events quickly and confirm the outbound cooldown is respected.

## Security notes

- Keep Client Secret, access token, refresh token, public key, and admin key in deployment secrets.
- Do not log raw webhook payloads in production.
- Use an external datastore if deduplication must survive restarts.
- Keep promotional messages explicit and throttled. Kick’s developer terms prohibit deceptive or spam-oriented bots and require appropriate user controls.
