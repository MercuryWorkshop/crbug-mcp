import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { DomUtils, parseDocument } from 'htmlparser2';

export const issuesUrl = 'https://issues.chromium.org';
const gerritUrl = 'https://chromium-review.googlesource.com';
const gitilesUrl = 'https://chromium.googlesource.com';
const ddgUrl = 'https://lite.duckduckgo.com/lite/';
const attachmentHost = 'https://usercontent.issues.chromium.org';
const execFileAsync = promisify(execFile);
const cacheDir = process.env.CRBUG_CACHE || join(tmpdir(), 'chrome-hunt-cache');
const gerritOptions = ['CURRENT_REVISION', 'CURRENT_COMMIT', 'CURRENT_FILES'].map(option => ['o', option]);
const chromeAgent = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/159.0.0.0 Safari/537.36';
const statuses = [
  'NEW', 'ASSIGNED', 'ACCEPTED', 'FIXED', 'VERIFIED', 'NOT_REPRODUCIBLE',
  'INTENDED_BEHAVIOR', 'OBSOLETE', 'INFEASIBLE', 'DUPLICATE',
];
const linkHosts = [
  'chromium-review.googlesource.com', 'crrev.com', 'chromium.googlesource.com',
  'github.com', 'developer.chrome.com', 'bugs.chromium.org', 'issues.chromium.org', 'source.chromium.org',
];
const repoAliases = new Map([
  ['chromium-sparse', 'chromium/src'],
  ['devtools-frontend', 'devtools/devtools-frontend'],
]);

export async function request(url, options = {}) {
  const { body, headers, timeout = 30_000, retries = 2, redirect, read = response => response.text() } = options;
  for (let attempt = 0; ; attempt++) {
    let response;
    try {
      response = await fetch(url, {
        method: body == null ? 'GET' : 'POST',
        body,
        headers: { 'User-Agent': chromeAgent, 'Accept-Language': 'en-US,en;q=0.9', ...headers },
        redirect,
        signal: AbortSignal.timeout(timeout),
      });
      if (response.ok) return await read(response);
    } catch (error) {
      if (attempt === retries) {
        const reason = error.cause?.message ?? error.message;
        throw new Error(`Request failed for ${url}: ${reason}`, { cause: error });
      }
      await delay(1_000 * (attempt + 1));
      continue;
    }
    await response.body?.cancel();
    if (attempt === retries || ![429, 500, 502, 503, 504].includes(response.status)) {
      throw new Error(`HTTP ${response.status}: ${response.url || url}`);
    }
    await delay(2_000 * (attempt + 1));
  }
}

export async function requestJson(url, options) {
  const text = await request(url, options);
  // Buganizer, Gerrit, and Gitiles prefix JSON with an XSSI guard line.
  const guard = text.match(/^\)\]\}'[^\n]*(?:\n|$)/);
  return JSON.parse(guard ? text.slice(guard[0].length) : text);
}

export function cacheKey(prefix, text) {
  return `${prefix}-${createHash('sha1').update(text).digest('hex')}.json`;
}

export async function cached(key, fetchValue, { text = false, skipEmpty = false } = {}) {
  const path = join(cacheDir, key);
  try {
    const raw = await readFile(path, 'utf8');
    const value = text ? raw : JSON.parse(raw);
    if (!skipEmpty || value?.length) return value;
  } catch (error) {
    if (!(error instanceof SyntaxError) && !error.code) throw error;
  }
  const value = await fetchValue();
  if (skipEmpty && !value.length) return value;
  const temporary = join(cacheDir, `.${randomUUID()}.tmp`);
  try {
    await mkdir(cacheDir, { recursive: true });
    await writeFile(temporary, text ? value : JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary).catch(() => {});
    if (!error.code) throw error;
  }
  return value;
}

export function parseUrl(input, base) {
  try {
    return new URL(input, base);
  } catch {
    return null;
  }
}

