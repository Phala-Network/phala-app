# Account login

Phala and RedPill profiles offer account sign-in alongside manual API keys. Custom
endpoints use manual keys. The API key tab provides a Get API key button for
Phala and RedPill, opening their official dashboard in the system browser;
Phala keys are created under Private AI → API Keys. Account sign-in continues
to use the existing official authorization flow. Provider buttons with their icons stay in the form
content. Phala completes automatically after browser authorization, which already
selects its workspace and, for Private AI subscribers, the key's billing method. RedPill displays a standard workspace selector and Save,
including when only one workspace is available. An active API subscription
adds a billing method selector with Subscription selected by default. Failed persistence
keeps the authorization available through Retry, without signing in again.
Manual keys and ordinary profile edits use Save. Persistence does not start gateway verification. Preset endpoint URLs are hidden. The runtime owns the
browser authorization, verification and `credentials.toml`; the renderer only
receives presentation and non-secret account metadata.

## Short-lived sign-in for Chat

Web and desktop builds opt in independently for each issuer. Set
`CHAT_PHALA_SHORT_TOKENS=1` or `CHAT_REDPILL_SHORT_TOKENS=1` when staging the web
app or compiling the desktop app. Both default to off. The web settings for
RedPill need the scopes `openid profile user:org:read`. RedPill refuses a
sign-in without `user:org:read` (HTTP 401). These settings leave
manual keys, proxy profiles and phone sign-in alone. Allow the app's origin
first. List the client as a browser client only when you enable the
corresponding switch in the app. For a listed client, RedPill refuses to
activate a long-lived secret and returns 404 `not_available` on new key
requests when token issuance is off. An unconfirmed key expires after an hour.
Browser requests to providers refuse redirects even with both switches off.
Browser sessions expire after 30 idle days or 90 days total. Desktop sessions
expire after 90 idle days or 365 days total.

Phala Chat adds `offline_access` to its PKCE or device request. RedPill Chat
continues to obtain a managed key through Clerk. When a new or existing sign-in
has only a key, Chat tries the issuer's exchange under the device lock. An
exchange failure leaves that key usable. Chat tries again after a pause, as for
renewals: it doubles from one second up to a minute, or lasts as long as the
issuer asks. A desktop without a key store skips exchange and requests Phala sign-in without
`offline_access`. If the first save fails, Chat keeps using the original key.
If a later save fails, Chat uses the access token while it is valid and keeps
asking with the stored refresh token.

Chat stores the pair alongside the key and opens the sealed record again
before proving possession. Phala takes the first renewal as proof, even if
its answer is lost. RedPill takes activation with the new access token.
Chat discards the old key only after a successful answer and a verified save.

Before sending, Chat renews with less than 31 minutes left and retries once
after a 401. If the issuer grants 31 minutes or less at the end of a session,
Chat uses that token until expiry. During a temporary renewal failure, Chat
can still use unexpired access unless the service refused it or the issuer
disabled the device. A second 401 offers sign-in again.

For a renewable session, only the access token goes to the attested Chat
service. The refresh token stays in the device's sealed sign-in store and goes
only to the issuer for renewal or revocation. An uncertain renewal retries the stored
refresh token. Failed revocations stay queued for reconnect or restart.
Switching off new issuance leaves previously stored sessions renewable.
Keep server support available until all such sessions have ended.

Returning to an app version without renewal uses the access token as an
ordinary key. The user must sign in again when it expires, within an hour.
On desktop that version also drops the refresh token on its first save.
Saved chats stay on the device.

From this directory, `node tests/chat/short-tokens.mjs` checks both issuers
in two tabs using Playwright's Chromium, Firefox and WebKit and local stand-ins.

## Authorization

