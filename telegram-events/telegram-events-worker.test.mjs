import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import worker, { ActivityDigest, SyslogDigest } from './telegram-events-worker.mjs';

const env = { HMAC_SECRET: 'test master', ALLOWED_IDENTITY: 'gh-main', TG_CHAT_ID: '42', TG_BOT_TOKEN: '123:test' };

function delivery(event, payload, secret = tokenFor('gh-main'), bindings = env) {
  const body = JSON.stringify(payload);
  const mac = createHmac('sha256', secret).update(body).digest('hex');
  return worker.fetch(new Request('https://worker.test/github', {
    method: 'POST',
    headers: { 'x-github-event': event, 'x-hub-signature-256': 'sha256=' + mac },
    body,
  }), bindings);
}

test('rejects a mismatched signature and acknowledges a signed ping locally', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', assert.fail);
  assert.equal((await delivery('push', {}, 'incorrect')).status, 401);
  assert.equal(await (await delivery('ping', {})).text(), 'Pong');
  assert.equal(fetch.mock.callCount(), 0);
});

test('sends a push summary and retries once after a 503', async (t) => {
  const messages = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    messages.push(JSON.parse(options.body));
    const status = messages.length === 1 ? 503 : 200;
    return Response.json({ ok: status === 200 }, { status });
  });
  const result = await delivery('push', {
    sender: { login: 'alice' }, ref: 'refs/heads/main', forced: true, repository: { full_name: 'org/repo' },
    before: '12345678', after: 'abcdef1', compare: 'https://github.com/org/repo/compare/12345678...abcdef1',
    head_commit: { id: 'abcdef1', message: 'Fix parsing\nDetails' },
  });
  assert.equal(result.status, 200);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], messages[1]);
  assert.equal(messages[0].text, 'Force Push · alice → org/repo:main · 1 个提交\n1234567 → abcdef1\nabcdef1 Fix parsing');
  assert.equal(messages[0].entities[1].url, 'https://github.com/org/repo/commit/abcdef1');
});

test('formats opened PRs with source, target and files link', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => url.startsWith('https://api.github.com/')
    ? Response.json([{ sha: 'abcdef12', commit: { message: '更新' }, html_url: 'https://github.com/fork/project/commit/abcdef12' }])
    : Response.json({ ok: true }));
  const result = await delivery('pull_request', {
    action: 'opened', number: 7, repository: { full_name: 'org/project' },
    pull_request: {
      title: '更新🚀', base: { ref: 'main', sha: '12345678' }, head: { ref: 'feature', sha: 'abcdef12', repo: { full_name: 'fork/project' } },
      html_url: 'https://github.com/org/project/pull/7',
    },
  });
  assert.equal(result.status, 200);
  const { text, entities } = JSON.parse(fetch.mock.calls.at(-1).arguments[1].body);
  assert.equal(text, 'PR Opened · 未知\nfork/project:feature → org/project:main\n1234567 → abcdef1\n#7 更新🚀\nabcdef1 更新');
  assert.deepEqual(entities.map(e => [text.slice(e.offset, e.offset + e.length), e.url]), [
    ['1234567 → abcdef1', 'https://github.com/org/project/pull/7/files'],
    ['#7 更新🚀', 'https://github.com/org/project/pull/7'],
    ['abcdef1', 'https://github.com/fork/project/commit/abcdef12'],
  ]);
});

test('returns 502 without retrying a subrequest limit error', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new TypeError('Too many subrequests');
  });
  const log = t.mock.method(console, 'error', () => {});
  assert.equal((await delivery('push', {})).status, 502);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(log.mock.calls[0].arguments[1].kind, 'subrequest_limit');
});

