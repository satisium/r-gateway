# `satisium/r-gateway`

Thin Cloudflare Worker routing gateway for **`https://r.satisium.com`** (Stage 2A).

Stores **zero** component or design-token source code — proxies canonical registry JSON from each product's independent origin, enforces caching and CORS headers, and logs strictly anonymous aggregate fetch counts (zero IPs, cookies, Authorization headers, or license keys).

## Routes
| Path | Behavior |
| :--- | :--- |
| `GET /` | `302` redirect to `https://satisium.com/` (`noindex`) |
| `GET /robots.txt` | Disallows indexing raw registry JSON |
| `OPTIONS *` | `204` CORS preflight (`Authorization`, `Content-Type`) |
| `GET /ds/*` | Cached proxy to `r-ds-origin.pages.dev/ds/*` |
| `GET /ui/*` | Cached proxy to `ui.satisium.com/r/*` |
| Other paths | Clean JSON `404` (`Cache-Control: no-store`) |

## Development
```bash
pnpm install
pnpm typecheck && pnpm test && pnpm dry-run
```

## License
MIT © Satisium
