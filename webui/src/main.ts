import { exec } from 'kernelsu';
import {
  languageStorageKey,
  preference,
  resolveLocale,
  translate,
  translateBackend,
  type LanguagePreference,
  type MessageKey,
} from './i18n';
import './style.css';

type InterfaceInfo = {
  name: string;
  addresses: string[];
  wifi: boolean;
  lan: boolean;
};
type Config = {
  enabled: boolean;
  backend: 'tcp' | 'vsock' | 'unix';
  port_mode: 'random' | 'fixed';
  fixed_port: number;
  mdns_enabled: boolean;
  interfaces: string[];
  unix_require_ancestor_pidns: boolean;
  unix_peer_context: string | null;
  private_pts: boolean;
  allow_adb_root: boolean;
};
type Host = { fingerprint: string; name: string; paired_at: number; last_connected: number | null };
type Status = {
  version: string;
  state: string;
  reason: string;
  root: boolean;
  config: Config;
  hosts: Host[];
  connections: number;
  endpoints: string[];
  interfaces?: InterfaceInfo[];
  pairing: null | { code: string; expires_at: number; failures: number; endpoints: string[] };
};
type Log = { time: number; message: string };

const PAIR_WINDOW_SECONDS = 300;
const SVG_NS = 'http://www.w3.org/2000/svg';
const get = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const stateNames: Record<string, MessageKey> = {
  running: 'state_running',
  paused_native: 'state_paused_native',
  disabled: 'state_disabled',
  error: 'state_error',
  waiting_network: 'state_waiting_network',
  starting: 'state_starting',
};

function statusTone(
  state: string,
  isUnavailable: boolean,
): 'ok' | 'warn' | 'danger' | 'starting' | 'muted' {
  if (isUnavailable || state === 'error') return 'danger';
  if (state === 'running') return 'ok';
  if (state === 'paused_native' || state === 'waiting_network') return 'warn';
  if (state === 'starting') return 'starting';
  return 'muted';
}

let choice = preference(null);
try {
  choice = preference(localStorage.getItem(languageStorageKey));
} catch {
  /* Storage may be disabled in WebView. */
}
let locale = resolveLocale(choice, navigator.languages);
const t = (key: MessageKey, params?: Record<string, string | number>) =>
  translate(key, locale, params);

let current: Status | undefined;
let initialized = false;
let busy = false;
let polling = false;
let unavailable = false;
let logsAutoLoaded = false;

let draftBackend: Config['backend'] = 'tcp';
let draftPortMode: Config['port_mode'] = 'random';
let selectedInterfaces = new Set<string>();
let interfacesTouched = false;

let hostSignature = '';
let interfacesSignature = '';
let pairCodeRendered = '';
let logs: Log[] | undefined;

let bannerState: { key: MessageKey; detail?: string } | undefined;
let toastTimer: number | undefined;
let pendingRevoke: { fingerprint: string; timer: number } | undefined;
const expandedFingerprints = new Set<string>();

class UiError extends Error {
  constructor(readonly key: MessageKey) {
    super(key);
  }
}

function makeIcon(kind: 'copy' | 'check'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  if (kind === 'copy') {
    const rect = document.createElementNS(SVG_NS, 'rect');
    rect.setAttribute('width', '14');
    rect.setAttribute('height', '14');
    rect.setAttribute('x', '8');
    rect.setAttribute('y', '8');
    rect.setAttribute('rx', '2');
    rect.setAttribute('ry', '2');
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2');
    svg.append(rect, path);
  } else {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', 'M20 6 9 17l-5-5');
    svg.append(path);
  }
  return svg;
}

function languageLabel(pref: LanguagePreference): string {
  if (pref === 'en') return 'English';
  if (pref === 'zh-CN') return '简体中文';
  return t('language_auto');
}

function setDropdownOpen(open: boolean) {
  const trigger = get<HTMLButtonElement>('lang-trigger');
  const menu = get('lang-menu');
  trigger.setAttribute('aria-expanded', String(open));
  menu.hidden = !open;
}

function syncLanguageDropdown() {
  get('lang-label').textContent = languageLabel(choice);
  document.querySelectorAll<HTMLButtonElement>('#lang-menu .dropdown-option').forEach((option) => {
    option.setAttribute('aria-selected', String(option.dataset.lang === choice));
  });
}

function renderBanner() {
  const node = get('banner');
  if (!bannerState) {
    node.hidden = true;
    return;
  }
  get('banner-text').textContent = t(bannerState.key, {
    detail: translateBackend(bannerState.detail || '', locale),
  });
  node.hidden = false;
}

function showError(key: MessageKey, detail?: string) {
  bannerState = { key, detail };
  renderBanner();
}

function clearError() {
  if (!bannerState) return;
  bannerState = undefined;
  renderBanner();
}

function showToast(key: MessageKey, error = false) {
  const node = get('toast');
  node.textContent = t(key);
  node.classList.toggle('error', error);
  node.classList.add('visible');
  if (toastTimer !== undefined) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    node.classList.remove('visible');
    toastTimer = undefined;
  }, 2400);
}

function failure(error: unknown) {
  if (error instanceof UiError) showError(error.key);
  else showError('error_detail', error instanceof Error ? error.message : String(error));
}

function payload(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(''))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

