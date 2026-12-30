# API

HTTP endpoints and event contracts. Updated with every endpoint or request/response change.

---

## Control Room (`:9000`)

### `GET /health`

Liveness probe. Every service exposes one with the same shape.

```json
{ "service": "control-room", "status": "healthy", "version": "0.1.0", "edition": "community", "uptimeSec": 123 }
```

`version` is baked into the image by the release build (`APP_VERSION`), reading `0.0.0-dev` outside
one. `edition` is the service's resolved `NEXUS_EDITION` — check it here when billing behaves
unexpectedly in a hosted stack, since a service that never received the variable silently runs as
`community` (#173).

### `GET /status`

Live monitoring snapshot of every heartbeat source seen on the bus.

```json
{
  "monitored": [
    { "source": "control-room", "status": "healthy", "lastSeenMsAgo": 412, "uptimePercent": 99.87 }
  ],
  "thresholds": { "degradedMs": 3000, "offlineMs": 10000 }
}
```

`status` ∈ `healthy | degraded | offline` derived from last-seen age.

The response also carries `deadLetters` (#243): `{ status: 'empty' | 'messages-waiting' | 'unknown',
depth }`. Consumers `nack` without requeue on failure, so a message that cannot be processed lands in
`finvault.events.dlq` — which nothing read and nothing reported on, meaning events could pile up
unnoticed indefinitely. The depth is read passively (`checkQueue` consumes nothing), and a broker that
cannot be asked reports `unknown` rather than `0`: not knowing and knowing nothing failed are
different claims, and only one of them is safe to make without looking. `uptimePercent` (#165) is the
share of observed time the source was healthy, since it was first seen.

### `GET /uptime`

Reliability detail per source: cumulative uptime plus recent status transitions.

```json
{
  "sources": [
    {
      "source": "orchestrator",
      "status": "healthy",
      "lastSeenMsAgo": 300,
      "uptimePercent": 96.5,
      "firstSeen": 1800000000000,
      "observedMs": 200000,
      "healthyMs": 193000,
      "transitions": [{ "from": "healthy", "to": "degraded", "at": 1800000100000 }]
    }
  ],
  "thresholds": { "degradedMs": 3000, "offlineMs": 10000 }
}
```

Transitions are oldest-first and capped per source (ring buffer) so memory stays bounded. State is
in-memory, so it resets when the Control Room restarts — persisted history is a later phase.

---

## Orchestrator (`:9200`)

The deployment control plane. Creating a deployment selects the least-loaded healthy node, records
the deployment, and commands the Node Agent to start the container. `GET /health` returns the usual
liveness shape. All responses are JSON.

> Auth: every route below requires a Bearer token from `POST /auth/login`; requests without a valid
> token get `401`. A `401` that means the sign-in is over — no token, an expired or invalid one, or a
> session that was ended — carries `code: "session_expired"`; the panel sends the person to its login
> page on that, and only on that (a wrong password on a form is a `401` without it). An API token's
> refusal does not carry it. Identity is local to the panel (#174) — see [security.md](security.md). The
> FinVault-issued JWT validated at the API Gateway remains the long-term direction (#20/#17).
>
> **Authorization (#175):** every `/deployments/:id/*` route also requires a sufficient role on that
> specific server. A caller with **no** access gets `404` (not `403`) so server ids cannot be probed
> for existence; a caller who may see the server but not perform the action gets `403`. Roles, from
> least to most: `viewer` · `operator` · `admin` · `owner` — the table in
> [security.md](security.md#authorization--who-may-do-what-to-a-server-175) is authoritative.
> `GET /deployments` is scoped to what the caller may see and each row carries their `role`.

### `GET /config`  *(public)*

Runtime config the dashboard reads before login to decide whether billing UI renders (#144).
Contains no sensitive data.

```json
{ "edition": "community", "passwordResetByEmail": false, "sftpPort": 2022, "emailVerification": false, "features": ["agent-link"], "panelUrl": "https://panel.example.com", "version": "0.5.0" }
```

`features` lists what this control plane supports beyond the basics, so a client can ask instead of
guessing from a version: `node-routing` means commands and reports may carry the node id in their routing key (#604);
`agent-ca` means a node may carry the CA of its agent (`PUT /nodes/:id/agent-ca`, #608);
`agent-link` means nodes behind NAT may connect outbound (#416,
[agent-link.md](agent-link.md)).

`edition` ∈ `community | hosted`, resolved from the service's `NEXUS_EDITION` (default `community`).
`passwordResetByEmail` says whether "Forgot your password?" can send a link (#344) — true only with
`SMTP_URL` *and* `PANEL_URL` set; a yes/no, never the mail setup behind it.
`sftpPort` is the port to connect to for SFTP (#235) — `SFTP_PUBLIC_PORT`, else `SFTP_PORT` — or `null`
when SFTP is off.
`panelUrl` is the panel's public address (`PANEL_URL`), or `null` when it is not set. It is public by nature: the
address people type. NexusFleet, run on the control plane itself and talking to `localhost`, uses it to tell nodes
where the broker and the agent link are.
`version` is the release the orchestrator runs (#447) — the same as `/health` says. The panel reads it
again when a tab comes back and every five minutes, and offers a reload when it differs from its own.

### `POST /auth/password-reset`  *(public)*

Ask for a reset link by email (#344). Body `{ "email": "…" }` → `202` with the same body whether or
not an account uses that address, and the mail is sent after the response, so neither the answer nor
its timing says which. `429` (with `Retry-After`) past 5 requests an hour per address or per client;
`404` where the installation cannot send one (the panel then says to ask an administrator).

The mailed link is `PANEL_URL/reset-password?token=…` — built from configuration, never from the
request's `Host` header. It works once, for 30 minutes, and a newer request supersedes it.

### `POST /auth/password-reset/confirm`  *(public)*

Body `{ "token": "…", "newPassword": "…" }` → `204`, and every session of the account ends. `400` for
a password the rules refuse — checked *before* the link is spent, so a typo does not cost it — or for a
link that is unknown, expired or already used (one message for all three).


### Email confirmation (#367)

- `POST /auth/verify-email/confirm` — public; body `{ token }` from the mailed link. `200
  { status: "verified" }`, or `400` for a link that is unknown, expired or already used.
- `POST /me/verify-email` — authenticated; mails the signed-in account a fresh link. `202 { status:
  "sent", email }`; `200 { status: "verified" }` when there is nothing to confirm; `404` where the
  installation cannot confirm addresses; `429` after five requests in an hour.

`GET /config` carries `emailVerification` (whether this installation confirms addresses) and the
account objects carry `emailVerified`.

### `POST /auth/login`  *(public)*

Exchange account credentials for a signed JWT (12h TTL, signed with `JWT_SECRET`). With
`"keepSignedIn": true` the token lasts 7 days instead — fixed from sign-in, never renewed by use, and
ended early by everything that ends a session.

```json
// request
{ "email": "you@example.com", "password": "…", "keepSignedIn": false, "code": "123456", "rememberDevice": false }
// 200 response
{ "token": "<jwt>" }
```

`401` on bad credentials — deliberately the same response for an unknown account as for a wrong
password. `400` when either field is missing.

**Rate limited (#225)** per address *and* per account: the first stops one machine walking a password
list, the second stops a botnet spreading the same list across many addresses, and neither alone is
enough. Only failures count and a success clears the count, so normal use never meets the limit. A
locked-out attempt answers **exactly the same 401** as a wrong password — a distinct "account locked"
reply would confirm the account exists and is worth attacking — with a `Retry-After` header.
Configure with `LOGIN_MAX_ATTEMPTS` (10), `LOGIN_WINDOW_MS` and `LOGIN_LOCKOUT_MS` (15 min each).

Every successful login creates a **session** (#227) and the token names it. Send the token as `Authorization: Bearer <jwt>` on
every other call. An install that predates accounts may also sign in with its legacy username.

The first administrator is seeded from `ADMIN_EMAIL` / `ADMIN_PASSWORD` on first start.

### `POST /auth/register`  *(public — hosted edition only)*

Create an account and receive a token for it, as a hosting customer would.

```json
// request
{ "email": "you@example.com", "password": "…", "displayName": "Ada" }
// 201 response
{ "token": "<jwt>", "user": { "id": "…", "email": "you@example.com", "platformRole": "user" } }
```

The account gets the default role — the one every new account gets, `user` unless an administrator
chose another (see `GET /roles`); a role in the request is ignored.

`403` in the community edition, where accounts are created by an administrator instead. `409` when
the email is taken, `400` on an invalid email or a password under 8 characters. A `platformRole` in
the request is ignored — registration never grants privilege.

### `GET /me` · `POST /me/password`

The signed-in account (never including any credential material) with `permissions`: the platform
permissions its role holds (`servers.create`, `nodes.manage`, …, see [security.md](security.md#platform-permissions)) —
the panel shows only what they allow — and `platformRoleName`, the name of its role.
`platformRole` is the role's slug, a built-in or a custom one. And a password change that requires
the current password: `{ "currentPassword": "…", "newPassword": "…" }` → `204`, `401` if the current
password is wrong.

### `PUT /me/group-order`

The order of the boxes on the Servers page, saved on the account so it follows you to any browser:
`{ "order": ["<group id>", "unassigned", …] }` → `200 { groupOrder }`. Repeats are dropped; at most 500
entries of up to 64 characters, otherwise `400`. Ids are not checked — a deleted group's is simply never
shown. `GET /me` returns it as `groupOrder` (empty until you first drag a box).

### `GET /users` · `POST /users`  *(`accounts.view` · `accounts.manage`)*

Every account, each with `allowed` — what the caller may do to it (`password`, `edit`, `role`, `disable`,
`delete`) — and `assignableRoles`, the slugs of the roles the caller may change it to (built-in and
custom). Both are the rank rules and the subset rule below,
answered here so the panel keeps no copy of them. `POST /users` creates one
(`{ email, password, displayName?, platformRole? }`); only an owner may create an admin or an owner, and
only with a role whose permissions you all hold (`403`); a role that does not exist is `400`. Without
`platformRole` the account gets the default role, held to the same rules. `GET /me` lists the roles you
may create as `creatableRoles` when you manage accounts, and the default role as `defaultRole` — what
the new-account form starts on.

### `PATCH /users/:id`  *(`accounts.manage`; a role change also `accounts.roles`)*

Change an account's `platformRole`, `displayName`, `email` or `disabled` — each optional, each held to
the rank rules below (`403`). `disabled: true` locks the account out at once: its sessions end, and
signing in, its API tokens and SFTP are refused while its servers keep running; `false` restores all of
it. A disabled account signing in with the right password gets `403` with `disabled: true`; a wrong
password still gets the usual `401`. A role change applies on that account's next request; the role is read from the
account, not the token. A new address must be free (`409`); it counts as confirmed (the administrator
vouches for it, as at creation), and the account's server shares, invitations waiting for the new
address and email notifications move with it. A role that may no longer reach private addresses stops
the account's webhooks doing so. Answers the account.

### `DELETE /users/:id`  *(`accounts.manage`)*

Delete an account, held to the rank rules (`403`; nobody deletes themselves). When it owns servers or
teams, the body must name who gets them — `{ "newOwnerId": "…" }` — or the answer is `409` with
`{ servers, teams }`, the counts to show; nothing deletes a server by accident. The heir must be another
account that may own servers (`400`). Their redundant share or membership there is dropped, each server's
activity notes the change, and everything that was only the deleted account's (sessions, API tokens,
recovery codes, remembered devices, reset and confirmation links, notification channels, its shares and
memberships) goes in the same transaction. Answers `{ serversMoved, teamsMoved }`. In the hosted edition
the account's billing records stay with the Billing Bridge.

### `GET /roles` · `POST /roles`  *(`accounts.view` or `roles.manage` · `roles.manage`)*

Every platform role and every permission, so the panel keeps no copy of either:
`{ permissions: [{ id, group, label }], roles: [...], canCreate, defaultRole }` — `defaultRole` is the
slug of the role every new account gets. A permission's `group` is `servers`,
`nodes`, `proxy`, `accounts`, `system` or `other`. A permission that only adds to another carries
`requires` — `nodes.stats` and `nodes.network` require `nodes.view` — and a role given it without that one is
`400`. Each role has `slug` (what accounts point at; never
changes), `name`, `builtIn`, `locked` (owner and admin), `permissions`, `accounts` (how many have it),
`editable` and `deletable` (for the caller), `forbidden` — permissions it can never be given here —
`isDefault`, and `canMakeDefault` (for the caller). Built-ins come first.

`POST /roles` makes one: `{ "name": "Support", "permissions": ["accounts.view"] }` → `201` with the
role; its slug comes from the name. A name is 1–32 characters of plain text, unique whatever the case
(`409`); an unknown permission is `400`; a permission you do not hold yourself is `403`. At most 50
roles besides the built-ins.

### `PATCH /roles/:slug` · `DELETE /roles/:slug`  *(`roles.manage`)*

`PATCH` renames a role or replaces its permissions (`{ name?, permissions? }`), for every account with it
on its next request. Owner and admin cannot change (`409`); observer and user keep their names (`400`) but
their permissions may change. You edit only a role whose permissions you all hold, and give only
permissions you hold (`403`). On the hosted edition the default role — every new customer's — never holds
`accounts.*`, `roles.manage` or `billing.admin` (`400`). Taking `servers.create` from a role whose
accounts own servers is `409` with `servers`, the count; taking `notify.privateWebhooks` stops those
accounts' webhooks reaching private addresses. Answers the role.

`DELETE` removes a custom role (a built-in one is `409`, and so is the default role until another is
made the default). Its accounts move, in the same transaction, to
`{ "replacement": "<slug>" }` — the default role when absent — which must be another existing role below admin
(`400`) whose permissions you all hold (`403`); a replacement that cannot own servers, for accounts that
own some, is `409`. Answers `{ accountsMoved }`.

### `PUT /roles/default`  *(`roles.manage`)*

Make a role the one every new account gets — a hosted sign-up, and an account made without a role:
`{ "slug": "member" }` → `200` with the role. Accounts that exist keep their roles. There is always
exactly one default (`user` until changed); two changes at once leave the later one. Owner and admin
can never be it (`400`); a role that does not exist is `404`; you make the default only a role whose
permissions you all hold (`403`). On the hosted edition a role holding `accounts.*`, `roles.manage` or
`billing.admin` cannot be made the default (`400`). Making the current default the default again
changes nothing.

### `POST /users/:id/password`  *(`accounts.manage`)*

Set somebody's password without knowing the old one (#226) — the community edition's answer to a
forgotten one, since there is no mail server to assume and accounts are created by an administrator
anyway. Body `{ "newPassword": "…" }` → `204`.

Two rules make this safe to give an `admin` rather than only an `owner`:

- **Rank** (`403`): an admin resets users only; an owner also admins; and an owner's password is reset by
  nobody but that owner — or any administrator an owner appoints could lock the owner out and take the
  installation. Several owners may exist and cannot change each other's accounts.
- **Every session of that account ends** (#227). A reset is what you do when you suspect somebody else
  is in the account, so leaving their existing token working would defeat the exercise.

`400` on a password that fails the usual rules, `404` for an unknown account.

### `GET /me/sessions` · `POST /auth/logout` · `DELETE /me/sessions/:id` · `DELETE /me/sessions`

Where this account is signed in, and how to stop being (#227).

A JWT is stateless, so before this a token stayed valid until it expired no matter what happened to
the account behind it: signing out cleared it in the browser and nothing else, and there was no way to
end somebody else's session. A token now names a session row, and `requireAuth` checks that row still
exists — one indexed read per request, which is the price of the answer being true.

- `GET /me/sessions` lists your own, each flagged `current` so you can tell which is you.
- `POST /auth/logout` ends the session making the request; the token stops working immediately.
- `DELETE /me/sessions/:id` ends one other — the "that wasn't me" button. A session that is not yours
  answers `404`, not `403`, so ids cannot be probed (the same rule as servers, #175).
- `DELETE /me/sessions` ends every session but the current one.

Changing your password ends every **other** session, since that is how you respond to thinking
somebody else has it — and leaves the one that made the change signed in, because being logged out of
the page you just used is a punishment for doing the right thing. A token that names no session at all
is refused: it cannot be revoked, which is the thing this replaced.

### `GET /me/totp` · `POST /me/totp` · `POST /me/totp/verify` · `DELETE /me/totp`

Two-factor authentication (#229), TOTP with recovery codes.

| Method + path | Purpose |
|---|---|
| `GET /me/totp` | `{ enabled, enabledAt, recoveryCodesRemaining }` |
| `POST /me/totp` | Begin enrolment → `201 { secret, otpauthUrl }`. Nothing is enforced yet |
| `POST /me/totp/verify` | Body `{ code }` → `201 { recoveryCodes, token }` — the codes are shown once, and the token replaces the one that predates the factor |
| `DELETE /me/totp` | Body `{ password }` → `204`. `409` where the installation requires 2FA |

`POST /auth/login` then takes `{ email, password, code }`, where `code` is either a six-digit TOTP
code or one of the recovery codes (spent on use). Without it the reply is `401 { totpRequired: true }`
— which does confirm the password was right, unavoidably, since the person has to be told to reach for
their phone; it is only ever returned to someone who already holds it. A missing or wrong code counts
as a failed attempt against the login limiter (#225).

**Remember this device.** The `401 { totpRequired: true }` also carries `rememberDays` — how long this
installation lets a browser skip the code (`TOTP_REMEMBER_DAYS`, 0–7; 0 means the box is not
offered). A login with a valid TOTP code and `"rememberDevice": true` sets an httpOnly, SameSite=Strict
cookie holding a random secret (only its digest is stored). A later login from that browser with the
right password and **no** code passes the second factor, until the days run out — counted from when it
was ticked, never renewed by use, and cut short when the setting is lowered. A recovery code is never
remembered, and using one forgets every remembered device of the account. The password change, an
administrator's or an emailed password reset, turning 2FA off and `DELETE /me/sessions` forget them all.

| Method + path | Purpose |
|---|---|
| `GET /me/devices` | Your remembered devices still in force: `{ id, label, createdAt, expiresAt, lastUsedAt, current }` — `label` is the browser and system from its user agent, `current` marks this browser. Never the digest |
| `DELETE /me/devices/:id` | Forget one → `204`; that browser is asked for the code at its next sign-in. Not yours → `404` |
| `DELETE /me/devices` | Forget them all → `204` |

With `REQUIRE_TOTP=true`, an un-enrolled account still signs in — the reply carries
`mustEnrolTotp: true` — but every route except `/me`, `/me/totp*` and `/auth/logout` answers
`403 { enrolmentRequired: true }` until enrolment finishes. Refusing the login instead would lock out
everyone, the only administrator included, the moment the flag was turned on. API tokens are exempt:
one was created by somebody who had already satisfied the requirement. A token cannot enrol, disenrol,
or mint another token.

### `GET /me/tokens` · `POST /me/tokens` · `DELETE /me/tokens/:id`

API tokens for scripts and CI (#228). Automating anything used to mean storing a person's password in
a script — a credential that opens the whole account, is indistinguishable from that person in a log,
and cannot be withdrawn without locking them out too.

A token is presented exactly like a JWT, as `Authorization: Bearer nxi_…`. It authenticates as the
account that owns it, so per-server roles resolve exactly as they would for that person.

| Method + path | Purpose |
|---|---|
| `GET /me/tokens` | Your tokens: name, scopes, created, last used, expiry. Never the secret or its digest |
| `POST /me/tokens` | Mint one — body `{ name, scopes?, expiresAt? }` → `201` **including `secret`, the only time it is ever returned** |
| `DELETE /me/tokens/:id` | Revoke → `204`, effective on the very next request |

`scopes` is an array of `write` and/or `admin`:

- **Reading is always allowed**; anything that changes state needs `write`. The rule is by HTTP
  method, not by a table of paths — a path table is a second description of the API that has to be
  kept in step with the first, and the day it falls behind is the day a new route is unscoped, only
  for token callers.
- **`admin` is separate** from the account's platform role. An administrator's CI token that deploys
  should not also be able to create accounts, and whoever pastes it into a pipeline usually has no
  idea it could.
- A scope only ever narrows. A token can never do something its account cannot.

Other rules worth stating:

- **The secret is shown once.** Only its SHA-256 digest is stored, so a leaked database yields nothing
  that can be presented at the door. (SHA-256, not bcrypt: the secret is 256 random bits, so there is
  nothing to brute-force, and this runs on every request.)
- **A token cannot mint tokens** (`403`) — one that could would not really be revocable, since its
  offspring would outlive it.
- **`expiresAt`** is optional; a token past it is refused without anyone deleting the row. A timestamp
  already in the past is `400`.
- Somebody else's token answers `404`, not `403`, so ids cannot be probed.
- The token dies with its account, as a session does.
- **The interactive terminal WebSocket does not accept API tokens** — it opens a root shell, the
  handshake is a `GET`, and a script that needs to run a command has `POST /deployments/:id/exec`.

### `GET /admin/system`  *(platform administrators)*

What each part of the installation runs and which optional features are on (#447). `403` for anyone
else, and for an API token without the `admin` scope.

```json
{
  "components": [
    { "service": "orchestrator", "label": "Orchestrator", "reachable": true, "version": "0.5.0", "edition": "hosted" },
    { "service": "node-agent", "nodeId": "…", "label": "Node agent · alpha", "reachable": false, "version": null, "edition": null, "problem": "no answer within 2 s" }
  ],
  "versionProblem": "Not everything runs the same version: …",
  "features": [
    { "id": "qr-topup", "label": "Top up by QR code", "state": "off", "summary": "…", "variables": ["FINVAULT_MERCHANT_NAME", "FINVAULT_MERCHANT_IBAN"] }
  ]
}
```

- `components`: the orchestrator itself, the Control Room, the Billing Bridge (hosted) and every node's
  agent, each asked for its `/health` with a 2-second limit. A part that does not answer is a row with a
  `problem`, never an error for the whole report.
- `versionProblem`: set when parts that answered report different releases (development builds are not
  compared), naming who runs what.
- `features`: `state` is `on`, `off` or `warning` — a warning is an insecure default (`JWT_SECRET` unset,
  the built-in `INTERNAL_API_TOKEN`, plaintext FinVault events) or a feature on that should not be
  (billing test tools). `variables` are **names**; no value is ever returned.

### Private registry logins  *(`registries.manage` · community edition)*

Panel-wide logins for private container registries, kept by administrators. **The password or token
is write-only**: no answer ever contains it, only `hasSecret: true`. Off without a valid `SECRETS_KEY`
(adding answers `503` with `code: "secrets_key_missing"`; the list says `available: false` and why). Not
mounted in the hosted edition (`404`). Managing needs the `admin` scope on an API token.

| Route | Who | What |
|---|---|---|
| `GET /registries` | `registries.manage` or `registries.use` | `{ available, problem, items }`. Managers get each login whole (label, host, username, who added/changed it, last test and its result, last use) and `servers` — `{ deploymentId, name }` of every server that pulls with it; someone who may only attach logins gets `{ id, label, host }` |
| `POST /registries` | `registries.manage` | `{ label?, host, username, secret }` → `201 { credential, test }`. The login is tested first (Registry v2 handshake from the orchestrator): a clear refusal is `400` and nothing is saved; a registry that cannot be reached is saved, and `test.result` is `unreachable` |
| `PATCH /registries/:id` | `registries.manage` | Any of `label`, `host`, `username`, `secret` (blank keeps the stored one). A new host, username or secret is tested again, as on add |
| `POST /registries/:id/test` | `registries.manage` | Tests the stored login and records the answer |
| `DELETE /registries/:id` | `registries.manage` | `204`. Servers that pulled with it keep running; their attachment is cleared and each gets an activity line |
| `GET /registries/:id/tags?image=` | `registries.use` | The image's tags on its registry, asked with this login: `{ reachable, unauthorized, tags, message? }` (`latest` first, at most 100). `400` when the login is for another registry than the image's |

`host` is stored normalized: no scheme or path, lower case, and every Docker Hub name is `docker.io`.
An image's registry follows Docker's rule: the first part of its name is a registry when it has a dot,
a port or is `localhost`; otherwise it is Docker Hub. A login fits an image when the two hosts match.
A login sealed with a key this installation no longer has answers `409` — type its secret again.

### `GET /eggs`

The catalogue the panel builds its form from: for each egg, the image, ports, data path and the
variables a person may set, with kind, default, help text and validation.

A `version` variable's `options` are **filled in when this is served** (#311) — the game versions come
from Mojang's manifest, cached, with a baked fallback when the orchestrator has no internet. They are
suggestions: a version is validated by *shape*, never against that list, so a stale or cold cache
cannot refuse a version the image would happily install.

A variable may carry `showWhen: { key, equals[] }`, meaning it only applies for certain answers to
another variable — `NEOFORGE_VERSION` only to `TYPE=NEOFORGE`. A variable that does not apply is not
asked for **and not sent to the container**: irrelevant environment is noise at best, and where two
mod loaders read near-identical names it is a way to install the wrong one.

A variable with `generate: "password"` (#388) has no fixed default: a blank answer is filled with a
random 16-character secret (moved inside its `minLength`/`maxLength`, from an alphabet without
`0 O 1 l I`) when the server is created, or when the field is cleared in an edit. It is stored like
any other answer, so `GET /deployments/:id` and the Settings tab show it, and later edits keep it.
Every join and admin password in the catalogue works this way — none ships as `changeme`.

A `string` variable may carry the rules its game imposes (#384): `minLength` / `maxLength` (Valheim
will not start with a password under five characters) and `pattern` — a regular expression matched
against the **whole** value — with `patternHint`, the words shown when it does not match (Project
Zomboid's server name becomes a file name and may not contain a space). Every string also refuses line
breaks and other control characters: several images write the value straight into a config file,
where a newline is a way to add lines of your own. The rules apply to what was typed — a blank answer
still means the default, which is how an optional password (default `""`) stays optional.

An egg may carry `query: { protocol, port }` (#382) — how to ask a running server of that kind for its
players and version, on which **container** port. See `GET /deployments/:id/query`. Without `ports`, a game gets its standard ports, or free ones from the node's range when those are not allowed or taken.

### `GET /apps`

The app catalogue the New Deployment wizard offers besides game servers: the two website kinds
(`static-site`, `php-site`), popular self-hosted apps, and databases on their own port. Each entry has
`id`, `name`, `kind` (`website`/`app`), `category` (`web`/`tools`/`database`/`admin`), `logo`,
`description`, `image`, `port` (the container's), `database` (`{ engines, required }` or `null`),
`webRoot` (`{ path }` where uploaded site files go — the static and PHP sites, nginx and Apache — or
`null`), `versions` and `defaultTag`. The recipe itself — variables, data directories, generated secrets —
stays on the server.

`versions` are **looked up, not typed** (`imageVersions.ts`): the tags the image has on Docker Hub,
less the release lines endoflife.date says have reached their end of life, newest first. Each is
`{ version, tag, support, eol }`, where `support` is `active`, `security` (fixes for security only) or
`unknown` (nobody tracks that software). `defaultTag` is the newest line still in active support —
not always the newest: MySQL's newest innovation release can already be on security fixes only.
Cached 12 hours; without a route out, the catalogue's baked versions are served (retried after 10
minutes). Like Minecraft's versions they are **suggestions**: any tag is accepted at creation.

### `GET /images/search?q=<text>[&community=true]`

Images on Docker Hub, for when the catalogue has nothing (`imageSearch.ts`). The orchestrator asks, never
the browser. `q` is 2–100 characters of letters, digits, spaces and `. _ - /`; anything else is `400`
before Docker Hub is asked. Answers `{ reachable, results }`, each result
`{ name, description, source, stars, pulls }`: `name` is what to pull (`nginx`, `grafana/grafana`),
`source` is who stands behind it — `official` (Docker's own), `verified` (a verified publisher),
`open-source` (a project Docker sponsors) or `community` (anybody). **Community images are left out
unless `community=true`.** `reachable: false` means Docker Hub could not be asked — not that nothing
matched. Cached 10 minutes per search; an unreachable Docker Hub is asked again after a minute.

### `GET /images/tags?repo=<repository>`

A Docker Hub image's tags, newest-updated first with `latest` at the top when it exists, at most 30:
`{ reachable, tags }`. `repo` is `nginx` or `org/name` — no registry, no tag (`400` otherwise).
Cached an hour. Images on another registry have no tag list here; the wizard asks for the tag instead.

### `POST /deployments`

Create and place a deployment.

Request:

```json
{
  "name": "my-nginx",
  "dockerImage": "nginx",
  "ports": { "8080": "80" },
  "env": {},
  "secretEnvKeys": [],
  "stopTimeoutSec": 130,
  "type": "app",
  "autoRestart": true,
  "nodeId": "node-rack-1",
  "resourceLimits": { "cpuPercent": 50, "ramPercent": 50, "diskPercent": 50, "swapPercent": 0, "ioPriority": "normal", "restartPolicy": "on-failure", "oomKill": false }
}
```

**Ports carry their protocol (#313).** The container side of a mapping may be written in Docker's own
notation — `"2456": "2456/udp"`, or `"27015/tcp+udp"` for a port a game needs on both. A bare number
means TCP, exactly as before, so existing deployments are untouched. This matters more than it looks:
Docker also defaults to TCP, so publishing a UDP game as TCP publishes nothing usable — the container
runs, the panel shows it healthy, and nobody can connect.

**Resource limits accept either unit (#275).** `ramMb` and `cpuCores` (fractional allowed) set an
absolute amount; `ramPercent` and `cpuPercent` set a share of the node. The absolute value wins when
both are present — it is the more specific instruction, and it keeps meaning the same if the server is
ever re-placed onto a node of a different size, which a percentage does not.

`name` and `dockerImage` are required; the rest are optional and stored with the server config (#106) so
a re-start reuses them. The limits ride on `server.start` and the Node Agent enforces them on the
container — RAM/CPU caps, swap, block-I/O weight, restart policy and the OOM killer (#107).

**From an egg (#231):** send `eggId` and `eggValues` instead of `dockerImage`/`env`. The egg decides
the image, the environment and the default ports; anything the caller sends for those is **ignored,
not merged** — an egg that could be overridden would be a suggestion rather than a recipe, and you
could run any image at all while still being labelled a Minecraft server. Unknown variables are
dropped rather than passed through as arbitrary container environment, missing ones take their
default, and the egg's `fixedEnv` (such as Minecraft's `EULA=TRUE`) is applied last. `ports` is still
honoured, as the host-side override. `400` for an unknown egg or an invalid answer, with the message
naming the field as the person saw it ("Player slots must be a whole number").

**From the app catalogue:** send `appId`, and optionally `appVersion` (any image tag; default the
catalogue's newest baked version), `hostPort` (a number, `none` to publish nothing — for a server reached by a domain, also accepted with `eggId` for Minecraft Java — or `auto` from the node's port range — the
default) and `database: { engine }`. As with an egg, the entry decides the image, the container port,
the data directories and the variables, and `dockerImage`/`env` are ignored. `400` for an unknown app,
a version that is not an image tag, an engine the app cannot use, or a `database` without an `appId`.

With a database — asked for, or because the app needs one (WordPress, Ghost) — the server is created
`pending`, and its database is made **before its first start**, after the response: pulling a database
image can take longer than a proxy waits. The app's own variables name it (`WORDPRESS_DB_HOST`, …; the
PHP website gets `DB_HOST`, `DB_PORT`, `DB_NAME`, `DB_USER`, `DB_PASSWORD`). If it cannot be made the
server is marked `failed`, with the reason in its events, and never started. Counts against the plan's
database quota like any other (hosted).

**Ports other containers hold:** the node is asked which host ports its other containers publish
(another compose stack, a reverse proxy). A port one of them holds is refused with `409`, naming the
container ("port 8000 is already used by earshot-api-1 (not managed by NexusInfra) on this node"), and
`auto` steps over it. The same check runs when a server's ports are edited and before it starts. A node
that cannot answer leaves only the panel's own allocations to check, as before; a port held by a plain
process rather than a container is still found only at start.

**Keeping data across restarts (#324):** the agent removes a container on every stop, so a server's
data lives in **named volumes owned by the deployment** instead of in the container. Three sources
decide which directories get one: the egg's `dataPath`, every `VOLUME` the image itself declares, and
an optional `persistPaths` list — how a plain application (`nginx`, say) names its own. `persistPaths`
must be absolute directories (not `/`, no `..`, no `:`), at most 10; `400` otherwise. The volumes are
mounted again on every start and removed only when the server is deleted.

**Importing an existing directory (#268):** send `dataPath` alongside an egg. The directory is
bind-mounted at the egg's `dataPath`, so the server runs against files that are already on the node
— an existing world, config and all.

This is **platform-administrator only**, and it is the one place the panel hands out a host-escape
primitive: a bind mount of the wrong directory into a container the user has a root shell in is the
machine. So the *node* decides, not the orchestrator, which cannot see that filesystem: the path
must resolve inside the node's `IMPORT_ROOT` (unset = importing is off), containment is checked on
the **resolved real path** after symlinks, and the agent re-checks at start rather than trusting the
event. `403` for a non-administrator, `400` when the node refuses the path or when no egg says where
to mount it.

**Memory (#271, #308):** an egg may name the variable that is its JVM heap. The container's `Memory`
cap is `ramPercent%` of the node's total RAM and the kernel enforces it absolutely, while the JVM
*commits* its heap — so a heap that does not fit is a container killed mid-save, not a slow server.

**The heap is derived from the cap unless the request names one.** Asking for both is asking the same
question twice in two different units, and the defaults collided: 50% of a 4 GB node is a 2048 MB cap
against a `2G` heap default that needs ~2560 MB, so an untouched request was refused on a small node
and accepted on a large one. Omitting the heap variable from `eggValues` yields the largest heap that
leaves the JVM its overhead; sending one keeps that value. Note *omitting*, not blanking — an egg
reads a blank value as "use my default", which is the constant this replaced.

Deriving is skipped where there is nothing honest to derive from: an uncapped server, or a node that
has never reported its RAM. A cap too small for any heap at all is refused with `400` saying exactly
that, rather than suggesting a 0 MB heap.

A create or edit whose heap plus the JVM's own overhead (a quarter of the heap, floor 512 MB) exceeds
the cap is still refused with `400`, and the message is in MB: a percentage of a node you have not
measured is not a number anyone can act on. The check is silent when anything is unknown — no cap, a
node that has not reported its RAM, or a value that is not a memory size.

`nodeId` pins the server to a specific node (#254); omit it to let the Orchestrator place it on the
least-loaded healthy node. A pin is honoured or refused, never silently reassigned — `400` for an
unknown node, `409` for one that is not healthy.

Responses: `201` with the deployment (including its event trail), `400` on missing fields, `503` when no healthy
node is available. In the hosted edition, `409` when the plan's `maxServers` quota is reached (checked
against the Billing Bridge; community edition never limits). On success the Orchestrator emits
`infra.server.start` for the chosen node.

Each node also carries a `capacity` block (#275) with **three distinct numbers**, because they answer
three different questions:

- `ramTotalMb` / `cpuCoresTotal` — the hardware.
- `ramCommittedMb` / `cpuCoresCommitted` — the sum of the caps of the servers placed here that hold
  capacity now: running, starting (`pending`), or `crashed` with a restart policy other than `no`.
  Stopped (including suspended) and failed servers are not counted.
- `ramReservedMb` / `cpuCoresReserved` — the same sum over every server placed here, stopped ones
  included: what the node would need if they all started.
- `ramUsedMb` / `cpuUsedPercent` — what is being consumed right now.

`ramAvailableMb` / `cpuCoresAvailable` derive from **committed**, never from usage: four idle servers
capped at a quarter of the RAM each leave nothing to give away, and a node running nothing reports
most of its memory used because Linux spends spare RAM on page cache. `overCommitted` says when a node
has been promised more than it has (by its active servers), which is possible and worth knowing;
`overReserved` says the same for the reserved figure.

Nodes report `cpuCores` once their agent has beaten in (#261); it is `null` until then, and the
panel shows nothing rather than a guess. `GET /deployments` rows carry their `resourceLimits`, which
the Overview sums per node to show what is genuinely committed there.

### `PATCH /nodes/:id/maintenance`  *(platform administrators)*

Drain a node, or return it to the placement pool (#258). Body `{ "maintenance": true | false }` →
`200` with the node and its health.

Maintenance means **keep running what you have, take nothing new**: the Orchestrator excludes the
node from placement, and a request that pins a server to it (see `nodeId` above) is refused with
`409`. It deliberately does **not** stop the deployments already there — draining and shutting down
are separate decisions. Heartbeats never clear the flag, so a node stays drained until somebody
lifts it. `400` if the body is not a boolean, `403` for non-administrators, `404` for an unknown node.

### `GET /deployments`

One page of the deployments the caller may see, newest first, each joined with its config name/image,
current status (`pending | running | stopped | crashed | failed`) and the caller's `role` on it.

**Answers an envelope, not an array** (#237):

```
{ "items": [ … ], "total": 137, "limit": 25, "offset": 0 }
```

`total` is the count *after* filtering, so a caller can always tell there is more. A bare page of rows
cannot say that, and a list that silently returns the first 25 of 200 is worse than the unbounded one
it replaced — which is why this is an envelope rather than a truncated array.

| Query | Effect |
|---|---|
| `q` | Case-insensitive substring of the name |
| `status` | Exact status |
| `nodeId` | Exact node id, or `unassigned` for servers that landed nowhere |
| `ownerId` | Exact owner account id |
| `grouped` | `false` leaves out members of container groups, `true` keeps only them; the Servers page shows each group as its own box |
| `limit` | Page size — default `25`, capped at `200`, applied whether or not it is given |
| `offset` | Where the page starts |

Filters combine as "and". An unrecognised parameter is ignored rather than refused, so a stale
bookmark still shows somebody their servers. Ordering is total (created time, then id), so paging
never shows one row twice and hides another.

Filtering happens after the caller's visibility is resolved, so it can never widen what they see.

Every row (and `GET /deployments/:id`) carries `suspendedAt` and `suspendedReason` (#380): set when
billing stopped the server for lack of credit (hosted), `null` otherwise. They stay set while the
server is stopped and are cleared when a start passes the credit check or the server reports
started. The status stays `stopped` — the runtime state — so a filter on `status=stopped` still finds
it; the panel shows it as *suspended*.

### `GET /deployments/:id`

A single deployment with its full `events` audit trail **and the runtime configuration it was created
with** — `ports`, `env`, `resourceLimits` and `autoRestart` — which the panel's Network and Startup
tabs render. `404` if unknown (also when the caller has no access, so ids cannot be probed).

The environment's **values go only to who may change them** (`server.edit`). Everyone gets
`envKeys` (the names, in order) and `secretEnvKeys` (the names the panel masks); `env` itself is left
out for a viewer or operator, because a generated database password is no business of someone the
server was shared with to watch. `lockedEnvKeys` names the variables a catalogue app keeps for itself
(below). The same shape answers a create and an edit.

### `GET /placement`

Which node an automatically-placed server would land on right now → `{ "nodeId": "node-a" }`, or
`{ "nodeId": null }` when nothing is eligible (#309).

A **preview, not a reservation**: placement is decided again at creation, and the fleet can move in
between. It exists so the panel can turn "50% of RAM" into a number of megabytes without
reimplementing `selectNode` — its own version filtered neither unhealthy nor draining nodes, so with
two or more nodes it could describe a machine the server was never going to land on.

### `PATCH /deployments/:id`

Change an existing server's configuration (#220). Body may carry any of `name`, `dockerImage`,
`ports`, `env`, `resourceLimits`, `autoRestart`, `persistPaths` (#324), `registryCredentialId`; **an omitted field is left alone**, so a partial
edit never blanks the rest. Requires `server.edit` (server admin and up — an operator may run a
server but not redefine it).

**A private registry's login** (`registryCredentialId`, community edition): the id of a login from
`GET /registries`, or `null` for none. Attaching or changing one needs the platform permission
`registries.use` (`403` without), a valid `SECRETS_KEY` (`503`), and a login for the image's own
registry (`400`). A new `dockerImage` while a login is attached is checked the same way. Keeping a
login while editing anything else, or removing it, needs nothing more than `server.edit`. The change
is written to the server's activity ("login changed"). On create, `POST /deployments` takes the
same field with the same checks.

A server with a login has its image pulled with it **before** each start — create, start, the
automatic restart after a node comes back, and a move to another node — through the node agent's
`POST /images/pull` ([architecture.md](architecture.md)), never in the start command, which travels over the broker. A pull that
fails marks the server `failed` with the reason in its activity; an agent from before this feature
answers that the node agent must be updated. A successful pull adds "pulled … with login …".

`env` is checked on create and on edit: at most 200 variables; names are letters, digits, `_` and
`.`, not starting with a digit (at most 128 characters); values are text (a number or boolean is taken
as its text), without a NUL, at most 32 KB. `400` names the first variable that fails.

`secretEnvKeys` (a list of names) says which values the panel masks. Names not in the environment
are dropped; a variable that is removed leaves the list on its own. A new server starts with its
generated passwords (an egg's `generate: 'password'` variables, a catalogue app's secrets) and its
database password already in it. It is a display hint — who sees values at all is decided above.

A **catalogue app's** generated secrets and the database variables it was made with are locked
(`lockedEnvKeys`): an edit that changes or removes one is `400`. Changing them would not change the
database, whose password was set on its first start — only break the connection. Every other
variable, the app's own defaults included, is the person's to edit, and new ones may be added.

An environment edit also writes `env-updated` to the audit trail with the **names** added, changed
and removed — never a value.

`stopTimeoutSec` (create and edit): how long the server gets to shut down when stopped before Docker
kills it — whole seconds from 1 to 600, or `null` for Docker's default of 10. The agent sets it as
the container's `StopTimeout`, so it holds for every stop of that container (the stop control, an
image update's recreate, a move) and applies from the server's **next start**, like the rest of the
configuration. A server that writes data on the way out (a database, a game world, Fluxer at 130 s)
can be killed mid-write by the default. `400` for anything else.

`run` (create and edit): how the container runs beyond its image — `{ command?, entrypoint?, user?,
workingDir?, healthcheck? }`. `command` and `entrypoint` are argument lists (at most 64, no NUL);
`user` is a name or id, optionally with a group (`app`, `1000:1000`); `workingDir` an absolute
directory; `healthcheck` is Docker's — `{ test: ["CMD", …] | ["CMD-SHELL", "<line>"] | ["NONE"],
intervalSec?, timeoutSec?, retries?, startPeriodSec? }`. An empty or absent field leaves the image's
own; an edit replaces `run` whole and applies from the next start. The agent checks it again before
Docker sees it. A group member others wait on to be healthy keeps a healthcheck (`409`). The detail
answers `run`, `health` (`starting`/`healthy`/`unhealthy`, or `null` with no healthcheck or nothing
said since it started), `groupId`, `serviceName` and `startAfter`; the list carries `health`,
`groupId` and `serviceName`.

For a server built from an egg with a heap (#308), the heap is **re-derived from the memory limit on
every write unless the request names one**. So raising the memory limit raises the heap with it,
rather than being refused for a heap the person never chose — and an override has to be re-sent to
survive, which keeps the intent in the request instead of in hidden state nobody can see or correct.

A server created from an egg is edited **through that egg** (#272): send `eggValues` instead of
`env`, and the same rules apply as at creation — unknown keys dropped, values validated by the name
the person saw, `fixedEnv` untouchable. Answers are merged over what is stored, so an untouched
variable keeps its value rather than reverting to the egg's default. The heap check (#271) runs on
edit as well, since raising the heap is exactly how someone would break it later.

The change is stored and **nothing is restarted**: it applies the next time the server starts. A
settings form that silently bounced a running server would be a worse surprise than one that waits.
Recorded in the audit trail as `config-updated`. `200` with the updated deployment, `400` on an
empty name/image or a non-object `ports`/`env`/`resourceLimits`, `403` without the permission.

### `GET /deployments/:id/events`

The server's audit trail, **newest first** (#223) — creation, placement, start/stop/kill requests,
crashes, restores. Written since the beginning and, until now, never readable: `?limit=` (default
50, max 200) and `?offset=` paginate it, because a long-lived server accumulates these
indefinitely. Requires `server.view`.

### `POST /deployments/:id/start`

Start (or re-run) a deployment that is **not** currently running — emits `infra.server.start` from the
saved config. A server that has run before starts **on its own node**, because its data is there
(#329, #324); if that node is offline or in maintenance the start is refused with `409` naming it,
never quietly placed on a node without the data — moving a server is `POST …/migrate` (#234). A server
with no node yet (or whose node was deregistered) is placed on the least-loaded healthy one. `202`
while starting, `404` if unknown, `409` if it is already running/pending or its node is unavailable,
`503` if no healthy node is available.

### Notifications (#236)

Where the signed-in account hears about events. Always the caller's own; another account's channel
answers `404`.

| Method + path | Purpose |
|---|---|
| `GET /me/notifications` | `{ channels, capabilities: { email, events } }` — `events` lists what this account may subscribe to |
| `POST /me/notifications` | `{ kind: "webhook", target, format?, events }` or `{ kind: "email", events }` → `201`. A webhook's `secret` is in this response **only** |
| `PATCH /me/notifications/:id` | `{ enabled?, events? }` |
| `DELETE /me/notifications/:id` | Remove it and anything still queued for it → `204` |
| `POST /me/notifications/:id/test` | Send a test now → `{ ok: true }`, or `502 { ok: false, error }` with what the receiver said |
| `GET /me/notifications/:id/deliveries` | The last 20 deliveries: `status` (`pending`/`sent`/`failed`), `attempts`, `lastError`, `summary` |

Events: `server.crashed` and `server.suspended` go to everyone with access to the server who
subscribed (owner, shares, team); `node.offline` and `node.recovered` are for platform
administrators. `credit.low` goes to the account alone, and exists only in the hosted edition — the
community edition neither lists nor accepts it (#379). `format` is `json` (the whole notification, below), `discord` (`{ content }`) or
`slack` (`{ text }`). Email needs `SMTP_URL` on the orchestrator and always goes to the account's
own address.

```json
{ "event": "server.crashed", "occurredAt": "2026-09-25T03:00:00.000Z",
  "summary": "survival crashed: exited with code 137 — killed by the OOM killer: it ran out of memory for its limit",
  "server": { "id": "…", "name": "survival" }, "details": { "reason": "…" } }
```

Deliveries are rows, retried with backoff (30 s, 2 min, 10 min, 30 min, 2 h, 12 h) and then given
up; a `4xx` other than `408`/`429` is not retried. Headers: `X-NexusInfra-Event`,
`X-NexusInfra-Delivery` (stable across retries), `X-NexusInfra-Signature` — see security.md.

### Host ports (#233)

Two servers on one node can never hold the same host port. Every server's host ports are recorded
per node, with a **unique (node, port)** constraint as the guard — so even two concurrent creates
for one port cannot both succeed. A clash answers `409` naming the holder: *"port 25565 is already
used by survival on this node"*. Checked on create, on a `ports` edit (`PATCH /deployments/:id`),
on first placement, and on the target of a migration; released on delete.

A node may have a **port range**. Then new explicit ports must lie inside it (`400` otherwise) — a port
a server already holds there stays its own, even outside a range set after it took it — and a
host port written as **`auto`** — `{ "ports": { "auto": "25565" } }` — takes the lowest free port in
the range (`409` when the range is full). Without a range, any free port may be named and `auto` is
refused.

**Outside the range anyway (#520).** A refusal for the range alone says which ports, so a client can
offer to continue: `400 { error: "ports 7881, 7882 are outside this node's port range 8000–8050",
code: "port_outside_range", ports: [7881, 7882] }` (`409` with the same `code` from a migration). A
**platform administrator** may send the same request again with `allowPortsOutsideRange: true` — on
`POST /deployments`, `PATCH /deployments/:id` and `POST /deployments/:id/migrate` — and the ports are
taken; anyone else gets `403`. Only the range is skipped: a port another server or container holds
stays `409`, and is said before the range. Each port let through is logged on the server
(`ports-outside-range`: *"port 7881 is outside node-local's port range 8000–8050, allowed by Liam"*).
`auto` always picks inside the range.

| Method + path | Purpose |
|---|---|
| `PATCH /nodes/:id/ports` | Platform admin. `{ range: { start, end } }`, or `{ range: null }` to remove it. Existing ports outside a new range are **kept**, not renumbered; the answer says how many (`outsideRange`). |
| `GET /nodes/:id/ports` | `nodes.view`. `[{ port, deploymentId, name, primary }]` |
| `PUT /deployments/:id/ports/primary` | `server.edit`. `{ port }` — which of the server's ports the Network tab shows first. `404` if it holds no such port. |

`GET /deployments/:id` carries `portAllocations: [{ port, primary }]`. Servers created before this
are recorded once at orchestrator start; of two old servers already sharing a port, the first keeps it.

### `POST /deployments/:id/migrate`

Move a **stopped** server to another node (#234) — body `{ nodeId, allowPortsOutsideRange? }` (see *Host ports*). **Platform administrators only**:
it moves data between machines, which is fleet management rather than a server role's call.

Answers `202 { status: "migrating" }` once the move is validated, and runs in the background (a
large world takes longer than a proxy holds a request open); `GET /deployments/:id` carries
`migrating: true` meanwhile, and start, update and delete answer `409`. The order is the safety:

1. each of the server's volumes is **streamed** from the source node into a new volume on the target
   (nothing is buffered in the orchestrator), then each backup tar;
2. only when all of it arrived does the server's node change (`migrated` in the audit trail);
3. then the source is cleaned — best-effort, recorded as `migration-cleanup-incomplete` if not.

A failure before step 2 removes **only what this migration created** on the target and leaves the
server untouched on its node (`migration-failed`). The target refuses to import over a volume or
backup it already has, so two agents sharing one Docker daemon cannot lose the source.

`400` unknown / same node or no `nodeId`; `409` running, already moving, target unhealthy or in
maintenance, source node offline, an imported directory (#268), which exists only on its node, or a
member of a container group — a group lives on one node; moving a whole group comes later.

### `GET /deployments/:id/logs`

Server-Sent Events stream of the running container's logs — one `data:` line per log line.
Proxied from the owning Node Agent's internal `/logs/:containerId`. `404` if unknown, `409` if the
deployment is not running. The browser consumes it with a streaming `fetch` (so the JWT stays in the
`Authorization` header, not the URL).

### `GET /deployments/:id/stats`

Server-Sent Events stream of the running container's resource stats — one `data:` line per sample, a
JSON object `{ cpuPercent, onlineCpus, cpuLimitCores, memUsedMb, memLimitMb, memLimited, memPercent, rxKb, txKb }` derived from `docker stats`. `cpuPercent` is per core, as `docker stats` shows it (two busy cores is 200); `onlineCpus` is the **machine's** core count, because Docker reports the host. The server's own caps come from its container settings: `cpuLimitCores` (null = no CPU limit) and `memLimited` (false = `memLimitMb` is only the node's RAM, not a limit). Both are left out when the agent could not read the container's settings.
Proxied from the owning Node Agent's internal `/stats/:containerId`. `404` if unknown, `409` if the
deployment is not running. Consumed with the same streaming `fetch` as logs.

### File management  *(running deployment)*

CRUD over the running container's filesystem, proxied to the owning Node Agent (#108). Each returns
`404` if the deployment is unknown, `409` if it is not running, and `400` (with the container's own
error message) on a bad path or failed operation. Paths are normalised to a traversal-safe absolute
form on the agent, and file operations run as argv arrays (no shell) so a path can't inject.

| Method + path | Purpose |
|---|---|
| `GET /deployments/:id/files?path=/dir` | List a directory — `[{ name, kind: 'file'\|'dir', size }]`, directories first |
| `GET /deployments/:id/files/content?path=/f` | Read a text file — `{ path, content }` |
| `PUT /deployments/:id/files/content` | Create/overwrite a text file — body `{ path, content }` → `204` |
| `PUT /deployments/:id/files/binary?path=/f` | Upload raw bytes — `Content-Type: application/octet-stream`, body is the file → `204`. The binary-safe path (#263): text encoding destroys any byte that is not valid UTF-8, so uploads never travel as JSON. Capped by `MAX_UPLOAD_BYTES` (default `64mb`), over which the request is refused |
| `PUT /deployments/:id/files/archive?path=/dir&clear=true` | Upload a whole folder — `Content-Type: application/x-tar`, body is a plain ustar archive with relative names → `200 { files, dirs, bytes }`. Unpacked into `path` (made when missing); `clear=true` empties it first. Streamed through to the agent, never held whole. Only files and folders: links, devices, extended headers, absolute names and `..` answer `400` with the entry; over `MAX_ARCHIVE_BYTES` (256 MB) or `MAX_ARCHIVE_ENTRIES` (10 000) `413`; another content type `415`. Owner and mode are set by the server: the catalogue's web user inside a web root (`uid`/`gid` the caller sends are ignored), root elsewhere; `0644`/`0755`. Needs `file.write`. The dashboard builds the tar from a chosen folder or `.zip` |
| `POST /deployments/:id/files/dir` | Make a directory — body `{ path }` → `201` |
| `POST /deployments/:id/files/rename` | Move/rename — body `{ from, to }` |
| `DELETE /deployments/:id/files?path=/f` | Delete a file or directory (recursive) → `204` |

### SFTP (#235)

The same files over SFTP, served by the Orchestrator on `SFTP_PORT` (off when unset; the bundles use
`2022`). It is a second door to the operations above, not a second set of rules:

| | |
|---|---|
| User name | `<account email>.<server id>` — the full id, or its first eight characters (shown on the Files tab) |
| Password | the account password, **or** an `nxi_` API token. An account with two-factor sign-in (or any account under `REQUIRE_TOTP`) must use a token |
| Logs in | holders of `file.read` on that server (operator and up) |
| Changes files | holders of `file.write` (admin and up), with a password or a token that has the `write` scope |
| Operations | list, stat, download, upload (whole file, up to 64 MB), append, mkdir, rename, remove, rmdir (empty directories only). Setting times or modes is acknowledged and ignored; links are refused |

Access and the running container are resolved again on every operation, so a revoked share, a lowered
role or a stopped server takes effect inside an open session. Every login is recorded in the server's
activity (`sftp-login`). Password and shell sessions are the only kinds offered: no shell, no exec, no
port forwarding. Failed logins count against the same per-address and per-account budget as the
panel's login.

### `POST /deployments/:id/exec`  *(running deployment)*

Run a one-shot shell command in the running container (#68) — body `{ command }`, executed as `sh -c`.
Returns `{ stdout, stderr, exitCode }`. Proxied to the owning Node Agent's internal `/exec/:containerId`.
`404` if unknown, `409` if not running, `400` on an empty command or exec failure. Each call is a fresh
shell (stateless — a `cd` doesn't persist); the interactive shell is the terminal WebSocket (#71).

### `POST /deployments/:id/console`  *(running deployment)*

Type one line into the server process's own console — its stdin, the way the server's terminal would
— body `{ line }`. This is how a game command reaches the game (`op someone`, `say …`); `/exec` runs a
shell instead. Returns `{ sent: true }`; the server's answer arrives in the log stream. Needs the same
permission as `/exec`. `400` on an empty line, more than 1000 characters, or a line break or other
control character (one request, one line). `409` with `code: "no-stdin"` for a server whose container
was created before console input existed — stop and start it once. `404`/`409` as above when unknown
or not running. Proxied to the owning Node Agent's internal `/console/:containerId`.

The log and stats streams send an SSE comment (`: keep-alive`) every 25 s and the terminal a WebSocket
ping, so a proxy in front (Cloudflare closes idle connections after 100 s) does not end them on a
quiet server.

### Managed databases

Each database is its own engine container the owning Node Agent starts, with credentials the Orchestrator
generates and records (#109). It sits on a network it shares with its server only (#490): `host` is its
name there and `port` the engine's port, which is how the server connects. `lanHost`/`lanPort` are set
only when a platform administrator also exposed it on the node's LAN address. `404` if the deployment is
unknown, `409` if it is on no node (it need not be running: the server joins the database's network on
its next start), `400` on a bad engine, `403` for `expose` from anyone but a platform
administrator, `502` if provisioning on the agent fails (including a node without
`DATABASE_EXPOSE_ADDRESS` asked to expose one).

| Method + path | Purpose |
|---|---|
| `GET /deployments/:id/databases` | List the server's databases |
| `POST /deployments/:id/databases` | Provision one — body `{ engine: 'mysql'\|'mariadb'\|'postgres', expose?: true }` → `201` with `{ name, username, password, host, port, lanHost, lanPort, … }` |
| `DELETE /deployments/:id/databases/:dbId` | Stop + remove the database container and drop the record → `204` |

### Reverse proxy  *(platform administrators · community edition)*

The proxy is cluster-wide. Each node has a **role**: `off`, `entry` (its Traefik takes the web traffic
for every domain in the cluster on ports 80/443) or `internal` (its Traefik only serves its own servers
to the entry nodes, on its forwarding port). A **route** sends a domain to one of a server's container
ports: an entry node reaches a server on its own node over a network only the proxy and that server
share — the port need not be published — and a server on another node through that node's proxy, at
the node's **address**, on its forwarding port, with the domain kept. Point the domain's DNS at an entry
node; it does not change when the server moves.

A route is a domain on one **entry port** with one **protocol** — `http`, `https`, `minecraft`, `tcp` or
`udp` — to one of a server's container ports, so one name can carry a website on `:80`/`:443` and a game
on its own port, each to its own server. `80` is always HTTP and `443` always HTTPS (every entry node's
own entry points, wherever its `PROXY_HTTP_PORT`/`PROXY_HTTPS_PORT` publish them); `25565` is always
Minecraft (the game router's port). Any other number is an **extra entry port** and speaks what its route
says. HTTP, HTTPS and Minecraft are routed by the name the client used, so one port carries many
domains, each once. TCP and UDP carry no name: such a port goes to **one server for every domain** (and
for the entry nodes' bare address) — the domain only labels it. An entry port is one kind — web (HTTP and
HTTPS share it), Minecraft or TCP — and UDP is a socket of its own, so a TCP and a UDP route may share a
number (to one server or two). **UDP is never LAN only**: the proxy cannot check where UDP comes from.
An entry node reaches a TCP or UDP server on another node at the host port that server publishes there,
not through the forwarding port. Every entry node opens the extra ports the routes use (at most 20 of
every kind together) while a route uses them — opening or closing one makes its Traefik (or, for
Minecraft, its game router) again, a second or two without its domains. HTTPS answers with Traefik's own
self-signed certificate until certificates exist. Every route below is administrators only (`403`
otherwise; `404` as usual for someone without access to the server). The hosted edition does not have
these routes.

Every change is handed to every node with a proxy at once, and the answer carries how that went:
`sync: { ok, nodes: [{ id, name, ok, error? }] }` — one entry per node told (none when no node has a
proxy). A node that failed keeps the saved setting and is told again within five minutes, when its
agent starts, and when a routed server starts somewhere.

| Method + path | Purpose |
|---|---|
| `GET /proxy` | The whole cluster, for the panel's Proxy tab: `{ nodes: [{ id, name, role, address, effectiveAddress, lanRanges, lanRangesAreDefault, connection, agent }], routes: [{ …route, serverName, node: { id, name } \| null, entryNodeIds, problem }], entryPorts: string[] }` — every node's agent asked in parallel, each with its own 8 s timeout; routes sorted by domain, entry port, then protocol, each with its `entryPort` and `protocol`; `entryPorts` are the extra ports the routes use (`"9000"`, `"7777/udp"`; `25565` is not among them), which a router in front must forward too |
| `GET /nodes/:id/proxy` | `{ role, address, effectiveAddress, lanRanges, lanRangesAreDefault, connection, routes: [{ …route, serverName }], entryNodes: [{ id, name, address }], agent }` — `routes` are those of servers on this node; `agent` is `{ reachable: true, status: { running, role, ports, routes, configuredPorts: { http, https, forward }, hostAddress, problem } }` or `{ reachable: false, error }`. `address` is the typed override (or `null`); `effectiveAddress` is `{ address, source: 'set' \| 'agent-link' \| 'machine' }` or `null` — the typed one, else the IP in the agent URL, else the one the agent found on the machine (its `GET /proxy` reports `hostAddress`), worked out again on every call |
| `PATCH /nodes/:id/proxy` | Body `{ role?: 'off' \| 'entry' \| 'internal', address?: string \| null, lanRanges?: string[] \| null }`. `address` overrides the detected address with the node's own LAN IP (not `0.0.0.0`); `null` goes back to detecting it. No address is needed to set a role; two nodes cannot share a typed one (`409`). `lanRanges` are 1–32 address ranges (`10.0.0.0/8`, `fd00::/8`, or one address); `null` means the private, loopback and link-local ranges. `400` on a bad value. Making a node an entry node answers `409` while one of the extra ports the domains use is not free on it |
| `GET /deployments/:id/routes` | `{ routes: [{ …route, gamePortProblem, problem }], elsewhere: [{ domain, entryPort, protocol, serverName }], node: { id, name, role } \| null, entryNodes: [{ id, name, address, serves }], problem }` — routes sorted by domain, entry port, then protocol, each with why it is not answered everywhere (`problem`); `elsewhere` are other servers' routes on this server's domains and every other TCP/UDP route (those hold their port for every name); `serves` says whether that entry node answers for this server's domains; `problem` says why not every one does (the server's node has no proxy, is behind NAT, has no address, …), else `null` |
| `POST /deployments/:id/routes` | Body `{ domain, containerPort, entryPort, protocol, lanOnly?: boolean }` → `201 { route, routes, sync }`. The domain is lower-cased, ASCII (an international name in its `xn--` form), at least two labels, no wildcard or IP address; **LAN only unless `lanOnly: false`** (UDP: never, and `lanOnly: true` is `400`). `protocol` may be left out on 80, 443 and 25565 and must match them (`400`); `tcp+udp` makes two routes on that port to this server, as one. A client from before protocols may send `tls` instead, or no `entryPort` at all for `:80` HTTP and `:443` HTTPS together. `409` when the port is another kind already (one port, one kind), the domain already goes somewhere on that web or Minecraft port, or that TCP/UDP port already goes to a server; `409` when a port no route uses yet is not free on **every entry node** — the node's own proxy ports (HTTP, HTTPS, forwarding, Minecraft; TCP only), a server's host port there, or another program's (its agent's `/ports/in-use`); the nodes' port ranges do not apply — or would be the 21st; `400` for HTTP or HTTPS to a game's own port, which does not speak it (route it as Minecraft, TCP or UDP). A route is kept whether or not anything can answer for it yet |
| `PATCH /deployments/:id/routes/:routeId` | Body `{ containerPort?, lanOnly?: boolean, entryPort?, protocol? }` (at least one) → `{ route, sync }`. Changes that one route (a `tcp+udp` pair is two routes); a new `entryPort` alone keeps its protocol (80, 443 and 25565 decide their own), and a route made UDP stops being LAN only. The domain cannot be changed — another name is a new route (`400`). `400` and `409` as on create (nothing changes); `404` for a route of another server. The change goes in the activity log (`fluxer.example.com on :80 HTTP: port 80 → 8080, now open to everyone`) |
| `DELETE /deployments/:id/routes/:routeId` | → `{ sync }`. Deleting a server deletes its routes |

A LAN-only route answers only connections **from** an address in the entry node's LAN ranges (the
address the connection comes from, never a forwarded header); anything else gets `403`. A node's
forwarding port answers only the entry nodes' addresses. A domain with no route gets `404` from the proxy
(on Minecraft, the game router's own "no server by that name" message); a TCP connection outside the LAN
ranges to a LAN-only TCP port is closed.

### Backups  *(running deployment)*

A backup is a tar snapshot of the server's data directory, stored on the owning node and restorable
back into the container (#110). The default path is the server's own data directory — the egg's, an
imported one, or the first `persistPaths` entry (#324) — and `/data` only when none is known. When the
node has an off-site bucket (#232), each backup is copied there too and `offsite` says whether that
worked (`stored` / `failed`; `null` = no bucket). `404` if the deployment/backup is unknown, `409` if
it is not running, `502` if the node operation fails.

| Method + path | Purpose |
|---|---|
| `GET /deployments/:id/backups` | List the server's backups (newest first) — `{ name, path, sizeBytes, createdAt, offsite, … }` |
| `POST /deployments/:id/backups` | Snapshot the data path (body `{ path? }`; default: the server's own data directory) → `201` with the backup record plus `expired`, how many old ones retention removed. `404` when the container has nothing at that path (#342) — the panel then asks which directory to back up |
| `PUT /deployments/:id/backups/retention` | Set `{ keepLast, keepDays }` (#232) — whole numbers ≥ 1, `null`/absent for no limit. Both are limits; the newest backup is never removed. Applied at once → `{ backupRetention, expired }` |
| `GET /deployments/:id/backups/:backupId/download` | The tar, as an attachment (#232) — from the node, or from off-site when the node lost it. `404` when the archive is in neither place (#339) |
| `POST /deployments/:id/backups/:backupId/restore` | Extract the snapshot back where it came from in the running container: files in the backup replace the current ones, files created since are kept. (Before #327 it nested the snapshot inside the directory and restored nothing.) `404` when the node no longer has the archive (#339) |
| `DELETE /deployments/:id/backups/:backupId` | Delete the stored tar and drop the record → `204` |

### Disk usage (#347)

| Method + path | Purpose |
|---|---|
| `GET /deployments/:id/disk` | How much disk this server uses (`server.stats`): `{ measuredAt, volumesBytes, writableBytes, volumes: [{ name, path, bytes }] }` — its data volumes and its container's own layer, measured by the node that holds them. `null` is something Docker could not measure, never a 0. `502` when the node cannot answer |
| `GET /nodes/:id/disk` | Every server on the node by disk use, largest first — `nodes.stats`. Each row also carries `name` and `known`; `known: false` is data whose server the panel no longer has |

The node caches its measurement for a minute: Docker walks every volume to take it. Nothing here
limits anything — enforcing a cap is #278.

### Resource history

| Method & path | Who | Answer |
|---|---|---|
| `GET /deployments/:id/history?range=` | anyone with `server.stats` (as the live stats) | The server's CPU, memory and network over the range |
| `GET /nodes/:id/history?range=` | `nodes.stats` | The node's CPU, memory, disk and GPU over the range |

`range` is `1h` (default), `3h`, `24h` or `7d`; anything else is `400`. Samples are stored per minute and
kept for seven days. The answer is `{ range, bucketMinutes, from, to, points }`: one point per bucket that
has data — 1 minute for `1h`/`3h`, 5 for `24h`, 30 for `7d` — each the average of its minutes. A bucket
with no point is time nobody measured (the node was offline, the server stopped), and is a gap, never a zero.

A server point: `{ at, cpuPercent, cpuCores, memUsedMb, memLimitMb, rxKbps, txKbps }` — `cpuPercent` is
per core (as `docker stats`), and `cpuCores`/`memLimitMb` are what it is measured against: the server's
own caps, or the machine's where it has none. A node point: `{ at, cpuPercent, cpuCores, ramUsedMb,
ramTotalMb, diskUsedGb, diskTotalGb, gpuPercent, gpuMemUsedMb, gpuMemTotalMb }`, `cpuPercent` being a share of
the whole machine; an unknown disk is `null`. The GPU figures cover all of the node's cards together — the
average utilisation and the memory added up — and are `null` where the node reported no GPU.

### `GET /deployments/:id/query` — players and server status (#382)

A Minecraft server that publishes no port but has a domain is asked over the proxy's network.

What the game itself says, asked by the node it runs on (`server.view`). Always `200`:

```json
{
  "status": "online",
  "protocol": "minecraft",
  "players": { "online": 2, "max": 20 },
  "version": "Paper 1.21.1",
  "motd": "A NexusInfra server",
  "name": null,
  "map": null,
  "latencyMs": 3,
  "checkedAt": "2026-10-15T12:00:00.000Z"
}
```

| `status` | Meaning |
|---|---|
| `online` | The game answered. `players` is `null` when the server hides its count — not `0`. |
| `offline` | The server runs, but the game did not answer on its status port; `error` says how it failed. |
| `stopped` | The server is not running, so nobody was asked. |
| `unsupported` | This kind of server has no status protocol the panel speaks — a plain application, Palworld, Terraria, Factorio, Satisfactory. |
| `unknown` | The node could not be asked; `error` says why. |

Only `online` carries figures. `protocol` is `minecraft` (Server List Ping), `bedrock` (RakNet ping) or
`a2s` (Steam A2S_INFO), from the server's egg. `name` and `map` come from A2S; Bedrock reports its
world as `map`. Answers are cached for 10 seconds per server (`checkedAt` says when the game was
asked), so polling this cannot flood a game server.

Proxied to the owning Node Agent's internal `GET /query?protocol=&port=` (host port), which answers
`{ status: "online", … }` or `{ status: "offline", error }`.

### Image updates (#239)

| Method + path | Purpose |
|---|---|
| `GET /deployments/:id/image` | Ask the owning node whether the registry has a newer image for the server's tag. Needs `server.view`. A server with a registry login asks with it (`POST /images/status` on the agent, the login in the body). |
| `POST /deployments/:id/update` | Pull the tag afresh; a running server is **recreated** from the new image, a stopped one uses it on its next start. Needs `server.edit`. `202 { status: "updating", recreate }`. With a registry login the pull is done first, with the login, in the background; `server.update` then goes out with `prePulled: true`. A failed pull leaves the server unchanged and says so in its activity |

`GET …/image` answers `{ image, status, remoteDigest, localDigest, checkedAt }`, where `status` is:

| `status` | Meaning |
|---|---|
| `current` | The registry, the node and the running container all agree |
| `update-available` | The registry has a digest this node has never pulled |
| `pulled-not-applied` | A newer image is on the node, but the container was created from an older one |
| `unknown` | The registry could not be asked (offline, rate-limited, private) — **not** the same as current |

`502` when the node cannot be reached. The update is a command over the bus (`infra.server.update`):
the agent **pulls first** and recreates only if the pull succeeded, so a registry outage or a missing
tag leaves a running server exactly as it was and records `update-failed` in the audit trail. The
recreate keeps the server's data, which lives in its volumes (#324), and it stays on its node.
`409` while the server is still being placed.

### Schedules

Recurring tasks the Orchestrator runs on a 5-field cron (minute hour day-of-month month day-of-week),
read on the wall clock of the schedule's `timezone` — an IANA name such as `Europe/Brussels`, `UTC`
when none is given and for every schedule made before the field existed — so `0 4 * * *` stays 04:00
there across daylight saving time. When the clocks go back and a time happens twice, the schedule runs
once; when they go forward and a time is skipped, so is the schedule that day. Actions are `restart`,
`backup` (#111) or `update` — pull the image afresh and recreate a running server from it (#239). The
scheduler polls once a minute. `404` if the deployment/schedule is unknown, `400` on a bad cron,
action or time zone.

| Method + path | Purpose |
|---|---|
| `GET /deployments/:id/schedules` | List the server's schedules |
| `POST /deployments/:id/schedules` | Create one — body `{ name, cron, action, timezone? }` → `201` |
| `PATCH /deployments/:id/schedules/:sid` | Update fields (e.g. `{ enabled: false }` to pause) |
| `POST /deployments/:id/schedules/:sid/run` | Run the schedule's action immediately |
| `DELETE /deployments/:id/schedules/:sid` | Remove the schedule → `204` |

### Subusers

Per-server access control (#112) — who may access a server, by email, with a role (`admin` or `viewer`).
This is the **management** layer; enforcement arrives with real multi-user login (the FinVault-JWT
gateway, #20). `404` if the deployment/subuser is unknown, `400` on a bad email/role.

| Method + path | Purpose |
|---|---|
| `GET /deployments/:id/subusers` | Who has access, each with their role and `pending`/`active` state |
| `POST /deployments/:id/subusers` | Invite by email — body `{ email, role }`, re-inviting updates the role → `201` |
| `PATCH /deployments/:id/subusers/:sid` | Change someone's role — body `{ role }` |
| `DELETE /deployments/:id/subusers/:sid` | Revoke access → `204`, effective on the next request |

`role` ∈ `viewer | operator | admin` — ownership is never grantable, so `owner` is rejected with
`400`. All four require the `subuser.manage` permission, so an operator can neither see nor change
who else has access. Inviting yourself is refused.

Inviting an address that already has an account binds and activates it immediately. Otherwise the
invitation is stored **pending** and grants nothing until that person registers or signs in with
that address, at which point it is claimed automatically (#176).

### `POST /deployments/:id/transfer` (#230)

Hand a server to another account. Body `{ email, retainRole? }`, where `retainRole` ∈
`viewer | operator | admin` or `null`/omitted for "the previous owner keeps nothing". Returns
`{ deploymentId, ownerId, retainedRole }`.

Requires `server.transfer`, which only the owner (or a platform administrator) holds: a server admin
who could transfer could hand the server to themselves, which is the one thing their role withholds.

- The recipient **must already have an account** (`404` otherwise). A per-server invitation may wait
  for someone to sign up because it grants nothing meanwhile; a server with a pending owner is the
  orphan this route exists to prevent.
- Transferring to the current owner is `400`; asking the previous owner to retain `owner` is `400`,
  since ownership is never a grant.
- A share the recipient already held is dropped — they own the server now, and a leftover share would
  read as though revoking it could take their access away.
- If the previous owner's account no longer exists, the transfer still works (that is the case worth
  rescuing) but asking for a retained role is `409` rather than silently ignored.
- Recorded on the deployment's audit trail as `ownership-transferred`.
- Hosted edition: usage accrues to whoever owns the server, so future charges follow the new owner.

### `POST /deployments/:id/stop`

Request a running deployment be stopped — emits `infra.server.stop`; the agent stops **and removes**
the container (freeing its name and host ports). `202` while stopping, `404` if unknown, `409` if the
deployment is not running.

### `POST /deployments/:id/kill`

Force-terminate a running deployment (#253) — emits `infra.server.kill`; the agent sends SIGKILL and
removes the container. For a container that ignores a graceful stop; unsaved state is lost. Requires
the same `control.stop` permission as a stop, but is audited separately as `kill-requested`. `202`
while killing, `404` if unknown, `409` if the deployment is not running.

### `POST /deployments/:id/restart`

Request a running deployment be restarted — emits `infra.server.restart` with the stored container id;
the agent restarts the container and reports `server.started`. `202` while restarting, `404` if
unknown, `409` if the deployment is not running.

### `POST /deployments/bulk`

Send one control command to several servers at once (#238). Body:
`{ "action": "start" | "stop" | "restart" | "kill", "ids": ["<deploymentId>", …] }` — at most 100 ids,
duplicates counted once. Each id is authorized **on its own**, with the same resolver the per-server
guard uses, and runs the same code as the single-server route above; they are processed in order so
placement sees each start land before the next.

Always `200` once the request is well-formed, because the answer is per server:

```json
{ "action": "stop", "succeeded": 1, "failed": 2, "results": [
  { "id": "d1", "name": "web", "ok": true,  "status": 202 },
  { "id": "d2", "name": "db",  "ok": false, "status": 409, "error": "deployment is not running" },
  { "id": "d3",                "ok": false, "status": 404, "error": "deployment not found" }
] }
```

A server the caller cannot see answers exactly like one that does not exist (`404`, no `name`), so the
endpoint cannot be used to probe ids. One the caller can see but not control answers `403`. `400` for
an unknown action or a missing, empty or oversized `ids` list.

### `WS /deployments/:id/terminal`

Interactive terminal (#71) — a WebSocket that opens a TTY shell (`sh`) in the running container. The JWT
rides as a `?token=<jwt>` query param (browsers can't set WS headers); `?cols=&rows=` set the initial
size. The Orchestrator validates the token, resolves the owning container, and pipes the socket to the
Node Agent's internal `/terminal/:containerId` WS. Client→server frames are JSON (`{type:"input",data}`
/ `{type:"resize",cols,rows}`); server→client is raw terminal output. The socket closes on invalid
token, unknown/not-running deployment, or when the shell exits.

### `DELETE /deployments/:id`

Permanently delete a deployment. If it is running, the container is stopped first (emits
`infra.server.stop`); any managed database containers are deprovisioned (best-effort); then the
deployment and all its child records (events, databases, backups, schedules, subusers) are removed.
The owning node is asked to remove the server's containers and **data volumes** (#324) — best-effort,
so an unreachable node does not strand the record. Each of its **backup archives** is removed from the
node and the off-site store the same way (#390). An imported host directory (#268) is never removed.
`204` on success, `404` if unknown.

### Container groups

Servers on one node that belong together: each member is reachable by the others under its
**service name** (a DNS label, unique in the group) on the group's own network, the group starts in
order and stops in reverse. A group has **no permissions of its own**: acting on it needs that server
permission on **every** member (resolved per member, as `POST /deployments/bulk`); seeing it needs
`server.view` on every member — otherwise it answers `404`, like a missing one. An empty group is seen
and acted on by its owner and server administrators only. Every member has the group's owner as its
owner and runs on the group's node. Sharing a group is not there yet.

| Route | What | Needs |
|---|---|---|
| `GET /groups` · `GET /groups/:id` | `{ id, name, userId, nodeId, createdAt, envKeys, secretEnvKeys, env? (values only with server.edit on every member), allowed: { start, stop, restart, edit, delete, backups, schedules, stats, logs } (what the caller may do — each needs that permission on every member), status: 'empty'\|'running'\|'partial'\|'stopped', run, members: [{ id, name, serviceName, startAfter, status, health, hasHealthcheck, ports, nodeId }] }` — `run` is the group's current or last start/stop (`{ action, state: 'running'\|'done'\|'failed', step, error, startedAt, finishedAt }`, `null` since the orchestrator started) | `server.view` on every member |
| `POST /groups` | `{ name, nodeId }` → `201`; the caller owns it | `servers.create` |
| `PATCH /groups/:id` | `{ name }` | `server.edit` on every member |
| `PUT /groups/:id/env` | `{ env, secretEnvKeys? }` — variables every member starts with, same rules as a server's own; a member's own variable of the same name wins. Used from each member's next start; every member's trail names the variables changed (never a value) | `server.edit` on every member |
| `GET /groups/:id/history?range=` | `{ range, bucketMinutes, from, to, total: [point], members: [{ deploymentId, name, points: [point] }] }` — each member's history as `GET /deployments/:id/history`, and `total`, those added up per bucket (only the members with a point in it; a bucket none has stays a gap, never 0). Live figures: the panel adds up the members' own `/stats` streams | `server.stats` on every member |
| `GET /groups/:id/backups` | The group's backups, newest first: `[{ id, status: 'running'\|'ready'\|'failed', createdBy, note, createdAt, sizeBytes, parts: [{ id, deploymentId, sizeBytes, offsite }] }]` | `backup.manage` on every member |
| `POST /groups/:id/backups` | Back up every member now, each as `POST /deployments/:id/backups` → `201` with the backup. One member failing marks it `failed` (`note` says which and why); the parts taken stay. Parts are kept by the group — its newest **5** — not by each server's retention | `backup.manage` on every member |
| `POST /groups/:id/backups/:backupId/restore` | `202`; a group run (below, `run.action: 'restore'`): starts what is not running, restores each member's part in reverse start order (a member with no part is left as it is), then restarts the group | `backup.manage`, `control.start` and `control.stop` on every member |
| `DELETE /groups/:id/backups/:backupId` | `204`; with every part and its file | `backup.manage` on every member |
| `GET /groups/:id/schedules` | The group's schedules: `[{ id, groupId, name, cron, timezone, action, enabled, lastRunAt, createdAt }]` | `server.view` on every member |
| `POST /groups/:id/schedules` · `PATCH`/`DELETE …/:scheduleId` | `{ name, cron, action: 'start'\|'stop'\|'restart'\|'backup', timezone?, enabled? }` (`PATCH` any of them). Ticked once a minute with the servers' schedules: start/stop/restart as a group run, backup as `POST /groups/:id/backups` | `schedule.manage` on every member |
| `POST /groups/:id/schedules/:scheduleId/run` | Run it now (`409` with why when the group refuses — a run already going) | `schedule.manage` on every member |
| `POST /groups/:id/members` | An existing server joins: `{ deploymentId, serviceName, startAfter? }` → `201`. Same owner and same node, or `409`; a running server joins the network at once (`note` says when its node could not be told — it joins on its next start) | `server.edit` on every member and on the server |
| `PATCH /groups/:id/members/:deploymentId` | `{ serviceName?, startAfter? }` — a running member is renamed on the network at once; renaming one others wait for by name is `409` | `server.edit` on that member |
| `DELETE /groups/:id/members/:deploymentId` | The member leaves and is a standalone server; its group hostname stops working | `server.edit` on that member |
| `POST /groups/:id/start` · `/stop` · `/restart` | `202`; runs in the background (below) | `control.start` · `control.stop` · `control.restart` on every member |
| `DELETE /groups/:id?servers=delete` | Delete every member as `DELETE /deployments/:id` does, then the group and its network; a member that cannot be deleted stops it there (`409` and its reason; the group keeps the rest) | `server.delete` on every member |
| `DELETE /groups/:id?servers=ungroup` | The members become standalone servers, still running; the group and its network go | `server.edit` on every member |

A new server goes straight into a group with `POST /deployments` and `{ groupId, serviceName,
startAfter? }`: only the group's owner adds one, and it is placed on the group's node (`400` for
another `nodeId`). It starts at once, like any new server.

`startAfter` lists the members it starts after, by service name: `"db"` waits until `db` runs,
`{ "service": "db", "condition": "healthy" }` until its healthcheck says healthy (`400` when `db` has
none). A name no member has, itself, or a cycle is `400`.

**Start** goes member by member in that order through the member's own start — credit, ports and home
node are checked exactly as for its own button — and waits for each to run, or to be healthy where a
later member asks for that, up to **120 s per step**. A member that fails to start, crashes, or is not
ready in time **ends the sequence**: what started keeps running, the group reads `partial`, `run`
says where and why, and that member's audit trail says `group-stopped`. **Stop** goes in reverse,
each member given its own stop timeout; **restart** is a stop, then a start. One run per group at a
time (`409`; deleting the group or taking a member out waits for it too). A member's own controls are
untouched, and nothing one member does is passed on to the others.

### `GET /nodes`

Registered nodes with their latest resources and derived `health` (`healthy | degraded | offline`).
With `nodes.network`, each carries `connection` (`direct | outbound`, #416); an outbound node also carries
`linked` — whether its agent link is up right now. For an outbound node *healthy* only means its heartbeats arrive; `linked` is
whether it can be controlled.

A node whose agent can see NVIDIA GPUs (see [GPU monitoring](deployment.md#gpu-monitoring)) also carries
`gpus`: `[{ index, name, utilPercent?, memUsedMb?, memTotalMb?, temperatureC? }]`, one entry per card,
ordered by index, from its latest heartbeat. A figure the driver cannot report is absent, never `0`; a node
without a GPU it can see has no `gpus` field. The list is live only — it is not stored, so right after an
orchestrator restart it appears with the node's next beat (within 5 s). What an agent reports is checked
first: at most 16 cards, names of plain text up to 128 characters, figures finite and in range.

Every signed-in account may call it and gets the member view: name, location, resources (`gpus`
included), `health`, `maintenance`, the port range and `capacity`, since creating and resizing a server
read them. Where a node is — `ipAddress`, `agentUrl`, `connection`, `linked`, `proxyRole`, `proxyAddress`,
`proxyLanRanges` — comes only with `nodes.network` (on top of `nodes.view`; for an API token, with the
`admin` scope). Both views are allowlists: a new node field appears in neither until it is added to one.
`POST /nodes`, `PATCH /nodes/:id/ports` and `PATCH /nodes/:id/maintenance` answer the node the same way.

### `POST /nodes`

Register (or relabel) a node's metadata (#113) — body `{ id?, name?, location?, agentUrl?, connection? }`. `agentUrl`
pins where that node's agent is reachable (#171); normally the node advertises it on its own heartbeat. `id` is generated when
omitted. The node reads **offline** until an agent started with `NODE_ID=<id>` heartbeats in; its
CPU/RAM/disk are then reported automatically and never overwrite the name/location. `201` with the node.

`connection` (#416) is `direct` (the default for a new node) or `outbound`: a node whose agent dials in
over an [agent link](agent-link.md) because nobody can call it. With `outbound`, `agentUrl` is not needed
and is ignored. Leaving `connection` out when relabelling keeps what the node was; anything else is `400`.

### `POST /nodes/:id/link-token`  *(platform administrators · API token scope `write`)*

Mint a new agent link token for the node (#416) and close its current link. `201` with `{ "token": "nxl_…" }`
— shown **once**; only its digest is stored, and the answer is `cache-control: no-store`. Calling it
again rotates: the old token stops working at once. The token opens that node's link and no other.
`404` for an unknown node.

A call that has to reach an outbound node's agent while it has no link answers `502`
`{ "error": "node has no agent link" }` — including `GET /nodes/:id/disk`, which therefore answers only
when the node can really be controlled.

### `POST /nodes/:id/agent-token`  *(platform administrators · API token scope `write`)*

Mint a token of the node's own for the orchestrator's calls to its agent (#582,
[security.md](security.md#an-agent-token-per-node-582)). `201` with `{ "token": "nxa_…" }` — shown **once**,
`cache-control: no-store`. It is stored sealed with `SECRETS_KEY` (the orchestrator sends it, so it cannot be a
digest). From this answer on, every call to that node carries this token and **never** the shared
`INTERNAL_API_TOKEN`: give the agent the token as `AGENT_TOKEN` and restart it straight away — until then the
node's agent refuses the orchestrator (`401`). Calling it again rotates, with the same short gap. Deleting the
node forgets the token. `404` for an unknown node; `503` without a usable `SECRETS_KEY`.

### `DELETE /nodes/:id/agent-token`  *(platform administrators · API token scope `write`)*

Forget the node's own token (#582): calls to it carry the shared token again, which its agent accepts only once
`AGENT_TOKEN` is removed there. `204`; `404` for an unknown node.

### `PUT /nodes/:id/agent-ca`  *(platform administrators · API token scope `write`)*

Trust a CA for this node's agent (#608, [security.md](security.md#a-ca-per-node-608)). Body
`{ "certificate": "-----BEGIN CERTIFICATE-----…" }`: exactly one CA certificate in PEM, never a key. From this
answer on, `https://` and `wss://` calls to that node accept only certificates of that CA. `200` with
`{ "agentCa": "<sha-256>", "previous": "<PEM>" | null }`. `400` when it is not one valid CA certificate; `404`
for an unknown node.

### `DELETE /nodes/:id/agent-ca`  *(platform administrators · API token scope `write`)*

Forget it: the public CAs count again for this node. `204`; `404` for an unknown node.

`GET /nodes` answers `agentCa` per node to callers with `nodes.network`: the CA's SHA-256 fingerprint, or `null`.

`GET /nodes` (and the node write routes) answer `agentToken: true|false` per node to callers with
`nodes.network` — whether the node has a token of its own, never the token.

### Installing a node through NexusFleet  *(platform administrators · signed in, not with an API token)*

Only when `FLEET_RUNNER_URL` is set (#522; `GET /config` then lists the feature `fleet-install`); otherwise
each of these answers `404`. NexusFleet's runner does the work over SSH, exactly as `Add-NexusNode`; the panel
starts the job and reads it back. The runner's own contract is NexusFleet's
[panel-integration.md](https://github.com/Tombomeke-Studios/NexusFleet/blob/feature/panel-add-node/docs/panel-integration.md).

| Route | Answer |
|---|---|
| `GET /nodes/install/ssh-key` | `{ "publicKey": "ssh-ed25519 … nexusfleet-runner" }` — the runner's key, to add to the new machine's `~/.ssh/authorized_keys`. `cache-control: no-store` |
| `POST /nodes/install` | Body `{ address, user, port?, name?, location?, password?, sudoPassword? }`; `password` (and `sudoPassword`, only with it) for a freshly installed machine: passed to the runner as typed, one line, never echoed, stored or logged. `202 { "jobId": "…" }`. Mints an API token for the caller (scopes `write admin`, 20 minutes — plus 15 for every job of this panel still queued or running ahead of it, at most 10 counted, since the runner runs one job at a time, #579) and hands it to the job only — never in an answer or a log. `400 { error, problems[] }` for a bad field (checked lightly here; the runner checks the shape, and NexusFleet's own host rules fail the job with every problem in its error); `403` for a caller using an API token (starting a job mints one); `502 { error }` when the runner cannot be reached or refuses the panel |
| `POST /nodes/install/batch` | Several machines at once (#579). Body `{ machines: [{ address, user?, name? }], user, port?, location?, password?, sudoPassword? }` — at most 10; the other fields are shared, a machine's own `user` wins. The whole list is checked first: `400 { error, problems[] }` names each problem's machine (`machine 2 (10.0.0.6): …`), including an address or node name given twice, and nothing starts. Then one job per machine, in order, each with its own token as above: `202 { jobs: [{ address, jobId } \| { address, error, problems? }] }` — a machine the runner refuses is reported on its line and the rest still start; an unreachable runner stops the list, and when nothing started the answer is `502`. Same callers as `POST /nodes/install` |
| `GET /nodes/install/:jobId` | The runner's job as it reports it: `{ id, state: queued\|running\|succeeded\|failed, address, name, createdAt, startedAt, finishedAt, results[], log[], progress, error }` — `log` and `progress` (`{ at, step, message }` of the newest log line) also while the job runs. Once `succeeded` or `failed`, the job's token is revoked. `404` for a job the runner does not know (a restarted runner forgets its jobs); `502` when the runner cannot be asked |

`results` are NexusFleet's install results per host (`Host`, `Success`, `Changed`, `Step`, `Error`, the steps);
an `error` carries NexusFleet's `Fix:` sentence.

### `WS /agent-link`  *(node agents only)*

Where an outbound node's agent connects (through the gateway, public route). Headers
`x-nexus-node-id: <node id>` and `authorization: Bearer <link token>`; anything that does not match the
digest stored for that node is a bare `401`. The framing is in [agent-link.md](agent-link.md).

### `DELETE /nodes/:id`

Deregister a node (remove its record; detaches it from any deployments). `404` if there is no node
with that id, `409` if it still hosts a running/pending deployment, otherwise `204`. The machine
itself is untouched.

---

### `GET /monitoring`

Surfaces the Control Room's live service/node health to the dashboard (#157) — the panel talks only to
the Orchestrator, which proxies the Control Room's `/status`. Returns `{ monitored: [{ source, status,
lastSeenMsAgo }], reachable }`. If the Control Room is unreachable, `200` with `{ monitored: [],
reachable: false }` so the panel can show it as down rather than erroring.

### Teams (#177)

| Route | Purpose |
|---|---|
| `GET /teams` | Teams the caller owns or belongs to, each with `memberCount`, `serverCount` and `yourRole` (`owner`, or the server role the caller's membership gives) |
| `POST /teams` | Create a team — body `{ name }` → `201`, caller becomes its owner |
| `GET /teams/:id` | The team with its `members` and `servers` (`{ id, name, status, ownerId }`, newest first) |
| `PATCH /teams/:id` | Rename it — body `{ name }`; team owner only |
| `DELETE /teams/:id` | Delete it → `204`; its servers are **detached, not deleted** |
| `POST /teams/:id/members` | Add someone — body `{ email, role }` → `201` |
| `PATCH /teams/:id/members/:userId` | Change a member's role — body `{ role }` |
| `DELETE /teams/:id/members/:userId` | Remove a member, or yourself to leave → `204` |
| `PATCH /deployments/:id/team` | Share a server with a team, or detach — body `{ teamId }` (`null` detaches) |

`role` ∈ `viewer | operator | admin`, as for a per-server share; the team's owner has `admin` on every
server in the team. A team the caller doesn't belong to
answers `404`. Only the team owner may add, re-role or remove others (`403` otherwise); anyone may
remove themselves. Adding an address with no account yet is `404` — team membership needs a real
account, since it grants access to every server the team holds. Attaching a server requires
owner-level permission on it and membership of the target team.

A team name is trimmed and must be 1–64 characters with no control or bidi-override characters
(`400` otherwise), on create and rename alike. Every member sees the team's server list — their
membership already gives them a role on each of those servers.

### Billing proxy (authenticated) — hosted edition

The dashboard's Billing page (#149) talks only to the Orchestrator, which proxies to the Billing Bridge
and **injects the caller's authenticated userId** from the JWT (the client never sends a user id):

- `GET /billing/wallet` · `GET /billing/usage` · `GET /billing/standing` · `GET /billing/ledger` · `GET /billing/plan`
- `POST /billing/topup` — body `{ amount, finvaultEmail?, payWith? }` (#445). How it is paid:
  - nothing extra — a payment request in the FinVault account with the signed-in account's own address (#351);
  - `finvaultEmail` — a payment request in the FinVault account with that address instead (`400` if it is
    not an email address). The old `email` field is ignored;
  - `payWith: "qr"` — **scan-only**: no address is sent and the request is in nobody's inbox; it is paid by
    scanning the top-up's QR. `409` when no payee is configured, since there would be nothing to scan.

  Every request names the account its credit is for. `409` if the account has no address; `403` while it is
  unconfirmed, where the installation confirms addresses (#367) — except for a scan-only top-up, which sends
  no address anywhere.

Without an authenticated user these routes answer `401`.

**Plans (#369, hosted only)** — about the caller's own account:

- `GET /billing/plans` → `{ currentPlanId, plans }`: the plans on offer, plus the caller's own if it
  has been retired. Each carries `problem` — why the caller's servers do not fit it, or `null`.
- `PUT /billing/plan` — body `{ planId }`. `409` with the reason when the account holds more than the
  plan allows (servers, databases, memory); `404` for an unknown plan.

**The provider's view (#369, hosted only)** — platform administrators; `403` for anyone else:

- `GET /billing/admin/plans` — every plan, retired ones included.
- `POST /billing/admin/plans` — body `{ name, pricePerHour, freeHoursPerMonth?, maxServers,
  maxDatabases, maxRamMb?, maxBackupsPerServer? }`. The id is made from the name and never changes;
  `409` if it is taken.
- `PUT /billing/admin/plans/:id` — any of the same fields, plus `active`. `active: false` retires a
  plan: accounts on it stay on it, nobody new may choose it. The default plan cannot be retired (`409`).
- `GET /billing/admin/accounts` — every account in the panel with its plan, balance, what is left to
  spend, this cycle's usage, and servers (total and running).
- `PUT /billing/admin/accounts/:userId/plan` — body `{ planId }`.
- `POST /billing/admin/accounts/:userId/credit` — body `{ amount, reason }`; a negative amount removes
  credit. Written to the customer's payment history with the administrator's address and the reason.

Each forwards to the matching Billing Bridge route below for the authenticated user. `502` if the
Billing Bridge is unreachable. These are inert in the community edition (no Billing Bridge running).

### `GET /me/entitlements` — hosted edition

Your plan and how much of it you have spent (#297): `{ entitlements, usage }`, where `entitlements` is
the Billing Bridge answer below and `usage` is `{ servers, databases, ramMb, uncappedServers }` measured
by the Orchestrator (memory in MB on each server's own node). `404` where no plan applies — the
community edition, or a Billing Bridge that cannot answer (in which case nothing is enforced either).

Enforced against the **server owner's** plan: `POST /deployments` and a `PATCH /deployments/:id` that
raises `resourceLimits` answer `409` with a sentence naming the numbers when the memory does not fit
(`this server needs 3 GB of memory, and your plan has 2 GB of its 3 GB left`), or when a server has no
memory limit under a memory ceiling. Backups are never refused for the plan: past `maxBackupsPerServer`,
the oldest goes.

## Billing Bridge (`:9300`) — hosted edition only

Usage-based billing for the hosted edition. In the community edition only `GET /health` is served (it
reports the running `edition`); the routes below are mounted only when `NEXUS_EDITION=hosted`. Identity
is the FinVault `userId` (a path param for now; the API Gateway will bind it from the JWT later).

### `GET /billing/:userId/wallet`

The user's prepaid credit balance: `{ userId, balance, currency }` (a zero wallet is created on first read).

### `GET /billing/:userId/usage`

Runtime and cost for the calendar month in progress, up to now: `{ hours, cost, plan }` — computed
with the function the cycle runner charges with (#366). The plan's monthly free-hour grant is spent
across the user's runtime intervals; billable hours are charged at each server's resource factor
(derived from its CPU/RAM limits).

### `GET /billing/:userId/standing`

What the account has left and whether it may run servers (#365): `{ balance, accrued, available,
freeHoursLeft, canRun, currency, hoursLeft, runsLow }`. `accrued` is usage not yet charged to the balance; `available` is
`balance - accrued`. The Orchestrator asks before creating or starting a server and answers `402` when
`canRun` is false.

`hoursLeft` is how long what is left lasts at the rate the running servers spend it, free hours first
(#379) — `null` when nothing is running or nothing running costs anything. `runsLow` is whether that is
under `LOW_CREDIT_HOURS`.

### `GET /billing/:userId/ledger`

The append-only credit ledger (top-ups + charges), newest first. A top-up's `status` is `pending`,
`confirmed`, `failed`, or `expired` — FinVault did not answer within `TOPUP_TIMEOUT_MS` (#298). `expired`
is not final: a late `payment.confirmed` still credits it. A failed top-up carries `failureReason`,
FinVault's own words for why (declined, an unsupported currency, …) (#351).

### `GET /billing/:userId/plan`

The user's pricing/quota plan (rate, free hours, `maxServers`, `maxDatabases`).

### `GET /billing/:userId/entitlements`

What the user's plan allows and how it charges (#297): `{ planId, planName, maxServers, maxDatabases,
maxRamMb, maxBackupsPerServer, charging }`. `null` means no ceiling. `charging` is `{ basis:
"runtime-hours", pricePerHour, currency, freeHoursPerMonth, sizeFactor: { standardCpuPercent,
standardRamPercent, minimum } }` — the same constants the charge is computed with. The Orchestrator
measures usage against it; see [billing.md](billing.md).

### `GET /billing/:userId/quota?resource=servers|databases&current=N`

Quota check used by the Orchestrator (#148): `{ allowed, limit }` — whether creating one more of
`resource` stays within the plan given the user already has `current`. `400` on a bad resource/count.

### Plans and accounts (#369)

`GET /plans` · `POST /plans` · `PUT /plans/:id` · `GET /accounts` · `PUT /billing/:userId/plan` ·
`POST /billing/:userId/adjust` — the bridge's side of the routes above. Who may call them is decided
by the Orchestrator; the bridge only checks the internal token (#372).

### `POST /billing/:userId/topup`

Start a credit top-up funded via FinVault — body `{ amount, email?, account?, currency? }`. `email` is
the FinVault account that is asked to pay (#351); without it the top-up is **scan-only** (#445) and
`payment.request` carries no `customerEmail`. `account` is the NexusInfra account the credit is for,
named in the request's description so a payer sees whose credit they buy. Records a **pending** ledger
entry (with `payerEmail`, or `null` for scan-only) and emits `payment.request` to FinVault; credit is
added only on `payment.confirmed`. `202` with `{ status: "pending", reference, entry, payerEmail }`.

- `400` on a non-positive amount or an `email` that is not an address.
- `409` when the account already has three top-ups waiting in FinVault.
- `503` when the request could not be handed to the broker — the entry is marked failed at once, since
  FinVault will never see it.

## API Gateway (`:9400`)

The single external entry point (#20). It applies **CORS**, **per-client rate limiting** (token bucket,
per authenticated user or IP), and **token validation** on protected routes, then reverse-proxies to the
backend (the Orchestrator, which itself fronts Billing Bridge + Control Room). Public routes (`/auth/*`,
`/config`) skip auth; everything else requires `Authorization: Bearer <token>`. The gateway forwards the
token and adds `x-user-id`/`x-forwarded-for` for the backend; an `x-user-id` sent by the caller is
dropped, never forwarded.

- A **JWT** is verified here (signature and expiry) before anything is proxied.
- An **API token** (`nxi_…`, #228) is passed through unverified: it is an opaque secret whose hash only
  the Orchestrator holds, so the Orchestrator is the one that accepts or refuses it (and enforces its
  scope). Such callers are rate-limited by address, since an unverified token names nobody.
- `GET /health` — the gateway's own liveness (not proxied).
- Any other path → matched by longest prefix and proxied: `401` (missing/invalid token on a protected
  route), `404` (no route), `429` (rate limit exceeded), `502` (backend unreachable), else the backend's
  response verbatim.

**Responses stream.** Nothing is buffered, so live logs and stats (`/deployments/:id/logs`, `/stats` —
server-sent events) arrive as they happen and backup downloads keep their `content-disposition` and
`content-length`. When the client disconnects, the request to the backend is aborted with it. Backend
redirects are relayed, not followed.

**WebSocket upgrades** (#69) pass the same gate — route, rate limit, token — and are then proxied byte
for byte to the backend, so the interactive terminal works through the gateway:
`ws://<gateway>/deployments/:id/terminal?token=<jwt>&cols=&rows=`. Browsers cannot set headers on a
handshake, so the token rides in `?token=`; an `Authorization` header works too. A refused handshake is
answered with its status (`401`, `404`, `429`) before the backend is dialed; a backend that refuses —
the Orchestrator hangs up on a caller without console access, or on an API token — surfaces as `502`.
Closing either side closes the other.

The dashboard's nginx still calls the Orchestrator directly; the gateway is the entry point for
scripts, `nexusctl` and anything else that should sit behind its rate limit.

## Event contract (bus API)

The full event union is defined in `shared/src/events.ts` — that file is the contract's source of
truth. Summary:

| Event type | Direction | Notes |
|---|---|---|
| `heartbeat.service` / `heartbeat.node` | any → control-room | 1s pulse; node variant carries a resources block every 5 s (CPU, RAM, disk, and `gpus` — each NVIDIA card's name, utilisation, VRAM and temperature — only when the node has any) |
| `stats.servers` | node-agent → orchestrator | `{ nodeId, minute, servers: [{ deploymentId, cpuPercent, cpuCores, memUsedMb, memLimitMb, rxKb, txKb }] }` — one minute of every running server on the node, averaged from a reading every 10 s; non-persistent. Rows for servers not placed on that node are dropped |
| `server.start` / `server.stopped` / `server.started` / `server.crashed` | orchestrator ↔ node-agent | container lifecycle. `server.start` may carry `run` (command, entrypoint, user, workingDir, healthcheck) and `group` (`{ id, alias }`: the group network to join and the service name to join it under); an older agent ignores both |
| `server.health` | node-agent → orchestrator | `{ deploymentId, containerId, health: 'starting'\|'healthy'\|'unhealthy' }` — Docker's healthcheck changed its mind (container groups) |
| `deployment.created` / `deployment.failed` | orchestrator → bus | audit; `deployment.created` also carries `resourceLimits` for billing tracking |
| `deployment.updated` | orchestrator → billing-bridge | a server was resized; carries the new `resourceLimits`, which later runtime is charged at (#364) |
| `payment.request` | billing-bridge → FinVault | credit top-up charge; FinVault's `payment.request` shape plus `customerEmail`, which names the payer (#351) — absent for a scan-only top-up (#445) |
| `payment.confirmed` / `payment.failed` | FinVault → billing-bridge | consumed to add / mark-failed a top-up's credit |
| `billing.server.suspend` | billing-bridge → orchestrator | stop a user's servers when credit is exhausted (hosted; NexusInfra-only key) |
| `billing.credit.low` | billing-bridge → orchestrator | `{ userId, hoursLeft, available, currency }` — the account's credit lasts less than `LOW_CREDIT_HOURS`; sent once per dip (hosted; NexusInfra-only key, #379) |
| `invoice.generate` | billing-bridge → FinVault | monthly invoice record for a closed cycle (hosted; NexusInfra-only key) |

Envelopes and encryption: see [architecture.md](architecture.md#event-bus). Payload shapes for the
`payment.*` trio must never drift from FinVault's `shared/src/events.ts`.
