const WEBHOOK_PATH = '/github';
// Leave headroom for GitHub's 10-second webhook deadline across both attempts.
const TELEGRAM_TIMEOUT_MS = 4000;
const TELEGRAM_RETRY_DELAY_MS = 300;
const TELEGRAM_TEXT_LIMIT = 4096;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

function reply(status, message, headers = {}) {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', ...headers },
  });
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function verifySignature(body, signature, secret) {
  const match = /^sha256=([0-9a-f]{64})$/i.exec(signature);
  if (!match || match[0] !== signature) return false;
  const mac = Uint8Array.from(match[1].match(/../g), (pair) => Number.parseInt(pair, 16));
  const key = await crypto.subtle.importKey(
    'raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify'],
  );
  // Verify the exact bytes sent by GitHub, before decoding or parsing JSON.
  return crypto.subtle.verify('HMAC', key, mac, body);
}

function truncate(text, max) {
  if (text.length <= max) return text;
  return text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function field(value, max = 180, fallback = '未知') {
  if (typeof value !== 'string') return fallback;
  const clean = value.replace(/[\s\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069]+/g, ' ').trim();
  return clean ? truncate(clean, max) : fallback;
}

function sha(value) {
  if (typeof value !== 'string' || !/^[a-f0-9]{7,64}$/i.test(value)) return '未知';
  return /^0+$/.test(value) ? '无' : value.slice(0, 7);
}

function githubUrl(value) {
  if (typeof value !== 'string' || value.length > 1200) return null;
  try {
    const url = new URL(value);
    if (url.origin === 'https://github.com' && !url.username && !url.password && url.href.length <= 1200) return url;
  } catch {
    // Optional links may be absent or malformed.
  }
  return null;
}

function linked(text, url) {
  return { text, url: githubUrl(url)?.href };
}

function message(lines) {
  const entities = [];
  let text = '';
  for (const parts of lines) {
    if (text) text += '\n';
    for (const part of parts) {
      if (part.url) entities.push({ type: 'text_link', offset: text.length, length: part.text.length, url: part.url });
      text += part.text ?? part;
    }
  }
  const clipped = truncate(text, TELEGRAM_TEXT_LIMIT);
  return { text: clipped, entities: entities.filter(e => e.offset + e.length <= clipped.length) };
}

function commitRow(id, title, url) {
  return [linked(sha(id), url), ' ' + field(title?.split('\n', 1)[0], 260, '（无摘要）')];
}

function pushAction(p) {
  if (p.deleted) return 'Push (delete)';
  if (p.created) return 'Push (create)';
  return p.forced ? 'Force Push' : 'Push';
}

function pushText(p, actor, repo) {
  const commits = Array.isArray(p.commits) ? p.commits.filter(isObject) : [];
  if (p.head_commit?.id && !commits.some(c => c.id === p.head_commit.id)) commits.push(p.head_commit);
  const ref = field(p.ref).replace(/^refs\/heads\//, '');
  return message([
    [`${pushAction(p)} · ${actor} → ${repo}:${ref} · ${commits.length} 个提交`],
    [linked(`${sha(p.before)} → ${sha(p.after)}`, p.compare)],
    ...commits.slice(0, 100).map(c => commitRow(c.id, c.message, c.url ?? `https://github.com/${repo}/commit/${c.id}`)),
  ]);
}

function prBranch(branch, fallbackRepo) {
  return `${field(branch?.repo?.full_name, 180, fallbackRepo)}:${field(branch?.ref)}`;
}

async function commitRows(p, env) {
  const number = p.pull_request.number ?? p.number;
  const repo = p.repository?.full_name;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isSafeInteger(number)) return [['提交列表暂不可用']];
  const headers = { 'User-Agent': 'telegram-events-worker' };
  if (env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + env.GITHUB_TOKEN;
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/pulls/${number}/commits?per_page=100`,
      { headers, signal: AbortSignal.timeout(2000), redirect: 'error' });
    if (!response.ok) return [['提交列表暂不可用']];
    const commits = await response.json();
    return commits.map(c => commitRow(c.sha, c.commit.message, c.html_url));
  } catch {
    return [['提交列表暂不可用']];
  }
}

async function prText(p, env, actor, repo, risk) {
  const pr = p.pull_request;
  const url = githubUrl(pr.html_url);
  const action = { opened: 'Opened', reopened: 'Reopened', synchronize: 'Updated', edited: 'Edited' }[p.action];
  const rows = await commitRows(p, env);
  return message([
    [`PR ${action} · ${actor}`, risk ? ` · ⚠ ${risk}` : ''],
    [`${prBranch(pr.head, '源仓库未知')} → ${prBranch(pr.base, repo)}`],
    [linked(`${sha(pr.base?.sha)} → ${sha(pr.head?.sha)}`, url && url.origin + url.pathname.replace(/\/$/, '') + '/files')],
    [linked(`#${pr.number ?? p.number} ${field(pr.title, 260, '（无标题）')}`, url?.href)],
    ...rows,
  ]);
}

