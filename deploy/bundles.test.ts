// The release bundles, checked against the two grammars they have to satisfy.
//
// For most people the bundle *is* the product: they never clone this repo, they
// download an archive and run `docker compose up`. Nothing tested that until
// both editions shipped unable to start (#291, #292), so these assertions are
// deliberately about the failures we actually had rather than about YAML in
// general.

import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

const DEPLOY = dirname(fileURLToPath(import.meta.url));
const ROOT = join(DEPLOY, '..');

const COMPOSE_FILES = [
  join(ROOT, 'docker-compose.yml'),
  join(DEPLOY, 'community', 'docker-compose.yml'),
  join(DEPLOY, 'hosted', 'docker-compose.yml'),
];

/** Docker's own rule for a container name. An image reference is not this. */
const CONTAINER_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;

function containerNamesIn(file: string): string[] {
  return [...readFileSync(file, 'utf8').matchAll(/^\s*container_name:\s*(\S+)/gm)].map((m) => m[1]);
}

// The development compose builds every image from source. The edition is
// baked into each image at build time (#189), and a service whose stamp and
// NEXUS_EDITION disagree refuses to start — so a build that is not handed the
// edition is a community image, and `NEXUS_EDITION=hosted docker compose up
// --build` used to start a stack in which every service exited at once.
describe('the development compose file', () => {
  it('builds every image for the edition NEXUS_EDITION names', () => {
    const compose = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
    // A `migrate` target only applies migrations and carries no edition stamp (#192).
    const builds = [...compose.matchAll(/^ {2}([a-z-]+):\n((?: {4}.*\n|\n)+)/gm)]
      .filter(([, , body]) => /^ {4}build:/m.test(body) && !/^ {6}target: migrate$/m.test(body));
    expect(builds.length).toBeGreaterThan(0);
    for (const [, service, body] of builds) {
      expect(body, `${service} is built without its edition`).toMatch(/^ {6}args:\n {8}NEXUS_EDITION: \$\{NEXUS_EDITION:-community\}$/m);
    }
  });
});