function linkTarget(url) {
  if (!url) return null;
  const { hostname, pathname, searchParams } = url;
  if (['www.google.com', 'google.com'].includes(hostname) && pathname === '/url') {
    return parseUrl(searchParams.get('q') || '');
  }
  if (['duckduckgo.com', 'lite.duckduckgo.com'].includes(hostname) && pathname === '/l/') {
    return parseUrl(searchParams.get('uddg') || '');
  }
  return url;
}

function issueIdFromUrl(url) {
  if (!url || !['http:', 'https:'].includes(url.protocol)) return null;
  const { hostname, pathname, searchParams } = url;
  if (['issues.chromium.org', 'issuetracker.google.com'].includes(hostname)) {
    return pathname.match(/^\/(?:action\/)?issues\/([0-9]+)\/?$/)?.[1];
  }
  if (['crbug.com', 'www.crbug.com'].includes(hostname)) {
    return pathname.match(/^\/(?:[\w-]+\/)?([0-9]+)\/?$/)?.[1];
  }
  if (hostname === 'bugs.chromium.org' && pathname.endsWith('/issues/detail')) {
    const id = searchParams.get('id');
    if (/^[0-9]+$/.test(id)) return id;
  }
  return null;
}

export function parseIssueId(reference) {
  const input = String(reference).trim();
  const url = input.includes('://') ? input : `https://${input.replace(/^\/\//, '')}`;
  return input.match(/^#?([0-9]+)$/)?.[1] ?? issueIdFromUrl(linkTarget(parseUrl(url)));
}

function* walk(value) {
  yield value;
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) yield* walk(child);
  }
}

function parseIssue(data, id) {
  const issue = data?.[0]?.[1]?.[22];
  const meta = issue?.[2];
  if (typeof meta?.[5] !== 'string') throw new Error(`Unexpected issue JSON shape for #${id}`);
  const links = new Set();
  let reward = '';
  for (const value of walk(issue)) {
    if (!reward && Array.isArray(value) && value[0] === 1223135) {
      if (value[9] != null && value[9] !== '') reward = String(value[9]);
      else if (typeof value[4] === 'number') reward = String(value[4]);
    }
    if (typeof value !== 'string') continue;
    for (const match of value.matchAll(/https?:\/\/[^\s<>"'`]+/g)) {
      const link = match[0].replace(/[.,);\]]+$/, '');
      const unescaped = link.includes('&') ? DomUtils.textContent(parseDocument(link)) : link;
      const host = linkTarget(parseUrl(unescaped))?.hostname;
      if (host && linkHosts.some(domain => host === domain || host.endsWith(`.${domain}`))) links.add(link);
    }
  }
  // Component tags may be stored as strings or one level inside a list.
  const component = (Array.isArray(meta[14]) ? meta[14] : [])
    .filter(field => Array.isArray(field) && field[4] === 'Component Tags')
    .flatMap(field => field.slice(5).flat())
    .find(tag => typeof tag === 'string' && tag.includes('>') && tag.length < 200) ?? '';
  const [, , status, priority] = meta;
  const statusLabel = Number.isInteger(status) ? statuses[status - 1] : undefined;
  const priorityLabel = Number.isInteger(priority) && priority >= 1 && priority <= 4
    ? `P${priority - 1}`
    : String(priority ?? 'None');
  const description = Array.isArray(issue[43]) ? issue[43][0] : '';
  return {
    id,
    title: meta[5],
    status: statusLabel ?? String(status ?? 'None'),
    priority: priorityLabel,
    component,
    reward,
    description: typeof description === 'string' ? description : '',
    links: [...links],
  };
}

function requireIssueId(reference) {
  const id = parseIssueId(reference);
  if (!id) throw new Error('Bad issue ID: expected an issue number or Chromium issue URL');
  return id;
}