// Map runtime errors to fixed labels. Never emit raw exception text or URLs.
function telegramFailureKind(error) {
  const name = typeof error?.name === 'string' ? error.name : '';
  const message = typeof error?.message === 'string' ? error.message : '';
  if (name === 'TimeoutError' || /timed? out|timeout/i.test(message)) return 'timeout';
  if (name === 'AbortError') return 'aborted';
  return telegramMessageKind(message, name);
}

function telegramMessageKind(message, name) {
  if (/too many subrequests/i.test(message)) return 'subrequest_limit';
  if (/\bdns\b|\bgetaddrinfo\b|name resolution|could not resolve/i.test(message)) return 'dns_hint';
  if (/\btls\b|\bssl\b|certificate|handshake/i.test(message)) return 'tls_hint';
  if (/network connection lost|connection reset|connection refused|\bECONNRESET\b|\bECONNREFUSED\b/i.test(message)) return 'connection_hint';
  if (/fetch api cannot load|invalid url|failed to parse url/i.test(message)) return 'url_or_fetch_policy_hint';
  return name === 'TypeError' ? 'fetch_type_error' : 'unknown';
}

function telegramRequestFailure(kind, response, log) {
  const message = kind === 'timeout' ? 'telegram_timeout'
    : response ? 'telegram_invalid_response' : 'telegram_fetch_failed';
  console.error(message, { ...log, kind });
  return {
    status: kind === 'timeout' ? 504 : 502,
    message: 'Telegram request failed',
    retryable: response ? response.status >= 500 : kind !== 'subrequest_limit',
  };
}

function telegramResult(response, result, log) {
  if (!response.ok || result?.ok !== true) {
    const errorCode = result?.error_code;
    const retryAfter = result?.parameters?.retry_after;
    console.error('telegram_rejected', {
      ...log,
      telegramErrorCode: Number.isSafeInteger(errorCode) ? errorCode : undefined,
      retryAfterSeconds: Number.isSafeInteger(retryAfter) ? retryAfter : undefined,
    });
    return { status: 502, message: 'Telegram rejected the message', retryable: response.status >= 500 };
  }
  return { status: 200, message: 'OK' };
}

async function attemptTelegram(url, body, log) {
  const started = Date.now();
  const signal = AbortSignal.timeout(TELEGRAM_TIMEOUT_MS);
  const diagnostics = (response) => ({
    ...log,
    telegramHttpStatus: response?.status,
    elapsedMs: Date.now() - started,
  });
  let response;
  let result;
  try {
    response = await fetch(url, {
      method: 'POST',
      redirect: 'manual',
      signal,
      headers: { 'content-type': 'application/json' },
      body,
    });
    if (REDIRECT_STATUSES.has(response.status)) {
      // Do not follow redirects or print Location: both could expose credentials.
      console.error('telegram_redirect', diagnostics(response));
      return { status: 502, message: 'Unexpected Telegram redirect' };
    }
    result = await response.json();
  } catch (error) {
    const kind = signal.aborted ? 'timeout' : telegramFailureKind(error);
    return telegramRequestFailure(kind, response, diagnostics(response));
  }
  return telegramResult(response, result, diagnostics(response));
}

async function sendTelegram(env, text, log) {
  const token = env.TG_BOT_TOKEN;
  const chatId = typeof env.TG_CHAT_ID === 'string' ? env.TG_CHAT_ID.trim() : '';
  if (typeof token !== 'string' || token !== token.trim() || !/^\d+:[A-Za-z0-9_-]+$/.test(token) || !chatId) {
    console.error('telegram_config_invalid', log);
    return reply(500, 'Telegram configuration error');
  }

  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const body = JSON.stringify({
    chat_id: chatId,
    ...(typeof text === 'string' ? { text: truncate(text, TELEGRAM_TEXT_LIMIT) } : text),
    link_preview_options: { is_disabled: true },
    // No parse_mode: send GitHub fields as plain text.
  });

  const first = await attemptTelegram(url, body, { ...log, attempt: 1 });
  if (!first.retryable) return reply(first.status, first.message);

  // sendMessage is not idempotent: a lost response can produce a duplicate.
  await new Promise((resolve) => setTimeout(resolve, TELEGRAM_RETRY_DELAY_MS));
  const second = await attemptTelegram(url, body, { ...log, attempt: 2 });
  return reply(second.status, second.message);
}