// docker-compose.finvault.yml runs this stack on FinVault's broker. A service
// the overlay forgets keeps talking to a broker that is not started, and its
// events never reach FinVault — which is the failure the overlay exists to end.
describe('the FinVault overlay', () => {
  it('moves every service that uses the broker onto FinVault\'s, and stops starting our own', () => {
    const base = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
    const overlay = readFileSync(join(ROOT, 'docker-compose.finvault.yml'), 'utf8').replace(/\r\n/g, '\n');
    const blockOf = (compose: string, service: string) =>
      compose.match(new RegExp(`^ {2}${service}:\\n((?: {4}.*\\n|\\n)+)`, 'm'))?.[1] ?? '';
    const usesBroker = [...base.matchAll(/^ {2}([a-z-]+):\n((?: {4}.*\n|\n)+)/gm)]
      .filter(([, , body]) => body.includes('RABBITMQ_URL='))
      .map(([, service]) => service);
    expect(usesBroker.length).toBeGreaterThan(0);
    for (const service of usesBroker) {
      const block = blockOf(overlay, service);
      expect(block, `${service} still uses NexusInfra's own broker`).toMatch(/environment: \*finvault-broker/);
      expect(block, `${service} still waits for NexusInfra's own broker`).toMatch(/depends_on: !(reset|override)/);
    }
    expect(blockOf(overlay, 'rabbitmq')).toMatch(/profiles:/);
    // Dropping our broker must not drop the migrations: a service that waits on
    // its migrate job still does, or it starts on an unmigrated database (#192).
    for (const [, service, body] of base.matchAll(/^ {2}([a-z-]+):\n((?: {4}.*\n|\n)+)/gm)) {
      for (const [, job] of body.matchAll(/^ {6}([a-z-]+-migrate):$/gm)) {
        expect(blockOf(overlay, service), `${service} no longer waits for ${job}`).toMatch(new RegExp(`${job}:\\n {8}condition: service_completed_successfully`));
      }
    }
    expect(overlay).toMatch(/RABBITMQ_URL: amqp:\/\/guest:guest@host\.docker\.internal:5672/);
  });

  it('builds every image as hosted, the only edition with billing', () => {
    const base = readFileSync(join(ROOT, 'docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
    const overlay = readFileSync(join(ROOT, 'docker-compose.finvault.yml'), 'utf8').replace(/\r\n/g, '\n');
    const built = [...base.matchAll(/^ {2}([a-z-]+):\n((?: {4}.*\n|\n)+)/gm)]
      .filter(([, , body]) => /^ {4}build:/m.test(body) && !/^ {6}target: migrate$/m.test(body))
      .map(([, service]) => service);
    expect(built.length).toBeGreaterThan(0);
    for (const service of built) {
      expect(overlay, `${service} is not built as hosted`).toMatch(new RegExp(`^ {2}${service}:\\n {4}build: \\{ args: \\*hosted-build \\}`, 'm'));
    }
  });
});

describe('the release bundles', () => {
  it.each(COMPOSE_FILES)('gives every service a Docker-valid container name: %s', (file) => {
    // #291: the bundles borrowed the slash from the nested *image* repository
    // (#200), which is valid there and invalid here. Every service but rabbitmq
    // failed to create, so the stack never came up at all.
    const names = containerNamesIn(file);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toMatch(CONTAINER_NAME);
  });

  it.each(COMPOSE_FILES)('names each container once: %s', (file) => {
    const names = containerNamesIn(file);
    expect(new Set(names).size).toBe(names.length);
  });

  // #391: compose passes only what it lists. Every variable below was added
  // after the bundles were written and documented in docs/images.md, and none
  // reached its service — setting SMTP_URL in a bundle's .env did nothing.
  const FORWARDED: Record<string, string[]> = {
    orchestrator: ['SMTP_URL', 'SMTP_FROM', 'PANEL_URL', 'TRUST_PROXY', 'REQUIRE_TOTP', 'MAX_UPLOAD_BYTES', 'FLEET_RUNNER_URL'],
    'node-agent': [
      'BACKUP_S3_BUCKET', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_SECRET_ACCESS_KEY', 'BACKUP_S3_ENDPOINT',
      'BACKUP_S3_REGION', 'BACKUP_S3_PREFIX', 'BACKUP_S3_PATH_STYLE', 'MAX_UPLOAD_BYTES',
    ],
  };
  it.each(COMPOSE_FILES)('forwards the optional settings from .env to the services that read them: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    for (const [service, vars] of Object.entries(FORWARDED)) {
      const block = compose.match(new RegExp(`^ {2}${service}:\\n((?: {4}.*\\n|\\n)+)`, 'm'))?.[1];
      expect(block, `could not read the ${service} service block`).toBeTruthy();
      for (const name of vars) {
        expect(block, `${service} does not receive ${name}`).toMatch(new RegExp(`^\\s*- ${name}=\\$\\{${name}:-`, 'm'));
      }
    }
  });

  // #392: the bundles published control-room on 0.0.0.0:9000 — which nothing
  // outside needs, and which Portainer and MinIO already hold on a typical
  // self-hosting box, so `up` failed before the panel started — and the
  // orchestrator's API on every interface, against docs/deployment.md.
  it.each(COMPOSE_FILES.slice(1))('publishes only what is meant to be reached: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const block = (service: string) => compose.match(new RegExp(`^ {2}${service}:\\n((?: {4}.*\\n|\\n)+)`, 'm'))?.[1] ?? '';
    expect(block('control-room')).not.toMatch(/^\s*ports:/m);
    expect(block('node-agent')).not.toMatch(/^\s*ports:/m);
    expect(block('orchestrator')).toMatch(/'127\.0\.0\.1:\$\{ORCHESTRATOR_PORT:-9200\}:9200'/);
  });

  // Stored registry logins are encrypted with SECRETS_KEY (community only). The
  // bundle passes it on, optional so an existing .env still starts; the
  // installer generates it because the example has the line to fill in.
  it('passes SECRETS_KEY to the community orchestrator, and the installers fill it in', () => {
    const compose = readFileSync(join(DEPLOY, 'community', 'docker-compose.yml'), 'utf8').replace(/\r\n/g, '\n');
    const block = compose.match(/^ {2}orchestrator:\n((?: {4}.*\n|\n)+)/m)?.[1] ?? '';
    expect(block).toContain('- SECRETS_KEY=${SECRETS_KEY:-}');
    expect(block).toContain('- SECRETS_KEY_PREVIOUS=${SECRETS_KEY_PREVIOUS:-}');
    expect(readFileSync(join(DEPLOY, 'community', '.env.example'), 'utf8')).toMatch(/^SECRETS_KEY=$/m);
    expect(readFileSync(join(DEPLOY, 'install.sh'), 'utf8')).toContain('set_var SECRETS_KEY "$(random_secret)"');
    expect(readFileSync(join(DEPLOY, 'install.ps1'), 'utf8')).toContain("Set-Var $env_ 'SECRETS_KEY' (New-Secret)");
    expect(readFileSync(join(ROOT, 'allinone', 'root', 'usr', 'local', 'bin', 'nexusinfra-init'), 'utf8')).toContain('echo "SECRETS_KEY=$SECRETS_KEY"');
  });

  // #582: a node's own agent token is sealed with SECRETS_KEY in both editions,
  // so every compose file passes it to the orchestrator.
  it.each(COMPOSE_FILES)('passes SECRETS_KEY to the orchestrator for node agent tokens: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const block = compose.match(/^ {2}orchestrator:\n((?: {4}.*\n|\n)+)/m)?.[1] ?? '';
    expect(block).toContain('- SECRETS_KEY=${SECRETS_KEY:-}');
  });

  // #409: a node agent on another machine has to reach the broker, and neither
  // bundle published it, so "Adding a machine" (docs/images.md) needed an edited
  // compose file. The broker is published through two variables, on loopback
  // unless the operator says otherwise — other machines only when asked for.
  it.each(COMPOSE_FILES.slice(1))('publishes the broker on loopback unless BROKER_BIND says otherwise: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const block = compose.match(/^ {2}rabbitmq:\n((?: {4}.*\n|\n)+)/m)?.[1] ?? '';
    const published = [...block.matchAll(/^\s*- '([^']+)'/gm)].map((m) => m[1]);
    expect(published).toEqual(['${BROKER_BIND:-127.0.0.1}:${BROKER_PORT:-5672}:5672']);
    // The management UI stays unpublished: nothing on another machine needs it.
    expect(block).not.toContain('15672');
  });

  // #410: the installers generated every secret but the broker's, so a fresh
  // install ran on guest/guest — which RabbitMQ refuses from any other machine,
  // so no agent elsewhere could ever connect. The example lists the two values
  // commented out, so each installer has to write them itself, with a random password.
  it.each([
    ['install.sh', /^\s*printf .*RABBITMQ_USER=nexusinfra.*RABBITMQ_PASS=%s.*"\$\(random_secret\)" >> \.env/m],
    ['install.ps1', /^\s*\$env_ \+= .*RABBITMQ_USER=nexusinfra.*RABBITMQ_PASS=\$\(New-Secret\)/m],
  ])('%s generates the broker credentials', (installer, line) => {
    const script = readFileSync(join(DEPLOY, installer), 'utf8').replace(/\r\n/g, '\n');
    expect(script).toMatch(line);
  });

  // #414: the bundles keep the broker on 127.0.0.1 unless BROKER_BIND is set,
  // but nothing asked for it, so a setup with agents on other machines was only
  // finished after editing .env by hand. Each installer asks, accepts only an
  // IPv4 address (blank keeps the default), and appends it to the new .env.
  it.each([
    ['install.sh', /read -rp "[^"]*broker[^"]*" BROKER_BIND/i, 'is_ipv4 "$BROKER_BIND"', `printf 'BROKER_BIND=%s\\n' "$BROKER_BIND" >> .env`],
    ['install.ps1', /\$brokerBind = Read-Host '[^']*broker[^']*'/i, 'Test-IPv4 $brokerBind', '$env_ += "BROKER_BIND=$brokerBind"'],
  ])('%s asks where to publish the broker', (installer, question, check, write) => {
    const script = readFileSync(join(DEPLOY, installer), 'utf8').replace(/\r\n/g, '\n');
    expect(script).toMatch(question);
    expect(script).toContain(check);
    expect(script).toContain(write);
  });

  // Docker's default json-file log has no size limit, so a chatty service fills
  // the disk and rewrites it for as long as it runs. One capped anchor, used by
  // every service — a service added later without it fails here.
  it.each(COMPOSE_FILES)('caps every service’s log: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const anchor = compose.match(/^x-logging: &logging\n((?: {2}.*\n)+)/m)?.[1];
    expect(anchor, 'no x-logging anchor').toBeTruthy();
    expect(anchor).toMatch(/^ {2}driver: json-file$/m);
    expect(anchor).toMatch(/^ {4}max-size: '10m'$/m);
    expect(anchor).toMatch(/^ {4}max-file: '3'$/m);

    const services = compose.match(/^services:\n([\s\S]*?)(?=^\S)/m)?.[1] ?? '';
    const names = [...services.matchAll(/^ {2}([a-z][a-z0-9-]*):$/gm)].map((m) => m[1]);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      const block = compose.match(new RegExp(`^ {2}${name}:\\n((?: {4}.*\\n|\\n)+)`, 'm'))?.[1] ?? '';
      expect(block, `${name} has no capped log`).toMatch(/^ {4}logging: \*logging$/m);
    }
  });

  // #522: NexusFleet's runner installs nodes for the panel. Opt-in (profile
  // `fleet`), never published — it holds an SSH key that opens new machines —
  // and handed exactly the variables its contract names (NexusFleet's
  // docs/panel-integration.md).
  it.each(COMPOSE_FILES.slice(1))('offers NexusFleet’s runner behind the fleet profile, unpublished: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const block = compose.match(/^ {2}nexusfleet-runner:\n((?: {4}.*\n|\n)+)/m)?.[1] ?? '';
    expect(block, 'no nexusfleet-runner service').toBeTruthy();
    expect(block).toMatch(/^ {4}profiles: \[fleet\]$/m);
    expect(block).toMatch(/^ {4}image: \$\{NEXUSFLEET_RUNNER_IMAGE:-ghcr\.io\/tombomeke-studios\/nexusfleet\/runner:dev\}$/m);
    expect(block).not.toMatch(/^\s*ports:/m);
    for (const name of ['INTERNAL_API_TOKEN', 'NEXUSFLEET_PANEL_URL', 'NEXUSFLEET_BROKER_HOST', 'BROKER_PORT', 'RABBITMQ_USER', 'RABBITMQ_PASS']) {
      expect(block, `the runner does not receive ${name}`).toMatch(new RegExp(`^\\s*- ${name}=`, 'm'));
    }
    expect(block).toContain('NEXUSFLEET_BROKER_HOST=${NEXUSFLEET_BROKER_HOST:-${BROKER_BIND:-}}');
    // Its SSH key lives in a named volume, so a recreated runner keeps the key
    // every machine was told to trust.
    expect(block).toMatch(/^\s*- nexusfleet_data:\/data$/m);
    expect(compose).toMatch(/^volumes:\n(?: {2}.*\n)*? {2}nexusfleet_data:$/m);
  });

  // #581 (NexusFleet K34): an agent behind a TLS proxy with a certificate from a
  // CA of your own (NexusFleet makes one) is refused, because Node trusts only
  // its public CAs. The orchestrator gets an optional CA through Node's own
  // NODE_EXTRA_CA_CERTS and a read-only certs folder; unset changes nothing.
  it.each(COMPOSE_FILES)('lets the orchestrator trust an extra CA, read-only and optional: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const block = compose.match(/^ {2}orchestrator:\n((?: {4}.*\n|\n)+)/m)?.[1] ?? '';
    expect(block).toMatch(/^\s*- NODE_EXTRA_CA_CERTS=\$\{NODE_EXTRA_CA_CERTS:-\}$/m);
    expect(block).toMatch(/^\s*- \$\{EXTRA_CA_CERTS_DIR:-\.\/certs\}:\/certs:ro$/m);
  });

  // The folder ships with each bundle, so the mount never makes Docker create
  // an empty root-owned directory in its place.
  it.each(['community', 'hosted'])('ships the certs folder and documents the CA in .env.example: %s', (edition) => {
    expect(readFileSync(join(DEPLOY, edition, 'certs', 'README.md'), 'utf8')).toContain('NODE_EXTRA_CA_CERTS=/certs/');
    expect(readFileSync(join(DEPLOY, edition, '.env.example'), 'utf8')).toMatch(/^# NODE_EXTRA_CA_CERTS=\/certs\/[a-z-]+\.pem$/m);
  });

  it('ships a billing-bridge in the hosted bundle and not in the community one', () => {
    const hosted = readFileSync(join(DEPLOY, 'hosted', 'docker-compose.yml'), 'utf8');
    const community = readFileSync(join(DEPLOY, 'community', 'docker-compose.yml'), 'utf8');
    expect(hosted).toContain('billing-bridge');
    expect(community).not.toContain('billing-bridge');
  });
});

