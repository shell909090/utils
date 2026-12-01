import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import worker, { ActivityDigest } from './github-webhook-worker.mjs';

const env = { WEBHOOK_SECRET: 'test-secret', TG_CHAT_ID: '42', TG_BOT_TOKEN: '123:test' };

function delivery(event, payload, secret = env.WEBHOOK_SECRET, bindings = env) {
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
    sender: { login: 'alice' }, ref: 'refs/heads/main',
    head_commit: { id: 'abcdef1', message: 'Fix parsing\nDetails' },
  });
  assert.equal(result.status, 200);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0], messages[1]);
  assert.match(messages[0].text, /操作者：alice/);
  assert.match(messages[0].text, /分支：main/);
  assert.match(messages[0].text, /头提交：abcdef1 Fix parsing\n/);
});

test('formats opened PRs with source, target and files link', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
  const result = await delivery('pull_request', {
    action: 'opened', number: 7, repository: { full_name: 'org/project' },
    pull_request: {
      merged: true, base: { ref: 'main' }, head: { ref: 'feature' },
      html_url: 'https://github.com/org/project/pull/7',
    },
  });
  assert.equal(result.status, 200);
  const { text } = JSON.parse(fetch.mock.calls[0].arguments[1].body);
  assert.match(text, /Pull Request #7（opened）/);
  assert.match(text, /源仓库未知:feature → org\/project:main/);
  assert.ok(text.endsWith('https://github.com/org/project/pull/7/files'));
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
  const push = p => delivery('push', p, env.WEBHOOK_SECRET, { ...env, ACTIVITY_DIGEST: namespace });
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
  assert.match(JSON.parse(fetch.mock.calls[1].arguments[1].body).text, /敏感文件：.github\/workflows\/build.yml/);
});