for (const [event, payload, quiet, expected] of [
  ['member', { action: 'edited', member: { login: 'bob' }, changes: { permission: { from: 'read', to: 'write' } } }, 'removed', '提权：bob'],
  ['repository', { action: 'publicized' }, 'renamed', '转为公开'],
  ['installation', { action: 'suspend', installation: { account: { login: 'owner' } } }, 'created', 'owner'],
  ['installation_repositories', { action: 'removed', repositories_removed: [{ full_name: 'owner/private' }] }, 'added', 'owner/private'],
  ['repository_ruleset', { action: 'edited', changes: { enforcement: { from: 'active' } }, repository_ruleset: { name: 'main', enforcement: 'evaluate' } }, 'created', '降低规则执行级别'],
  ['branch_protection_rule', { action: 'edited', changes: { admin_enforced: { from: true } }, rule: { name: 'main', admin_enforced: false } }, 'created', 'admin_enforced'],
  ['branch_protection_configuration', { action: 'disabled' }, 'enabled', '全部分支保护'],
]) {
  test(event + ' forwards risk and ignores routine activity', async t => {
    const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
    assert.equal((await delivery(event, payload)).status, 200);
    assert.ok(JSON.parse(fetch.mock.calls[0].arguments[1].body).text.includes(expected));
    assert.equal((await delivery(event, { ...payload, action: quiet })).status, 200);
    assert.equal(fetch.mock.callCount(), 1);
  });
}

test('security_and_analysis compares old and new feature status', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const settings = status => ({ security_and_analysis: { secret_scanning: { status } } });
  for (const [from, to] of [['disabled', 'enabled'], ['enabled', 'disabled']]) {
    assert.equal((await delivery('security_and_analysis', {
      changes: { from: settings(from) }, repository: settings(to),
    })).status, 200);
  }
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(JSON.parse(fetch.mock.calls[0].arguments[1].body).text, /secret_scanning/);
});

test('ordinary pushes aggregate and a force push bypasses the digest', async t => {
  const values = new Map();
  let alarm = null;
  const storage = {
    transaction: fn => fn(storage), get: key => values.get(key),
    put: (key, value) => values.set(key, value), delete: key => values.delete(key),
    list: () => new Map(values), getAlarm: () => alarm, setAlarm: time => { alarm = time; },
  };
  const digest = new ActivityDigest({ storage }, env);
  const namespace = { idFromName: name => name, get: () => ({
    fetch: (url, options) => digest.fetch(new Request(url, options)),
  }) };
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const payload = { ref: 'refs/heads/main', repository: { full_name: 'org/app', default_branch: 'main' } };
  const push = p => delivery('push', p, tokenFor('gh-main'), { ...env, ACTIVITY_DIGEST: namespace });
  await push(payload);
  await push(payload);
  assert.ok(alarm);
  assert.equal(fetch.mock.callCount(), 0);
  await push({ ...payload, forced: true });
  assert.equal(fetch.mock.callCount(), 1);
  await digest.alarm();
  assert.match(JSON.parse(fetch.mock.calls[1].arguments[1].body).text, /refs\/heads\/main ×2/);
  assert.equal(values.size, 0);
});

test('PRs targeting main trigger file inspection and immediate workflow alerts', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async url => {
    if (url.startsWith('https://api.github.com/')) return Response.json([{ filename: '.github/workflows/build.yml' }]);
    return Response.json({ ok: true });
  });
  const result = await delivery('pull_request', {
    action: 'synchronize', repository: { full_name: 'org/app', default_branch: 'main' },
    pull_request: { number: 12, base: { ref: 'main' } },
  });
  assert.equal(result.status, 200);
  assert.match(JSON.parse(fetch.mock.calls.at(-1).arguments[1].body).text, /敏感文件：.github\/workflows\/build.yml/);
});

const sysEnv = { ...env, HMAC_SECRET: 'test master', ALLOWED_IDENTITY: 'tokyo-01\ngh-main' };
const tokenFor = id => createHmac('sha256', sysEnv.HMAC_SECRET).update(id).digest('hex');
const record = { time: '2026-12-11T22:21:03+08:00', program: 'sshd-session', pid: 123, severity: '6', message: ' Accepted publickey' };

function submitSyslog(payload, id, token, bindings = sysEnv) {
  return worker.fetch(new Request('https://worker.test/syslog', {
    method: 'POST', headers: { authorization: `Bearer ${id}:${token}` }, body: JSON.stringify(payload),
  }), bindings);
}

