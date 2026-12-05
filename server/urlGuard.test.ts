import test from 'node:test';
import assert from 'node:assert/strict';
import { assertUrlAllowed, isBlockedAddress, UrlNotAllowedError, type HostResolver } from './urlGuard.ts';
import { fetchPageWithSession, MAX_REDIRECTS } from './htmlExtractor.ts';
import { extractFromUrl, GeminiApiError, verifySessionForUrl } from './gemini.ts';

const PUBLIC_IP = '93.184.216.34';

function fixedResolver(table: Record<string, string[]>): HostResolver {
  return async (hostname) => {
    const hit = table[hostname];
    if (!hit) throw new Error(`unexpected lookup: ${hostname}`);
    return hit;
  };
}

const neverResolve: HostResolver = async (hostname) => {
  throw new Error(`resolver should not be called for literal IP ${hostname}`);
};

test('isBlockedAddress flags loopback, private, link-local, unspecified and reserved addresses (v4 and v6)', () => {
  const blocked = [
    '127.0.0.1',
    '127.255.255.254',
    '0.0.0.0',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '2002:7f00:1::',
  ];
  for (const ip of blocked) {
    assert.equal(isBlockedAddress(ip), true, `${ip} should be blocked`);
  }

  const allowed = ['8.8.8.8', PUBLIC_IP, '172.32.0.1', '2606:4700:4700::1111', '64:ff9b::808:808'];
  for (const ip of allowed) {
    assert.equal(isBlockedAddress(ip), false, `${ip} should be allowed`);
  }
});

test('assertUrlAllowed rejects literal private IP URLs without a DNS lookup', async () => {
  const urls = [
    'http://127.0.0.1/admin',
    'http://[::1]:3000/',
    'http://169.254.169.254/latest/meta-data/',
    'http://2130706433/',
    'http://[::ffff:127.0.0.1]/',
    'https://10.0.0.8:8443/',
  ];
  for (const url of urls) {
    await assert.rejects(assertUrlAllowed(url, neverResolve), UrlNotAllowedError, url);
  }
});

test('assertUrlAllowed rejects a hostname that resolves to a private address', async () => {
  const resolver = fixedResolver({
    'internal.example.com': ['10.0.0.5'],
    'mixed.example.com': [PUBLIC_IP, '127.0.0.1'],
    'v6only.example.com': ['fd00::5'],
  });
  for (const host of ['internal.example.com', 'mixed.example.com', 'v6only.example.com']) {
    await assert.rejects(assertUrlAllowed(`https://${host}/page`, resolver), UrlNotAllowedError, host);
  }
});

test('assertUrlAllowed accepts a hostname that resolves only to public addresses', async () => {
  const resolver = fixedResolver({ 'shop.example.com': [PUBLIC_IP, '2606:2800:220:1::1'] });
  await assertUrlAllowed('https://shop.example.com/list', resolver);
});

test('assertUrlAllowed rejects non-http(s) protocols and empty DNS answers', async () => {
  await assert.rejects(assertUrlAllowed('file:///etc/passwd', neverResolve), UrlNotAllowedError);
  await assert.rejects(assertUrlAllowed('ftp://example.com/', neverResolve), UrlNotAllowedError);
  await assert.rejects(
    assertUrlAllowed('https://empty.example.com/', fixedResolver({ 'empty.example.com': [] })),
    UrlNotAllowedError
  );
});

type FetchCall = { url: string; init: RequestInit };