export async function getIssue(reference) {
  const id = requireIssueId(reference);
  const data = await cached(cacheKey('issue', id), () => requestJson(`${issuesUrl}/action/issues/${id}`));
  return parseIssue(data, id);
}

function attachmentUrl(issueId, attachmentId) {
  return `${attachmentHost}/download/attachment/anonymous/${issueId}/${attachmentId}`;
}

async function* issueUpdates(issueId) {
  // The updates feed returns newest first in pages of up to 100 rows.
  const seenTokens = new Set();
  let pageToken;
  do {
    const params = [issueId, null, 100];
    if (pageToken) params.push(pageToken);
    const data = await requestJson(`${issuesUrl}/action/issues/${issueId}/updates`, {
      body: JSON.stringify(params),
      headers: {
        'Content-Type': 'application/json',
        Origin: issuesUrl,
        Referer: `${issuesUrl}/issues/${issueId}`,
      },
    });
    const page = data?.[0]?.[1];
    if (!Array.isArray(page?.[0])) throw new Error(`Unexpected issue updates for #${issueId}`);
    yield* page[0];
    pageToken = page[1];
    if (pageToken && (typeof pageToken !== 'string' || seenTokens.has(pageToken))) {
      throw new Error(`Invalid issue update pagination for #${issueId}`);
    }
    if (pageToken) seenTokens.add(pageToken);
  } while (pageToken);
}

function updateAttachments(issueId, update) {
  // Each update carries an attachment list at field 8 (zero-based index 7).
  const files = [];
  for (const row of update?.[7] ?? []) {
    const [attachmentId, mimeType, size, filename] = row;
    const id = String(attachmentId);
    if (!/^[1-9]\d*$/.test(id)) continue;
    // The public updates feed also contains records for deleted attachments.
    const entityStatus = row[5]?.[0] ?? 0;
    const visibility = row[9]?.[0]?.[0] ?? 1;
    if (entityStatus !== 0 || visibility !== 1 || typeof filename !== 'string' || !filename) continue;
    files.push({
      id,
      filename,
      mime_type: mimeType || 'application/octet-stream',
      size_bytes: size ?? 0,
      url: `${attachmentUrl(issueId, id)}?download=true`,
    });
  }
  return files;
}

export async function listAttachments(reference) {
  const issueId = requireIssueId(reference);
  const attachments = [];
  const seen = new Set();
  for await (const update of issueUpdates(issueId)) {
    for (const file of updateAttachments(issueId, update)) {
      if (seen.has(file.id)) continue;
      seen.add(file.id);
      attachments.push(file);
    }
  }
  return { issue_id: issueId, attachments };
}

export async function listComments(reference) {
  const issueId = requireIssueId(reference);
  const comments = [];
  for await (const update of issueUpdates(issueId)) {
    const comment = Array.isArray(update?.[2]) ? update[2] : null;
    const text = typeof comment?.[0] === 'string' ? comment[0] : null;
    const attachments = updateAttachments(issueId, update);
    if (text === null && !attachments.length) continue;
    const number = update?.[3] ?? comment?.[6] ?? null;
    const timestamp = update?.[1];
    comments.push({
      number: Number.isInteger(number) ? number : null,
      author: update?.[0]?.[1] ?? '',
      time: Array.isArray(timestamp)
        ? new Date(timestamp[0] * 1000 + Math.floor((timestamp[1] ?? 0) / 1e6)).toISOString()
        : '',
      text,
      attachments,
    });
  }
  // The feed returns newest first; the conversation reads oldest first.
  comments.sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0));
  return { issue_id: issueId, comments };
}