async function rpc<T>(request: object): Promise<T> {
  // Only a fixed binary and a base64url alphabet enter the shell command.
  const encoded = payload(request);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new UiError('encoding_failed');
  const result = await exec(`/data/adb/modules/altdb/bin/altdb ctl --request '${encoded}'`);
  if (!result.stdout.trim()) throw new UiError('no_service');
  let reply: { ok: boolean; data?: T; error?: string };
  try {
    reply = JSON.parse(result.stdout);
  } catch {
    throw new UiError('invalid_reply');
  }
  if (!reply || typeof reply.ok !== 'boolean') throw new UiError('invalid_reply');
  if (!reply.ok || result.errno !== 0) {
    if (reply.error) throw new Error(reply.error);
    throw new UiError('failed');
  }
  return reply.data as T;
}

function sortedUnique(list: Iterable<string>): string[] {
  return [...new Set(list)].sort();
}

function equalArrays(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

function parsePort(): number | null {
  const raw = get<HTMLInputElement>('fixed-port').value.trim();
  if (!/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1024 && value <= 65535 ? value : null;
}

function parsePeerContext(): { value: string | null; valid: boolean } {
  const raw = get<HTMLInputElement>('unix-peer-context').value.trim();
  if (!raw) return { value: null, valid: true };
  return { value: raw, valid: /^[A-Za-z0-9:_.,-]{1,255}$/.test(raw) };
}

function currentDraftInterfaces(): string[] {
  return interfacesTouched
    ? sortedUnique(selectedInterfaces)
    : sortedUnique(current?.config.interfaces ?? []);
}

function isDirty(): boolean {
  if (!current) return false;
  const saved = current.config;
  if (draftBackend !== saved.backend) return true;
  if (draftPortMode !== saved.port_mode) return true;
  if (draftBackend === 'tcp' && draftPortMode === 'fixed') {
    const port = parsePort();
    if (port !== saved.fixed_port) return true;
  }
  if (get<HTMLInputElement>('mdns-enabled').checked !== saved.mdns_enabled) return true;
  if (!equalArrays(currentDraftInterfaces(), sortedUnique(saved.interfaces ?? []))) return true;
  if (
    get<HTMLInputElement>('unix-require-ancestor-pidns').checked !==
    (saved.unix_require_ancestor_pidns ?? false)
  ) {
    return true;
  }
  if (parsePeerContext().value !== (saved.unix_peer_context ?? null)) return true;
  if (get<HTMLInputElement>('allow-adb-root').checked !== saved.allow_adb_root) return true;
  if (get<HTMLInputElement>('private-pts').checked !== saved.private_pts) return true;
  return false;
}

function updateFormState() {
  const dirty = isDirty();
  const portInput = get<HTMLInputElement>('fixed-port');
  const portInvalid = draftBackend === 'tcp' && draftPortMode === 'fixed' && parsePort() === null;
  portInput.classList.toggle('invalid', portInvalid);

  const contextInput = get<HTMLInputElement>('unix-peer-context');
  const contextInvalid = draftBackend === 'unix' && !parsePeerContext().valid;
  contextInput.classList.toggle('invalid', contextInvalid);

  get('unsaved-pill').hidden = !dirty;
  get('discard').hidden = !dirty;
  get<HTMLButtonElement>('save').disabled =
    busy || unavailable || !dirty || portInvalid || contextInvalid;
}

function syncSegmented() {
  document.querySelectorAll<HTMLButtonElement>('#backend-group button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.backend === draftBackend));
  });
  document.querySelectorAll<HTMLButtonElement>('#port-mode-group button').forEach((btn) => {
    btn.setAttribute('aria-pressed', String(btn.dataset.portMode === draftPortMode));
  });
  const tcp = draftBackend === 'tcp';
  get('tcp-settings').hidden = !tcp;
  get('fixed-field').hidden = !tcp || draftPortMode !== 'fixed';
  get('unix-settings').hidden = draftBackend !== 'unix';
  updateFormState();
}

function populate(config: Config) {
  get<HTMLInputElement>('enabled').checked = config.enabled;
  draftBackend = config.backend;
  draftPortMode = config.port_mode;
  get<HTMLInputElement>('fixed-port').value = String(config.fixed_port);
  get<HTMLInputElement>('mdns-enabled').checked = config.mdns_enabled;
  interfacesTouched = false;
  selectedInterfaces = new Set(config.interfaces ?? []);
  get<HTMLInputElement>('unix-require-ancestor-pidns').checked =
    config.unix_require_ancestor_pidns ?? false;
  get<HTMLInputElement>('unix-peer-context').value = config.unix_peer_context ?? '';
  get<HTMLInputElement>('private-pts').checked = config.private_pts;
  get<HTMLInputElement>('allow-adb-root').checked = config.allow_adb_root;
  syncSegmented();
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) await navigator.clipboard.writeText(text);
    else {
      const area = document.createElement('textarea');
      area.value = text;
      document.body.append(area);
      area.select();
      try {
        if (!document.execCommand('copy')) throw new Error('Clipboard unavailable');
      } finally {
        area.remove();
      }
    }
    return true;
  } catch {
    return false;
  }
}

async function copyWithToast(text: string, successKey: MessageKey = 'copied') {
  if (await copyText(text)) showToast(successKey);
  else showToast('copy_failed', true);
}

function setCopyButtonContent(button: HTMLButtonElement, copied: boolean) {
  button.classList.toggle('copied', copied);
  const label = document.createElement('span');
  label.textContent = t(copied ? 'copied' : 'copy');
  button.replaceChildren(makeIcon(copied ? 'check' : 'copy'), label);
}