test('syslog rejects unknown identities and incorrect tokens identically', async () => {
  for (const [id, token] of [['tokyo-01', tokenFor('other')], ['other', tokenFor('other')]]) {
    const response = await submitSyslog(record, id, token);
    assert.equal(response.status, 401);
    assert.equal(await response.text(), 'Unauthorized');
  }
  for (const payload of [{ ...record, severity: 7 }, { ...record, program: 'cron' }]) {
    assert.equal(await (await submitSyslog(payload, 'tokyo-01', tokenFor('tokyo-01'))).text(), 'Ignored');
  }
});

test('GitHub accepts only allowed gh-derived keys even when a legacy secret remains configured', async () => {
  for (const [secret, status] of [[tokenFor('gh-main'), 200], ['old-secret', 401],
    [tokenFor('tokyo-01'), 401], [tokenFor('gh-removed'), 401]]) {
    assert.equal((await delivery('ping', {}, secret, { ...sysEnv, WEBHOOK_SECRET: 'old-secret' })).status, status);
  }
});

test('syslog sends ordered records in fixed windows identified by the authenticated source', async t => {
  const values = new Map();
  let alarm = null;
  let now = 100000;
  t.mock.method(Date, 'now', () => now);
  const storage = {
    transaction: fn => fn(storage), get: key => values.get(key),
    put: obj => Object.entries(obj).forEach(([key, value]) => values.set(key, value)),
    delete: keys => keys.forEach(key => values.delete(key)),
    list: ({ prefix, limit }) => new Map([...values].filter(([key]) => key.startsWith(prefix)).slice(0, limit)),
    getAlarm: () => alarm, setAlarm: time => { alarm = time; },
  };
  const instance = new SyslogDigest({ storage }, sysEnv);
  const namespace = { idFromName: id => id, get: id => {
    assert.equal(id, 'tokyo-01');
    return { fetch: (url, options) => instance.fetch(new Request(url, options)) };
  } };
  const post = message => submitSyslog({ ...record, hostname: 'other', message }, 'tokyo-01', tokenFor('tokyo-01'),
    { ...sysEnv, SYSLOG_DIGEST: namespace });
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  assert.equal(await (await post('Accepted publickey')).text(), 'Queued');
  now += 29000;
  await post('Failed password </pre> &');
  assert.equal(alarm, 130000);
  now += 2000;
  await post('Next window');
  await instance.alarm();
  const body = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.equal(body.parse_mode, 'HTML');
  assert.equal(body.text, '<pre>Syslog · tokyo-01 · 2 条\n22:21:03 sshd-session(123) [info]: Accepted publickey\n22:21:03 sshd-session(123) [info]: Failed password &lt;/pre&gt; &amp;</pre>');
  assert.equal(alarm, 161000);
  now = alarm;
  await instance.alarm();
  assert.match(JSON.parse(fetch.mock.calls[1].arguments[1].body).text, /Syslog · tokyo-01 · 1 条.*Next window/s);
});

test('syslog filters PAM and SSH noise before queuing', async () => {
  const cases = [
    ['sudo', ' pam_unix(sudo:session): session opened', 'Ignored'],
    ['sshd-session', 'pam_unix(sshd:session): session closed', 'Ignored'],
    ['sshd-session', ' syslogin_perform_logout: logout() returned an error', 'Ignored'],
    ['sshd-session', 'Received disconnect from 192.0.2.1 port 42', 'Ignored'],
    ['sshd-session', ' Unable to negotiate with 192.0.2.1 port 42', 'Ignored'],
    ['sshd-session', 'banner exchange: Connection from 192.0.2.1', 'Ignored'],
    ['sshd-session', 'Disconnected from user shell', 'Queued'],
    ['sshd-session', 'Failed password for pam_unix(test)', 'Queued'],
    ['sshd-session', 'Accepted publickey for shell', 'Queued'],
    ['sudo', 'Unable to negotiate with another service', 'Queued'],
  ];
  const namespace = { idFromName: id => id, get: () => ({ fetch: () => new Response('Queued') }) };
  for (const [program, message, expected] of cases) {
    const response = await submitSyslog({ ...record, program, message }, 'tokyo-01', tokenFor('tokyo-01'),
      { ...sysEnv, SYSLOG_DIGEST: namespace });
    assert.equal(await response.text(), expected, message);
  }
});