export async function openAttachment(reference, attachment, { download = true } = {}) {
  const issueId = requireIssueId(reference);
  const attachmentId = String(attachment);
  if (!/^[1-9]\d*$/.test(attachmentId)) throw new Error('Bad attachment ID: expected a positive integer');
  const url = attachmentUrl(issueId, attachmentId) + (download ? '?download=true' : '');
  const response = await request(url, { timeout: 120_000, redirect: 'manual', read: response => response });
  if (!response.body || !/^attachment\b/i.test(response.headers.get('content-disposition') ?? '')) {
    await response.body?.cancel();
    throw new Error(`Unexpected attachment response for issue #${issueId}, attachment ${attachmentId}`);
  }
  return response;
}

function searchResults(links, limit, allSites, base) {
  const results = new Map();
  for (const link of links) {
    if (typeof link?.url !== 'string' || !link.url) continue;
    const { url, title } = link;
    const target = linkTarget(parseUrl(url, base));
    if (!target?.hostname || !['http:', 'https:'].includes(target.protocol)) continue;
    const id = issueIdFromUrl(target);
    if ((!id && !allSites) || results.has(id ?? target.href)) continue;
    results.set(id ?? target.href, { url: target.href, title: title || '' });
    if (results.size >= limit) break;
  }
  return [...results.values()];
}

async function opencodeSearch(query, directory) {
  const params = new URLSearchParams({ 'location[directory]': directory });
  const args = ['api', 'post', `/api/websearch?${params}`, '--data', JSON.stringify({ query })];
  // The CLI finds the running OpenCode service and handles authentication.
  const { stdout } = await execFileAsync('opencode', args, { timeout: 30_000, windowsHide: true }).catch(error => {
    if (error.code === 'ENOENT') throw new Error('OpenCode command not found');
    if (error.killed) throw new Error('OpenCode search timed out');
    throw new Error(error.stderr?.trim() || `OpenCode API command exited with code ${error.code}`);
  });
  const response = JSON.parse(stdout);
  if (!Array.isArray(response?.data?.results)) {
    throw new Error(response?.message || 'Unexpected OpenCode web search response');
  }
  return response.data.results;
}

async function tavilySearch(query, limit, allSites) {
  const payload = {
    query,
    search_depth: 'basic',
    chunks_per_source: 3,
    max_results: Math.min(Math.max(limit, 8), 20),
  };
  if (!allSites) payload.include_domains = ['issues.chromium.org'];
  const { results } = await requestJson('https://api.tavily.com/search', {
    body: JSON.stringify(payload),
    timeout: 12_000,
    retries: 0,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'opencode/latest/2.5.1/cli',
      'X-Client-Name': 'opencode2',
      'X-Tavily-Access-Mode': 'keyless',
    },
  });
  if (!Array.isArray(results)) throw new Error('Unexpected Tavily search response');
  return results;
}

async function keenableSearch(query, limit) {
  const { results } = await requestJson('https://api.keenable.ai/v1/search/public', {
    body: JSON.stringify({ query, max_results: Math.min(Math.max(limit, 1), 50) }),
    timeout: 12_000,
    retries: 0,
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'X-Keenable-Title': 'crbug-mcp',
    },
  });
  if (!Array.isArray(results)) throw new Error('Unexpected Keenable search response');
  return results;
}

async function duckDuckGoSearch(query) {
  const html = await request(ddgUrl, { body: new URLSearchParams({ q: query }) });
  const document = parseDocument(html);
  const anchors = DomUtils.findAll(
    tag => tag.name === 'a' && tag.attribs.class?.split(/\s+/).includes('result-link'),
    document.children,
  );
  const challenge = DomUtils.findOne(
    tag => tag.name === 'form' && tag.attribs.id === 'challenge-form',
    document.children,
  );
  if (challenge && !anchors.length) {
    throw new Error('DuckDuckGo returned a bot challenge');
  }
  return anchors.map(anchor => ({
    url: anchor.attribs.href,
    title: DomUtils.textContent(anchor).trim(),
  }));
}