function renderCommands(id: string, addresses: string[], verb: string) {
  const parent = get(id);
  const signature = JSON.stringify([locale, verb, addresses]);
  if (parent.dataset.signature === signature) return;
  parent.dataset.signature = signature;
  parent.replaceChildren();
  for (const address of addresses) {
    const row = document.createElement('div');
    row.className = 'command';
    const code = document.createElement('code');
    const command =
      address.startsWith('vsock:') || address.startsWith('unix:')
        ? address
        : `adb ${verb} ${address}`;
    code.textContent = command;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'copy-btn';
    setCopyButtonContent(button, false);
    let resetTimer: number | undefined;
    button.onclick = () => {
      void copyText(command).then((ok) => {
        if (ok) {
          setCopyButtonContent(button, true);
          showToast('copied');
          if (resetTimer !== undefined) window.clearTimeout(resetTimer);
          resetTimer = window.setTimeout(() => {
            setCopyButtonContent(button, false);
            resetTimer = undefined;
          }, 1500);
        } else {
          showToast('copy_failed', true);
        }
      });
    };
    row.append(code, button);
    parent.append(row);
  }
}

function renderPairDigits(code: string) {
  if (pairCodeRendered === code) return;
  pairCodeRendered = code;
  const container = get('pair-code');
  container.replaceChildren();
  const chars = [...code];
  chars.forEach((ch, idx) => {
    if (chars.length === 6 && idx === 3) {
      const sep = document.createElement('span');
      sep.className = 'pair-digit-sep';
      sep.setAttribute('aria-hidden', 'true');
      container.append(sep);
    }
    const tile = document.createElement('span');
    tile.className = 'pair-digit';
    tile.textContent = ch;
    container.append(tile);
  });
}

function renderInterfaces(status: Status) {
  const saved = status.config.interfaces ?? [];
  const active = status.interfaces ?? [];
  const byName = new Map(active.map((info) => [info.name, info]));
  const items: Array<{
    name: string;
    addresses: string[];
    wifi: boolean;
    lan: boolean;
    active: boolean;
  }> = active.map((info) => ({
    name: info.name,
    addresses: info.addresses,
    wifi: info.wifi,
    lan: info.lan,
    active: true,
  }));

  const offline = sortedUnique([...saved, ...(interfacesTouched ? selectedInterfaces : [])]).filter(
    (name) => !byName.has(name),
  );

  for (const name of offline) {
    items.push({ name, addresses: [], wifi: false, lan: false, active: false });
  }

  const checkedFor = (item: { name: string; wifi: boolean }) =>
    interfacesTouched
      ? selectedInterfaces.has(item.name)
      : saved.length > 0
        ? saved.includes(item.name)
        : item.wifi;

  const selectedCount = interfacesTouched ? selectedInterfaces.size : saved.length;
  const modePill = get('interfaces-mode');
  modePill.textContent =
    selectedCount === 0 ? t('interfaces_auto') : t('interfaces_selected', { count: selectedCount });
  modePill.classList.toggle('accent', selectedCount > 0);
  get('interfaces-reset').hidden = selectedCount === 0;

  const signature = JSON.stringify([
    locale,
    items.map((item) => [item.name, item.addresses, item.wifi, item.lan, item.active]),
  ]);
  const container = get('interfaces');
  if (signature === interfacesSignature) {
    container.querySelectorAll<HTMLLabelElement>('.interface-item').forEach((row) => {
      const input = row.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (!input) return;
      const name = input.dataset.interface || '';
      const info = byName.get(name);
      const checked = checkedFor({ name, wifi: info?.wifi ?? false });
      input.checked = checked;
      row.classList.toggle('selected', checked);
    });
    return;
  }

  interfacesSignature = signature;
  container.replaceChildren();
  if (!items.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = t('no_interfaces');
    container.append(empty);
    return;
  }

  for (const item of items) {
    const row = document.createElement('label');
    row.className = 'interface-item';
    const checked = checkedFor(item);
    row.classList.toggle('selected', checked);

    const meta = document.createElement('span');
    meta.className = 'interface-meta';

    const title = document.createElement('span');
    title.className = 'interface-title';
    const name = document.createElement('code');
    name.textContent = item.name;
    title.append(name);

    if (item.wifi) {
      const tag = document.createElement('span');
      tag.className = 'pill accent';
      tag.textContent = 'Wi-Fi';
      title.append(tag);
    } else if (item.lan) {
      const tag = document.createElement('span');
      tag.className = 'pill info';
      tag.textContent = 'LAN';
      title.append(tag);
    }

    const addrs = document.createElement('span');
    addrs.className = 'interface-addrs';
    addrs.textContent = item.active ? item.addresses.join(', ') : t('interface_unavailable');
    meta.append(title, addrs);

    const input = document.createElement('input');
    input.type = 'checkbox';
    input.className = 'checkbox';
    input.dataset.interface = item.name;
    input.checked = checked;
    input.addEventListener('change', () => {
      if (!interfacesTouched) {
        const currentSaved = current?.config.interfaces ?? [];
        selectedInterfaces = new Set(
          currentSaved.length > 0
            ? currentSaved
            : (current?.interfaces ?? []).filter((iface) => iface.wifi).map((iface) => iface.name),
        );
        interfacesTouched = true;
      }
      if (input.checked) selectedInterfaces.add(item.name);
      else selectedInterfaces.delete(item.name);
      if (current) renderInterfaces(current);
      updateFormState();
    });

    row.append(meta, input);
    container.append(row);
  }
}

function shortFingerprint(fp: string): string {
  if (fp.length <= 20) return fp;
  return `${fp.slice(0, 10)}…${fp.slice(-10)}`;
}

