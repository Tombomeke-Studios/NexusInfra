import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { useOutsideRangeOverride } from '../components/PortRangeOverride';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  addServerRoute,
  getProxyOverview,
  createDeployment,
  listApps,
  listNodes,
  listGroups,
  listEggs,
  getPlacement,
  imageTags,
  variableApplies,
  type AppEntry,
  type CreateDeploymentInput,
  type DatabaseEngine,
  type NodeView,
  type ServerGroup,
  type Egg,
  type EggVariable,
} from '../api';
import { IconPlus } from '../components/Icons';
import { EnvEditor } from '../components/EnvEditor';
import { envRowProblems, rowsToEnv, type EnvRow } from '../envFile';
import { useProxyAdmin } from '../components/ProxyCards';
import { normalizeDomain, syncProblem } from '../proxyView';
import { useToast } from '../components/Toast';
import { InfoHint } from '../components/InfoHint';
import { LimitField } from '../components/LimitField';
import { parsePathList } from '../format';
import { parseStartAfterText, SERVICE_NAME, suggestServiceName } from '../groupView';
import { VersionSelect } from '../components/VersionSelect';
import { getDeploymentDefaults } from '../prefs';
import { parseMemoryMb, jvmOverheadMb, derivedHeapMb, formatHeapMb } from '../memory';
import { PlanPanel } from '../components/PlanPanel';
import { BILLING_INCLUDED } from '../buildEdition';
import { useEdition } from '../edition';
import { WizardFrame } from '../components/wizard/WizardFrame';
import { ImagePicker } from '../components/wizard/ImagePicker';
import { RegistryLoginSelect, useRegistryLogins } from '../components/RegistryLoginSelect';
import { DOCKER_HUB, loginsFor, registryHostOf } from '../registryLogins';
import { AppLogo } from '../components/wizard/AppLogo';
import { HardwarePreview } from '../components/wizard/HardwarePreview';
import { SiteFilesField } from '../components/SiteUpload';
import { phpPlaceholder, setPendingUpload, siteSummary, type SiteFiles } from '../siteUpload';
import {
  formatCores,
  formatMemory,
  hostPortProblem,
  isAutoPort,
  looksLikeImage,
  shortImageName,
  SIZE_IDS,
  SIZE_LABELS,
  supportNote,
  WIZARD_STEPS,
  type DeploymentKind,
  type SizeId,
} from '../wizard';

// New Deployment, as a wizard: Type → Source → Settings → Resources → Review.
// Games come from the egg catalogue (#231), websites and apps from the app
// catalogue (`GET /apps`) or any image. Everything is still persisted with the
// server config (#106), the limits enforced at start (#107), and a pinned node
// honoured or refused, never silently overruled (#254).
interface Row {
  key: string;
  value: string;
}
const rowsToRecord = (rows: Row[]) => {
  const out: Record<string, string> = {};
  for (const r of rows) if (r.key.trim()) out[r.key.trim()] = r.value.trim();
  return out;
};
const limitColor = (v: number) => (v >= 85 ? 'var(--color-danger)' : v >= 65 ? 'var(--color-warning)' : 'var(--color-primary)');

const ENGINES: { id: DatabaseEngine; name: string; logo: string }[] = [
  { id: 'mariadb', name: 'MariaDB', logo: 'mariadb' },
  { id: 'mysql', name: 'MySQL', logo: 'mysql' },
  { id: 'postgres', name: 'PostgreSQL', logo: 'postgresql' },
];
const engineInfo = (id: DatabaseEngine) => ENGINES.find((e) => e.id === id)!;

/**
 * A copy without one key — used to *omit* the heap, which is what asks the API to
 * derive it from the memory limit (#308).
 *
 * Omitted, not blanked: the egg reads an empty value as "use my default", which
 * is the fixed `2G` this replaced.
 */
function withoutKey(values: Record<string, string>, key: string): Record<string, string> {
  const copy = { ...values };
  delete copy[key];
  return copy;
}