export async function searchIssues(query, limit = 10, allSites = false) {
  if (limit <= 0) return [];
  const scopedQuery = allSites ? query : `site:issues.chromium.org ${query}`;
  const suffix = allSites ? '-all' : '';
  const directory = process.cwd();
  const providers = [
    {
      name: 'OpenCode',
      key: cacheKey(`opencode${suffix}`, JSON.stringify([directory, scopedQuery, limit])),
      search: () => opencodeSearch(scopedQuery, directory),
    },
    {
      name: 'Keenable',
      key: cacheKey(`keenable${suffix}`, `${scopedQuery}|${limit}`),
      search: () => keenableSearch(scopedQuery, limit),
    },
    {
      name: 'Tavily',
      key: cacheKey(`tavily${suffix}`, `${query}|${limit}`),
      search: () => tavilySearch(query, limit, allSites),
    },
    {
      name: 'DuckDuckGo',
      key: cacheKey(`ddg${suffix}`, `${scopedQuery}|${limit}`),
      search: () => duckDuckGoSearch(scopedQuery),
      base: ddgUrl,
    },
  ];

  const errors = [];
  for (const { name, key, search, base } of providers) {
    try {
      const hits = await cached(key, async () => {
        return searchResults(await search(), limit, allSites, base);
      }, { skipEmpty: true });
      if (hits.length) return hits;
    } catch (error) {
      errors.push(`${name}: ${error.message}`);
    }
  }
  if (errors.length === providers.length) throw new Error(`Web search unavailable. ${errors.join('; ')}`);
  return [];
}

function gerritChanges(path, params = new URLSearchParams(gerritOptions)) {
  return requestJson(`${gerritUrl}/changes/${path}?${params}`);
}

function changeMessage({ revisions = {}, current_revision: revision }) {
  return (revisions?.[revision] ?? Object.values(revisions ?? {})[0])?.commit?.message ?? '';
}

function changeSummary(change) {
  const { _number: number, project, status, subject } = change;
  const bug = changeMessage(change).match(/^\s*bug:[^\r\n]*/im)?.[0].trim() ?? '';
  return { number, project, status, subject, bug, url: `${gerritUrl}/c/${project}/+/${number}` };
}

export async function searchChanges(query, limit = 10, includeOpen = false) {
  const q = includeOpen ? query : `status:merged ${query}`;
  const params = new URLSearchParams([['q', q], ['n', limit], ...gerritOptions]);
  // Match Python's urlencode so existing Gerrit search cache keys can be reused.
  const key = cacheKey('gerrit', params.toString().replaceAll('%7E', '~').replaceAll('*', '%2A'));
  const changes = await cached(key, () => gerritChanges('', params));
  return changes.map(changeSummary);
}

function diffFiles(patch) {
  return patch.split(/^diff --git /m).slice(1);
}

function decodePatch(text) {
  const base64 = text.replace(/\s+/g, '');
  if (base64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) return text;
  return Buffer.from(base64, 'base64').toString('utf8');
}

export async function getPatch(change, file = '') {
  const id = String(change);
  if (!id || id === '.' || id === '..') throw new Error('Expected a Gerrit change number or ID');
  const path = encodeURIComponent(id);
  const details = await cached(cacheKey('change', id), () => gerritChanges(path));
  const key = /^[\w./~-]+$/.test(id) ? `patch-${id.replaceAll('/', '_')}.txt` : cacheKey('patch', id);
  const patchUrl = `${gerritUrl}/changes/${path}/revisions/current/patch`;
  let patch = await cached(key, async () => decodePatch(await request(patchUrl)), { text: true });
  if (file) {
    patch = diffFiles(patch)
      .filter(diff => diff.split('\n', 1)[0].includes(file))
      .map(diff => `diff --git ${diff}`)
      .join('');
  }
  const max = 120_000;
  const characters = patch.length > max ? Array.from(patch) : null;
  const truncated = (characters?.length ?? 0) > max;
  return {
    ...changeSummary(details),
    message: changeMessage(details),
    patch: truncated ? characters.slice(0, max).join('') : patch,
    truncated,
  };
}