const roles = new Map(Object.entries({
  read: 1, pull: 1, triage: 2, write: 3, push: 3, maintain: 4, admin: 5,
}));

function memberReason(p) {
  const change = p.changes?.permission;
  const role = change?.to ?? p.member?.role_name;
  const level = roles.get(role);
  const old = change?.from ?? p.changes?.old_permission?.from;
  return memberChange(p, level, old);
}

function memberChange(p, level, old) {
  if (p.action === 'added') {
    if (p.repository?.private || level >= 3 || !level) return '新增协作者';
  }
  if (p.action !== 'edited') return;
  if (level > roles.get(old)) return '协作者提权';
  if (!level || !roles.has(old)) return '协作者权限变更，级别待核实';
}

function memberDetail(p) {
  const reason = memberReason(p);
  if (reason) return `${reason}：${field(p.member?.login)}`;
}

function securityDetail(p) {
  const before = p.changes?.from?.security_and_analysis ?? {};
  const after = p.repository?.security_and_analysis ?? {};
  const disabled = Object.keys(before).filter(key =>
    before[key]?.status === 'enabled' && after[key]?.status === 'disabled');
  if (disabled.length) return '安全功能关闭：' + disabled.map(key => field(key)).join(', ');
}

function rulesetDetail(p) {
  const rule = p.repository_ruleset;
  if (!isObject(rule)) return;
  const label = field(rule.name);
  if (p.action === 'deleted' && rule.enforcement === 'active') return '删除强制规则集：' + label;
  if (p.action !== 'edited') return;
  if (reducedEnforcement(p.changes, rule)) return '降低规则执行级别：' + label;
  if (rule.enforcement === 'active' && changedRules(p.changes)) return '规则约束或绕过范围变更，请核实：' + label;
}

function reducedEnforcement(changes, rule) {
  return changes?.enforcement?.from === 'active' && rule.enforcement !== 'active';
}

function changedRules(changes = {}) {
  // GitHub may omit the bypass actor delta on edit.
  if (!Object.keys(changes).length) return true;
  return Boolean(changes.bypass_actors || changes.rules?.deleted?.length ||
    changes.rules?.updated?.length || changes.conditions);
}

const strength = new Map([[false, 0], [true, 1], ['off', 0], ['non_admins', 1], ['everyone', 2]]);

function weakened(key, before, after) {
  if (Array.isArray(before) && Array.isArray(after)) {
    if (key === 'authorized_actor_names') return after.some(actor => !before.includes(actor));
    return before.some(item => !after.includes(item));
  }
  if (typeof before === 'number') return after < before;
  const delta = strength.get(after) - strength.get(before);
  return key.startsWith('allow_') ? delta > 0 : delta < 0;
}

function branchRuleDetail(p) {
  const name = field(p.rule?.name);
  if (p.action === 'deleted') return '删除分支保护规则：' + name;
  if (p.action !== 'edited') return;
  const keys = Object.entries(p.changes ?? {}).filter(([key, change]) =>
    weakened(key, change.from, p.rule?.[key])).map(([key]) => field(key));
  if (keys.length) return `削弱分支保护：${name}（${keys.join(', ')}）`;
}

function removedRepos(p) {
  if (p.action !== 'removed') return;
  const repos = (p.repositories_removed ?? []).map(repo => field(repo.full_name));
  return `移出监控（${repos.length} 个仓库）：${repos.join(', ')}`;
}

const securityEvents = new Map([
  ['member', memberDetail],
  ['security_and_analysis', securityDetail],
  ['repository_ruleset', rulesetDetail],
  ['branch_protection_rule', branchRuleDetail],
  ['installation_repositories', removedRepos],
  ['repository', p => new Map([['publicized', '仓库转为公开'], ['deleted', '删除仓库'], ['transferred', '转移仓库']]).get(p.action)],
  ['installation', p => new Map([['suspend', '暂停监控 App'], ['deleted', '卸载监控 App']]).get(p.action)],
  ['branch_protection_configuration', p => p.action === 'disabled' && '仓库全部分支保护已关闭'],
]);