function scriptedFetch(responses: Record<string, () => Response>) {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const make = responses[url];
    if (!make) throw new Error(`unexpected fetch: ${url}`);
    return make();
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const redirectTo = (location: string, status = 302) => () =>
  new Response(null, { status, headers: { location } });
const htmlPage = (body: string) => () =>
  new Response(`<html><body>${body}</body></html>`, {
    status: 200,
    headers: { 'content-type': 'text/html' },
  });

test('fetchPageWithSession refuses a private target before any request is made', async () => {
  const { fetchImpl, calls } = scriptedFetch({});
  await assert.rejects(
    fetchPageWithSession('http://169.254.169.254/latest/meta-data/', { fetchImpl, resolver: neverResolve }),
    UrlNotAllowedError
  );
  assert.equal(calls.length, 0);
});

test('fetchPageWithSession refuses a redirect from a public page to a private address', async () => {
  const { fetchImpl, calls } = scriptedFetch({
    'https://public.example.com/start': redirectTo('http://169.254.169.254/latest/meta-data/'),
  });
  const resolver = fixedResolver({ 'public.example.com': [PUBLIC_IP] });

  await assert.rejects(
    fetchPageWithSession('https://public.example.com/start', { fetchImpl, resolver }),
    UrlNotAllowedError
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.redirect, 'manual');
});

test('fetchPageWithSession refuses a redirect to a hostname that resolves privately', async () => {
  const { fetchImpl, calls } = scriptedFetch({
    'https://public.example.com/start': redirectTo('https://rebind.example.net/x'),
  });
  const resolver = fixedResolver({
    'public.example.com': [PUBLIC_IP],
    'rebind.example.net': ['192.168.0.10'],
  });

  await assert.rejects(
    fetchPageWithSession('https://public.example.com/start', { fetchImpl, resolver }),
    UrlNotAllowedError
  );
  assert.equal(calls.length, 1);
});

test('fetchPageWithSession follows public redirects and reports the final URL', async () => {
  const { fetchImpl, calls } = scriptedFetch({
    'https://public.example.com/old': redirectTo('/new', 301),
    'https://public.example.com/new': htmlPage('<p>Hello there, this is the new page.</p>'),
  });
  const resolver = fixedResolver({ 'public.example.com': [PUBLIC_IP] });

  const result = await fetchPageWithSession('https://public.example.com/old', { fetchImpl, resolver });
  assert.equal(result.status, 200);
  assert.equal(result.finalUrl, 'https://public.example.com/new');
  assert.ok(result.html.includes('Hello there'));
  assert.deepEqual(
    calls.map((c) => c.url),
    ['https://public.example.com/old', 'https://public.example.com/new']
  );
});

test('fetchPageWithSession gives up after MAX_REDIRECTS hops', async () => {
  const responses: Record<string, () => Response> = {};
  for (let i = 0; i <= MAX_REDIRECTS + 1; i += 1) {
    responses[`https://public.example.com/hop${i}`] = redirectTo(`/hop${i + 1}`);
  }
  const { fetchImpl, calls } = scriptedFetch(responses);
  const resolver = fixedResolver({ 'public.example.com': [PUBLIC_IP] });

  await assert.rejects(
    fetchPageWithSession('https://public.example.com/hop0', { fetchImpl, resolver }),
    /redirect/i
  );
  assert.equal(calls.length, MAX_REDIRECTS + 1);
});

test('fetchPageWithSession drops the session header when a redirect changes origin', async () => {
  const { fetchImpl, calls } = scriptedFetch({
    'https://app.example.com/dashboard': redirectTo('https://cdn.example.org/page'),
    'https://cdn.example.org/page': htmlPage('<p>Public CDN content without any login form at all.</p>'),
  });
  const resolver = fixedResolver({
    'app.example.com': [PUBLIC_IP],
    'cdn.example.org': ['8.8.4.4'],
  });

  await fetchPageWithSession('https://app.example.com/dashboard', {
    fetchImpl,
    resolver,
    sessionAuth: { headerName: 'Cookie', headerValue: 'sid=secret' },
  });

  const headersOf = (call: FetchCall) => new Headers(call.init.headers);
  assert.equal(headersOf(calls[0]).get('cookie'), 'sid=secret');
  assert.equal(headersOf(calls[1]).get('cookie'), null);
});

// 169.254.169.254 passes normalizeUrl's hostname patterns, so these reach the fetch guard.
const METADATA_URL = 'http://169.254.169.254/latest/meta-data/';

function isUrlNotAllowed400(err: unknown): boolean {
  return err instanceof GeminiApiError && err.statusCode === 400 && err.code === 'URL_NOT_ALLOWED';
}

test('/api/auth/verify-session path returns a 400 URL_NOT_ALLOWED for a private target', async () => {
  await assert.rejects(
    verifySessionForUrl(METADATA_URL, { headerName: 'Cookie', headerValue: 'sid=1' }),
    isUrlNotAllowed400
  );
});

test('/api/extract DOM path returns a 400 URL_NOT_ALLOWED for a private target', async () => {
  for (const sessionAuth of [null, { headerName: 'Cookie' as const, headerValue: 'sid=1' }]) {
    await assert.rejects(
      extractFromUrl({
        url: METADATA_URL,
        mode: 'single',
        fields: [{ id: '1', name: 'title', type: 'string', rules: { cssSelector: 'h1' } }],
        schema: { type: 'object', properties: { title: { type: 'string' } } },
        allowSearchFallback: false,
        sessionAuth,
      }),
      isUrlNotAllowed400
    );
  }
});
