# Pioneer CLI 1.1.4

Install or upgrade with Node.js 22.19 or newer.

```sh
npm install -g @pioneer-platform/pioneer-cli
```

Run `pioneer` to sign in, or use `/login` to replace a saved key. Get your API
key at [Alpha](https://alpha.pioneers.dev/keys), paste it into the masked prompt,
and press Enter. Pioneer verifies the key with Alpha before saving it.

The Pioneer CLI offers Pioneer models, including Auto and any models discovered
through Alpha. Existing Pioneer credentials continue to work. For scripts,
set `PIONEER_API_KEY`.

New in 1.1.4:

- `/system` edits the system prompt sent to the model. `/system show` prints it,
  `/system reset` restores the default.
- `/system override on` also tells Alpha not to add its own prompt. Alpha accepts
  this only from allowlisted wallets and returns 403 otherwise.
- `pioneer mcp serve` exposes local Pioneer tools over MCP, including parallel
  workers (`pioneer_dispatch`, `pioneer_job`).
- The Pioneer model is `default`, with capacity reported by Alpha.