function importantBranch(branch, repo) {
  return typeof branch === 'string' && (branch === repo?.default_branch || /^(?:release|releases)(?:\/|$)/.test(branch));
}

function sensitivePath(path) {
  return /(?:^|\/)CODEOWNERS$|^\.github\/(?:workflows|actions)\/|^(?:scripts\/)?(?:release|deploy)(?:[./_-]|$)/i.test(path);
}

function sensitiveCommit(commit) {
  return ['added', 'modified', 'removed'].some(key => commit[key]?.some(sensitivePath));
}

function urgentPush(p) {
  const ref = p.ref ?? '';
  if (ref.startsWith('refs/tags/')) return p.deleted || p.forced;
  if (importantBranch(ref.replace(/^refs\/heads\//, ''), p.repository) && (p.forced || p.deleted)) return true;
  return (p.commits ?? []).some(sensitiveCommit);
}

async function digest(env, line) {
  const id = env.ACTIVITY_DIGEST.idFromName('activity');
  return env.ACTIVITY_DIGEST.get(id).fetch('https://digest.internal/', { method: 'POST', body: line });
}

export class ActivityDigest {
  constructor(state, env) {
    this.state = state;
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const line = await request.text();
    if (new URL(request.url).pathname === '/pr') {
      return this.state.blockConcurrencyWhile(() => this.firstPrAlert(JSON.parse(line)));
    }
    await this.storage.transaction(async tx => {
      const count = await tx.get(line) ?? 0;
      await tx.put(line, count + 1);
      if (await tx.getAlarm() === null) await tx.setAlarm(Date.now() + 600000);
    });
    return reply(200, 'Queued');
  }

  async firstPrAlert(text) {
    if (await this.storage.get('alerted')) return reply(200, 'Already notified');
    const result = await sendTelegram(this.env, text, { event: 'pull_request' });
    if (result.ok) await this.storage.put('alerted', true);
    return result;
  }

  async alarm() {
    // Limit each message; subsequent batches retain their own alarm.
    const entries = await this.storage.list({ limit: 6 });
    if (!entries.size) return;
    const lines = Array.from(entries, ([line, count]) => `${line} ×${count}`);
    const result = await sendTelegram(this.env, ['GitHub 活动摘要', ...lines].join('\n'), { event: 'digest' });
    if (!result.ok) throw new Error('Digest delivery failed');
    await this.storage.transaction(async tx => {
      for (const [line, sent] of entries) {
        const remaining = await tx.get(line) - sent;
        if (remaining > 0) await tx.put(line, remaining);
        else await tx.delete(line);
      }
      if ((await tx.list({ limit: 1 })).size) await tx.setAlarm(Date.now() + 1000);
    });
  }
}

async function prFileRisk(p, env) {
  const name = p.repository?.full_name;
  const number = p.pull_request.number ?? p.number;
  if (!/^[\w.-]+\/[\w.-]+$/.test(name) || !Number.isSafeInteger(number)) return '文件待核实';
  return inspectPrFiles(name, number, env);
}

async function inspectPrFiles(name, number, env) {
  const headers = { 'User-Agent': 'telegram-events-worker', Accept: 'application/vnd.github+json' };
  if (env.GITHUB_TOKEN) headers.Authorization = 'Bearer ' + env.GITHUB_TOKEN;
  const signal = AbortSignal.timeout(2500);
  try {
    for (let page = 1; page <= 30; page++) {
      const response = await fetch(`https://api.github.com/repos/${name}/pulls/${number}/files?per_page=100&page=${page}`,
        { headers, signal, redirect: 'error' });
      if (!response.ok) break;
      const files = await response.json();
      const match = files.find(file => sensitivePath(file.filename) || sensitivePath(file.previous_filename));
      if (match) return '敏感文件：' + field(match.filename);
      if (files.length < 100) return '';
    }
  } catch {
    // Surface incomplete inspection in the alert.
  }
  return '文件待核实';
}

async function activityEvent(event, p, env, log, actor, repo) {
  if (event === 'push') {
    if (urgentPush(p) || !env.ACTIVITY_DIGEST) return sendTelegram(env, pushText(p, actor, repo), log);
    return digest(env, [repo, actor, 'Push', field(p.ref)].join(' · '));
  }
  if (!isObject(p.pull_request)) return reply(400, 'Missing or invalid pull_request');
  if (!['opened', 'reopened', 'synchronize', 'edited'].includes(p.action)) return reply(200, 'Ignored action');
  return handlePrActivity(p, env, log, actor, repo);
}

async function handlePrActivity(p, env, log, actor, repo) {
  if (p.action === 'edited' && !p.changes?.base) return reply(200, 'Ignored action');
  if (importantBranch(p.pull_request.base?.ref, p.repository)) {
    const risk = await prFileRisk(p, env);
    if (risk) return sendPrRisk(p, env, log, await prText(p, env, actor, repo, risk), risk);
  }
  if (!['opened', 'reopened'].includes(p.action)) return reply(200, 'Ignored action');
  if (!env.ACTIVITY_DIGEST) return sendTelegram(env, await prText(p, env, actor, repo), log);
  return digest(env, [repo, actor, 'PR', field(p.pull_request.html_url, 220)].join(' · '));
}

async function sendPrRisk(p, env, log, text, risk) {
  if (!env.ACTIVITY_DIGEST || risk === '文件待核实') return sendTelegram(env, text, log);
  const id = env.ACTIVITY_DIGEST.idFromName('pr:' + p.pull_request.html_url);
  return env.ACTIVITY_DIGEST.get(id).fetch('https://digest.internal/pr', { method: 'POST', body: JSON.stringify(text) });
}

async function dispatchEvent(event, p, env, log) {
  const actor = field(p.sender?.login);
  const repo = field(p.repository?.full_name);
  if (!securityEvents.has(event)) return activityEvent(event, p, env, log, actor, repo);
  const detail = securityEvents.get(event)(p);
  if (!detail) return reply(200, 'Ignored action');
  const account = field(p.installation?.account?.login ?? p.organization?.login, 180, repo);
  return sendTelegram(env, [`GitHub 安全提醒：${detail}`, `操作者：${actor}`, `范围：${repo === '未知' ? account : repo}`].join('\n'), log);
}

const supportedEvents = new Set(['ping', 'push', 'pull_request', ...securityEvents.keys()]);

async function handleVerifiedEvent(event, body, env, log) {
  if (event === 'ping') return reply(200, 'Pong');
  if (!supportedEvents.has(event)) return reply(200, 'Ignored event');

  let payload;
  try {
    payload = JSON.parse(decoder.decode(body));
  } catch {
    return reply(400, 'Invalid JSON');
  }
  if (!isObject(payload)) return reply(400, 'Invalid payload');

  return dispatchEvent(event, payload, env, log);
}

const programs = new Set(['sshd-session', 'sudo', 'su', 'unix_chkpwd']);
const levels = ['emerg', 'alert', 'crit', 'err', 'warning', 'notice', 'info', 'debug'];

function identities(env) {
  return new Set((env.ALLOWED_IDENTITY ?? '').split(/\r?\n/).filter(Boolean));
}

function hmacKey(secret, usage) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);
}

async function githubSecrets(env) {
  const keys = [];
  if (!env.HMAC_SECRET) return keys;
  const master = await hmacKey(env.HMAC_SECRET, 'sign');
  for (const id of identities(env)) {
    if (!id.startsWith('gh')) continue;
    const mac = await crypto.subtle.sign('HMAC', master, encoder.encode(id));
    keys.push(Array.from(new Uint8Array(mac), b => b.toString(16).padStart(2, '0')).join(''));
  }
  return keys;
}

async function syslogIdentity(request, env) {
  const match = /^Bearer ([^:\s]+):([0-9a-f]{64})$/i.exec(request.headers.get('authorization'));
  if (!match) return null;
  const [, id, hex] = match;
  if (id.length > 200) return null;
  const signature = Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));
  const key = await hmacKey(env.HMAC_SECRET, 'verify');
  const valid = await crypto.subtle.verify('HMAC', key, signature, encoder.encode(id));
  const allowed = identities(env).has(id);
  return valid && allowed ? id : null;
}