export function NewDeployment() {
  // Seed the wizard from the user's saved defaults (#124); each choice stays editable.
  const defaults = getDeploymentDefaults();
  const { isHosted } = useEdition();
  const [step, setStep] = useState(0);
  const [stepError, setStepError] = useState<string | null>(null);
  const [kind, setKind] = useState<DeploymentKind>(defaults.type);
  const [name, setName] = useState('');

  // ── Games (eggs) ──
  const [eggs, setEggs] = useState<Egg[]>([]);
  const [eggId, setEggId] = useState('');
  // Answers keyed by variable; a key absent here means "use the egg's default",
  // which is also how the API reads it.
  const [eggValues, setEggValues] = useState<Record<string, string>>({});
  // The heap is a consequence of the memory limit, not a second setting for the
  // same RAM (#308). Ticking this takes it back, and only then is a value sent —
  // an absent one is what tells the API to derive.
  const [ownHeap, setOwnHeap] = useState(false);
  // Importing an existing directory (#268) — platform admins only; the node checks
  // the path and refuses anything outside its import root.
  const [dataPath, setDataPath] = useState('');

  // ── Websites and apps (the app catalogue) ──
  const [apps, setApps] = useState<AppEntry[]>([]);
  const [siteId, setSiteId] = useState('php-site');
  const [pickedAppId, setPickedAppId] = useState<string | null>(null);
  const [customImage, setCustomImage] = useState('');
  // The private registry login an image from "Add another image" is pulled with.
  const [customLoginId, setCustomLoginId] = useState<string | null>(null);
  // The registry logins this account may attach (null: none, or not allowed); offered for an image typed in the search too.
  const registryLogins = useRegistryLogins();
  // An image found on Docker Hub: its name and, once asked, the tags to offer
  // (null while asking; empty when Docker Hub did not answer, so it is typed).
  const [hubImage, setHubImage] = useState<{ name: string; tags: string[] | null } | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  // What the picker opens on: the search, or the form for an image from any registry.
  const [pickerMode, setPickerMode] = useState<'browse' | 'other'>('browse');
  const openPicker = (mode: 'browse' | 'other') => {
    setPickerMode(mode);
    setPickerOpen(true);
  };
  // The tag chosen per app, so switching back and forth keeps a choice.
  const [tags, setTags] = useState<Record<string, string>>({});
  const [withDatabase, setWithDatabase] = useState(false);
  // The site's own files, sent once the new server runs (siteUpload.ts). The web
  // root is emptied first unless unticked: a fresh one holds only the image's sample page.
  const [siteFiles, setSiteFiles] = useState<SiteFiles | null>(null);
  const [clearWebRoot, setClearWebRoot] = useState(true);
  const [engine, setEngine] = useState<DatabaseEngine>('mariadb');
  const [hostPort, setHostPort] = useState('auto');
  // With a proxy running, a website or app is reached by a domain and publishes
  // no port, unless a port is asked for.
  const proxyAdmin = useProxyAdmin();
  const [proxy, setProxy] = useState<Awaited<ReturnType<typeof getProxyOverview>> | null>(null);
  const [reach, setReach] = useState<'domain' | 'port' | null>(null);
  const [domain, setDomain] = useState('');
  const [lanOnly, setLanOnly] = useState(true);
  useEffect(() => {
    if (!proxyAdmin) return;
    getProxyOverview()
      .then((p) => setProxy(Array.isArray(p?.nodes) && Array.isArray(p?.routes) ? p : null))
      .catch(() => {});
  }, [proxyAdmin]);

  // ── Any image ──
  const [ports, setPorts] = useState<Row[]>([{ key: '', value: '' }]);
  const [envRows, setEnvRows] = useState<EnvRow[]>([]);
  // Directories an application keeps across restarts (#324). An egg knows its
  // own; an arbitrary image does not, unless it declares a VOLUME.
  const [persist, setPersist] = useState('');

  // ── Resources ──
  // Which node automatic placement would land on, as the orchestrator sees it.
  const [autoNodeId, setAutoNodeId] = useState<string | null>(null);
  const [nodes, setNodes] = useState<NodeView[]>([]);
  const [placement, setPlacement] = useState('auto');
  const [choosingNode, setChoosingNode] = useState(false);
  // Add to a container group (`/new?group=<id>` from a group's page): the
  // group's node is the server's node, and it gets a hostname in the group.
  const [params] = useSearchParams();
  const [groups, setGroups] = useState<ServerGroup[]>([]);
  const [groupId, setGroupId] = useState(params.get('group') ?? '');
  const [serviceName, setServiceName] = useState<string | null>(null);
  const [startAfterText, setStartAfterText] = useState('');
  // A size preset sets the limits in cores and MB; Custom shows the controls.
  const [size, setSize] = useState<SizeId | 'custom'>(defaults.size);
  const preset = defaults.size !== 'custom' ? defaults.sizes[defaults.size] : null;
  const [cpu, setCpu] = useState(defaults.cpu);
  const [ram, setRam] = useState(defaults.ram);
  // Set the limits in whichever unit you are actually thinking in (#275). Nobody
  // decides "37% of the box"; they decide "6 GB" or "2 cores".
  const [ramUnit, setRamUnit] = useState<'percent' | 'mb'>(preset ? 'mb' : 'percent');
  const [cpuUnit, setCpuUnit] = useState<'percent' | 'cores'>(preset ? 'cores' : 'percent');
  const [ramMb, setRamMb] = useState(preset?.ramMb ?? 2048);
  const [cpuCores, setCpuCores] = useState(preset?.cores ?? 2);
  const [swap, setSwap] = useState(defaults.swap);
  const [io, setIo] = useState<string>(defaults.io);
  const [restart, setRestart] = useState<string>(defaults.restart);
  const [oom, setOom] = useState(defaults.oom);

  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const navigate = useNavigate();
  const { toast } = useToast();
  const outsideRange = useOutsideRangeOverride();

  useEffect(() => {
    listNodes()
      .then(setNodes)
      .catch(() => {});
    // Which node automatic placement would choose, from the orchestrator (#309).
    getPlacement()
      .then((p) => setAutoNodeId(p.nodeId))
      .catch(() => {});
    listEggs()
      .then((list) => {
        setEggs(list);
        setEggId((current) => current || list[0]?.id || '');
      })
      .catch(() => {});
    listApps()
      .then((list) => setApps(Array.isArray(list) ? list : []))
      .catch(() => {});
    // Only groups this account may add to; an orchestrator without groups answers 404.
    listGroups()
      .then((list) => setGroups(Array.isArray(list) ? list.filter((g) => g.allowed?.edit) : []))
      .catch(() => {});
  }, []);

  const egg = eggs.find((e) => e.id === eggId) ?? null;
  const group = groups.find((g) => g.id === groupId) ?? null;
  // Suggested from the name until one is typed.
  const hostname = serviceName ?? suggestServiceName(name);
  const setEggValue = (key: string, value: string) => setEggValues((prev) => ({ ...prev, [key]: value }));
  /** Which egg variable is the JVM heap, when this egg has one (#308). */
  const heapVariable = egg?.memoryVariable;

  /**
   * Every answer with its default filled in — what a condition is evaluated
   * against, and what the API will build from (#311). Reading straight from
   * `eggValues` would hide a variable until its controlling one was touched.
   */
  const answeredEggValues: Record<string, string> = {};
  for (const v of egg?.variables ?? []) answeredEggValues[v.key] = eggValues[v.key] ?? v.default;

  const sites = apps.filter((a) => a.kind === 'website');
  // The catalogue entry this server is made from, when it is one.
  const entry: AppEntry | null =
    kind === 'website' ? sites.find((s) => s.id === siteId) ?? null : kind === 'app' && pickedAppId ? apps.find((a) => a.id === pickedAppId) ?? null : null;
  const tag = entry ? tags[entry.id] ?? entry.defaultTag ?? entry.versions[0]?.tag ?? '' : '';
  const needsDatabase = Boolean(entry?.database?.required);
  const usesDatabase = Boolean(entry?.database) && (needsDatabase || withDatabase);
  // An engine the chosen app can use: the one picked if it can, else its first.
  const chosenEngine = entry?.database ? (entry.database.engines.includes(engine) ? engine : entry.database.engines[0]) : engine;
  const customImageChosen = kind === 'app' && !pickedAppId && customImage !== '';
  const hubTag = hubImage && customImage.startsWith(`${hubImage.name}:`) ? customImage.slice(hubImage.name.length + 1) : '';

  const chooseSize = (id: SizeId | 'custom') => {
    setSize(id);
    if (id === 'custom') return;
    const p = defaults.sizes[id];
    setCpuUnit('cores');
    setCpuCores(p.cores);
    setRamUnit('mb');
    setRamMb(p.ramMb);
  };

  const submit = async (allowPortsOutsideRange = false): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      let source: CreateDeploymentInput;
      if (kind === 'game' && egg) {
        // An egg decides its own image and environment server-side (#231).
        source = {
          name,
          eggId: egg.id,
          // Sending no heap is what asks the API to derive one from the limit
          // (#308); sending one is how an override survives.
          eggValues: heapVariable && !ownHeap ? withoutKey(eggValues, heapVariable) : eggValues,
          ...(byDomain ? { hostPort: 'none' as const } : { ports: rowsToRecord(ports) }),
          ...(dataPath.trim() ? { dataPath: dataPath.trim() } : {}),
        };
      } else if (entry) {
        // A catalogue entry decides its image, port and data directories
        // server-side, like an egg; the wizard sends which one and the choices.
        const port = hostPort.trim().toLowerCase();
        source = {
          name,
          appId: entry.id,
          ...(tag ? { appVersion: tag } : {}),
          hostPort: byDomain ? 'none' : port === '' || port === 'auto' ? 'auto' : Number(port),
          ...(usesDatabase ? { database: { engine: chosenEngine } } : {}),
        };
      } else {
        source = {
          name,
          dockerImage: customImage,
          ports: rowsToRecord(ports),
          ...rowsToEnv(envRows),
          type: 'app',
          persistPaths: parsePathList(persist),
          ...(customLoginId && !hubImage ? { registryCredentialId: customLoginId } : {}),
        };
      }
      const startAfter = parseStartAfterText(startAfterText);
      const created = await createDeployment({
        ...source,
        // 'auto' means "you pick"; anything else is a deliberate pin the API honours (#254).
        // A group member goes on the group's node.
        nodeId: group ? group.nodeId : placement === 'auto' ? undefined : placement,
        ...(group ? { groupId: group.id, serviceName: hostname, startAfter: 'entries' in startAfter ? startAfter.entries : [] } : {}),
        ...(allowPortsOutsideRange ? { allowPortsOutsideRange } : {}),
        autoRestart: restart !== 'no',
        resourceLimits: {
          // Send whichever unit was chosen; the absolute one wins server-side, so
          // sending both would only be ambiguous.
          ...(cpuUnit === 'cores' ? { cpuCores } : { cpuPercent: cpu }),
          ...(ramUnit === 'mb' ? { ramMb } : { ramPercent: ram }),
          swapPercent: swap,
          ioPriority: io as 'low' | 'normal' | 'high',
          restartPolicy: restart as 'no' | 'on-failure' | 'always',
          oomKill: oom,
        },
      } as CreateDeploymentInput);
      if (byDomain) {
        // The server exists by now, so a domain that fails is said and finished
        // on its own page; creating again would make a second server.
        try {
          // A Minecraft server on the game router's port; a website on :80 HTTP and :443 HTTPS.
          const entries = minecraft
            ? [{ entryPort: 25565, protocol: 'minecraft' as const }]
            : [
                { entryPort: 80, protocol: 'http' as const },
                { entryPort: 443, protocol: 'https' as const },
              ];
          let problem: string | null = null;
          for (const e of entries) problem = syncProblem((await addServerRoute(created.id, { domain, containerPort: domainPort, lanOnly, ...e })).sync) ?? problem;
          if (problem) toast(problem, 'error', 'Domains');
        } catch (err) {
          toast(`${name} was made, but not its domain: ${err instanceof Error ? err.message : 'unknown error'}. Add one on its Settings tab, to port ${domainPort}.`, 'error', 'Domains');
          navigate(`/servers/${created.id}`);
          return;
        }
      }
      // Files go up once it runs, from its own page. An empty PHP site gets a page
      // saying where its files go, rather than a 403.
      const webRoot = entry?.webRoot?.path;
      const upload = webRoot && siteFiles ? { site: siteFiles, webRoot, clear: clearWebRoot } : webRoot && entry?.id === 'php-site' ? { site: phpPlaceholder(webRoot), webRoot, clear: false } : null;
      toast(`Deploying ${name}`, 'success');
      if (upload) {
        setPendingUpload(created.id, upload);
        navigate(`/servers/${created.id}`);
        return;
      }
      navigate(group ? `/groups/${group.id}` : '/servers');
    } catch (err) {
      // A port outside the node's range: an administrator may continue anyway (#520).
      const answer = await outsideRange(err);
      if (answer.retry) return submit(true);
      setError(answer.message ?? 'Failed to create deployment');
    } finally {
      setBusy(false);
    }
  };

  /** What stops this step from being left forwards, in words. */
  const problemAt = (s: number): string | null => {
    if (s === 1) {
      if (kind === 'game' && !egg) return 'Pick a game first.';
      if (kind === 'website' && !entry) return 'The website kinds have not loaded yet.';
      if (kind === 'app' && !entry && !customImageChosen) return 'Choose an image first.';
      if (customImageChosen && hubImage && !looksLikeImage(customImage)) return 'Choose a tag for the image.';
    }
    if (s === 2) {
      if (!name.trim()) return 'Give it a name.';
      if (group && !SERVICE_NAME.test(hostname)) return 'Its hostname in the group: lower-case letters, digits and dashes.';
      if (group) {
        const order = parseStartAfterText(startAfterText);
        if ('error' in order) return order.error;
      }
      if (customImageChosen && Object.keys(envRowProblems(envRows)).length > 0) return 'Fix the environment variables marked in red.';
      if (byDomain) {
        const wanted = normalizeDomain(domain);
        if (!wanted) return 'Give it a domain, or choose a port instead.';
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(wanted)) return 'A domain looks like shop.example.com.';
        // The ports it would take: :25565 for Minecraft, :80 and :443 for a website.
        const ports = minecraft ? [25565] : [80, 443];
        const taken = proxy!.routes.find((r) => r.domain === wanted && ports.includes(r.entryPort));
        if (taken) return `${wanted} already goes to ${taken.serverName ?? 'another server'} on :${taken.entryPort}.`;
      } else if (entry) {
        const problem = hostPortProblem(hostPort);
        if (problem) return problem;
        // Caught here rather than by the create at the very end.
        if (noPortRange && isAutoPort(hostPort)) return `${target!.name} has no port range to take a free port from. Type a port, or give the node a range.`;
      }
    }
    return null;
  };

  const go = (next: number) => {
    setStepError(null);
    setStep(Math.max(0, Math.min(WIZARD_STEPS.length - 1, next)));
  };
  const onNext = () => {
    const problem = problemAt(step);
    if (problem) return setStepError(problem);
    go(step + 1);
  };
  // Editing from the review jumps straight there; nothing in between needs re-checking.
  const edit = (s: number) => go(s);

  // Which node this will land on. Asked of the orchestrator rather than worked
  // out here (#309): with two or more nodes a figure worked out here could be
  // about a machine the server was never going to land on.
  const target = group ? nodes.find((n) => n.id === group.nodeId) : placement === 'auto' ? nodes.find((n) => n.id === autoNodeId) : nodes.find((n) => n.id === placement);
  // `null` is a node with no range; `undefined` is a node whose range this
  // account is not shown, which the create will judge.
  const noPortRange = target != null && target.portRangeStart === null;
  // A node's port range may leave out a game's standard port; the API then picks one.
  const standardPort = Number(Object.keys(egg?.ports ?? {})[0]);
  const standardPortAllowed = target?.portRangeStart == null || target.portRangeEnd == null || (standardPort >= target.portRangeStart && standardPort <= target.portRangeEnd);
  // A domain is offered where one would answer: an entry node exists, and the
  // node this lands on has a proxy. A database does not speak HTTP.
  const proxyReady = Boolean(proxy?.nodes.some((n) => n.role === 'entry')) && proxy?.nodes.find((n) => n.id === target?.id)?.role !== 'off';
  // Of the games only Minecraft Java says which name was typed.
  const minecraft = kind === 'game' && egg?.query?.protocol === 'minecraft';
  const domainPort = minecraft ? Number(egg!.query!.port) : (entry?.port ?? 0);
  const domainOffered = proxyReady && (minecraft || (entry != null && entry.category !== 'database'));
  const gameBlocked = minecraft ? (proxy?.nodes.map((n) => (n.id === target?.id || n.role === 'entry' ? n.gameBlocked : null)).find(Boolean) ?? null) : null;
  const byDomain = domainOffered && (reach ?? (gameBlocked ? 'port' : 'domain')) === 'domain';

  // The container's memory cap in MB on the node this will land on (#271).
  const capMb = ramUnit === 'mb' ? ramMb : target?.ramTotalMb ? Math.round((ram / 100) * target.ramTotalMb) : null;

  // What the API will derive, mirrored so the number is visible while the limit
  // moves rather than only after the server exists (#308). The API still decides.
  const derivedHeap = heapVariable ? derivedHeapMb(capMb) : null;

  // The heap actually in play: theirs when they took it over, otherwise ours.
  const heapMb = egg?.memoryVariable
    ? ownHeap
      ? parseMemoryMb(eggValues[egg.memoryVariable] ?? egg.variables.find((v) => v.key === egg.memoryVariable)?.default ?? '')
      : derivedHeap
    : null;

  // Only reachable with a heap somebody chose: a derived one fits by construction.
  const heapWarning =
    kind === 'game' && ownHeap && heapMb != null && capMb != null && heapMb + jvmOverheadMb(heapMb) > capMb
      ? `A ${heapMb} MB heap will not fit a ${capMb} MB limit — Java claims the whole heap up front and needs roughly ${jvmOverheadMb(heapMb)} MB more for itself. Raise the RAM limit or lower the heap.`
      : null;

  // A limit no JVM can run in at all — say that, rather than showing no heap and
  // letting the create fail with an error about a heap nobody set.
  const heapTooSmall = kind === 'game' && Boolean(egg?.memoryVariable) && !ownHeap && capMb != null && derivedHeap == null;

  // What is genuinely left to hand out, from the orchestrator (#275): total minus
  // what is already *committed* to other servers — not live usage.
  const capacity = target?.capacity;
  const ramAvailableMb = capacity?.ramAvailableMb ?? null;
  const coresAvailable = capacity?.cpuCoresAvailable ?? null;

  // The request in absolute terms, whichever unit it was entered in.
  const requestedRamMb = ramUnit === 'mb' ? ramMb : capacity?.ramTotalMb != null ? Math.round((ram / 100) * capacity.ramTotalMb) : null;
  const requestedCores = cpuUnit === 'cores' ? cpuCores : capacity?.cpuCoresTotal != null ? (cpu / 100) * capacity.cpuCoresTotal : null;

  // Switching unit converts what is already set rather than snapping to a
  // constant: you are changing how the number is expressed, not what you asked for.
  const switchRamUnit = (next: 'percent' | 'mb') => {
    if (next === ramUnit) return;
    if (next === 'mb' && capacity?.ramTotalMb != null) setRamMb(Math.round((ram / 100) * capacity.ramTotalMb));
    if (next === 'percent' && capacity?.ramTotalMb) setRam(Math.max(1, Math.round((ramMb / capacity.ramTotalMb) * 100)));
    setRamUnit(next);
  };
  const switchCpuUnit = (next: 'percent' | 'cores') => {
    if (next === cpuUnit) return;
    if (next === 'cores' && capacity?.cpuCoresTotal != null) setCpuCores(Math.round((cpu / 100) * capacity.cpuCoresTotal * 10) / 10);
    if (next === 'percent' && capacity?.cpuCoresTotal) setCpu(Math.max(1, Math.round((cpuCores / capacity.cpuCoresTotal) * 100)));
    setCpuUnit(next);
  };

  const overRam = ramAvailableMb != null && requestedRamMb != null && requestedRamMb > ramAvailableMb;
  const overCpu = coresAvailable != null && requestedCores != null && requestedCores > coresAvailable;
  const overCapacity = overRam || overCpu;

  const sizeSummary =
    size !== 'custom'
      ? `${SIZE_LABELS[size]} · ${formatCores(cpuCores)} · ${formatMemory(ramMb)}`
      : `${cpuUnit === 'cores' ? formatCores(cpuCores) : `${cpu}% CPU`} · ${ramUnit === 'mb' ? formatMemory(ramMb) : `${ram}% memory`}`;

  // ── Step 1: what are you making? ──
  const typePanel = (
    <div className="wz-choices wz-choices--3" role="group" aria-label="Type">
      {(
        [
          ['app', 'Application', 'A popular app, or any Docker image', GLYPHS.app],
          ['website', 'Website', 'A static or PHP site, with a database if you want one', GLYPHS.web],
          ['game', 'Game server', 'Minecraft, Valheim, Palworld and more, set up for you', GLYPHS.game],
        ] as const
      ).map(([k, title, sub, glyph]) => (
        <button key={k} type="button" data-ripple aria-pressed={kind === k} className={`opt opt--card wz-choice${kind === k ? ' is-active' : ''}`} onClick={() => setKind(k)}>
          <span className="wz-glyph">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {glyph}
            </svg>
          </span>
          <span>
            <b>{title}</b>
            <small>{sub}</small>
          </span>
        </button>
      ))}
    </div>
  );

  // The version and database controls a catalogue entry shares, website or app.
  const entryOptions = entry && (
    <>
      {entry.versions.length > 0 && (
        <>
          <span className="wz-sec" id="wz-version">{entry.kind === 'website' && entry.id === 'php-site' ? 'PHP version' : 'Version'}</span>
          <div className="wz-seg" role="group" aria-labelledby="wz-version">
            {entry.versions.map((v) => (
              <button key={v.tag} type="button" aria-pressed={tag === v.tag} onClick={() => setTags((t) => ({ ...t, [entry.id]: v.tag }))} title={supportNote(v) || undefined}>
                {v.version}
              </button>
            ))}
          </div>
          {(() => {
            const chosen = entry.versions.find((v) => v.tag === tag);
            const note = chosen ? supportNote(chosen) : '';
            return (
              <span className="field__hint" style={{ display: 'block', marginTop: 8 }}>
                <span className="mono">{entry.image}:{tag}</span>
                {note && ` — ${note.toLowerCase()}`}
                {entry.id === 'php-site' && '. Comes with PDO (MySQL, PostgreSQL), mysqli, gd, intl, imagick, zip, mbstring and opcache.'}
              </span>
            );
          })()}
        </>
      )}
      {entry.webRoot && (
        <SiteFilesField site={siteFiles} onChange={setSiteFiles} clear={clearWebRoot} onClearChange={setClearWebRoot} webRoot={entry.webRoot.path} />
      )}
      {entry.database && (
        <div className="wz-switchrow">
          <div>
            <b style={{ fontSize: '.88rem' }}>{needsDatabase ? `${entry.name} comes with its own database` : 'Database'}</b>
            <p>
              Reachable from this server only. {entry.id === 'php-site' ? 'The site gets its login as DB_HOST, DB_PORT, DB_NAME, DB_USER and DB_PASSWORD.' : `${entry.name} is set up to use it.`}
            </p>
            {usesDatabase && entry.database.engines.length > 1 && (
              <div className="wz-seg" role="group" aria-label="Database engine" style={{ marginTop: 10 }}>
                {entry.database.engines.map((id) => (
                  <button key={id} type="button" aria-pressed={chosenEngine === id} onClick={() => setEngine(id)}>
                    <AppLogo logo={engineInfo(id).logo} name={engineInfo(id).name} small />
                    {engineInfo(id).name}
                  </button>
                ))}
              </div>
            )}
          </div>
          {!needsDatabase && <Toggle on={withDatabase} onToggle={() => setWithDatabase((v) => !v)} label="Add a database" />}
        </div>
      )}
    </>
  );

  // ── Step 2: from what? ──
  const sourcePanel =
    kind === 'game' ? (
      <>
        {eggs.length === 0 ? (
          <span className="subtle" style={{ fontSize: '.84rem' }}>Loading the catalogue…</span>
        ) : (
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {eggs.map((e) => (
              <button
                key={e.id}
                type="button"
                data-ripple
                onClick={() => {
                  setEggId(e.id);
                  setEggValues({});
                }}
                className={`opt opt--card${eggId === e.id ? ' is-active' : ''}`}
                style={{ minWidth: 150, textAlign: 'left' }}
              >
                <span style={{ display: 'block', fontWeight: 650, fontSize: '.88rem' }}>{e.name}</span>
                <span className="mono" style={{ display: 'block', fontSize: '.72rem', opacity: 0.8 }}>{e.dockerImage}</span>
              </button>
            ))}
          </div>
        )}
        {egg && (
          <div style={{ marginTop: 16 }}>
            <p className="subtle" style={{ margin: '0 0 16px', fontSize: '.84rem' }}>{egg.description}</p>
            {/* Rendered from the egg, so a new egg needs no dashboard change. Every
                variable except the heap, which follows the memory limit (#308), and
                any that does not apply to the answers so far (#311). */}
            {egg.variables
              .filter((v) => v.key !== egg.memoryVariable)
              .filter((v) => variableApplies(v, answeredEggValues))
              .map((v) => (
                <EggField key={v.key} variable={v} value={eggValues[v.key] ?? v.default} onChange={(val) => setEggValue(v.key, val)} />
              ))}
          </div>
        )}
      </>
    ) : kind === 'website' ? (
      <>
        {sites.length === 0 ? (
          <span className="subtle" style={{ fontSize: '.84rem' }}>Loading…</span>
        ) : (
          <div className="wz-choices wz-choices--2" role="group" aria-label="Kind of website">
            {sites.map((s) => (
              <button key={s.id} type="button" data-ripple aria-pressed={siteId === s.id} className={`opt opt--card wz-choice${siteId === s.id ? ' is-active' : ''}`} onClick={() => setSiteId(s.id)}>
                <AppLogo logo={s.logo} name={s.name} />
                <span>
                  <b>{s.name}</b>
                  <small>{s.description}</small>
                </span>
              </button>
            ))}
          </div>
        )}
        {entryOptions}
      </>
    ) : (
      <>
        <span className="wz-sec">Image</span>
        {entry || customImageChosen ? (
          <div className="wz-line">
            {entry ? <AppLogo logo={entry.logo} name={entry.name} /> : <AppLogo logo="" name={hubImage ? shortImageName(hubImage.name) : 'Docker image'} />}
            <span style={{ flex: 1, minWidth: 0 }}>
              <b>{entry ? entry.name : hubImage ? hubImage.name : 'Your own image'}</b>
              <span className="mono">{entry ? `${entry.image}:${tag}` : hubImage ? 'From Docker Hub' : customImage}</span>
            </span>
            <button type="button" className="btn btn--secondary btn--sm" onClick={() => openPicker('browse')}>
              Change
            </button>
          </div>
        ) : (
          <div className="wz-line" style={{ justifyContent: 'space-between' }}>
            <span className="subtle" style={{ fontSize: '.86rem' }}>No image chosen</span>
            <button type="button" className="btn btn--primary btn--sm" onClick={() => openPicker('browse')}>
              Choose image
            </button>
          </div>
        )}
        <p className="wz-other-link">
          <button type="button" className="link-button" onClick={() => openPicker('other')}>
            Or add another image
          </button>{' '}
          from GitHub, Quay, GitLab or a registry of your own.
        </p>
        {customImageChosen && hubImage && (
          <label className="field" style={{ marginTop: 14 }}>
            <span className="field__label">Tag</span>
            {hubImage.tags && hubImage.tags.length ? (
              <select className="select mono" aria-label="Tag" value={hubTag} onChange={(e) => setCustomImage(`${hubImage.name}:${e.target.value}`)} style={{ maxWidth: 320 }}>
                {[...new Set([hubTag, ...hubImage.tags])].map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            ) : (
              <input
                className="input mono"
                aria-label="Tag"
                value={hubTag}
                onChange={(e) => setCustomImage(`${hubImage.name}:${e.target.value.trim()}`)}
                placeholder="latest"
                style={{ maxWidth: 320 }}
                disabled={hubImage.tags === null}
              />
            )}
            <span className="field__hint">
              {hubImage.tags === null ? 'Asking Docker Hub for its tags…' : hubImage.tags.length ? 'The newest-updated tags on Docker Hub.' : 'Docker Hub did not list its tags; type the one you want.'}
            </span>
          </label>
        )}
        {customImageChosen && !hubImage && (
          <>
            <RegistryLoginSelect logins={registryLogins} image={customImage} value={customLoginId} onChange={setCustomLoginId} id="wz-image-login" />
            {registryLogins && registryHostOf(customImage) !== DOCKER_HUB && loginsFor(registryLogins, customImage).length === 0 && (
              <span className="field__hint">A private image on {registryHostOf(customImage)}? Its login is added on the System page.</span>
            )}
          </>
        )}
        {entry ? (
          <span className="field__hint">{entry.description}</span>
        ) : (
          <span className="field__hint">Popular apps come with their port and data folder filled in. Any image your nodes can pull works too.</span>
        )}
        {entryOptions}
      </>
    );

  // ── Step 3: settings ──
  const settingsPanel = (
    <>
      <label className="field">
        <span className="field__label">Name <span className="field__req">*</span></span>
        <input className="input" aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} placeholder={kind === 'website' ? 'my-website' : 'my-server'} />
      </label>
      {groups.length > 0 && (
        <div className="field">
          <span className="field__label">
            Add to group
            <InfoHint text="Servers in a group run on the group's node, reach each other by hostname and start in order." />
          </span>
          <div className="inline-form">
            <select className="select" aria-label="Group" value={group?.id ?? ''} onChange={(e) => setGroupId(e.target.value)}>
              <option value="">No group</option>
              {groups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name}
                </option>
              ))}
            </select>
            {group && (
              <>
                <input className="input mono" aria-label="Hostname in the group" value={hostname} onChange={(e) => setServiceName(e.target.value)} placeholder="hostname" spellCheck={false} />
                <input className="input mono" aria-label="Starts after" value={startAfterText} onChange={(e) => setStartAfterText(e.target.value)} placeholder="starts after, e.g. db:healthy" spellCheck={false} />
              </>
            )}
          </div>
          {group && (
            <span className="field__hint">
              Others in {group.name} reach it as <span className="mono">{hostname || '…'}</span>. &quot;db&quot; waits until db runs, &quot;db:healthy&quot; until its healthcheck passes.
            </span>
          )}
        </div>
      )}
      {domainOffered && (
        <div className="field">
          <span className="field__label">Reached by</span>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" data-ripple aria-pressed={byDomain} className={`opt${byDomain ? ' is-active' : ''}`} onClick={() => setReach('domain')}>A domain</button>
            <button type="button" data-ripple aria-pressed={!byDomain} className={`opt${byDomain ? '' : ' is-active'}`} onClick={() => setReach('port')}>A port on the node</button>
          </div>
        </div>
      )}
      {byDomain ? (
        <>
          <label className="field">
            <span className="field__label">Domain <span className="field__req">*</span></span>
            <input className="input mono" aria-label="Domain" value={domain} onChange={(e) => setDomain(e.target.value)} placeholder="shop.example.com" autoComplete="off" spellCheck={false} />
            <span className="field__hint">{minecraft ? 'Players join by this name, with no port to type.' : `The proxy sends it to ${entry!.name}.`} No port of its own is opened on the node.</span>
            {gameBlocked && <span className="field__hint" style={{ color: 'var(--color-warning)' }}>It will not work yet: {gameBlocked}.</span>}
          </label>
          <label className="field" style={{ display: 'flex', flexDirection: 'row', alignItems: 'center', gap: 6, fontSize: '.84rem' }}>
            <input type="checkbox" checked={lanOnly} onChange={(e) => setLanOnly(e.target.checked)} />
            LAN only
          </label>
        </>
      ) : entry ? (
        <label className="field">
          <span className="field__label">{entry.category === 'database' ? 'Port' : 'Web port'}</span>
          <input className="input mono" aria-label="Host port" value={hostPort} onChange={(e) => setHostPort(e.target.value)} style={{ maxWidth: 180 }} />
          <span className="field__hint">
            The port on the node that reaches {entry.name}&apos;s port {entry.port}.{' '}
            {noPortRange ? (
              <>
                {target!.name} has no port range, so <span className="mono">auto</span> cannot pick one: type a free port, or give the node a range under Nodes → {target!.name} → Settings.
              </>
            ) : (
              <>
                <span className="mono">auto</span> takes a free one from the node&apos;s range.
              </>
            )}
          </span>
        </label>
      ) : (
        <RowEditor legend="Ports" hint="host : container — write auto as the host port to take a free one from the node's range" keyPlaceholder="8080 or auto" valuePlaceholder="80" rows={ports} onChange={setPorts} />
      )}
      {kind === 'game' && egg && (
        <>
          {!byDomain && <span className="field__hint" style={{ marginTop: -6, marginBottom: 12 }}>{standardPortAllowed ? `Publishes port ${Object.keys(egg.ports)[0]}, or a free one if that is taken, when no port is given.` : 'Takes a free port from the node\'s range when no port is given.'}</span>}
          <details className="wz-more">
            <summary>Import an existing directory</summary>
            <div className="field">
              <label className="field__label" htmlFor="egg-datapath">
                Directory on the node
                <InfoHint text={`A folder already on the node — an existing world and config — mounted at ${egg.dataPath} so this server runs against the files that are already there. Administrators only, and the node refuses anything outside its configured import root.`} label="Import help" />
              </label>
              <input id="egg-datapath" className="input mono" value={dataPath} onChange={(e) => setDataPath(e.target.value)} placeholder="/srv/import/my-minecraft-server" />
              <span className="field__hint">Leave empty to start from an empty {egg.dataPath}. Requires IMPORT_ROOT on the node and a platform administrator.</span>
            </div>
          </details>
        </>
      )}
      {/* An egg or a catalogue app owns its environment, validated server-side.
          Free-form rows are for an image of your own only. */}
      {customImageChosen && (
        <details className="wz-more" open>
          <summary>Environment variables and persistent directories</summary>
          <div className="field">
            <span className="field__label">
              Environment variables
              <InfoHint text="Passed to the container when it starts. Paste a whole .env file into a name field, or import one; values marked secret are masked in the panel." label="Environment variables help" />
            </span>
            <EnvEditor rows={envRows} onChange={setEnvRows} idPrefix="new-env" />
          </div>
          <div className="field">
            <label className="field__label" htmlFor="persist-paths">
              Persistent directories
              <InfoHint text="Directories inside the container that keep their contents when the server stops, restarts or is updated. Anything else is reset on every start. Directories the image itself declares as volumes are kept automatically." label="Persistent directories help" />
            </label>
            <input id="persist-paths" className="input mono" value={persist} onChange={(e) => setPersist(e.target.value)} placeholder="/data, /var/lib/app" />
          </div>
        </details>
      )}
    </>
  );

  // ── Step 4: resources ──
  const resourcesPanel = (
    <>
      <div className="wz-seg" role="group" aria-label="Size">
        {SIZE_IDS.map((id) => (
          <button key={id} type="button" aria-pressed={size === id} onClick={() => chooseSize(id)}>
            {SIZE_LABELS[id]}{' '}
            <span className="subtle" style={{ fontWeight: 500 }}>
              {defaults.sizes[id].cores}c · {formatMemory(defaults.sizes[id].ramMb)}
            </span>
          </button>
        ))}
        <button type="button" aria-pressed={size === 'custom'} onClick={() => chooseSize('custom')}>
          Custom
        </button>
      </div>

      <HardwarePreview
        nodeName={target?.name ?? null}
        cpuTotal={capacity?.cpuCoresTotal ?? null}
        cpuCommitted={capacity?.cpuCoresCommitted ?? 0}
        cpuReserved={capacity?.cpuCoresReserved}
        cores={requestedCores}
        ramTotalMb={capacity?.ramTotalMb ?? null}
        ramCommittedMb={capacity?.ramCommittedMb ?? 0}
        ramReservedMb={capacity?.ramReservedMb}
        ramMb={requestedRamMb}
      />
      {overCapacity && (
        <div role="alert" style={{ marginTop: 10, fontSize: '.8rem', fontWeight: 550, color: 'var(--color-danger)' }}>
          ⚠ More than this node has left. It has {ramAvailableMb != null ? `${ramAvailableMb} MB` : 'an unknown amount of memory'} and{' '}
          {coresAvailable != null ? `${coresAvailable} cores` : 'an unknown number of cores'} uncommitted.
        </div>
      )}
      {capacity?.overCommitted && <div style={{ marginTop: 10, fontSize: '.8rem', color: 'var(--color-warning)' }}>This node has already been promised more than it has.</div>}

      <span className="field__hint" style={{ marginTop: 8 }}>
        {group ? (
          `On ${target?.name ?? group.nodeId}, the node of ${group.name}.`
        ) : (
          <>
            {placement === 'auto' ? (target ? `On ${target.name}, the emptiest healthy node. ` : 'On the emptiest healthy node. ') : `Pinned to ${target?.name ?? placement}. `}
            <button type="button" className="link-button" aria-expanded={choosingNode} onClick={() => setChoosingNode((v) => !v)}>
              {choosingNode ? 'Done' : 'Choose a node'}
            </button>
          </>
        )}
      </span>
      {choosingNode && !group && (
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }} role="group" aria-label="Placement">
          {[{ id: 'auto', name: 'Auto', sub: 'emptiest node' }, ...nodes.map((n) => ({ id: n.id, name: n.name, sub: n.health }))].map((o) => (
            <button key={o.id} type="button" data-ripple onClick={() => setPlacement(o.id)} className={`opt opt--card${placement === o.id ? ' is-active' : ''}`} style={{ minWidth: 112 }}>
              <span style={{ display: 'block', fontWeight: 600, fontSize: '.86rem' }}>{o.name}</span>
              <span className="mono" style={{ display: 'block', fontSize: '.72rem', opacity: 0.85 }}>{o.sub}</span>
            </button>
          ))}
        </div>
      )}

      {/* The plan's boundaries beside the size being chosen (hosted, #297). */}
      {BILLING_INCLUDED && isHosted && (
        <div style={{ marginTop: 16 }}>
          <PlanPanel
            requestedRamMb={requestedRamMb}
            onUseRamMb={(mb) => {
              setSize('custom');
              setRamUnit('mb');
              setRamMb(mb);
            }}
          />
        </div>
      )}

      {size === 'custom' && (
        <div style={{ marginTop: 18 }}>
          <LimitField
            label="CPU limit"
            unit={cpuUnit}
            onUnitChange={switchCpuUnit}
            units={[
              { value: 'cores', label: 'cores' },
              { value: 'percent', label: '%' },
            ]}
            hint="The most CPU this server may use. The container is throttled above it, so a busy server cannot starve its neighbours."
            absoluteValue={cpuCores}
            onAbsoluteChange={setCpuCores}
            absoluteStep={0.5}
            absoluteMax={capacity?.cpuCoresTotal ?? undefined}
            percentValue={cpu}
            onPercentChange={setCpu}
            note={coresAvailable != null ? `${coresAvailable} of ${capacity?.cpuCoresTotal} cores uncommitted on ${target?.name ?? 'this node'}` : undefined}
          />
          <LimitField
            label="RAM limit"
            unit={ramUnit}
            onUnitChange={switchRamUnit}
            units={[
              { value: 'mb', label: 'MB' },
              { value: 'percent', label: '%' },
            ]}
            hint="The most memory this server may use. Exceeding it triggers the OOM policy below."
            absoluteValue={ramMb}
            onAbsoluteChange={setRamMb}
            absoluteStep={256}
            absoluteMax={capacity?.ramTotalMb ?? undefined}
            percentValue={ram}
            onPercentChange={setRam}
            note={
              ramAvailableMb != null
                ? `${ramAvailableMb} MB of ${capacity?.ramTotalMb} MB uncommitted on ${target?.name ?? 'this node'}`
                : capMb != null
                  ? `${capMb} MB on ${target?.name ?? 'the chosen node'}`
                  : undefined
            }
          />
        </div>
      )}

      {kind === 'game' && egg?.memoryVariable && (
        <div className="field" style={{ marginTop: 16 }}>
          <span className="field__label">
            Java heap
            <InfoHint text="Java claims its heap up front, so it is taken whether the server needs it or not. It has to fit inside the memory limit with room for Java itself — so it follows that limit instead of being a second number to keep in step." label="Java heap help" />
          </span>
          {ownHeap ? (
            <EggField variable={egg.variables.find((v) => v.key === egg.memoryVariable)!} value={eggValues[egg.memoryVariable] ?? formatHeapMb(derivedHeap ?? 0)} onChange={(val) => setEggValue(egg.memoryVariable!, val)} />
          ) : heapTooSmall ? (
            <p role="alert" className="alert alert--error" style={{ margin: '0 0 8px', fontSize: '.82rem' }}>
              A {capMb} MB limit is too small to run a Java server at all — Java needs several hundred megabytes beyond its heap. Raise the memory limit.
            </p>
          ) : derivedHeap != null ? (
            <p className="subtle" style={{ margin: '0 0 8px', fontSize: '.84rem' }}>
              <strong className="mono">{derivedHeap} MB</strong>, from the {capMb} MB limit. The remaining {capMb != null ? capMb - derivedHeap : 0} MB is for Java itself — metaspace, threads and buffers.
            </p>
          ) : ramUnit === 'percent' ? (
            // A percentage of a node whose memory is not known yet is a cap nobody
            // can turn into megabytes — not "no limit".
            <p className="subtle" style={{ margin: '0 0 8px', fontSize: '.84rem' }}>
              {target ? `${target.name} has` : 'The node has'} not reported its memory yet, so no heap can be worked out from a percentage. Set the RAM limit in MB and the heap follows it.
            </p>
          ) : (
            <p className="subtle" style={{ margin: '0 0 8px', fontSize: '.84rem' }}>Set by the image, because this server has no memory limit to derive one from.</p>
          )}
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '.82rem' }}>
            <input type="checkbox" checked={ownHeap} onChange={(e) => setOwnHeap(e.target.checked)} />
            Set the heap myself
          </label>
        </div>
      )}
      {heapWarning && (
        <p role="alert" className="alert alert--error" style={{ margin: '4px 0 14px', fontSize: '.82rem' }}>
          {heapWarning}
        </p>
      )}

      <details className="wz-more">
        <summary>Swap, disk priority, restart policy, OOM killer</summary>
        {/* No disk limit: a per-container quota needs project quotas most hosts lack (#276). */}
        <Slider label="Swap (of RAM limit)" value={swap} onChange={setSwap} suffix="%" min={0} max={100} step={25} neutral hint="Extra swap space as a percentage of the RAM limit. 0% disables swap for this server; swap is slower disk-backed memory used when RAM is full." />
        <div style={{ marginBottom: 16 }}>
          <span className="field__label" style={{ fontSize: '.86rem' }}>Block I/O priority<InfoHint text="How much disk read/write bandwidth this server gets when nodes are busy. Higher wins contention; most apps are fine on normal." label="Block I/O help" /></span>
          <Seg options={['low', 'normal', 'high'].map((v) => ({ value: v, label: v }))} value={io} onChange={setIo} />
        </div>
        <div style={{ marginBottom: 16 }}>
          <span className="field__label" style={{ fontSize: '.86rem' }}>Restart policy<InfoHint text="What Docker does when the container exits. Never = leave stopped; On failure = restart only on a non-zero exit (bounded retries); Always = keep it running." label="Restart policy help" /></span>
          <Seg options={[{ value: 'no', label: 'Never' }, { value: 'on-failure', label: 'On failure' }, { value: 'always', label: 'Always' }]} value={restart} onChange={setRestart} />
        </div>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, padding: '12px 14px', border: '1px solid var(--color-border)', borderRadius: 'var(--radius)' }}>
          <span style={{ minWidth: 0 }}>
            <span style={{ display: 'block', fontSize: '.86rem', fontWeight: 550 }}>OOM killer<InfoHint text="When on, the container is killed if it exceeds its RAM limit (protects the node). When off, it may be throttled instead — only valid with a RAM limit set." label="OOM killer help" /></span>
            <span style={{ display: 'block', fontSize: '.78rem', color: 'var(--color-text-subtle)' }}>Kill the container if it exceeds its RAM limit</span>
          </span>
          <Toggle on={oom} onToggle={() => setOom((v) => !v)} label="OOM killer" />
        </div>
      </details>
    </>
  );

  // ── Step 5: review ──
  const what: ReactNode =
    kind === 'game' ? (
      <>{egg?.name ?? 'Game server'}</>
    ) : entry ? (
      <>
        <AppLogo logo={entry.logo} name={entry.name} small />
        {entry.name} <span className="mono subtle" style={{ fontSize: '.8rem' }}>{tag}</span>
      </>
    ) : (
      <span className="mono">{customImage}</span>
    );
  const portSummary = byDomain ? `${normalizeDomain(domain)}${lanOnly ? ' (LAN only)' : ''}` : entry ? (hostPort.trim() || 'auto') : Object.entries(rowsToRecord(ports)).map(([h, c]) => `${h} → ${c}`).join(', ') || (kind === 'game' && egg ? (standardPortAllowed ? `${Object.keys(egg.ports)[0]} (default)` : 'auto') : 'none');
  const reviewPanel = (
    <>
      <div className="wz-review">
        <span className="k">What</span>
        <span>{what}</span>
        <button type="button" className="link-button" onClick={() => edit(1)} aria-label="Edit what">Edit</button>
        {usesDatabase && (
          <>
            <span className="k">Database</span>
            <span>
              <AppLogo logo={engineInfo(chosenEngine).logo} name={engineInfo(chosenEngine).name} small />
              {engineInfo(chosenEngine).name}, reachable from this server only
            </span>
            <button type="button" className="link-button" onClick={() => edit(1)} aria-label="Edit database">Edit</button>
          </>
        )}
        {entry?.webRoot && siteFiles && (
          <>
            <span className="k">Files</span>
            <span>
              <span className="mono">{siteFiles.label}</span> — {siteSummary(siteFiles)}
            </span>
            <button type="button" className="link-button" onClick={() => edit(1)} aria-label="Edit files">Edit</button>
          </>
        )}
        <span className="k">Name</span>
        <span>{name || '—'}</span>
        <button type="button" className="link-button" onClick={() => edit(2)} aria-label="Edit name">Edit</button>
        {group && (
          <>
            <span className="k">Group</span>
            <span>
              {group.name} as <span className="mono">{hostname}</span>
            </span>
            <button type="button" className="link-button" onClick={() => edit(2)} aria-label="Edit group">Edit</button>
          </>
        )}
        <span className="k">{byDomain ? 'Domain' : 'Port'}</span>
        <span className="mono">{portSummary}</span>
        <button type="button" className="link-button" onClick={() => edit(2)} aria-label={byDomain ? 'Edit domain' : 'Edit port'}>Edit</button>
        <span className="k">Size</span>
        <span>{sizeSummary}{target ? ` on ${target.name}` : ''}</span>
        <button type="button" className="link-button" onClick={() => edit(3)} aria-label="Edit size">Edit</button>
      </div>
      {usesDatabase && <p className="field__hint" style={{ marginTop: 16 }}>The database is made first; the server starts once it is ready.</p>}
      {error && <p role="alert" className="alert alert--error" style={{ marginTop: 16 }}>{error}</p>}
    </>
  );

  const titles = ['What are you making?', kind === 'game' ? 'Which game?' : kind === 'website' ? 'What kind of website?' : 'Which application?', 'Settings', 'Resources', 'Check and create'];
  const panels = [typePanel, sourcePanel, settingsPanel, resourcesPanel, reviewPanel].map((panel, i) => (
    <>
      {panel}
      {stepError && i === step && (
        <p role="alert" className="alert alert--error" style={{ marginTop: 16, fontSize: '.84rem' }}>
          {stepError}
        </p>
      )}
    </>
  ));

  return (
    <div className="page page--wizard">
      <WizardFrame
        step={step}
        title={titles[step]}
        panels={panels}
        // While the picker is open, Back and Next close it first.
        onBack={() => (pickerOpen ? setPickerOpen(false) : go(step - 1))}
        onNext={() => (pickerOpen ? setPickerOpen(false) : onNext())}
        onSubmit={() => void submit()}
        nextLabel={step === WIZARD_STEPS.length - 1 ? (busy ? 'Creating…' : 'Create') : 'Next'}
        busy={busy}
        overlay={
          kind === 'app' && (
            <ImagePicker
              open={pickerOpen}
              mode={pickerMode}
              apps={apps}
              onClose={() => setPickerOpen(false)}
              onPickApp={(a) => {
                setPickedAppId(a.id);
                setCustomImage('');
                setHubImage(null);
                setStepError(null);
                setPickerOpen(false);
              }}
              onPickImage={(image, loginId) => {
                setPickedAppId(null);
                setCustomImage(image);
                // From the search (no login asked yet): the one login that fits this registry, if exactly one does.
                const fitting = loginId === undefined && registryLogins ? loginsFor(registryLogins, image) : [];
                setCustomLoginId(loginId !== undefined ? loginId : fitting.length === 1 ? fitting[0].id : null);
                setHubImage(null);
                setStepError(null);
                setPickerOpen(false);
              }}
              onPickHub={(hubName) => {
                setPickedAppId(null);
                setCustomImage(`${hubName}:latest`);
                setHubImage({ name: hubName, tags: null });
                setStepError(null);
                setPickerOpen(false);
                imageTags(hubName)
                  .then((answer) => (Array.isArray(answer?.tags) ? answer.tags : []))
                  .catch(() => [] as string[])
                  .then((tags) => {
                    // Only if this is still the image chosen.
                    setHubImage((cur) => (cur?.name === hubName ? { name: hubName, tags } : cur));
                    // No `latest` on Docker Hub: the newest-updated tag instead.
                    if (tags.length && !tags.includes('latest')) {
                      setCustomImage((cur) => (cur === `${hubName}:latest` ? `${hubName}:${tags[0]}` : cur));
                    }
                  });
              }}
            />
          )
        }
      />
    </div>
  );
}