describe('service images', () => {
  // Every Dockerfile's final stage, so the ENV check below looks at what the
  // image actually runs with rather than what the builder saw.
  function runtimeStage(file: string): string {
    const text = readFileSync(file, 'utf8');
    const stages = text.split(/^FROM /m);
    return stages[stages.length - 1];
  }

  const dockerfiles = readdirSync(join(ROOT, 'services'))
    .map((service) => join(ROOT, 'services', service, 'Dockerfile'))
    .concat(join(ROOT, 'dashboard', 'Dockerfile'), join(ROOT, 'allinone', 'Dockerfile'));

  // #372: the bridge serves only callers holding the internal token. A compose
  // file that gives the token to the Orchestrator and not to the bridge leaves
  // the bridge on the built-in default — every call answers 401 and billing is
  // quietly not enforced (the checks fail open).
  it.each(COMPOSE_FILES)('gives the billing bridge the internal token wherever it runs: %s', (file) => {
    // Line endings are the checkout's business; normalised so the match means the same everywhere.
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (!/^ {2}billing-bridge:/m.test(compose)) return; // the community bundle has no billing bridge
    const service = compose.match(/^ {2}billing-bridge:\n((?: {4}.*\n|\n)+)/m)?.[1];
    expect(service, 'could not read the billing-bridge service block').toBeTruthy();
    expect(service).toMatch(/INTERNAL_API_TOKEN=/);
  });

  // #357: both bundles mounted a volume for the agent's backups and neither set
  // BACKUP_DIR, so nothing was ever written to it — backups lived in the
  // container and went with it on every upgrade. The image now names the
  // directory; a compose file has to mount a named volume exactly there.
  it.each(COMPOSE_FILES)('keeps the node agent’s backups on a named volume, where the image writes them: %s', (file) => {
    const dockerfile = readFileSync(join(ROOT, 'services', 'node-agent', 'Dockerfile'), 'utf8');
    const backupDir = dockerfile.match(/^ENV BACKUP_DIR=(\S+)/m)?.[1];
    expect(backupDir, 'the node-agent image must set BACKUP_DIR').toBeTruthy();
    expect(dockerfile).toContain(`VOLUME ["${backupDir}"]`);

    const compose = readFileSync(file, 'utf8');
    const mount = compose.match(new RegExp(`^\\s*-\\s*([a-z_]+):${backupDir}\\s*$`, 'm'));
    expect(mount, `no named volume mounted at ${backupDir}`).toBeTruthy();
    expect(compose).toMatch(new RegExp(`^  ${mount![1]}:`, 'm'));
    // Overriding the directory in a compose file would point the agent away from the mount again.
    expect(compose).not.toMatch(/BACKUP_DIR=/);
  });

  // #382: the agent asks game servers for their status on their published host
  // port. Inside the agent's container 127.0.0.1 is the container itself, so on
  // Linux every server would read "offline" without this mapping — and nothing
  // else would fail to say why.
  it.each(COMPOSE_FILES)('lets the node agent reach the host’s published ports: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const service = compose.match(/^ {2}node-agent:\n((?: {4}.*\n|\n)+)/m)?.[1];
    expect(service, 'could not read the node-agent service block').toBeTruthy();
    expect(service).toContain('host.docker.internal:host-gateway');
  });

  // #192: the services with a database no longer migrate at start — their
  // runtime image leaves the Prisma CLI out — and refuse to run until the
  // database is migrated. So every compose file has to run the `migrate` image
  // first, against the same database and the same volume, or the stack never
  // comes up. And the runtime must not quietly start migrating again, which
  // would need the CLI back in it.
  const DATABASE_SERVICES = ['orchestrator', 'billing-bridge'];

  it.each(COMPOSE_FILES)('migrates each database before its service starts: %s', (file) => {
    const compose = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const block = (service: string) => compose.match(new RegExp(`^ {2}${service}:\\n((?: {4}.*\\n|\\n)+)`, 'm'))?.[1];
    for (const service of DATABASE_SERVICES) {
      const runtime = block(service);
      if (!runtime) continue; // the community bundle has no billing bridge
      const migrate = block(`${service}-migrate`);
      expect(migrate, `${service} has no ${service}-migrate service`).toBeTruthy();
      expect(runtime).toMatch(new RegExp(`^ {6}${service}-migrate:\\n {8}condition: service_completed_successfully$`, 'm'));
      const setting = (text: string, pattern: RegExp) => text.match(pattern)?.[1];
      const url = /^\s*- DATABASE_URL=(\S+)$/m;
      const volume = /^\s*- ([a-z_]+):\/data$/m;
      expect(setting(migrate!, url), `${service}-migrate migrates a different database`).toBe(setting(runtime, url));
      expect(setting(migrate!, volume), `${service}-migrate mounts a different volume`).toBe(setting(runtime, volume));
    }
  });

  it.each(DATABASE_SERVICES)('ships a migrate target and a runtime that does not migrate: %s', (service) => {
    const dockerfile = readFileSync(join(ROOT, 'services', service, 'Dockerfile'), 'utf8');
    expect(dockerfile).toMatch(/^FROM \S+ AS migrate$/m);
    const runtime = runtimeStage(join(ROOT, 'services', service, 'Dockerfile'));
    expect(runtime).toContain('COPY --from=pruned');
    expect(runtime).not.toMatch(/db:deploy|migrate deploy/);
  });

  it.each(dockerfiles)('stamps its edition instead of baking NEXUS_EDITION in: %s', (file) => {
    // #292: billing-bridge set `ENV NEXUS_EDITION=community` in its runtime
    // stage. In the hosted image that contradicted the stamp, so the guard in
    // shared/src/edition.ts stopped it on every start — and hosted is the only
    // edition that service is built for. The stamp is the single source; a
    // baked-in variable can only ever disagree with it.
    const stage = runtimeStage(file);
    expect(stage).toContain('/etc/nexusinfra/edition');
    expect(stage).not.toMatch(/^ENV NEXUS_EDITION/m);
  });
});