function syslogLine(record, severity) {
  const time = /^(?:\d{4}-\d\d-\d\dT)?(\d\d:\d\d:\d\d)(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)?$/.exec(record.time);
  if (!time || typeof record.message !== 'string') return null;
  const pid = String(record.pid ?? '-');
  if (!/^(?:-|\d+)$/.test(pid)) return null;
  return `${time[1]} ${record.program}(${pid}) [${levels[severity]}]: ${record.message.trimStart()}`;
}

async function handleSyslog(request, env) {
  if (!env.HMAC_SECRET) return reply(503, 'Syslog configuration error');
  const id = await syslogIdentity(request, env);
  if (!id) return reply(401, 'Unauthorized');
  const record = await request.json().catch(() => null);
  if (!isObject(record)) return reply(400, 'Invalid record');
  return queueSyslog(record, id, env);
}

function ignoredSyslogMessage({ program, message }) {
  if (/^\s*pam_unix\(/.test(message)) return true;
  return program === 'sshd-session' &&
    /^\s*(?:syslogin_perform_logout:|Received disconnect from |Unable to negotiate with |banner exchange:)/.test(message);
}

async function queueSyslog(record, id, env) {
  if (!/^[0-7]$/.test(String(record.severity))) return reply(400, 'Invalid severity');
  const severity = Number(record.severity);
  if (!programs.has(record.program) || severity > 6 || ignoredSyslogMessage(record)) return reply(200, 'Ignored');
  const line = syslogLine(record, severity);
  if (!line) return reply(400, 'Invalid record');
  if (!env.SYSLOG_DIGEST) return reply(503, 'Syslog binding missing');
  const stub = env.SYSLOG_DIGEST.get(env.SYSLOG_DIGEST.idFromName(id));
  return stub.fetch('https://digest.internal/', { method: 'POST', body: JSON.stringify({ id, line }) });
}

export class SyslogDigest {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const { id, line } = await request.json();
    await this.storage.transaction(async tx => {
      const now = Date.now();
      let end = await tx.get('end');
      if (!end || now >= end) end = now + 30000;
      const seq = (await tx.get('sequence') ?? 0) + 1;
      const key = 'row:' + String(seq).padStart(16, '0');
      await tx.put({ end, sequence: seq, [key]: { id, end, line: truncate(line, TELEGRAM_TEXT_LIMIT) } });
      if (await tx.getAlarm() === null) await tx.setAlarm(end);
    });
    return reply(200, 'Queued');
  }

  async alarm() {
    const rows = await this.storage.list({ prefix: 'row:', limit: 100 });
    if (!rows.size) return;
    const first = rows.values().next().value;
    if (Date.now() < first.end) {
      await this.storage.setAlarm(first.end);
      return;
    }
    const keys = [];
    const lines = [];
    let length = first.id.length + 20;
    for (const [key, row] of rows) {
      if (row.end !== first.end) break;
      const line = truncate(row.line, TELEGRAM_TEXT_LIMIT - first.id.length - 20);
      if (length + line.length + 1 > TELEGRAM_TEXT_LIMIT) break;
      length += line.length + 1;
      keys.push(key);
      lines.push(line);
    }
    const header = `Syslog · ${first.id} · ${lines.length} 条\n`;
    const escaped = (header + lines.join('\n'))
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
    const message = { text: `<pre>${escaped}</pre>`, parse_mode: 'HTML' };
    const result = await sendTelegram(this.env, message, { event: 'syslog' });
    if (!result.ok) {
      await this.storage.setAlarm(Date.now() + 30000);
      return;
    }
    await this.storage.transaction(async tx => {
      await tx.delete(keys);
      const pending = await tx.list({ prefix: 'row:', limit: 1 });
      if (pending.size) await tx.setAlarm(pending.values().next().value.end);
    });
  }
}

