# The web app on machines of our own

For an address whose DNS points straight at the platform, with no company in between. Two machines, each with two containers ([compose.yaml](compose.yaml)):

- **dstack-ingress**, as dstack publishes it: the certificate and its renewal, DNS, TLS.
- **The page** ([Dockerfile](Dockerfile)): nginx with the finished files in it, and nothing to set from outside. It sends what the build says of itself in `_headers`, worked out for each file by [headers.mjs](headers.mjs). A name that does not exist is a 404 that nobody keeps.

**The release list** lies beside it under `/list/`. It changes daily, so it is not in the image: nginx fetches it from where it is published and keeps the last one while that place is away. It is signed, so that place need not be trusted with what it says. But it is served under the app's own name, so whatever comes from there is sent as data that no browser runs.

**What a visitor can rely on** is the same as with any web page: who serves it could serve another. The machine can prove which image it runs (`/evidences/`, over HTTP/1.1), but no browser asks.

## Limits

For each network address 100 requests a second after the first 3,000, and 1,000 at once. One visit asks for fewer than 120 files, so an office behind one address fits. This keeps a single visitor from taking everything. **It does not stop a flood from many addresses**, and with IPv6 one person can have many.

## Making it

```sh
docker build --build-context site=<finished site> --build-arg LIST=https://<where the list lies> --tag phala-chat-page:test services/chat/page
services/chat/page/test.sh phala-chat-page:test     # wants LIST=https://list.example.test/trial
```

The site is what `apps/desktop/scripts/finish-web.mjs` leaves. Another page, or another place of the list, is another image. `test.sh` puts a stand-in for the platform's gateway and the real dstack-ingress in front. The workflow [chat-service.yml](../../../.github/workflows/chat-service.yml) does both with the page that its browsers have just used.

## Setting it up

1. Three DNS entries at the address, once, not proxied. They lead into a small zone of its own, the only one that the machines have a key to:

   ```
   <address>                      CNAME  <address>.<small zone>
   _dstack-app-address.<address>  CNAME  _dstack-app-address.<address>.<small zone>
   _acme-challenge.<address>      CNAME  _acme-challenge.<address>.<small zone>
   ```

2. Deploy with `DOMAIN`, `GATEWAY_DOMAIN`, `DELEGATION_ZONE` and `DNS_TOKEN`, and:
   - `--no-public-logs`. **They are public otherwise**, and dstack-ingress writes visitors' addresses there.
   - The port policy with the PROXY protocol ("pp") on for 443, in the same step. Without it every connection fails.
   - No SSH keys.

   Whoever holds the DNS of either zone can get a certificate for the address too. A DNS entry that forbids it (CAA) would name one machine's account, and lock the other out.
3. The second machine is a **copy of the same app, in the same place** (`phala cvms replicate`). The platform's gateway then spreads visitors over both. Two apps, or two places, would overwrite each other's DNS entry.
4. Check what SPEC §9 lists, at the real address.

**A new page:** one machine, and when it answers, the other. **The way back:** the image before. **The disk** has the certificate and stays: Let's Encrypt gives five a week for one address, and each new disk takes one.

**If that place is away**, the web app is too; the desktop app is not. A machine of the same kind elsewhere then takes over the DNS entry, as soon as it starts. The old one has to be off first.

**Watch from outside** that the page answers and that its certificate holds for more than 14 days.