function clearPendingRevoke() {
  if (pendingRevoke) {
    window.clearTimeout(pendingRevoke.timer);
    pendingRevoke = undefined;
  }
}

function renderHosts(hosts: Host[]) {
  const signature = JSON.stringify([
    locale,
    hosts,
    pendingRevoke?.fingerprint ?? '',
    [...expandedFingerprints].sort(),
  ]);
  if (signature === hostSignature) return;
  hostSignature = signature;

  const container = get('hosts');
  container.replaceChildren();
  if (!hosts.length) {
    const empty = document.createElement('p');
    empty.className = 'muted';
    empty.textContent = t('no_hosts');
    container.append(empty);
    return;
  }

  for (const host of hosts) {
    const row = document.createElement('article');
    row.className = 'host';

    const info = document.createElement('div');
    info.className = 'host-info';

    const name = document.createElement('span');
    name.className = 'host-name';
    name.textContent = host.name;

    const expanded = expandedFingerprints.has(host.fingerprint);
    const fp = document.createElement('code');
    fp.className = 'host-fp';
    fp.textContent = expanded ? host.fingerprint : shortFingerprint(host.fingerprint);
    fp.title = host.fingerprint;
    fp.addEventListener('click', () => {
      if (expandedFingerprints.has(host.fingerprint)) expandedFingerprints.delete(host.fingerprint);
      else expandedFingerprints.add(host.fingerprint);
      if (current) renderHosts(current.hosts);
    });

    const meta = document.createElement('span');
    meta.className = 'host-meta';
    meta.textContent = host.last_connected
      ? t('last_connected', { date: new Date(host.last_connected * 1000).toLocaleString(locale) })
      : t('never_connected');

    info.append(name, fp, meta);

    const confirming = pendingRevoke?.fingerprint === host.fingerprint;
    const revoke = document.createElement('button');
    revoke.type = 'button';
    revoke.className = confirming ? 'btn-revoke confirming' : 'btn-revoke';
    revoke.textContent = t(confirming ? 'revoke_confirm' : 'revoke');
    revoke.onclick = () => {
      if (pendingRevoke?.fingerprint === host.fingerprint) {
        clearPendingRevoke();
        void action({ op: 'revoke', fingerprint: host.fingerprint }, 'revoked');
        return;
      }
      clearPendingRevoke();
      pendingRevoke = {
        fingerprint: host.fingerprint,
        timer: window.setTimeout(() => {
          pendingRevoke = undefined;
          if (current) renderHosts(current.hosts);
        }, 4000),
      };
      if (current) renderHosts(current.hosts);
    };

    row.append(info, revoke);
    container.append(row);
  }
}