Phala uses device authorization at `cloud-api.phala.com`, with
`client_id=private-ai-proxy` and `scope=redpill:api-key`.
Polling honors pending, slowdown (five more seconds for every later request,
RFC 8628 §3.5) and expiry. After a timeout, a broken connection, or HTTP 502, 503 or 504
it asks again until the code expires or the user cancels, with pauses that double up to
30 seconds and are at least the `Retry-After`. Phala reports a used code as expired, so
when that follows a lost answer while the code should still be valid, the app says that a
key was issued but not received. `temporarily_unavailable` means Cloud could not
confirm that it created the key: the approval stands, so polling goes on with the
same device code, slowed down in the same way as by `slow_down` and by at least its
`Retry-After`. Cloud counts every such attempt
towards its limit on new keys and may leave an unused key behind. The endpoints take JSON bodies and nest errors under
`detail`, as Phala's own CLI expects, so this polling is not the `oauth2`
crate's form-encoded RFC 8628 client. Its returned token is an inference
key, used as issued. Account metadata must load successfully before the
authorization is ready. The approval is spent once Cloud returns the key, so the
runtime keeps the key and repeats only the metadata read after a timeout, a
connection failure, 429 or a server error, each time after at least the `Retry-After`, until the
authorization expires. Who cancels does not wait for it. Any
other refusal ends the sign-in, even when its body cannot be read. Cloud can hold
a poll for 25 seconds and then create the key, which it returns only once, so that
request may take up to two minutes. A Phala sign-in still waiting after 30 seconds
says, in the app and the CLI, that Phala Cloud may not have finished yet; it can
be cancelled at any time, and an expired one says so. A
workspace without a slug is accepted; its billing link is then hidden.

RedPill uses public OAuth client `cGrHCOWG3S91oa0A` on `clerk.redpill.ai` with
the device authorization grant (RFC 8628); there is no local callback listener.
Discovery must advertise the device code grant and public token exchange, and
the device authorization and token endpoints must be on the issuer's origin.
The `oauth2` crate requests the device code and polls the token endpoint,
honoring pending, slowdown and expiry. The verification link must be on
`https://accounts.redpill.ai`; the app shows it with the user code.
Requests do not follow redirects. The requested scopes are
`openid profile user:org:read`; no client secret or refresh token is used.
Clerk tokens stay in runtime memory. Once the workspace is resolved,
the runtime exchanges the grant for an inference key at
`POST https://service.redpill.ai/api/oauth/key`.

Organization selection is Clerk's OAuth extension, not an OAuth/OIDC standard.
The API reads the selected organization from trusted userinfo, checks current
membership and permissions, and provisions first-time users using the same
server-side projection as dashboard login. Opening the dashboard first is not
required. The API rechecks workspace access during issuance.

## Stable credentials and saving

Phala uses ordinary inference keys. Each authorization creates a new key named
with its `client_id`. There is no activation, automatic key expiry or
installation binding. Cancelling a login, or starting it again, ends the key that
was made for it, in the background; replacing the key of a profile or
removing one only discards the local credential, and such a key must be managed in
the Phala dashboard. The keys of the chat are ended too, and tried again after a
failure. The background service ends the key of a cancelled sign-in itself, whether the app
that cancelled it is still there or not. It writes the key to `local-state.json` before it asks
Phala to end it, and tries again with pauses that grow up to an hour, also after a restart. A key
that Phala makes while the service itself ends, before it arrived, is not ended: it stays unused
in the Phala console. The app tells the user to look for an unused
key where Phala did not end it, or where nobody knows whether one was made: no clear answer came
after a lost one or after `temporarily_unavailable`. The runtime ends a key with `POST /oauth/revoke` and then checks that
`/private_ai/self` refuses it, because an older server gives the same answer
without ending it. New keys do not inherit the previous key's budget.

RedPill device profiles derive an installation UUID from the local installation
(the owner-only `installation-id` file, written once and atomically) and
profile IDs. RedPill owns its managed credential lifecycle, including activation,
revocation and expiry of abandoned pending credentials. The retry queue below
applies to RedPill only.

Save validates the configuration and credential format. It writes the new key
to `credentials.toml`, then the profile to `config.toml`
([Settings files](configuration.md)); if the profile write fails, the previous
key is put back. Account saves run independently of an individual IPC
request; the client polls an operation ID for a definite outcome. A concurrent
save receives an explicit busy failure. Saving reconnects protection only if it
was previously running.