const GLYPHS = {
  game: (
    <>
      <path d="M6 12h4M8 10v4M15 13h.01M18 11h.01" />
      <rect x="2" y="6" width="20" height="12" rx="4" />
    </>
  ),
  web: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18" />
    </>
  ),
  app: <path d="M21 8l-9-5-9 5 9 5 9-5zM3 8v8l9 5 9-5V8M12 13v8" />,
};

/** One egg variable, rendered according to its kind. */
function EggField({ variable, value, onChange }: { variable: EggVariable; value: string; onChange: (v: string) => void }) {
  const id = `egg-${variable.key}`;
  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {variable.label}
        <InfoHint text={variable.description} label={`${variable.label} help`} />
      </label>
      {variable.kind === 'version' ? (
        <VersionSelect id={id} value={value} options={variable.options ?? []} onChange={onChange} />
      ) : variable.kind === 'choice' ? (
        <Seg options={(variable.options ?? []).map((o) => ({ value: o, label: o }))} value={value} onChange={onChange} />
      ) : variable.kind === 'boolean' ? (
        <Toggle on={value === 'true'} onToggle={() => onChange(value === 'true' ? 'false' : 'true')} />
      ) : (
        <input
          id={id}
          className={variable.kind === 'integer' ? 'input mono' : 'input'}
          type={variable.kind === 'integer' ? 'number' : 'text'}
          min={variable.min}
          max={variable.max}
          value={value}
          // Blank is an answer here (#388): the API makes up a random secret.
          placeholder={variable.generate === 'password' ? 'Generated if left blank' : undefined}
          onChange={(e) => onChange(e.target.value)}
        />
      )}
      <span className="field__hint">{variable.description}</span>
    </div>
  );
}