async function handleGitHubWebhook(request, env) {
  const event = request.headers.get('x-github-event');
  const delivery = request.headers.get('x-github-delivery');
  const log = {
    delivery: delivery && /^[a-f0-9-]{36}$/i.test(delivery) ? delivery : undefined,
    event: supportedEvents.has(event) ? event : 'other',
  };
  const secrets = await githubSecrets(env);
  if (!secrets.length) {
    console.error('github_auth_unconfigured', log);
    return reply(500, 'Webhook configuration error');
  }

  try {
    const signature = request.headers.get('x-hub-signature-256');
    if (!signature) return reply(401, 'Missing signature');

    const body = await request.arrayBuffer();
    const matches = await Promise.all(secrets.map(secret => verifySignature(body, signature, secret)));
    if (!matches.includes(true)) return reply(401, 'Invalid signature');
    return await handleVerifiedEvent(event, body, env, log);
  } catch {
    console.error('webhook_unexpected_error', log);
    return reply(500, 'Internal error');
  }
}

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (![WEBHOOK_PATH, '/syslog'].includes(path)) return reply(404, 'Not found');
    if (request.method !== 'POST') return reply(405, 'Method not allowed', { allow: 'POST' });
    return path === '/syslog' ? handleSyslog(request, env) : handleGitHubWebhook(request, env);
  },
};