describe('the panel’s nginx', () => {
  const CONFIGS = [join(ROOT, 'dashboard', 'nginx.conf'), join(ROOT, 'allinone', 'nginx.conf')];

  // #389: nginx's default request limit is 1 MB, and neither config set one, so
  // every upload larger than that — a plugin JAR, a world zip — was refused by
  // nginx before the orchestrator, whose own limit is MAX_UPLOAD_BYTES, saw it.
  it.each(CONFIGS)('leaves the upload limit to the orchestrator: %s', (file) => {
    const conf = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const api = conf.match(/location \/api\/ \{([\s\S]*?)\n {2}\}/)?.[1];
    expect(api, 'could not read the /api/ location').toBeTruthy();
    expect(api).toMatch(/^\s*client_max_body_size 0;/m);
  });

  // #401: the login limiter keys on the caller's address. The all-in-one's
  // nginx did not pass it on, so every request came from 127.0.0.1 and one
  // person's typos locked everybody out.
  it.each(CONFIGS)('tells the orchestrator who is calling: %s', (file) => {
    const conf = readFileSync(file, 'utf8');
    expect(conf).toMatch(/proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;/);
  });

  it.each(COMPOSE_FILES.slice(1))('believes the dashboard’s nginx about the caller by default: %s', (file) => {
    expect(readFileSync(file, 'utf8')).toMatch(/- TRUST_PROXY=\$\{TRUST_PROXY:-1\}/);
  });

  it('has the all-in-one trust its own nginx', () => {
    const init = readFileSync(join(ROOT, 'allinone', 'root', 'usr', 'local', 'bin', 'nexusinfra-init'), 'utf8');
    expect(init).toMatch(/TRUST_PROXY=\$\{TRUST_PROXY:-1\}/);
  });

  // #403: a host name in a plain proxy_pass is resolved once, at start. After
  // `docker compose up -d` recreated the orchestrator on a new address, the
  // whole panel answered 502 until the dashboard was restarted too.
  it('resolves the orchestrator per request, through Docker’s DNS', () => {
    const conf = readFileSync(join(ROOT, 'dashboard', 'nginx.conf'), 'utf8');
    expect(conf).toMatch(/^\s*resolver 127\.0\.0\.11\b/m);
    expect(conf).toMatch(/^\s*proxy_pass \$orchestrator;/m);
    expect(conf).toMatch(/^\s*rewrite \^\/api\(\/\.\*\)\$ \$1 break;/m);
  });

  // GPU monitoring is opt-in: the device request makes Docker refuse to start
  // the agent on a machine without the NVIDIA toolkit, so it lives in an
  // override that .env switches on — and asks only for what nvidia-smi needs.
  const GPU_LINE = 'COMPOSE_FILE=docker-compose.yml:docker-compose.gpu.yml';
  it.each(['community', 'hosted'])('ships the GPU override, for the node agent only and read-only: %s', (edition) => {
    const gpu = readFileSync(join(DEPLOY, edition, 'docker-compose.gpu.yml'), 'utf8').replace(/\r\n/g, '\n');
    const services = [...gpu.matchAll(/^ {2}(\S+):$/gm)].map((m) => m[1]);
    expect(services).toEqual(['node-agent']);
    expect(gpu).toMatch(/^ +- driver: nvidia$/m);
    expect(gpu).toMatch(/^ +capabilities: \[utility\]$/m);
    expect(readFileSync(join(DEPLOY, edition, 'docker-compose.yml'), 'utf8')).not.toMatch(/nvidia/);
    expect(readFileSync(join(DEPLOY, edition, '.env.example'), 'utf8')).toContain(`# ${GPU_LINE}`);
  });

  it('has the installer switch the GPU override on with the same line', () => {
    expect(readFileSync(join(DEPLOY, 'install.sh'), 'utf8')).toContain(`GPU_LINE="${GPU_LINE}"`);
  });
});