function Seg({ options, value, onChange }: { options: { value: string; label: string }[]; value: string; onChange: (v: string) => void }) {
  return (
    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          data-ripple
          onClick={() => onChange(o.value)}
          className={`opt${o.value === value ? ' is-active' : ''}`}
          style={{ textTransform: 'capitalize' }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}

function Slider({ label, value, onChange, suffix, min, max, step, neutral, hint, note }: { label: string; value: number; onChange: (v: number) => void; suffix: string; min: number; max: number; step: number; neutral?: boolean; hint?: string; note?: string }) {
  return (
    <div style={{ marginBottom: 18 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', marginBottom: 9 }}>
        <span style={{ fontSize: '.86rem', fontWeight: 550 }}>{label}{hint && <InfoHint text={hint} label={`${label} help`} />}</span>
        <span className="mono" style={{ fontSize: '.92rem', fontWeight: 600, color: neutral ? 'var(--color-text-muted)' : limitColor(value) }}>
          {value}
          {suffix}
        </span>
      </div>
      <input type="range" min={min} max={max} step={step} value={value} onChange={(e) => onChange(Number(e.target.value))} aria-label={`${label} percent`} />
      {/* Shown rather than tucked into the tooltip: a percentage of a node you
          have not measured is not a number anyone can act on (#271). */}
      {note && <span className="subtle" style={{ display: 'block', marginTop: 6, fontSize: '.78rem' }}>{note}</span>}
    </div>
  );
}

function Toggle({ on, onToggle, label }: { on: boolean; onToggle: () => void; label?: string }) {
  return (
    <button
      type="button"
      onClick={onToggle}
      role="switch"
      aria-checked={on}
      aria-label={label}
      style={{ flex: 'none', width: 44, height: 26, borderRadius: 'var(--radius-full)', border: 'none', cursor: 'pointer', padding: 3, transition: 'background 200ms', background: on ? 'var(--color-primary)' : 'var(--color-border-strong)' }}
    >
      <span style={{ display: 'block', width: 20, height: 20, borderRadius: '50%', background: '#fff', transition: 'transform 200ms var(--ease-out)', transform: on ? 'translateX(18px)' : 'translateX(0)' }} />
    </button>
  );
}

function RowEditor({ legend, hint, keyPlaceholder, valuePlaceholder, rows, onChange }: { legend: string; hint: string; keyPlaceholder: string; valuePlaceholder: string; rows: Row[]; onChange: (rows: Row[]) => void }) {
  const update = (i: number, patch: Partial<Row>) => onChange(rows.map((r, idx) => (idx === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => onChange(rows.length > 1 ? rows.filter((_, idx) => idx !== i) : [{ key: '', value: '' }]);
  return (
    <div className="field">
      <span className="field__label">
        {legend} <span className="subtle" style={{ fontWeight: 400 }}>({hint})</span>
      </span>
      <div className="stack">
        {rows.map((r, i) => (
          <div key={i} className="row" style={{ flexWrap: 'nowrap' } as CSSProperties}>
            <input className="input" aria-label={`${legend} key ${i + 1}`} placeholder={keyPlaceholder} value={r.key} onChange={(e) => update(i, { key: e.target.value })} />
            <input className="input" aria-label={`${legend} value ${i + 1}`} placeholder={valuePlaceholder} value={r.value} onChange={(e) => update(i, { value: e.target.value })} />
            <button type="button" className="icon-btn" data-ripple onClick={() => remove(i)} aria-label={`Remove ${legend.toLowerCase()} row ${i + 1}`}>−</button>
          </div>
        ))}
      </div>
      <button type="button" className="btn btn--secondary btn--sm" data-ripple style={{ marginTop: 10 }} onClick={() => onChange([...rows, { key: '', value: '' }])}>
        <IconPlus size={15} />
        Add {legend.toLowerCase()}
      </button>
    </div>
  );
}