async function findIssueChanges({ id, title }, limit) {
  const queries = [`bug:${id}`, `message:${id}`];
  const escapedTitle = title.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  const subjectQuery = title.trim() ? `subject:"${escapedTitle}"` : null;
  if (subjectQuery) queries.push(subjectQuery);
  for (const query of queries) {
    const changes = await searchChanges(query, limit);
    if (changes.length) return { change_query: query, changes };
  }
  return { change_query: subjectQuery, changes: [] };
}

export async function section(result, source, run) {
  try {
    await run();
  } catch (error) {
    result.errors[source] = error.message;
  }
}

export async function forIssue(reference, limit = 5, relatedLimit = limit) {
  const issue = await getIssue(reference);
  const result = { issue, related_issues: [], changes: [], change_query: null, errors: {} };
  await Promise.all([
    section(result, 'issue_search', async () => {
      result.related_issues = await searchIssues(issue.title, relatedLimit);
    }),
    section(result, 'gerrit', async () => Object.assign(result, await findIssueChanges(issue, limit))),
  ]);
  return result;
}

export function changesOccurrences(patch, query) {
  return diffFiles(patch).some(diff => {
    const hunk = diff.indexOf('\n@@ ');
    if (hunk < 0) return false;
    let count = 0;
    for (const line of diff.slice(hunk + 1).split('\n')) {
      const sign = line[0];
      if (sign !== '+' && sign !== '-') continue;
      const occurrences = line.slice(1).split(query).length - 1;
      count += sign === '+' ? occurrences : -occurrences;
    }
    return count !== 0;
  });
}

async function* gitilesMatches(query, repo, since, code, scan) {
  if (!query) return;
  repo = repoAliases.get(repo) ?? repo;
  const repoParts = repo.split('/');
  if (repoParts.some(part => !/^[\p{L}\p{N}_.-]+$/u.test(part) || part === '.' || part === '..')) {
    throw new Error('Expected a Gitiles repository name, such as chromium/src');
  }
  const url = `${gitilesUrl}/${repoParts.map(encodeURIComponent).join('/')}`;
  const params = new URLSearchParams({ format: 'JSON' });
  const candidates = [];
  while (scan > 0) {
    params.set('n', Math.min(scan, 100));
    const { log, next } = await requestJson(`${url}/+log/HEAD?${params}`);
    for (const { commit, committer, message, parents } of log.slice(0, scan)) {
      const date = new Date(`${committer.time} UTC`).toISOString().slice(0, 10);
      if (since && date < since) continue;
      const match = { commit, date, subject: message.split('\n', 1)[0], url: `${url}/+/${commit}` };
      if (message.includes(query)) yield match;
      else if (code && parents.length <= 1) candidates.push(match);
    }
    if (!log.length || !next) break;
    params.set('s', next);
    scan -= log.length;
  }
  for (const match of candidates) {
    if (changesOccurrences(decodePatch(await request(`${match.url}%5E!?format=TEXT`)), query)) yield match;
  }
}

export async function searchHistory(query, options = {}) {
  const { limit = 5, repo = 'chromium/src', since, scan = 100, code = false, web = false } = options;
  const result = { gerrit_changes: [], gitiles_commits: [], errors: {} };
  const searches = [
    section(result, 'gerrit', async () => {
      result.gerrit_changes = await searchChanges(query, limit, true);
    }),
    section(result, 'gitiles', async () => {
      if (limit <= 0) return;
      for await (const match of gitilesMatches(query, repo, since, code, scan)) {
        result.gitiles_commits.push(match);
        if (result.gitiles_commits.length >= limit) break;
      }
    }),
  ];
  if (web) {
    result.issues = [];
    searches.push(section(result, 'issue_search', async () => {
      result.issues = await searchIssues(query, limit);
    }));
  }
  await Promise.all(searches);
  return result;
}