RedPill activation and retirement use a persistent retry queue in the owner-only
`local-state.json` in the app data directory, which stays on this device.
Cleanup compares secrets against every currently saved profile before
revocation, so reselecting a stable key cannot cause a stale queue entry to
disable it. Activation precedes retirement.
Ordinary network failures retain records silently for bounded background retries;
unavailable activation is reported once and requires sign-in again.

Deleting a RedPill profile, clearing its credential, replacing its account key or
changing workspace queues retirement of the old managed key. Local removal works offline;
remote revocation completes after connectivity returns while the runtime is
running. Phala keys and manual API keys are only removed locally. Cancelling staged login does
not revoke a saved credential. Aborting an unsaved issued key is best effort;
a failed request never prevents closing the editor. Unfinished authorization is bounded by
server expiry. No operation revokes the user's Clerk OAuth grant.

## Release dependencies and validation

RedPill requires its managed-credential backend; Phala uses its existing device flow:

- [redpill-api #103](https://github.com/redpill-ai/redpill-api/pull/103): migration
  `98d712b3c4e5`, API and Celery worker/beat; existing `ENCRYPTION_KEY` configuration.
  Configure `OAUTH_CLIENTS` to allow public client `cGrHCOWG3S91oa0A` with label
  `Private AI Proxy`. The shared `/api/oauth` API isolates credentials per client.
- [Phala #2138](https://github.com/Phala-Network/phala-cloud-monorepo/pull/2138):
  client-based key naming only; no new migration, lifecycle endpoint or worker.

The Clerk public app is registered, but registration does not deploy the API
endpoints. No provider credentials belong in renderer state, `config.toml`,
command arguments, agent configuration or logs.

Focused checks cover real PostgreSQL concurrency and migrations, provisioning,
permission failures, budget preservation, pending expiry, local HTTP authorization
contracts, offline deletion, stable-key reselection, save concurrency and the
renderer flow. Real consent through inference and billed usage remains a release acceptance
check.

## Organization, workspace and billing

RedPill selects the organization in Clerk's OAuth consent screen. After sign-in,
`GET /api/oauth/account` returns only workspaces accessible to that actor in
that organization. One workspace is preselected; multiple workspaces require a
choice. Save sends that workspace ID and the API rechecks its ownership and membership. The saved profile retains non-secret
organization/workspace names. Changing organization requires signing in again;
saved RedPill profiles load their workspace options using their managed key.
Choosing another workspace and clicking Save starts fresh authorization.
Review the organization and workspace, then click **Save** to finish.
Only a personal organization with an active plan can choose Subscription
and optionally use balance beyond the plan. RedPill reports the percentage
used in the fullest allowance window and its reset time. Other organizations
use Balance. If billing details are unavailable, retry the lookup or choose
**Save with Balance**. Use **Switch**
in the account menu to reconnect with a different billing method. Subscription
and balance use separate RedPill keys for the same installation UUID. A
subscription key counts toward the plan's key limit. Cancellation or failure
preserves the saved profile. Deploy the API's managed-key account
read support before releasing this editor change. Phala
has no separate organization tier: its workspace (team) is selected in the browser.

### Phala key billing

Phala Cloud's device approval page chooses the workspace, the billing method
(Subscription or Balance) and, for Subscription, whether to use the balance
beyond the plan (off by default). Cloud rechecks the choice when it issues the
key. The app never sends a billing choice to Phala, never converts a key and
never starts a payment; `--funding` and `--balance-use` are refused for Phala.
To change the billing method, sign in again: the new authorization issues a
fresh key, and earlier keys keep their own billing.

`GET https://cloud-api.phala.com/api/v1/private_ai/self` reports the key's
billing with optional top-level fields, read on sign-in and on every balance
refresh:

| Field | Meaning |
| --- | --- |
| `funding` | `credits` or `subscription` |
| `overflow_to_credits` | Whether a subscription key bills the balance beyond the plan |
| `used_percent` | Weekly plan usage, an integer from 0 to 100 |
| `resets_at` | Next weekly reset, ISO 8601 UTC |
| `plan_name` | Plan name |
| `subscription_inactive` | The subscription no longer covers requests |

Older Phala servers omit these fields. The app leaves the billing method
unknown in that case. Phala reports only part of the available funds, so the
app hides the amount and links to Phala Cloud for billing. An unknown
`funding` value or a malformed field stays unknown, including
`subscription_inactive`. Plan fields count only for a subscription key.
The current report takes precedence over the billing method saved with the
profile, so a stale profile shows the key's actual billing. A key's billing never
changes, so the last report stays when a later refresh fails or omits it, until
the credential is replaced. For Subscription the app shows usage and reset
when available, or **Subscription inactive** when the plan has lapsed. The
profile editor shows the billing method and balance use as text, explaining that
they were chosen in Phala Cloud and that signing in again changes them.

Phala refusals name what to do in Phala Cloud. A declined approval, which Cloud
also returns when it cannot issue the chosen key, asks the user to check the
Private AI plan and sign in again. Each of Cloud's own refusals has a fixed message:
plan keys unavailable, plan key limit reached, payment pending or past due, plan
state unknown, no active plan, Private AI turned off, not the workspace owner, and
the hourly or daily limit on sign-in attempts (`ERR-05-002`). 401 means the key is
no longer accepted. Other refusals show only the
HTTP status and Phala's `ERR-NN-NNN` support code, never response text.

Balances load in the profile editor after authorization or when opening a saved
account, and in Overview while protection is active. The display refreshes
every minute and whenever the window becomes active, as on
returning from the billing page.
While protection is active, Overview also reads usage for a saved API key from
its gateway's `GET /v1/usage` through the running verifier. Subscription usage
includes the plan name when available. A reported key balance is read-only.
A temporary failure keeps the last displayed key usage, if available. A response
with no usable usage clears the display. Neither case opens an alert.
The runtime coalesces concurrent windows by login ID or profile ID plus
credential reference and, for API keys, the gateway URL. Successful results
live for 30 seconds and failures for 10.
A replaced credential cannot reuse an old cache entry. Balance reads do not update
profile settings or hold the authorization lock during network requests. The renderer discards results when the target changes.

Loading and unavailable states never masquerade as a zero balance. Balance
failures stay local to this display and
cannot interrupt protection. Both providers can report subscription usage as a
percentage with a reset time. RedPill also reports the organization's credit
balance in USD to members with billing access. The local API
relays RedPill's subscription refusals and reset times to agents, and the
Usage view records the documented refusal messages. Saved app keys require current live Clerk
billing-read and workspace permissions, so a later permission grant no longer
requires another sign-in. The API limits balance requests to ten per minute per
bearer credential across workers using Redis; Redis failure only makes balance
unavailable.

In Chat, **Settings › Plan and usage** shows the selected workspace and
payment method. **Change** opens the approved payers. The selected payer's
figures refresh independently. When another tab replaces a key, the open
page reads the new key once. A missing percentage can mean a missing seat
or allowance window. **Add another** offers the unused payment methods in
each RedPill workspace even when usage is missing. Only a confirmed absence for that payer warrants
**No plan yet**. An inactive subscription has no usage or reset display.
Using Balance after the allowance runs out requires the user's consent.
The billing link opens the provider's website. Chat hides it on iOS and when
the provider denies billing access or top-up permission. **Settings › Account ›
Signed-in devices** opens key management. A device can have several keys.

There is one authorization session per runtime, not per account. Repeated clicks
are blocked in the hook; another window receives an explicit instruction to
finish or cancel the existing sign-in for a different profile. Reopening the same
profile replaces its pending session, including one left by a closed native window.
A save or balance operation cannot make a
second begin request wait and unexpectedly launch another flow afterward. Users
can intentionally create separate profiles for the same account. Browser OAuth
success is not gateway verification: the runtime still verifies the selected
provider when starting or reconnecting protection. Saving alone never claims the
provider is verified and never silently changes the selected tenant.

Top up opens the system browser at RedPill's `/credits` page or Phala's `/{workspaceSlug}/billing`
page, both of which include recharge controls. These sites use their own browser
session; the app shows which organization/workspace to select there. No invented
tenant query parameters, credentials in URLs, automatic checkout, or payment
mutation is used.


## Device code and CLI

Both providers show the verification link and user code in the account panel.
The sign-in can be approved from any browser, including on another device, so a
remote service machine needs no callback forwarding. Copy sign-in link is
available if the system browser launcher fails.

CLI account login shares the runtime authorization and save state:

```sh
phala-ai profiles login work --provider redpill
phala-ai profiles login personal --provider phala
phala-ai profiles login work --provider redpill --workspace 123 --no-browser
phala-ai profiles login work --funding balance
phala-ai profiles login work --funding subscription --balance-use
phala-ai start --profile work
```

Login prints/opens the verification URL and prints the device code. Multiple
workspaces prompt in an interactive terminal; automation supplies --workspace.
An existing RedPill profile reuses its saved billing method on sign-in.
Use `--funding subscription` or `--funding balance` to select one explicitly.
When there is no saved or explicit choice, `phala-ai` prompts users with an active
subscription for a billing method in interactive mode. In noninteractive mode,
RedPill selects its default.
With Subscription billing, `--balance-use` lets other models, and use after the
weekly limit, bill the account balance up to an optional spending limit set in
the RedPill console; `--no-balance-use` keeps the key within the plan. Balance use
is off by default, is saved with the profile like the billing method, and is
reused on sign-in. Without a saved or explicit choice, interactive mode asks
"Use balance beyond the plan? [y/N]". Either flag with Balance billing is an
error. Changing it later takes a new sign-in, as changing the billing method
does.
No-browser supports remote terminals. CLI JSON mode returns
non-secret profile state; login links/prompts go to stderr. A lost save response
is reconciled by operation ID. Explicit `phala-ai profiles verify` remains available;
normal UI Save does not verify. Starting protection always performs attestation
and connection checks before exposing inference to agents.

## Account identity and billing permissions

The organization card displays its name, avatar and permitted billing information
using official shadcn Item and Avatar components. Personal identity is not rendered.
Its menu contains only Manage (the organization's console) and Switch (fresh
authorization). The larger organization avatar, vertically centered name and
right-aligned balance share one row. Balance refresh is automatic; the editor
has no Top up or Refresh balance action. Manage uses the organization ID from the
account response and remains available without billing-read permission. RedPill names and avatar URLs come from the API's
verified Clerk membership response; opening the editor refreshes saved identity
metadata. Missing or failed avatars fall back to initials. Only HTTPS Clerk image
hosts are accepted, allowed explicitly by CSP, and images send no referrer.

OAuth scopes remain `openid profile user:org:read`. Key management, billing read
and billing management are separate live organization permissions. A denied
balance response becomes a typed null result: no balance or Top up is rendered.
A billing reader sees the balance; the editor exposes no Top up action.
Permission changes are rechecked by the API on refresh, subject to the existing
30-second runtime cache. Network failures remain errors, not zero balances or
permission denials. Balance request failures hide the balance entry and retry on
the normal refresh schedule; they do not add a form error. RedPill account and
balance responses require organization IDs and slugs; balance responses also
require explicit billing permissions. Billing links use
`/orgs/{organizationSlug}/credits`,
so the browser's previously selected organization cannot redirect the user's
intended billing scope. The billing website still authorizes all mutations.

Manage opens `/orgs/{organizationSlug}`. Account and balance responses must supply
`organization_slug` for these links; missing slugs do not fall back to another tenant.

## Readiness and returning from authorization

Profile readiness means a saved credential is available, not that a previous
verification timestamp exists. The main view, profile list, tray and CLI use that
rule. Saving a profile does not perform attestation; starting protection does.

Device authorization completes by polling, so the browser never returns to the
app. The scheme in `nsh.json` lets NSH receive `{bundle identifier}://oauth/return`.
That link only focuses the app and open account editor. It carries no code or
token and cannot finish authorization.

Phala billing links use the workspace slug returned by `/private_ai/self`;
`/cost` is Usage History and must not be used for topping up.
