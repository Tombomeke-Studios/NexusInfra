# Security

Updated with every change touching auth, secrets, message encryption, or other security concerns.
Cross-project security design: [`../../CONCEPTS/integration/security.md`](../../CONCEPTS/integration/security.md).

---

## Event payload encryption

- Payloads on the shared bus are **AES-256-GCM** encrypted when `FINVAULT_MESSAGE_KEY` is set.
  Key derivation: scrypt over the message key with a fixed public salt (`finvault-events-v1`) —
  identical to FinVault so ciphertext is interoperable. Entropy comes from the key, not the salt.
- Ciphertext layout `iv(12) | tag(16) | ct`, base64. GCM auth tag rejects tampering.
- The event `type` is deliberately plaintext (needed for topic routing); never put sensitive data
  in routing keys or event types.
- An empty message key sends plaintext payloads — acceptable for local dev only.

## Secrets

- All secrets come from the environment (`.env`, never committed). `.env.example` documents every
  variable without values.
- `FINVAULT_MESSAGE_KEY` is shared with FinVault — treat it with the same care as FinVault does;
  rotating it requires rotating both platforms together.
- RabbitMQ dev credentials (`guest/guest`) must be replaced in any non-local deployment.
- A connection URL is never logged with its password: `redactUrl` (`shared/src/rabbitmq.ts`) replaces
  it with `***` and keeps the rest, so the line still names the broker (#394). Logs get pasted into
  issues, and in the hosted edition the broker is shared with FinVault. Log any new connection URL
  through it.

### Stored secrets (`SECRETS_KEY`)

Some secrets the panel has to give back later — a private registry's password it pulls an image with,
and later a Git token — so a digest will not do. They are sealed with AES-256-GCM (`secretBox.ts`)
under `SECRETS_KEY`, a 32-byte key from the environment (64 hex characters or base64; a passphrase is
refused rather than stretched). The key never enters the database, so a copied database or backup
holds no usable secret on its own.

- **Each sealed value names its key** by a short fingerprint, and carries associated data saying which
  record and what kind of secret it is: a value copied into another row, or used as another kind of
  secret, does not open.
- **No key, no feature.** Without a valid `SECRETS_KEY` the features that store secrets are off and the
  System page says why — never on with a made-up key, which a restart would lose along with every
  secret sealed with it. The installer writes one for a new installation; the all-in-one image makes
  one on its first start and keeps it on its data volume.
- **Write-only.** A stored secret is never returned by the API, to anyone; the panel shows whether one
  is set. It is opened only at the moment it is used, in memory.
- **Never on the broker, never on disk on a node.** A registry login reaches a node agent only in the
  body of an internal HTTP request (token-guarded) for one pull, never in a RabbitMQ command, which the
  broker stores. The agent passes it to Docker in memory and does not log or keep it; errors it
  returns have the password masked. Attaching a login to a server needs `registries.use`; a server
  keeps its login when someone without it edits other settings.
- **Rotating.** Put the new key in `SECRETS_KEY` and the old one in `SECRETS_KEY_PREVIOUS`, restart the
  orchestrator: it opens anything sealed with the old key and seals it again with the new one at start.
  Then remove `SECRETS_KEY_PREVIOUS`. Losing the key loses the secrets, not the rest of the panel: the
  logins have to be typed again.

## Authentication (#174)

The panel owns its own identity. Each person has an account; signing in returns a short-lived
JWT that carries the account and its panel-wide role, and every request below the public routes
requires one.

- **Credentials** are stored only as bcrypt digests, never reversibly. An account may hold a
  deliberately unusable digest — used for accounts that exist to own resources but cannot sign in,
  such as the owner reconstructed for servers created before accounts existed. No password can ever
  verify against it.
- **No anonymous fallback.** Earlier builds let an unauthenticated request act as a shared default
  user; that now means acting as the owner of somebody's servers, so a missing or invalid token is
  rejected outright.
- **Login does not reveal which accounts exist** — an unknown address and a wrong password return
  the same response, so the form cannot be used to enumerate users.
- **Self-registration follows the edition.** The hosted edition is a hosting provider, so customers
  sign themselves up. The community edition is somebody's own machine, where an open sign-up form on
  a panel that controls Docker would be a liability: there an administrator creates accounts, and
  the registration route is refused outright rather than merely hidden in the UI.
- **Registration cannot grant privilege.** A role supplied by the registrant is ignored; elevated
  roles are only ever assigned by an existing administrator.
- **Bootstrap.** A fresh install seeds one administrator from the environment. Leaving the built-in
  default password in place logs a warning on every start — set `ADMIN_PASSWORD` before exposing a
  panel to a network.
- WebSocket connections authenticate via a JWT in the query string (browsers cannot set headers on
  the handshake), mirroring FinVault's gateway.
- **The gateway is a first check, never the only one** (#20, #69). It verifies a JWT's signature and
  expiry before proxying anything — HTTP or WebSocket — but the Orchestrator still authenticates every
  request itself (sessions, API tokens, the second factor) and authorizes it per server. An API token
  is opaque to the gateway and passes through for the Orchestrator to judge; it is rate-limited by
  address, because an unverified token is a key the caller chose. The `x-user-id` header the gateway
  adds is stripped from what callers send, so it can only ever name a verified user.

A valid token establishes only *who* the caller is. What they may do is a separate concern — see
below.

**Planned:** the same JWT issued by FinVault and validated at the gateway (#20/#17), giving one
identity across the ecosystem. The provider seam in the Orchestrator's auth module exists so this
becomes a swap rather than a rewrite.

## Authorization — who may do what to a server (#175)

Authentication and authorization are kept strictly apart. A token says who is calling; it never says
what they may do. Access to a server is resolved **per request**, so revoking a share takes effect
immediately rather than whenever the holder's token happens to expire.

**Two kinds of role, deliberately not interchangeable:**

- **Platform role** — panel-wide standing. Administrators manage the node fleet and accounts, and are
  treated as owners of every server: they already control the hosts those containers run on, so
  pretending otherwise would be theatre rather than security.
- **Server role** — what one person may do to one server, from ownership, a direct share, or (later)
  a team. Where several grants apply, the strongest wins.

| Role | May |
|---|---|
| **viewer** | See the server, its logs and its resource usage |
| **operator** | The above, plus start / stop / restart, the console, and reading files |
| **admin** | The above, plus writing files, databases, backups, schedules, managing access, and editing the server's configuration (#220) |
| **owner** | The above, plus transferring (#230) and deleting the server |

### Platform permissions

What an account may do to the panel itself is a list of named permissions (`platform.ts`), and the code
asks for a permission, never a role name — "is an administrator" used to be written out by hand in a
dozen places, which is a dozen places to update for every new role and one place to forget.

| Role | Holds |
|---|---|
| **user** | `servers.create` — servers of their own, and whatever is shared with them |
| **observer** | `servers.all.view`, `nodes.view`, `nodes.stats`, `nodes.network`, `accounts.view`, `system.view`, node notifications — every server as its **viewer** (status, stats, logs, settings; never environment values, files, the console or the terminal, which can hold passwords), the nodes whole, the accounts and the System page. Changes nothing and cannot create or own a server: a transfer to one, or making someone who owns servers one, is refused |
| **admin**, **owner** | Every permission: all servers, nodes, the reverse proxy, accounts, platform roles (`roles.manage`), the System page, ports outside a node's range, exposing databases, node notifications, private webhooks, private registry logins (`registries.manage` to keep them, `registries.use` to attach one to a server), and (hosted) the provider's billing pages |

An API token may use the permissions that administer the installation (`nodes.*`, `proxy.*`,
`accounts.*`, `roles.manage`, `system.view`, `databases.expose`, `billing.admin`, `registries.manage`) only with the `admin`
scope (#228). A scope never adds what the account's role lacks.

**Node visibility is three permissions.** `nodes.view` opens the node pages (and who holds which port on a
node); `nodes.stats` adds a node's resource history and its disk use per server; `nodes.network` adds where
a machine is — its address, agent URL, connection and link state, and its proxy address. The last two only
add to `nodes.view`: a role cannot be given one without it, and a stored role that somehow holds one alone
is read as not holding it. Every account, whatever it holds, keeps the member view of the node list.

An account's role is kept as stored. A role that does not exist holds nothing — it is never read as
`user`.

Roles are rows of one table — the four built-ins, seeded by their migration, and any an administrator
makes. The orchestrator holds the table in memory and reads it again after every role change (and once
a minute, in case another process changed it), so a change applies on the next request. Owner and admin
hold every permission whatever their rows say, including permissions added by a later release; until
the table has been read, only the built-ins exist, so a custom role holds nothing rather than too much.

**Custom roles** (`roles.manage`, `platformRoles.ts`). An owner or admin — or a custom role given
`roles.manage` — makes roles from the same permissions. Owner and admin cannot be changed; observer and
user keep their names and cannot be deleted, but their permissions can change. The subset rule holds
here too: you put into a role only permissions you hold, and edit or delete only a role whose
permissions you all hold, so nobody makes a role stronger than their own. On the hosted edition the
default role — the one every customer signs up with — can never hold `accounts.*`, `roles.manage` or
`billing.admin`, checked by the API whatever the panel shows: the default role cannot be given them, and
a role that holds any of them cannot be made the default. Role changes run one at a time, each checked
against the table as the previous change left it, so two at once cannot together give the default role
what neither could alone. Deleting a role moves its accounts to a
replacement below admin in the same transaction, so no account is left pointing at a role that is gone.
Server roles stay fixed.

**The default role** is the one every new account gets: a hosted sign-up, and an account an
administrator makes without naming a role. It is `user` until changed, stored as a single row, so there
is always exactly one; the first-run owner is still made an owner. Changing it (`roles.manage`) follows
the subset rule — you make the default only a role whose permissions you all hold — and owner and admin
can never be it, so no sign-up is ever handed administration of the installation. The default role cannot be deleted
— the database refuses it too — until another role is made the default, and it is where a deleted
role's accounts go when no replacement is named.

**Rank — whose account you may touch** (`accountActionProblem`). The permissions say whether you manage
accounts; rank says whose. There may be several owners. An owner's account is changed only by that owner,
who may step down but never as the last owner; an admin's only by an owner; a user's by anyone who manages
accounts. Only an owner makes someone an admin or an owner, and nobody disables or deletes their own
account. Without this, any administrator an owner appointed could lock that owner out and take the
installation. Custom roles rank with user and observer, below admin.

**The subset rule.** You give a role, or touch an account that has one, only when you hold every
permission of that role yourself. A custom role that manages accounts therefore never reaches an account
stronger than its own, and never hands out a role that is. Owner and admin hold everything, so for them
only rank applies. A consequence worth knowing: an owner who forgets their password is let back in only by
the mailed reset (#344) — another owner cannot do it for them.

**Disabling an account** locks it out without deleting anything: its sessions end at once, and every way
in — the panel, API tokens, SFTP (checked again on each operation, so an open session ends too), the
terminal — refuses it. Its servers keep running and administrators still manage them; enabling it
restores everything, tokens included. Only someone who has the password is told the account is
disabled.

The role is read from the account on every request, never from the token: a token carries the role it
was signed with, and a demoted administrator must stop administering on their next request, not when
that token runs out.

### Environment values are for who may change them

A server's environment holds its secrets: generated database passwords, an app's SMTP password, API
keys. `GET /deployments/:id` used to send every value to anyone who could see the server, so sharing a
server with a **viewer** handed them all over. Values now go only to callers with `server.edit`; others
get the names (`envVars.ts`). An **operator** still has a shell in the container (`console.connect`)
and can read the environment there — that role is trusted with the running process, and hiding the
values from its API answers would only look like protection.

Values are stored as before, in the orchestrator's database. Which variables the panel masks
(`secretEnvKeys`) is a display choice so a value is not on screen by accident; it is not encryption. An
environment edit is logged by variable name only, never by value.

### How a node is reached is `nodes.network` only

`GET /nodes` is open to every signed-in account, because creating and resizing a server needs the
nodes' names, health and capacity. It used to return each node's whole record, so any account — a
hosted customer included — could read the fleet's internal addresses and agent URLs. Now everyone gets
the member view in `nodeView.ts`, which leaves out `ipAddress`, `agentUrl`, `connection`, `linked` and the
proxy fields; only `nodes.network` (with `nodes.view`, and for an API token the `admin` scope) adds them.
Owner, admin and observer hold it. Both lists are **allowlists**: a field added to the node record later
stays hidden from everyone until someone adds it to one on purpose. The Proxy tab (`proxy.view`) shows the
entry nodes' addresses on its own, since that is where DNS must point. A node's `gpus` were added on purpose: the model and how
busy each card is help choose where a server goes, like CPU and RAM. They come from the agent, which may
run on a machine of its own, so the orchestrator checks them before anyone sees them (`nodeGpus.ts`):
a bounded list, plain-text names, figures in range.

### Ownership can move (#230)

Ownership used to be fixed at creation, which orphaned servers whenever an owner left: `owner` is the
only role that may delete a server or manage its access, and nobody could ever hold it again. A
transfer moves the server to another account, optionally leaving the outgoing owner an explicit
lesser role, and is recorded on the audit trail.

- **Owner-level permission**, not admin. A server admin who could transfer could hand the server to
  themselves, which is exactly the escalation the role boundary exists to prevent.
- **The recipient must already have an account.** An invitation may wait for someone to sign up
  because it grants nothing meanwhile; a server whose owner is a pending invitation is the orphan
  again, with the mailbox holder as its only route back.
- **The outgoing owner can only step down.** Ownership is never a grant, so what they keep is a
  grantable role or nothing at all.
- A server whose owner account is already gone can still be rescued, which is the case the whole
  feature is for.

### Credential checks are rate limited (#225)

The API Gateway limits per IP, and the dashboard's nginx proxies `/api` straight to the Orchestrator,
around it — so login was unlimited against bcrypt hashes, whose work factor slows an attacker by a
constant rather than by enough.

Attempts are now measured per address **and** per account. Per-IP alone is defeated by a botnet
spreading one password list; per-account alone lets one machine work through a list of accounts. Only
failures count, and a success clears them, so someone signing in normally never meets the limit. A
lockout answers exactly the same `401` as a wrong password, for the same reason unknown accounts do:
a distinct reply would confirm the account is worth attacking.

### Sessions can be ended (#227)

A JWT is stateless. Before this, a token remained valid until it expired regardless of what happened
to the account behind it — changing a password did not sign other devices out, and "sign out" was a
client-side gesture that left the token working for anyone holding a copy.

Tokens now name a session row, which `requireAuth` verifies still exists. That costs one indexed read
per authenticated request and buys the ability to answer truthfully: sign out ends *this* session,
changing a password ends every *other* one, and a person can see where they are signed in and end any
of it. A token naming no session is refused outright, because an unrevocable token is what this
replaced.

The check lives in one place, `checkSessionToken` in `services/orchestrator/src/auth.ts`, and every
way in uses it — the HTTP middleware and the terminal's WebSocket handshake. The handshake used to
verify only the signature, so a session that had been signed out, ended from another device, or
cleared by a password change could still open a **root shell** until its token expired.

**How long a session lasts.** 12 hours, or 7 days when "Keep me signed in" is ticked at sign-in. The
length is fixed when the token is issued — use does not extend it — and the choice rides on the token,
so the fresh token 2FA enrolment hands back keeps it. A longer session is no harder to end: signing
out, a password change or reset, and "sign out everywhere" end it at once, as they end any other.
When a session is over, the API's `401` carries `code: "session_expired"` and the panel goes to its
login page; a wrong password on a form is a `401` without it and signs nobody out.

### Password reset by email (#344)

The other half of #226: somebody who forgot their password can have a link mailed to them, where the
installation can send mail (`SMTP_URL`) and knows its own public address (`PANEL_URL`). Without both,
the login page says to ask an administrator, who can reset it from the Accounts page.

- **The link is built from `PANEL_URL`, never from the request.** A reset link built from the `Host`
  header lets an attacker ask for a reset of *your* account with their own host, so the mail you
  receive — genuine, from this panel — carries your token to their site.
- **The response says nothing about the account.** Every request gets the same `202`, and the mail is
  sent after the response, so the time taken does not tell either.
- **The token is treated like an API token**: 256 random bits, only its SHA-256 digest stored, spent by
  the first accepted submission (an atomic claim, so two submissions of one link cannot both succeed),
  gone after 30 minutes, superseded by a newer request.
- **Requests are limited** per address and per client — 5 an hour — separately from the login limiter,
  so someone locked out of signing in can still ask, and one mailbox cannot be flooded.
- **A reset ends every session**, as an administrator's reset does: it is what you do when you think
  someone else has been in the account.
- **Two-factor stays on.** A mailbox is one factor; the next sign-in still asks for the code.

### Two-factor authentication (#229)

The panel hands out root shells inside containers and control over the Docker hosts behind them. A
password was the whole defence, and a password is the credential people reuse.

TOTP (RFC 6238) is implemented in `totp.ts` rather than taken as a dependency — it is HMAC-SHA1 over a
counter, Node already has the HMAC, and the RFC publishes the test vectors the implementation is
checked against. A dependency for forty lines is a dependency to keep current in an authentication
path.

- **Enrolment is two steps.** The secret is stored when enrolment starts and only *enabled* once the
  person produces a code from it, so an abandoned enrolment leaves the account exactly as it was
  rather than behind a code nobody ever scanned.
- **Recovery codes come with it**, ten of them, shown once and stored as digests. Each works exactly
  once. On a self-hosted panel there is no support desk and possibly no second administrator; without
  these, turning 2FA on is a way to lose your own machines to a broken phone.
- **Turning it off needs the password**, not just the session. A session is something someone else may
  be holding; requiring the password is what makes the factor more than decoration.
- **A code is accepted one step either side of now.** Phones drift and people type slowly; a zero
  window rejects codes that were correct when they were read, which teaches people to distrust it.

`REQUIRE_TOTP=true` makes it mandatory for the installation. That does **not** refuse the login of
someone who has not enrolled — doing so would lock out everyone, including the only administrator, the
moment the flag was switched on. They sign in and find every route but enrolment answering `403`, and
enrolment hands back a fresh token. The claim rides on the token rather than being looked up, because
it is a fact about *that login*: enrolling later must not retroactively bless a token minted before a
code was ever asked for. The terminal WebSocket checks it too, since a root shell is the last place to
honour such a token.

Two consequences worth stating plainly:

- **A missing code is answered differently from a wrong password.** That confirms the password was
  correct — unavoidable, since the person has to be told to reach for their phone, and only ever said
  to someone who already holds the password. A missing or wrong code still counts as a failed attempt
  against the login limiter (#225), so the code field is not an unlimited guessing surface.
- **"Remember this device" skips the code, never the password.** A browser that gave a TOTP code and
  ticked the box holds a random 256-bit secret in an **httpOnly, SameSite=Strict** cookie — no script
  on the page can read it, and no other site's request carries it; only its SHA-256 digest is stored,
  with the account, the browser's name, and when it ends. It counts for at most 7 days from when it was
  ticked (`TOTP_REMEMBER_DAYS` may only shorten that, and lowering it shortens devices already
  remembered; `0` turns it off), and is never renewed by use. Everything that says someone else may be
  in the account forgets **every** remembered device: a password change or reset, turning 2FA off,
  "sign out everywhere" — and using a recovery code, which is what you do when the phone is gone; the
  browser that used one is not remembered. A person sees and forgets their devices on the Account page.
  A failed or missing code still counts against the login limiter; a device belonging to another
  account is ignored. The cookie is `Secure` when the request reached the orchestrator over HTTPS as
  Express sees it (`TRUST_PROXY`).
- **API tokens are unaffected.** One was created by somebody who had already satisfied the
  requirement, and blocking them would take CI down the moment the flag flips without adding a factor
  any script could supply. A token cannot change how you sign in.

### API tokens (#228)

Everything required a JWT obtained by password login, so automating anything against the panel meant
putting a person's password in a script. That is the worst credential available: it opens the whole
account, it cannot be told apart from that person afterwards, and withdrawing it locks them out too.

An API token is a second kind of bearer credential, presented the same way and resolving to the same
account, with three properties the password did not have:

- **It is stored as a digest only.** The secret is returned once, at creation, and never again; a
  database that leaks yields nothing presentable. SHA-256 rather than bcrypt deliberately — the secret
  is 256 random bits, so there is nothing to brute-force, and a slow hash on every request would be a
  self-inflicted rate limit rather than a defence.
- **It can be narrowed below the account.** Reading is always allowed; changing anything needs
  `write`; and administering the panel needs `admin` on top of the account's platform role, because an
  administrator's deploy token should not also be able to create accounts.
- **It can be withdrawn on its own**, immediately, without touching the person's own access.

Two decisions in that scoping are worth stating, because both were the alternative to something
plausible and worse:

- **Scope is enforced by HTTP method, not by a table of paths.** A path table is a second description
  of the API that has to be kept in step with the first; the day it falls behind is the day a new
  route is silently unscoped, and only for token callers. Every route is on one side of the safe/unsafe
  line already, including routes nobody has written yet.
- **A token cannot mint tokens.** One that could would not really be revocable — withdraw it and its
  offspring keep working, which is the property the whole feature exists to provide.

The interactive terminal WebSocket does not accept them at all: it opens a root shell, its handshake
is a `GET`, and a script that needs to run a command has the exec route.

### Installing a node through NexusFleet (#522)

With `FLEET_RUNNER_URL` set, the New node form can install a machine through NexusFleet's runner, a
container next to the control plane with no published port. What crosses which line:

- **SSH:** the runner's own key, made at its first start in its volume. The panel shows the public half
  (`GET /nodes/install/ssh-key`); no private key goes through the panel.
- **A freshly installed machine** (optional): instead of pasting the key, the administrator types the
  password of the machine's user (and its sudo password when it differs). It goes from the browser to the
  orchestrator in the body of `POST /nodes/install`, and from there to the runner on the compose network.
  NexusFleet logs in once with it, adds its key and sets up sudo on the machine; after that only the key is
  used. The password is validated without being echoed, is in no answer, no log and no job, and is not
  stored anywhere (not in the database, not in sessionStorage).
- **The panel's API:** each job acts with an API token minted for the administrator who started it —
  scopes `write admin`, expiring after 20 minutes (longer for a job queued behind others: 15 minutes more per job ahead, at most 10 counted, #579 — the runner runs one at a time, and a token that expired in the queue failed the job), revoked as soon as the job is reported finished (and
  dropped at once if the runner never took the job). So everything the job changes is that person's in
  the audit trail, and the runner holds no standing credential. The token travels only in the body of
  the call to the runner, on the compose network; it is in no answer and no log. Starting a job needs a
  signed-in administrator: an API token cannot start one, because that would be a token minting a token.
- **The runner itself:** every route but `/health` needs `INTERNAL_API_TOKEN`, the same shared secret the
  agents check. The runner has the broker credentials and the internal token in its environment, as the
  orchestrator does, because the agents it installs need them.

**Gap:** the job-to-token map is in the orchestrator's memory. After an orchestrator restart a running
job's token is no longer revoked when the job ends; its 20-minute expiry ends it instead.

### Importing a host directory (#268)

Mounting an existing directory into a server is the most dangerous capability in the panel, because
the person who owns that server has a root shell inside the container. `/`, `/var/run/docker.sock`
or a home directory mounted in is the whole machine. It is therefore fenced in four ways:

- **Platform administrators only.** It never follows from a per-server role, however high.
- **Off by default.** A node imports nothing unless `IMPORT_ROOT` is set on that node.
- **The node decides.** Only the agent can see its own filesystem, so the orchestrator asks it; the
  agent checks again at container start rather than trusting an event that crossed a broker.
- **Resolved, then checked.** Containment is tested on the real path after symlink resolution, and by
  path segment rather than string prefix — `/srv/import-evil` is not inside `/srv/import`, and
  `/srv/import/escape -> /` passes any check performed before resolution.

Design decisions worth stating explicitly:

- **No access answers 404, not 403.** A 403 would confirm that a server exists, letting anyone walk
  identifiers to discover what other people run. The distinction is invisible to a legitimate user,
  who sees 404 either way. Once the caller may see a server at all, a 403 on a specific action is
  safe and used.
- **A share can never confer ownership.** Only the roles below owner are grantable, so a server
  admin cannot hand out — or grant themselves — the right to destroy the server and its backups.
- **The guard covers a whole route subtree**, so a route added later is protected by default; it only
  has to declare which permission it needs. Forgetting to declare one fails closed.
- **Sensitive reads are treated as management, not viewing** — database credentials and the list of
  who else has access are not visible to an operator.
- **The interactive terminal is authorized, not merely authenticated.** It opens a root shell inside
  the container, so it requires a live session (not just a validly signed token) and console access
  on that specific server (`authorizeTerminal` in `services/orchestrator/src/terminalAuth.ts`).
- **Billing follows the owner.** Usage accrues to whoever owns the server, never to the person who
  pressed Start.

### Invitations (#176)

A server can be shared with someone who has no account yet. That invitation is addressed to an email
and **grants nothing** until it is bound to a real account — it is claimed automatically when that
person registers or signs in with the address. Two consequences worth being explicit about:

- Holding an invited address is not the same as holding the account. Access is checked against the
  bound account, so an unclaimed invitation cannot be used by whoever happens to control the mailbox
  at some later point without also completing a sign-up.
- Changing someone's role never un-binds an accepted share, and revoking one takes effect on the very
  next request.

### Teams (#177)

A team shares every server attached to it with everyone in it. The rules that keep this from becoming
a way to lose control of a server:

- **A server is owned by a person, never by a team.** It is only *shared* to one, so ownership is
  never ambiguous and deleting a team **detaches** its servers rather than deleting them.
- **Only the team's owner changes membership**; anyone may remove themselves, which is how you leave.
- **Membership requires an existing account.** Unlike a per-server invitation, joining a team grants
  access to every server it holds, present and future — that should not sit waiting on an address
  nobody has claimed.
- **A server can only be attached to a team the caller belongs to**, so a server cannot be pushed onto
  strangers, and attaching it needs owner-level permission rather than day-to-day management rights.
- **The team's owner gets `admin` on every server in the team** — the owner has no membership row
  (they cannot join their own team), and used to be the one person in it with no access to servers
  others shared in. `admin`, never `owner`: sharing a server with a team must not let anyone else
  delete it or give it away. One helper (`teamStandingOn`) works this out for the guard, the server
  list and the terminal alike.
- **A team cannot confer ownership**, exactly as a direct share cannot. Where both a direct share and
  a team membership apply, the stronger of the two wins.
- A team the caller doesn't belong to reads as **404**, for the same reason a server does — otherwise
  team identifiers become a directory of who works with whom.

Since **#224** the team routes are authorized the same way the server routes are, rather than each
handler checking ownership for itself: a guard on the whole `/teams/:id` subtree resolves the caller's
standing once, and each route declares the permission it needs. The reason is the one that motivated
#175 — authorization repeated in sixty places is authorization that eventually gets omitted in one of
them, and nothing about the omission looks wrong at the call site.

A team has **no role ladder of its own**: you either own it or you are in it. The role stored on a
membership is a *server* role — what that member gets on the servers the team holds — and confers
nothing over the team itself. Two consequences fall out of the same distinction:

- **Leaving is not managing.** Removing someone else needs the owner; removing yourself never does.
- **A platform administrator gets nothing on a team**, unlike on a server. Administering the
  installation means reaching the hosts, and there is no operation on a team that an admin cannot
  already perform on the servers it holds. A team is a private grouping of people, not infrastructure.

### Container groups

A group is a way to run servers together, not a way to share them, so it carries **no permissions of
its own**. Acting on a group needs that server permission on **every** member — resolved per member by
the guard's own `resolveAccess`, as the bulk route does — and seeing it needs `server.view` on every
member; anything less answers **404**, so a group cannot be used to learn about a server you cannot
see. Every member has the group's owner as its owner and only the owner adds new servers to it, so a
group can never pull somebody else's server onto a network with yours. Sharing a whole group waits
for teams v2.

A member's **run options** (command, entrypoint, user, working directory, healthcheck) are a
`server.edit` change. They grant nothing beyond the image itself — no privileges, capabilities,
mounts or host networking — and they are checked twice, by the orchestrator and again by the agent
before Docker sees them (shared `runOptions.ts`), since they arrive at the agent over the broker.
The group network is a plain bridge per group, labelled with its group; the agent removes only a
network that carries that label.

## Service-to-service auth (#169)

The Node Agent's HTTP/WS surface drives Docker directly — `POST /exec/:id`, file writes, and a
`WS /terminal/:id` root shell — with the Docker socket mounted. It was previously **unauthenticated**,
described only as "internal, proxy-only". Nothing enforced that, and compose published its port to the
host, so anyone able to reach it had unauthenticated command execution in every container, bypassing the
Orchestrator's JWT entirely.

Now:

- Every internal route **and** the WebSocket upgrade require a shared secret (`x-internal-token`).
  `GET /health` stays open so probes work.
- Tokens are compared **constant-time** (SHA-256 then `timingSafeEqual`), so neither the token's
  contents nor its length leak through timing, and a length mismatch can't throw.
- The secret is `INTERNAL_API_TOKEN`, shared by the Orchestrator and Agent. It falls back to a
  well-known dev default (matching the existing `JWT_SECRET` convention) so local dev works with no
  setup; the Agent **logs a warning on startup when the default is in use**. Override it with a strong
  random value in any real deployment.
- "Internal" is now an enforced boundary rather than a convention, but it is still **defence in depth,
  not isolation**: don't publish the agent's port in production (the compose mapping is a dev
  convenience) and keep the agent on a private network.

**Remaining gap:** AMQP/HTTP hops are still plaintext on the private network; mTLS belongs with the
production hardening (#21).

### Rotating the internal token

The token can be changed without a window where the control plane and its agents disagree.
Receivers (the Node Agent, the Billing Bridge) accept **two** tokens while a rotation is under way:
`INTERNAL_API_TOKEN` and `INTERNAL_API_TOKEN_PREVIOUS`. Senders (the Orchestrator) only ever send the
current one, so the previous token can never leak out of a service that holds it.

1. Generate the new value (`openssl rand -hex 32`).
2. On every **agent** and the **billing bridge**: set `INTERNAL_API_TOKEN` to the new value and
   `INTERNAL_API_TOKEN_PREVIOUS` to the old one, then restart them. The Orchestrator still sends the
   old token, which they accept.
3. On the **Orchestrator**: set `INTERNAL_API_TOKEN` to the new value (the previous one is not
   needed there) and restart it. It now sends the new token.
4. Remove `INTERNAL_API_TOKEN_PREVIOUS` everywhere and restart the receivers. The old token stops
   working.

An empty `INTERNAL_API_TOKEN_PREVIOUS` — what the shipped `.env.example` files contain — accepts
nothing extra, and a previous token equal to the current one is ignored. Agents on a link (#416)
authenticate with their own per-node link token and are rotated by minting a new one.

### An agent token per node (#582)

**The problem.** Every agent accepted the one shared `INTERNAL_API_TOKEN`. Whoever took over one node read
it from that agent's environment and could call every other node's agent — files, exec, root shells.

**Where the shared token is used** (looked up before the change):

| Direction | What carries it | Checked by |
|---|---|---|
| Orchestrator → agent, HTTP | `agentFetch` (`x-internal-token`) — files, exec, backups, databases, pulls, proxy sync, SFTP, disk, migrations | the agent's `requireInternalToken` |
| Orchestrator → agent, WebSocket | the terminal dial in `index.ts` | the agent's `upgradeAuthorized` |
| Orchestrator → agent over an agent link | the same two, inside the link's streams | the agent, as above; the link itself has its own per-node link token (#416) |
| Agent → orchestrator | **nothing**: an agent only talks to the broker (heartbeats, reports) and opens its link with the link token | — |
| Orchestrator → Billing Bridge | `bridgeFetch` | the bridge (#372) |
| Orchestrator → NexusFleet's runner | `fleetRunner.ts`, as a bearer token | the runner (#522) |

So the token only ever flows from the control plane to an agent, and the other services keep using the shared
token unchanged.

**The change.** A node can have a token of its own:

- `POST /nodes/:id/agent-token` (`nodes.manage`) mints 256 random bits (`nxa_…`), answers it once and stores it
  sealed with `SECRETS_KEY` (`secretBox.ts`, associated data = the node id, so a sealed token copied to another
  node's row does not open). It cannot be a digest: the orchestrator has to send it. Without `SECRETS_KEY` the
  route answers `503` and every node keeps the shared token.
- The agent gets it as `AGENT_TOKEN` and then accepts **that token only**. The shared token, and a previous
  shared token mid-rotation, no longer open it.
- `agentFetch` and the terminal choose the token per call (`agentToken.ts`): an outbound node by its link host,
  a direct node by the origin of its agent URL. A node without its own token gets the shared token, so existing
  nodes and NexusFleet 1.0 work as before. A node **with** one is never sent the shared token: an address that
  such a node answers on but that two nodes share is refused rather than guessed, and a stored token this
  installation cannot open (another `SECRETS_KEY`) makes calls to that node fail until a new one is minted.
- Minting again rotates; `DELETE /nodes/:id/agent-token` goes back to the shared token; deleting the node
  forgets its token, so a node registered again under the same id starts without one.
- The open tokens live in the orchestrator's memory, loaded at start; a `SECRETS_KEY_PREVIOUS` rotation seals
  them again with the new key, as registry logins.

**What it does not change.**
- A rotation has a short gap: from the mint on, the orchestrator sends the new token, and the agent refuses it
  until it has been restarted with it. NexusFleet mints and reinstalls in one step.
- Whoever holds the orchestrator's `SECRETS_KEY` and database holds every node's token — as for registry logins.
- The broker is still shared: a node can still publish lifecycle reports about servers on other nodes and reads
  every node's commands (they are routed by event type, not by node).
- The agent URL a node advertises on its heartbeat decides where its token is sent, as it decided where the shared
  token went before.
### What an agent needs from the broker (#583)

Every agent connects with the same broker user today (`RABBITMQ_USER`). NexusFleet can give each node a user of
its own (its K35, option A) with `rabbitmqctl` inside the broker container. These are the facts it relies on;
they come from `shared/src/rabbitmq.ts`, `shared/src/heartbeat.ts` and `services/node-agent/src`.

**Where the broker is.** Container `nexusinfra-rabbitmq` in the development compose file and in both release
bundles (image `rabbitmq:3-management-alpine`, vhost `/`). The all-in-one image runs RabbitMQ inside its own
container (`rabbitmqctl` there, e.g. `docker exec <all-in-one container> rabbitmqctl …`), unless it was given
an external broker. Every user is created on vhost `/`.

**What an agent does on the broker** (node id `N`):

| Action | Resource |
|---|---|
| Declares (at every connect); refused, it only looks the two exchanges up (#603) | exchanges `finvault.events` (topic) and `finvault.events.dlx` (fanout), queue `finvault.events.dlq`, bound to the DLX |
| Declares and consumes | its own queue `nexusinfra.node-commands.N` (durable, dead-letters to `finvault.events.dlx`), bound to `finvault.events` with `infra.server.start.N`, `.stop.N`, `.kill.N`, `.restart.N`, `.update.N` (#604) |
| Tries to consume; refused, it goes on without | `nexusinfra.node-agent.N`, bound with the same keys without the node id: what an orchestrator from before #604 sends, to every agent |
| Publishes to `finvault.events` | `monitoring.heartbeat.node.N`, `monitoring.stats.node.N`, and `infra.server.started`, `.stopped`, `.crashed`, `.image-updated`, `.update-failed`, `.health`, `infra.node.inventory` — with `REPORT_KEYS=node` each followed by `.N` |

So with `REPORT_KEYS=node` everything an agent reads or sends has its node id in the queue name or the key.

**How the orchestrator uses it (#604).** An agent says in every heartbeat which of its keys carry the node id. A command
goes to `infra.server.start.N` when N's agent listens there, and to the old key for an older agent. A report is believed
only when it comes under the key of the node the server lives on: a report or pulse in another node's name is dropped with
a warning, and so is one under the old key for a node that reports under its own. `GET /config` lists `node-routing`
when the orchestrator does this. The Billing Bridge (hosted) reads the reports too and does not know which node a server
is on, so there the broker's topic permissions are the only check.

**The permissions that work** (`rabbitmqctl set_permissions -p / <user> <configure> <write> <read>`; escape
every regex character of the node id, e.g. a `.`), for an agent with `REPORT_KEYS=node`:

| | Regex | Why |
|---|---|---|
| configure | `^nexusinfra\.node-commands\.N$` | declaring its own queue, and nothing shared: whoever may declare an exchange may delete it |
| write | `^(nexusinfra\.node-commands\.N\|finvault\.events\|finvault\.events\.dlx)$` | publishing to `finvault.events`; binding a queue needs write on the queue; a queue with a dead-letter exchange needs write on `finvault.events.dlx` |
| read | `^(nexusinfra\.node-commands\.N\|finvault\.events)$` | binding reads the exchange; consuming reads its own queue |

(In the table `\|` is a plain `|` in the regex.) Topic permissions narrow the routing keys on `finvault.events`
(`rabbitmqctl set_topic_permissions -p / <user> finvault.events <write> <read>`):

| | Regex |
|---|---|
| write (publish) | `^(monitoring\.(heartbeat\|stats)\.node\.N\|infra\.server\.(started\|stopped\|crashed\|health\|image-updated\|update-failed)\.N\|infra\.node\.inventory\.N)$` |
| read (binding keys) | `^infra\.server\.(start\|stop\|kill\|restart\|update)\.N$` |

`scripts/ci-node-broker-user.sh` makes exactly this user, and CI checks on a real broker what it is refused.

An agent image from before #603 needs the shared names (`finvault\.events`, `finvault\.events\.dlx`, `finvault\.events\.dlq`)
in configure and write, `finvault\.events\.dlx` in read, its queue `nexusinfra.node-agent.N` in all three, and the keys
without the node id: refused a declaration, it never connects.

What that buys, and what not:

- **Revocable per node.** `rabbitmqctl delete_user` ends that node's access and closes its connections; the others
  keep theirs.
- **Its own commands only** (#604): another node's start command, with that server's environment, never reaches it.
- **Its own voice only:** it cannot publish commands, billing or payment events, or a heartbeat or report as another node.
- **Nothing shared to break** (#603): it cannot delete the shared exchanges or the dead-letter queue.
- **Not narrowed:** it may write to `finvault.events.dlx`, so it can fill the dead-letter queue. The queue
  `nexusinfra.node-agent.N` an earlier agent left keeps receiving the old keys; delete it once the node has a user of its own.
- Verify a new permission set in a lab before rolling it out: an agent that is refused a declaration loses its
  channel and retries every 1–30 s, which shows up as a node that never turns healthy.

### A CA per node (#608)

An agent behind TLS usually has a certificate of a private CA: NexusFleet makes one. The orchestrator could only trust
that through `NODE_EXTRA_CA_CERTS`: a file on the server, a restart, and from then on that CA counted for **every**
address the orchestrator calls.

A node can now carry the CA of its own agent (`PUT /nodes/:id/agent-ca`, `nodes.manage`):

- Calls to that node (`agentFetch` and the terminal) accept a certificate of that CA **and of no other**, public CAs
  included. The address in the certificate is checked as always.
- No other call changes: the CA is worth nothing for another node or for any other address.
- A CA certificate is public, so it is stored as it is. A body with a private key in it is refused.
- An expired CA is not loaded at start; calls to that node then fail until a new one is sent.
- A `http://` agent URL stays plain: the CA only says which certificate to believe.

`NODE_EXTRA_CA_CERTS` keeps working for nodes without a CA of their own.

### Agent links (#416)

A node behind NAT cannot be called, so its agent dials the control plane over one WebSocket and the
orchestrator's calls come back over it ([agent-link.md](agent-link.md)). That moves the most dangerous
traffic in the system — files and root shells — onto a connection that may cross the internet, so:

- **A credential per node, not the shared secret.** Any node holding `INTERNAL_API_TOKEN` could open a
  link claiming to be another node and be sent that node's files and shells. A link token is minted for
  one node id (`POST /nodes/:id/link-token`, platform administrators) and the handshake is accepted only
  when it matches the digest stored for the node id it names, compared in constant time. A leaked token
  exposes one node's link, never another's.
- **Only the digest is stored** (SHA-256; the token is 256 random bits, so a slow hash would protect
  nothing). The token is shown once, is never part of a node record, and rides in a handshake header,
  never a URL. Minting again rotates it and closes the node's current link.
- **`wss://` only.** The agent refuses a `ws://` link URL unless the host is loopback or
  `AGENT_LINK_ALLOW_INSECURE=true` is set for a lab. In clear text the link would carry the internal
  token and everything after it.
- **The agent opens nothing but its own API.** A stream is piped to `127.0.0.1:<PORT>` and nowhere else,
  and that API still checks `INTERNAL_API_TOKEN` on every request, exactly as when it is called directly.
  The orchestrator never accepts a stream opened by an agent.
- **A refusal says nothing.** An unknown node, a wrong token and a missing header all get the same `401`.
  The gateway's rate limit by address applies to the handshake.
- One link per node: a new one replaces the old, so a stale connection cannot linger beside a fresh one.

**Remaining gap:** the broker port is still needed and still plain AMQP unless you put TLS on it
(see Transport security).


### Agents behind TLS with a CA of your own (#581)

The orchestrator calls a direct node's `AGENT_URL` with Node's `fetch` (undici) and opens the terminal
with the `ws` client. Both accept `https://`/`wss://`, and both check the certificate against Node's
public CAs only — so an agent behind a TLS proxy with a certificate from your own CA (NexusFleet puts
Caddy with its own CA in front of each agent) was refused.

`NODE_EXTRA_CA_CERTS` is Node's own setting for that: a PEM file whose CAs are added to the trusted set
when the process starts. The compose files pass it through and mount `./certs` read-only at `/certs`;
unset, nothing changes. Every TLS connection the orchestrator makes uses the default trust store, so one
setting covers every agent call (`agentFetch`: files, backups, databases, the proxy sync, SFTP, image
pulls) and the terminal. Calls over an agent link are not TLS to the agent at all; the link's own `wss://`
goes the other way (agent → gateway) and is checked by the agent.

**What it costs.** The extra CA is trusted for **every** name the orchestrator connects to — registries,
webhooks, mail, Docker Hub — not only for agents. Whoever holds that CA's private key can impersonate
any of them to the orchestrator. Keep the key where the CA was made (NexusFleet's user folder), never in
`certs/` or on the control plane, and use a CA that signs nothing but agent certificates. Never use
`NODE_TLS_REJECT_UNAUTHORIZED=0` instead: it turns the check off for everything.

### Confirming an email address (#367)

In the hosted edition an account's address is more than a login name: a top-up's payment request is
sent to the FinVault account that has it. So a self-registered account must open a mailed link before
it can top up.

- The link is built from `PANEL_URL`, never the request's Host header, and the token is 256 random
  bits stored only as a digest — single-use, valid for 24 hours, superseded by asking again.
- Asking for the mail again is limited per account.
- It is enforced only when the installation has both `SMTP_URL` and `PANEL_URL`. `GET /config` says
  which (`emailVerification`), so the panel never asks for something the server cannot do.
- Confirming says the address reaches the account's owner. It is not a second factor and does not
  replace one.

### Naming another FinVault address for a top-up (#445)

Until #445 a top-up's request went only to the account's own, confirmed address. A customer may now
type the FinVault address to ask instead, because the two need not match — and a typed address may be
anybody's. What stands between that and a stranger paying somebody else's credit:

- The request is only a request: nothing moves until the FinVault account holder approves it.
- Its description names the NexusInfra account the credit is for, so the person asked can see it is
  not theirs.
- Only a confirmed account may send one (the gate above), and open requests are capped on both sides:
  three waiting top-ups per NexusInfra account, five open requests per FinVault address.
- FinVault does not say whether an address has an account there, so the field is no way to find out
  who banks at FinVault.
- A **QR-only** top-up sends no address at all, so it is not held to the confirmation: there is no
  inbox to protect. Whoever scans it pays it, from their own FinVault account, for the account named.

### The Billing Bridge (#372)

The Billing Bridge's routes name the account in the path (`/billing/:userId/...`) and believe it: the
Orchestrator is meant to be the only caller, and puts the signed-in user's id there. Nothing enforced
that either. Anyone able to reach the bridge's port could read any account's wallet and ledger, or start
a top-up — a payment request in somebody's FinVault account — for any user and any address.

- Every route except `/health` and `/metrics` now requires the same `INTERNAL_API_TOKEN`.
- The Orchestrator calls it only through `bridgeFetch`, which attaches the token.
- CORS is gone from the bridge; no browser talks to it.
- **A mismatched token is quiet.** The Orchestrator's billing checks fail open by design (a billing
  outage must not stop servers), so with different values on the two services quotas and credit are
  simply not enforced. The Orchestrator logs each check it could not make; the release bundle refuses
  to start without the variable, and a bundle test checks every compose file passes it to both.

## Container file management (#108)

- The Node Agent's file API operates **inside** the target container. Every path is normalised to a
  traversal-safe absolute form first, so `..` segments collapse and can never climb above the
  container root (they also never reach the host — operations run in the container's namespace).
- File operations are issued as **argv arrays**, never a shell string, so a crafted path can't inject
  a command; writes go through Docker's archive API rather than a shell redirect.
- The endpoints are **agent-internal** — token-guarded (#169) and reached via the Orchestrator's proxy,
  which gates them on a running deployment. User-facing authorisation rides on the same JWT as the rest
  of the API; per-server subuser scoping is a later slice (#112).

### Folder uploads (the site upload)

`PUT /deployments/:id/files/archive` unpacks a tar the browser built into one directory. It is checked
on the agent as it streams through to Docker (`archive.ts`), header by header, before any of an entry
reaches Docker:

- **Plain files and folders only.** Symlinks and hard links are refused — a link is a way to write
  somewhere else with the next entry — as are devices, fifos and extended (PAX/GNU) headers, since a PAX
  header can rename the entry after it past the check.
- **Inside the target.** An absolute name, a `..` segment, a backslash or a control character is
  refused. Docker's own extraction is confined to the container; this keeps it to the directory named.
- **Owner and mode are not the uploader's.** Every header is rewritten: files `0644` (`0755` if they
  were executable), folders `0755` — no setuid/setgid/sticky — and owned by the uid/gid the
  orchestrator names from the catalogue (the image's web user, inside its web root only) or root.
  A uid the browser wrote is never used.
- **Capped while streaming**: `MAX_ARCHIVE_BYTES` (256 MB) and `MAX_ARCHIVE_ENTRIES` (10 000) on the
  agent, the byte cap also on the orchestrator. Nothing is held whole on the way.
- A refused entry stops the upload there; what was unpacked before it stays, and with *Clear the web
  root first* the directory was emptied before the first entry. Needs `file.write`, like any upload.

### SFTP (#235)

SFTP is a second way in to the same files, so it is held to the same rules rather than given its own:

- **The same credentials.** An account password, or an API token. A password is one factor, so an
  account with two-factor sign-in — or any account while `REQUIRE_TOTP` is on — is refused a password
  here and uses a token, which it could only have minted from a session that passed the second
  factor. A token must belong to the account the user name names.
- **The same permissions.** Logging in needs `file.read` on the server; every change needs `file.write`
  *and* a credential allowed to write (a password, or a token with the `write` scope). Both are checked
  on every operation, not once at login: revoking a share ends an open session's access on its next
  request.
- **The same budget.** Failed logins count against the panel's per-address and per-account limiter
  (#225). Two doors to one password with two budgets would double what a guesser gets.
- **The same answer for every refusal** — wrong password, unknown server, no access — so the prompt does
  not confirm which guess was right.
- **A file door, nothing else.** No shell, no exec, no forwarding. Paths go to the agent's file API,
  which normalises and contains them exactly as it does for the panel. `REMOVE` refuses a directory and
  `RMDIR` a non-empty one, because the agent's delete is recursive and SFTP clients rely on neither
  being.
- **A stable host key.** Generated on first start (ed25519), written `0600` to `SFTP_HOST_KEY_PATH` on
  the data volume. A key that changes on every upgrade trains people to accept the warning that would
  one day be real.
- **Bounded memory.** An upload is held until the handle closes (64 MB at most, the HTTP upload's cap)
  and a download is read whole (the agent's `MAX_DOWNLOAD_BYTES`, 256 MB). A write that fails part way
  leaves the old file as it was: the close that follows reports the failure instead of uploading the
  fragment that did arrive.

## Managed databases (#109)

- A database is provisioned as its **own engine container** with credentials the Orchestrator
  generates; the agent’s database endpoint is internal (token-guarded, #169) and engine-whitelisted.
- **Reachable from its own server only (#490).** It joins a private Docker network it shares with its
  server (`nexusinfra-srv-<id>`) and publishes no port. It used to publish one on every interface of
  the host, so the whole LAN — and the internet wherever the port was forwarded — could reach it.
  Exposing it on a port as well is for platform administrators (`canExposeDatabases`), and only on
  the one address the node names (`DATABASE_EXPOSE_ADDRESS`); a node without one refuses.
- **The app's login is not root.** MySQL/MariaDB get a random root password from the image
  (`*_RANDOM_ROOT_PASSWORD`) that nobody is given; it used to be the app's password.
- Its container and volume are named after the server's id as well as the database: the name came
  from the server's name alone, and starting a container removes whatever holds its name, so a second
  server with the same name replaced the first one's database. The agent's delete removes database
  containers only — it used to stop any container id it was given.
- Databases made before #490 keep running as they were; the panel flags them.
- **Known gap:** the generated database password is currently stored in plaintext in the Orchestrator's
  database. It should be encrypted at rest (the `FINVAULT_MESSAGE_KEY` primitives already exist) or
  vaulted before production — tracked with the auth/secrets hardening (#21).

## Host ports outside a node's range (#520)

A node's port range is the administrator's say over which host ports servers may publish. Only a
**platform administrator** may step outside it (`allowPortsOutsideRange`, checked in the API — a
server owner or a per-server role gets `403`, whatever the panel shows), only for explicit ports
(`auto` stays inside), and never onto a port another server or container already holds. Each such
port is written to the server's activity with who allowed it, so an exception can be found later.

## The built-in reverse proxy

- **One Traefik per node, run by the agent, with as little as Traefik can have.** No Docker socket,
  no API or dashboard, no Docker provider; it runs as `nobody` with every capability dropped,
  `no-new-privileges` and a read-only filesystem, on unprivileged ports inside the container. The
  agent writes its routes into a file on a named volume — the only way to change what it does. It
  never talks to the orchestrator, so no node holds a credential for the control plane. (A hand-built
  Traefik with `api.insecure` and the socket mounted is an open dashboard on the LAN and root on the host.)
- **Cluster-wide, with the entry nodes as the only way in.** An entry node sends a domain whose server
  runs elsewhere to that node's proxy, on its forwarding port, over the LAN, in plain HTTP. That port
  answers **only the entry nodes' addresses** (an `ipAllowList` on the connection's source address), and
  only for the domains of servers on its own node — so it is no way around an entry node's LAN-only
  check, which happens there. `X-Forwarded-For` is trusted on the forwarding port from the entry nodes
  only, so a server sees its visitor's address and nobody else can set it. Which **entry port** a
  forwarded request came in on travels in `X-Nexusinfra-Entry`: the entry node *sets* it (a client's own
  value is replaced), the receiving node routes on it — one domain may go to different servers on
  different entry ports — and removes it before the server sees it. Only the entry nodes' addresses get
  through that port at all, so nobody else can choose another route with it. The traffic between nodes is
  not encrypted: the same as the agents' own traffic, a LAN you control is assumed. A node's address is
  never taken from a heartbeat: it is an administrator's override, else the IP in the agent URL the
  administrator gave, else what the node's agent reports over the authenticated internal API (checked
  as a plain address; loopback and link-local refused). Two nodes cannot share a typed address. A
  detected address is never stored — it is asked again on every sync, so a stale one cannot linger.
- **Finding the machine's address:** the agent in a container on a bridge network sees only its
  container's address, so it starts a helper from **its own image** (nothing pulled) on the host's
  network: user `nobody`, no capabilities, `no-new-privileges`, read-only, no mounts, 64 MiB, labelled
  `nexusinfra.probe`, removed after. It only opens a UDP socket towards a documentation address
  (`192.0.2.1`), which sends nothing, and prints the source address the route picks. Only on demand —
  a node without a proxy never starts one — and kept for 4 minutes.
- **Minecraft by domain** runs in a container of its own (`nexusinfra-games`) from the agent's image, with
  none of its environment, no Docker socket, user `nobody`, no capabilities and a read-only root. It reads the
  first packet only (2 KiB and 5 s at most) and passes bytes along after that. LAN only is checked on the
  connection's own address. Between nodes a PROXY line says the entry node checked it; that line is believed
  from the entry nodes' addresses only, and such a connection is never forwarded again.
- **A routed server shares a network with Traefik and nothing else** (`nexusinfra-proxy-<id>`): not
  the server's database network, where Traefik would reach the database, and not one network for every
  routed server, where they would reach each other (checked against real Docker).
- **Who may add a domain:** platform administrators only, for now — a domain is a name on the
  internet, and delegating zones belongs to custom roles later. A domain is unique on the platform.
  It is checked strictly (lower-case ASCII labels, no wildcard, no address) by the orchestrator and
  again by the agent, because it is written into a Traefik rule between backticks: a looser check
  is a way to write a rule of one's own. A lookalike Unicode name has to be entered as `xn--`.
- **LAN only is by the connection's source address at the entry node**, never `X-Forwarded-For`. It relies on Docker
  keeping the client's address on a published port, which it does with its default iptables NAT.
  With `userland-proxy` forced or rootless Docker every client arrives as the Docker gateway — an
  address inside the private ranges — and LAN only would let everyone through. IPv6 visitors always arrive
  that way, so the proxy's ports are published on IPv4 only. New routes are LAN only
  unless an administrator unticks it.
- **Headers that alias Traefik's** (`X_Forwarded_For` for `X-Forwarded-For`) are dropped
  (`aliasHeadersStrategy=delete`): PHP, nginx and CGI read them as the real one, so a client could
  spoof what Traefik sets.
- Traefik waits 10 s to reach a server and 600 s for its headers; by default it waited forever, and a
  request to a server whose network had just gone never ended.
- **Known gap:** HTTPS answers with Traefik's self-signed certificate. Certificates (Let's Encrypt over
  HTTP and over Cloudflare DNS) are the next step.

## Backups (#110)

- A backup is a tar the agent writes under an **opaque, filesystem-safe ref** (validated so a crafted
  ref can't traverse out of the backup directory); the agent's backup endpoint is internal
  (token-guarded, #169).
- Tars live on the **node that made them**; the Orchestrator stores only metadata, not the blob.
- **Off-site (#232)** is optional and configured per node (`BACKUP_S3_*`, see images.md). The
  credentials live in the agent's environment only — never in the database or on the wire to the
  panel — and should be scoped to the one bucket/prefix. Requests are signed with AWS SigV4
  (`s3.ts`, checked against AWS's published example and byte-for-byte against botocore). A failed
  upload is recorded on the backup rather than hidden, so "copied off-site" in the panel is a claim
  that was checked. Tars are uploaded as-is: encrypt at the bucket (SSE) if the data warrants it.
- **Download** streams through the Orchestrator behind `backup.manage`, so a backup's contents reach
  exactly the people who could have restored it.

## Subusers (#112)

- The subuser API manages **who may access a server** (by email) and their role, and **enforces it**
  since #175: every `/deployments/:id/*` route resolves the caller's role on that specific server and
  answers `404` when they have none. (This paragraph previously said enforcement was still to come; it
  was left behind by #175 and is corrected here.)

## Transport security (#245)

**The stack speaks plain HTTP and terminates no TLS itself.** The login carrying a password, every
JWT after it, and the WebSocket that opens a root shell in a container all travel in the clear.

That is a deliberate division of labour rather than an oversight — certificate renewal, HSTS and
cipher selection belong to a reverse proxy, and every host already has one it prefers — but it makes
one rule absolute: **do not expose this stack without a proxy in front of it.** On a LAN you control
the risk is yours to take; across any network you do not, an observer has the session.
[deployment.md](deployment.md#putting-it-behind-tls-245) has working Caddy and nginx configurations,
which ports to publish and which never to, and the `TRUST_PROXY` setting that keeps per-IP rate
limiting meaningful once every request arrives from the proxy's address.

## Notifications (#236)

- **Webhooks cannot reach the private network** unless a platform administrator made them. A webhook
  is the orchestrator making a request on someone's behalf; without this, any account could aim it
  at the node agents, a database, or the cloud metadata endpoint (`169.254.169.254`). Loopback,
  RFC 1918, link-local, CGNAT, multicast and IPv6 ULA/link-local are refused, including IPv4-mapped
  IPv6. The check runs at creation (for a clear error) **and at connect time**, as the HTTP client's
  DNS lookup — so a name that resolves publicly when saved and privately when used (DNS rebinding)
  is still refused.
- **Every webhook body is signed**: `X-NexusInfra-Signature: sha256=<HMAC-SHA256(secret, body)>`,
  with a per-channel secret shown once at creation. The secret is stored in plain form, because
  signing needs it; it grants nothing but the ability to forge notifications to that one receiver.
  `X-NexusInfra-Delivery` stays the same across retries, so a receiver can drop duplicates.
- **Email goes only to the account's own address.** A panel that mailed any address on request would
  be a spam relay behind a login page.
- Channels live under `/me` and are the caller's own; another account's channel answers 404.

## Known gaps (foundation phase)

- No auth on Control Room HTTP endpoints yet (localhost/dev only) — gated by the gateway later.
- No TLS on AMQP; assumed same-host/private-network broker in dev.