function render(status: Status) {
  const prevConfig = current?.config;
  const wasDirty = initialized && isDirty();
  current = status;

  const versionNode = get('version');
  versionNode.textContent = `v${status.version}`;
  versionNode.hidden = false;

  const effectiveState = unavailable ? 'unavailable' : status.state;
  get('hero-card').dataset.state = effectiveState;

  const pill = get('state-pill');
  pill.dataset.tone = statusTone(status.state, unavailable);
  get('state').textContent = unavailable
    ? t('unavailable')
    : stateNames[status.state]
      ? t(stateNames[status.state])
      : status.state;
  const identity = get('identity');
  identity.textContent = status.root ? 'root' : 'shell';
  identity.classList.toggle('warn', status.root);
  identity.hidden = false;

  const direct = status.config.backend !== 'tcp';
  const backendBadge = get('backend-badge');
  backendBadge.textContent =
    status.config.backend === 'vsock' ? 'vsock' : status.config.backend === 'unix' ? 'Unix' : 'TCP';
  backendBadge.classList.toggle('info', direct);
  backendBadge.hidden = false;

  const enabledSwitch = get<HTMLInputElement>('enabled');
  if (!busy) {
    enabledSwitch.checked = status.config.enabled;
  }
  enabledSwitch.disabled = busy || unavailable;

  const reasonNode = get('reason');
  if (status.reason) {
    reasonNode.textContent = translateBackend(status.reason, locale);
    reasonNode.hidden = false;
  } else {
    reasonNode.textContent = '';
    reasonNode.hidden = true;
  }

  get('connections').textContent = String(status.connections);
  get('host-count').textContent = String(status.hosts.length);
  get('paired-count').hidden = direct;
  get('pair-card').hidden = direct || activeTab !== 'overview';
  get('hosts-card').hidden = direct || activeTab !== 'overview';

  renderCommands('endpoints', status.endpoints, 'connect');
  get('pair-panel').hidden = !status.pairing;
  if (status.pairing) {
    renderPairDigits(status.pairing.code);
    renderCommands('pair-endpoints', status.pairing.endpoints, 'pair');
    const left = Math.max(0, status.pairing.expires_at - Math.floor(Date.now() / 1000));
    const progress = get<HTMLProgressElement>('pair-progress');
    progress.max = PAIR_WINDOW_SECONDS;
    progress.value = Math.min(PAIR_WINDOW_SECONDS, left);
    const timePill = get('pair-time');
    timePill.textContent = t('pair_remaining', {
      time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`,
    });
    timePill.classList.add('accent');
  } else {
    renderPairDigits('');
    renderCommands('pair-endpoints', [], 'pair');
    const timePill = get('pair-time');
    timePill.textContent = t('pair_manual');
    timePill.classList.remove('accent');
  }

  const pairToggle = get<HTMLButtonElement>('pair-toggle');
  pairToggle.textContent = t(status.pairing ? 'pair_stop' : 'pair_start');
  pairToggle.className = status.pairing ? 'btn-danger-outline btn-full' : 'btn-primary btn-full';
  pairToggle.disabled = busy || unavailable || status.state !== 'running';

  if (!initialized) {
    populate(status.config);
    initialized = true;
  } else if (!wasDirty && JSON.stringify(prevConfig) !== JSON.stringify(status.config)) {
    populate(status.config);
  }

  renderInterfaces(status);
  renderHosts(status.hosts);
  updateFormState();
}

function formatLogLines(entries: Log[]): string {
  return [...entries]
    .reverse()
    .map(
      (row) =>
        `${new Date(row.time * 1000).toLocaleTimeString(locale)}  ${translateBackend(row.message, locale)}`,
    )
    .join('\n');
}

function renderLogs() {
  const container = get('logs');
  const copyBtn = get('copy-logs');
  container.replaceChildren();
  if (!logs?.length) {
    copyBtn.hidden = true;
    const empty = document.createElement('div');
    empty.className = 'log-empty';
    empty.textContent = t('no_logs');
    container.append(empty);
    return;
  }
  copyBtn.hidden = false;
  for (const row of [...logs].reverse()) {
    const line = document.createElement('div');
    line.className = 'log-row';
    const time = document.createElement('span');
    time.className = 'log-time';
    time.textContent = new Date(row.time * 1000).toLocaleTimeString(locale);
    const msg = document.createElement('span');
    msg.className = 'log-msg';
    msg.textContent = translateBackend(row.message, locale);
    line.append(time, msg);
    container.append(line);
  }
}

async function fetchLogs(silent = false) {
  try {
    logs = await rpc<Log[]>({ op: 'logs' });
    renderLogs();
  } catch (error) {
    if (!silent) failure(error);
  }
}

async function action(
  request: { op: string; [key: string]: unknown },
  successToast: MessageKey = 'updated',
  resetDraft = false,
) {
  if (busy) return;
  busy = true;
  updateFormState();
  get<HTMLInputElement>('enabled').disabled = true;
  get<HTMLButtonElement>('pair-toggle').disabled = true;
  try {
    const status = await rpc<Status>(request);
    unavailable = false;
    clearError();
    if (resetDraft) {
      populate(status.config);
    }
    render(status);
    showToast(successToast);
    if (logs !== undefined) void fetchLogs(true);
  } catch (error) {
    if (current) get<HTMLInputElement>('enabled').checked = current.config.enabled;
    failure(error);
  } finally {
    busy = false;
    if (current) render(current);
    else updateFormState();
  }
}

function localize() {
  locale = resolveLocale(choice, navigator.languages);
  document.documentElement.lang = locale;
  document.querySelectorAll<HTMLElement>('[data-i18n]').forEach((node) => {
    node.textContent = t(node.dataset.i18n as MessageKey);
  });
  document.querySelectorAll<HTMLElement>('[data-i18n-aria-label]').forEach((node) => {
    node.setAttribute('aria-label', t(node.dataset.i18nAriaLabel as MessageKey));
  });
  document.querySelectorAll<HTMLInputElement>('[data-i18n-placeholder]').forEach((node) => {
    node.placeholder = t(node.dataset.i18nPlaceholder as MessageKey);
  });
  syncLanguageDropdown();
  syncDockIndicator();
  if (current) render(current);
  else if (unavailable) {
    get('state').textContent = t('unavailable');
    get('reason').hidden = true;
    get('identity').hidden = true;
    get('backend-badge').hidden = true;
  }
  renderBanner();
  renderLogs();
  syncSegmented();
}
function selectLanguage(next: LanguagePreference) {
  choice = next;
  try {
    localStorage.setItem(languageStorageKey, choice);
  } catch {
    /* Keep the choice for this page session. */
  }
  setDropdownOpen(false);
  localize();
}

get<HTMLButtonElement>('lang-trigger').addEventListener('click', (event) => {
  event.stopPropagation();
  const menu = get('lang-menu');
  const open = Boolean(menu.hidden);
  setDropdownOpen(open);
  if (open) {
    const selected = menu.querySelector<HTMLButtonElement>('[aria-selected="true"]');
    selected?.focus();
  }
});

document.querySelectorAll<HTMLButtonElement>('#lang-menu .dropdown-option').forEach((option) => {
  option.addEventListener('click', () => {
    selectLanguage(preference(option.dataset.lang ?? null));
    get<HTMLButtonElement>('lang-trigger').focus();
  });
});

get('lang-menu').addEventListener('keydown', (event) => {
  const options = [...document.querySelectorAll<HTMLButtonElement>('#lang-menu .dropdown-option')];
  const currentIdx = options.indexOf(document.activeElement as HTMLButtonElement);
  if (event.key === 'Escape') {
    event.preventDefault();
    setDropdownOpen(false);
    get<HTMLButtonElement>('lang-trigger').focus();
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    options[(currentIdx + 1) % options.length]?.focus();
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    options[(currentIdx - 1 + options.length) % options.length]?.focus();
  }
});

document.addEventListener('click', (event) => {
  const dropdown = get('lang-dropdown');
  if (!dropdown.contains(event.target as Node)) setDropdownOpen(false);
});

window.addEventListener('languagechange', () => {
  if (choice === 'auto') localize();
});

get('banner-close').addEventListener('click', clearError);

get<HTMLInputElement>('enabled').addEventListener('change', () => {
  if (!current) return;
  const next = get<HTMLInputElement>('enabled').checked;
  void action(
    { op: 'configure', config: { ...current.config, enabled: next } },
    next ? 'toggled_on' : 'toggled_off',
  ).then(() => {
    void runTs([next ? 'boot' : 'stop']).catch(() => {
      /* Companion binary may not be installed. */
    });
  });
});

document.querySelectorAll<HTMLButtonElement>('#backend-group button').forEach((btn) => {
  btn.addEventListener('click', () => {
    const next = btn.dataset.backend;
    draftBackend = next === 'vsock' || next === 'unix' ? next : 'tcp';
    syncSegmented();
  });
});

document.querySelectorAll<HTMLButtonElement>('#port-mode-group button').forEach((btn) => {
  btn.addEventListener('click', () => {
    draftPortMode = btn.dataset.portMode === 'fixed' ? 'fixed' : 'random';
    syncSegmented();
  });
});

get('fixed-port').addEventListener('input', updateFormState);
get('mdns-enabled').addEventListener('change', updateFormState);
get('unix-require-ancestor-pidns').addEventListener('change', updateFormState);
get('unix-peer-context').addEventListener('input', updateFormState);
get('allow-adb-root').addEventListener('change', updateFormState);
get('private-pts').addEventListener('change', updateFormState);

get('interfaces-reset').addEventListener('click', () => {
  interfacesTouched = true;
  selectedInterfaces = new Set();
  if (current) renderInterfaces(current);
  updateFormState();
});

get('discard').addEventListener('click', () => {
  if (!current) return;
  populate(current.config);
  renderInterfaces(current);
  updateFormState();
});

get('pair-code-btn').addEventListener('click', () => {
  if (!current?.pairing?.code) return;
  void copyWithToast(current.pairing.code, 'code_copied');
});

get('pair-toggle').addEventListener('click', () => {
  const stopping = Boolean(current?.pairing);
  void action(
    { op: stopping ? 'pair_stop' : 'pair_start' },
    stopping ? 'pair_closed' : 'pair_opened',
  );
});

get('settings').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!current) return;
  let port = parsePort();
  if (port === null) {
    if (draftBackend === 'tcp' && draftPortMode === 'fixed') {
      showError('invalid_port');
      return;
    }
    port = current.config.fixed_port ?? 5555;
  }
  const peerContext = parsePeerContext();
  if (!peerContext.valid) {
    if (draftBackend === 'unix') {
      showError('invalid_peer_context');
      return;
    }
  }
  const config: Config = {
    enabled: current.config.enabled,
    backend: draftBackend,
    port_mode: draftPortMode,
    fixed_port: port,
    mdns_enabled: get<HTMLInputElement>('mdns-enabled').checked,
    interfaces: currentDraftInterfaces(),
    unix_require_ancestor_pidns: get<HTMLInputElement>('unix-require-ancestor-pidns').checked,
    unix_peer_context: peerContext.valid ? peerContext.value : current.config.unix_peer_context,
    private_pts: get<HTMLInputElement>('private-pts').checked,
    allow_adb_root: get<HTMLInputElement>('allow-adb-root').checked,
  };
  void action({ op: 'configure', config }, 'saved', true);
});

get('refresh-logs').addEventListener('click', () => {
  void fetchLogs(false);
});

get('copy-logs').addEventListener('click', () => {
  if (!logs?.length) return;
  void copyWithToast(formatLogLines(logs), 'logs_copied');
});

async function refresh() {
  if (busy || polling || document.hidden) return;
  polling = true;
  try {
    const status = await rpc<Status>({ op: 'status' });
    const recovered = unavailable;
    unavailable = false;
    if (recovered) clearError();
    render(status);
    if (!logsAutoLoaded) {
      logsAutoLoaded = true;
      void fetchLogs(true);
    }
  } catch (error) {
    unavailable = true;
    if (current) render(current);
    else {
      get('hero-card').dataset.state = 'unavailable';
      get('state-pill').dataset.tone = 'danger';
      get('state').textContent = t('unavailable');
      get('reason').hidden = true;
      get('identity').hidden = true;
      get('backend-badge').hidden = true;
      get<HTMLInputElement>('enabled').disabled = true;
    }
    failure(error);
  } finally {
    polling = false;
  }
}

type TsStatus = {
  installed: boolean;
  version: string;
  running: boolean;
  pid: number;
  enabled: boolean;
  port: number;
  socket: string;
  has_auth_key: boolean;
  download_url: string;
  power_policy?: string;
  detail: null | {
    state?: string;
    ipv4?: string | null;
    ipv6?: string | null;
    auth_url?: string | null;
    active_conns?: number;
    error?: string | null;
  };
};

type TsUpdateCheck = {
  ok: boolean;
  installed: boolean;
  has_update: boolean;
  current_sha: string;
  latest_sha: string;
};

const TS_SCRIPT = '/data/adb/modules/altdb/ts.sh';
let tsBusy = false;
let tsInstalled = false;

function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

async function runTsRaw<T>(args: string[]): Promise<T> {
  const command = `sh ${TS_SCRIPT} ${args.map(shQuote).join(' ')}`;
  const { errno, stdout, stderr } = await exec(command);
  if (errno !== 0) {
    throw new Error((stderr || stdout || '').trim() || `exit ${errno}`);
  }
  return JSON.parse(stdout.trim()) as T;
}

function runTs(args: string[]): Promise<TsStatus> {
  return runTsRaw<TsStatus>(args);
}

function renderTsStatus(st: TsStatus) {
  const pill = get('ts-status-pill');
  const label = get('ts-state');
  const errEl = get('ts-error');
  const heroEpEl = get('ts-hero-endpoint');
  const authBox = get('ts-auth-box');
  const enabledEl = get<HTMLInputElement>('ts-enabled');
  const portEl = get<HTMLInputElement>('ts-port');
  const urlEl = get<HTMLInputElement>('ts-url');
  const policyEl = get<HTMLSelectElement>('ts-policy');
  const installBtn = get<HTMLButtonElement>('ts-install');

  tsInstalled = st.installed;
  enabledEl.checked = st.enabled;
  enabledEl.disabled = !st.installed || tsBusy;
  if (document.activeElement !== portEl) {
    portEl.value = st.port > 0 ? String(st.port) : '';
  }
  if (document.activeElement !== urlEl) urlEl.value = st.download_url || '';
  if (document.activeElement !== policyEl) policyEl.value = st.power_policy || 'always';
  installBtn.disabled = tsBusy;
  if (!tsBusy) {
    installBtn.textContent = t(st.installed ? 'ts_update' : 'ts_install');
  }

  const detailState = st.detail?.state;
  if (!st.installed) {
    pill.dataset.tone = 'muted';
    label.textContent = t('ts_not_installed');
  } else if (!st.running) {
    if (detailState === 'error') {
      pill.dataset.tone = 'danger';
      label.textContent = t('ts_error');
    } else {
      pill.dataset.tone = 'muted';
      label.textContent = `${t('ts_stopped')}${st.version ? ` v${st.version}` : ''}`;
    }
  } else if (detailState === 'needs_login') {
    pill.dataset.tone = 'warn';
    label.textContent = t('ts_needs_login');
  } else if (detailState === 'error') {
    pill.dataset.tone = 'danger';
    label.textContent = t('ts_error');
  } else if (detailState === 'running') {
    pill.dataset.tone = 'ok';
    label.textContent = `${t('ts_running')}${st.version ? ` v${st.version}` : ''}`;
  } else {
    pill.dataset.tone = 'starting';
    label.textContent = t('ts_starting');
  }

  if (st.detail?.error) {
    errEl.hidden = false;
    errEl.textContent = st.detail.error;
  } else {
    errEl.hidden = true;
    errEl.textContent = '';
  }

  if (
    st.running &&
    detailState === 'needs_login' &&
    st.detail?.auth_url &&
    st.detail.auth_url.startsWith('https://')
  ) {
    const authUrl = st.detail.auth_url;
    if (authBox.dataset.authUrl !== authUrl) {
      const hint = document.createElement('p');
      hint.className = 'muted';
      hint.textContent = t('ts_login_hint');
      const row = document.createElement('div');
      row.className = 'ts-auth-row';
      const link = document.createElement('a');
      link.className = 'command ts-auth-link';
      link.href = authUrl;
      link.addEventListener('click', (event) => {
        event.preventDefault();
        // Launch the system browser directly since KernelSU WebView may block target="_blank".
        void exec(`am start -a android.intent.action.VIEW -d ${shQuote(authUrl)}`).catch(() => {
          void copyWithToast(authUrl, 'copied');
        });
      });
      const text = document.createElement('span');
      text.className = 'mono';
      text.textContent = authUrl;
      link.append(text);
      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn-secondary ts-copy-btn';
      copyBtn.append(makeIcon('copy'));
      copyBtn.setAttribute('aria-label', t('copy'));
      copyBtn.addEventListener('click', () => {
        void copyWithToast(authUrl, 'copied');
      });
      row.append(link, copyBtn);
      authBox.replaceChildren(hint, row);
      authBox.dataset.authUrl = authUrl;
    }
    authBox.hidden = false;
  } else {
    authBox.hidden = true;
    delete authBox.dataset.authUrl;
  }

  if (st.running && st.detail?.ipv4) {
    const addr = `${st.detail.ipv4}:${st.port}`;
    if (!heroEpEl.querySelector('.ts-hero-details')) {
      const details = document.createElement('details');
      details.className = 'ts-advanced ts-hero-details';
      const summary = document.createElement('summary');
      summary.textContent = 'Tailscale';
      const list = document.createElement('div');
      list.id = 'ts-hero-commands';
      list.className = 'commands';
      details.append(summary, list);
      heroEpEl.replaceChildren(details);
    }
    // Reuse native renderCommands so layout, signature caching, and copy feedback match altdb.
    renderCommands('ts-hero-commands', [addr], 'connect');
    heroEpEl.hidden = false;
  } else {
    heroEpEl.hidden = true;
    heroEpEl.replaceChildren();
  }
}

async function refreshTsStatus() {
  if (tsBusy || document.hidden) return;
  try {
    renderTsStatus(await runTs(['status']));
  } catch {
    /* Module script may be unavailable during host preview. */
  }
}

get('ts-install').addEventListener('click', () => {
  if (tsBusy) return;
  const btn = get<HTMLButtonElement>('ts-install');
  const url = get<HTMLInputElement>('ts-url').value.trim();
  tsBusy = true;
  btn.disabled = true;

  const doInstall = () => {
    btn.textContent = t('ts_installing');
    return runTs(url ? ['install', url] : ['install']).then((st) => {
      renderTsStatus(st);
      showToast('updated');
    });
  };

  const task = tsInstalled
    ? (() => {
        btn.textContent = t('ts_checking');
        return runTsRaw<TsUpdateCheck>(url ? ['check-update', url] : ['check-update']).then(
          (check) => {
            if (!check.has_update) {
              showToast('ts_up_to_date');
              return;
            }
            const shortSha = (check.latest_sha || '').slice(0, 8) || 'new';
            if (!window.confirm(t('ts_update_confirm').replace('{hash}', shortSha))) {
              return;
            }
            return doInstall();
          },
        );
      })()
    : doInstall();

  void task
    .catch((err) => {
      showError('error_detail', err instanceof Error ? err.message : String(err));
    })
    .finally(() => {
      tsBusy = false;
      btn.disabled = false;
      btn.textContent = t(tsInstalled ? 'ts_update' : 'ts_install');
      void refreshTsStatus();
    });
});

get('ts-save').addEventListener('click', () => {
  if (tsBusy) return;
  const portInput = get<HTMLInputElement>('ts-port').value.trim();
  const port = portInput
    ? Number(portInput)
    : current?.config.port_mode === 'fixed'
      ? current.config.fixed_port
      : 5555;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    showError('invalid_port');
    return;
  }
  const enabled = get<HTMLInputElement>('ts-enabled').checked ? '1' : '0';
  const url = get<HTMLInputElement>('ts-url').value.trim();
  const policy = get<HTMLSelectElement>('ts-policy').value || 'always';
  const keyInput = get<HTMLInputElement>('ts-auth-key');
  const keyArg = keyInput.value.trim() ? keyInput.value.trim() : '__KEEP__';
  const saveBtn = get<HTMLButtonElement>('ts-save');
  tsBusy = true;
  saveBtn.disabled = true;
  void runTs(['save', enabled, String(port), '/data/adb/altdb/transport.sock', url, keyArg, policy])
    .then((st) => {
      keyInput.value = '';
      renderTsStatus(st);
      showToast('saved');
    })
    .catch((err) => {
      showError('error_detail', err instanceof Error ? err.message : String(err));
    })
    .finally(() => {
      tsBusy = false;
      saveBtn.disabled = false;
    });
});

get('ts-enabled').addEventListener('change', () => {
  if (tsBusy) return;
  const enabledEl = get<HTMLInputElement>('ts-enabled');
  const enabled = enabledEl.checked ? '1' : '0';
  const pill = get('ts-status-pill');
  const label = get('ts-state');
  // Optimistic UI feedback while the background process starts or stops.
  pill.dataset.tone = enabled === '1' ? 'starting' : 'muted';
  label.textContent = t(enabled === '1' ? 'ts_starting' : 'ts_stopped');
  enabledEl.disabled = true;
  tsBusy = true;
  void runTs([enabled === '1' ? 'start' : 'stop'])
    .then((st) => {
      renderTsStatus(st);
      showToast(enabled === '1' ? 'toggled_on' : 'toggled_off');
    })
    .catch((err) => {
      showError('error_detail', err instanceof Error ? err.message : String(err));
      void refreshTsStatus();
    })
    .finally(() => {
      tsBusy = false;
      enabledEl.disabled = false;
    });
});

type TabId = 'overview' | 'logs' | 'settings';
const tabStorageKey = 'altdb.tab';
let activeTab: TabId = 'overview';
try {
  const saved = sessionStorage.getItem(tabStorageKey);
  if (saved === 'overview' || saved === 'logs' || saved === 'settings') activeTab = saved;
} catch {
  /* Storage may be disabled in WebView. */
}

const tabOrder: TabId[] = ['overview', 'logs', 'settings'];
let tsRefreshTimer = 0;

function syncDockIndicator() {
  const indicator = document.querySelector<HTMLElement>('.dock-indicator');
  if (!indicator) return;
  const idx = tabOrder.indexOf(activeTab);
  // Three equal CSS grid columns allow pure GPU transform without layout reads.
  indicator.style.transform = `translate3d(${idx * 100}%, 0, 0)`;
}

function setActiveTab(tab: TabId, animate = true) {
  activeTab = tab;
  if (tsRefreshTimer) {
    window.clearTimeout(tsRefreshTimer);
    tsRefreshTimer = 0;
  }
  try {
    sessionStorage.setItem(tabStorageKey, tab);
  } catch {
    /* Storage may be disabled in WebView. */
  }
  const direct = current ? current.config.backend !== 'tcp' : false;
  for (const btn of document.querySelectorAll<HTMLButtonElement>('.dock-item[data-tab]')) {
    btn.setAttribute('aria-pressed', String(btn.dataset.tab === tab));
  }
  for (const panel of document.querySelectorAll<HTMLElement>('[data-tab-panel]')) {
    const isCurrent = panel.dataset.tabPanel === tab;
    const shouldHide =
      panel.id === 'pair-card' || panel.id === 'hosts-card' ? direct || !isCurrent : !isCurrent;
    const wasHidden = panel.hidden;
    panel.classList.remove('tab-enter');
    panel.hidden = shouldHide;
    if (animate && !shouldHide && wasHidden) {
      panel.classList.add('tab-enter');
    }
  }
  syncDockIndicator();
  if (tab === 'logs') {
    void fetchLogs(true);
  }
  if (tab === 'settings') {
    tsRefreshTimer = window.setTimeout(() => {
      tsRefreshTimer = 0;
      if (activeTab === 'settings') void refreshTsStatus();
    }, 220);
  }
}

window.addEventListener('resize', syncDockIndicator);

for (const btn of document.querySelectorAll<HTMLButtonElement>('.dock-item[data-tab]')) {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab as TabId | undefined;
    if (tab && tab !== activeTab) setActiveTab(tab, true);
  });
}

localize();
setActiveTab(activeTab, false);
window.requestAnimationFrame(syncDockIndicator);
void refresh();
void refreshTsStatus();
window.setInterval(() => {
  void refresh();
  void refreshTsStatus();
}, 3000);
