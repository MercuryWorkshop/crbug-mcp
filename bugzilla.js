import { cached, cacheKey, changesOccurrences, parseUrl, request, requestJson, section } from './client.js';

// Firefox issues live in Mozilla's Bugzilla, which exposes a public REST API
// that needs no authentication for public bugs.
const bugzillaSite = 'https://bugzilla.mozilla.org';
const bugzillaUrl = `${bugzillaSite}/rest`;
// hg.mozilla.org serves its HTML pages to browser user agents unless JSON is
// explicitly accepted, so these requests name the type they want.
const hgHeaders = { Accept: 'application/json' };
const bugzillaFields = [
  'id', 'summary', 'status', 'resolution', 'priority', 'severity', 'product', 'component',
  'creator', 'assigned_to', 'creation_time', 'last_change_time', 'whiteboard', 'see_also', 'dupe_of', 'url',
].join(',');

function bugNotFound(issueId) {
  return new Error(`Firefox bug #${issueId} does not exist or is not public`);
}

export function parseBugzillaId(reference) {
  const input = String(reference).trim();
  const plain = input.match(/^(?:#|bug\s*)?([0-9]+)$/i)?.[1];
  if (plain) return plain;
  const page = input.includes('://') ? input : `https://${input.replace(/^\/\//, '')}`;
  const url = parseUrl(page);
  const id = url?.searchParams.get('id');
  const isBugPage = url?.hostname === 'bugzilla.mozilla.org' && url?.pathname === '/show_bug.cgi';
  if (isBugPage && /^[0-9]+$/.test(id)) return id;
  return null;
}

function requireBugzillaId(reference) {
  const id = parseBugzillaId(reference);
  if (!id) throw new Error('Bad Firefox bug ID: expected a bug number or Bugzilla URL');
  return id;
}

function bugzillaBugUrl(id) {
  return `https://bugzilla.mozilla.org/show_bug.cgi?id=${id}`;
}

function summarizeBugzillaBug(bug) {
  return {
    id: String(bug.id),
    title: bug.summary ?? '',
    status: bug.resolution ? `${bug.status} ${bug.resolution}` : bug.status ?? '',
    url: bugzillaBugUrl(bug.id),
  };
}

export async function searchFirefoxIssues(query, limit = 10) {
  if (!query.trim() || limit <= 0) return [];
  const params = `limit=${limit}&include_fields=id,summary,status,resolution,last_change_time`;
  let quick = [];
  try {
    const data = await requestJson(`${bugzillaUrl}/bug?${params}&quicksearch=${encodeURIComponent(query)}`,
      { timeout: 15_000, retries: 1 });
    if (!Array.isArray(data?.bugs)) throw new Error('Unexpected Bugzilla search response');
    quick = data.bugs;
  } catch (error) {
    // A raw query can fail quicksearch parsing (HTTP 4xx); fall through to summary matching.
    if (!/HTTP (4\d\d|429)/.test(error.message)) throw error;
  }
  const words = query.split(/\s+/).filter(Boolean);
  let broad = [];
  if (words.length) {
    const data = await requestJson(
      `${bugzillaUrl}/bug?${params}&${words.map(word => `summary=${encodeURIComponent(word)}`).join('&')}`,
      { timeout: 15_000, retries: 1 });
    if (!Array.isArray(data?.bugs)) throw new Error('Unexpected Bugzilla search response');
    broad = data.bugs;
  }
  const seen = new Map();
  for (const bug of [...quick, ...broad]) {
    if (!seen.has(bug.id)) seen.set(bug.id, bug);
  }
  return [...seen.values()]
    .sort((a, b) => (b.last_change_time ?? '').localeCompare(a.last_change_time ?? ''))
    .slice(0, limit)
    .map(summarizeBugzillaBug);
}

async function fetchBugzillaComments(issueId) {
  return cached(cacheKey('bmo-comments', issueId), async () => {
    let data;
    try {
      data = await requestJson(`${bugzillaUrl}/bug/${issueId}/comment`);
    } catch (error) {
      if (/HTTP 40[134]/.test(error.message)) throw bugNotFound(issueId);
      throw error;
    }
    const comments = data?.bugs?.[issueId]?.comments;
    if (!Array.isArray(comments)) throw new Error(`Unexpected Bugzilla comments for #${issueId}`);
    return comments;
  });
}

export async function getFirefoxIssue(reference) {
  const issueId = requireBugzillaId(reference);
  let data;
  try {
    data = await cached(cacheKey('bmo-issue', issueId),
      () => requestJson(`${bugzillaUrl}/bug/${issueId}?include_fields=${bugzillaFields}`));
  } catch (error) {
    if (/HTTP 40[134]/.test(error.message)) throw bugNotFound(issueId);
    throw error;
  }
  const bug = data?.bugs?.[0];
  if (!bug) throw bugNotFound(issueId);
  const comments = await fetchBugzillaComments(issueId);
  return {
    id: String(bug.id),
    title: bug.summary ?? '',
    status: bug.resolution ? `${bug.status} ${bug.resolution}` : bug.status ?? '',
    priority: bug.priority ?? '',
    severity: bug.severity ?? '',
    product: bug.product ?? '',
    component: bug.component ?? '',
    creator: bug.creator ?? '',
    assignee: bug.assigned_to ?? '',
    created: bug.creation_time ?? '',
    updated: bug.last_change_time ?? '',
    whiteboard: bug.whiteboard ?? '',
    dupe_of: bug.dupe_of ?? null,
    description: comments[0]?.text ?? '',
    links: bug.see_also ?? [],
    url: bugzillaBugUrl(bug.id),
  };
}

export async function listFirefoxComments(reference) {
  const issueId = requireBugzillaId(reference);
  const comments = await fetchBugzillaComments(issueId);
  return {
    issue_id: issueId,
    comments: comments.map(comment => ({
      number: comment.count ?? null,
      author: comment.creator ?? '',
      time: comment.creation_time ?? '',
      text: comment.text ?? '',
      attachments: [],
    })),
  };
}

async function fetchBugzillaAttachments(issueId) {
  return cached(cacheKey('bmo-attachments', issueId), async () => {
    let data;
    try {
      data = await requestJson(`${bugzillaUrl}/bug/${issueId}/attachment`);
    } catch (error) {
      if (/HTTP 40[134]/.test(error.message)) throw bugNotFound(issueId);
      throw error;
    }
    const attachments = data?.bugs?.[issueId];
    if (!Array.isArray(attachments)) throw new Error(`Unexpected Bugzilla attachments for #${issueId}`);
    return attachments.filter(file => !file.is_obsolete && !file.is_private
      && typeof file.file_name === 'string' && file.file_name);
  });
}

export async function listFirefoxAttachments(reference) {
  const issueId = requireBugzillaId(reference);
  const attachments = await fetchBugzillaAttachments(issueId);
  return {
    issue_id: issueId,
    attachments: attachments.map(file => ({
      id: String(file.id),
      filename: file.file_name,
      mime_type: file.content_type || 'application/octet-stream',
      size_bytes: file.size ?? 0,
      url: `https://bugzilla.mozilla.org/attachment.cgi?id=${file.id}`,
    })),
  };
}

export async function openFirefoxAttachment(reference, attachment) {
  const issueId = requireBugzillaId(reference);
  const attachmentId = String(attachment);
  if (!/^[1-9]\d*$/.test(attachmentId)) {
    throw new Error('Bad Firefox attachment ID: expected a positive integer');
  }
  const files = await fetchBugzillaAttachments(issueId);
  if (!files.some(file => String(file.id) === attachmentId)) {
    throw new Error(`Firefox attachment ${attachmentId} does not exist on bug #${issueId} or is not public`);
  }
  const response = await request(`${bugzillaSite}/attachment.cgi?id=${attachmentId}`,
    { timeout: 120_000, read: response => response });
  const host = parseUrl(response.url)?.hostname ?? '';
  if (!response.body || !host.endsWith('.bmoattachments.org')) {
    await response.body?.cancel();
    throw new Error(`Firefox attachment ${attachmentId} requires sign-in or is not public`);
  }
  return response;
}

async function* hgMatches(query, repo, since, code, scan) {
  if (!query) return;
  const repoParts = repo.split('/');
  if (repoParts.some(part => !/^[\p{L}\p{N}_.-]+$/u.test(part) || part === '.' || part === '..')) {
    throw new Error('Expected a Mercurial repository name, such as mozilla-central');
  }
  const url = `https://hg.mozilla.org/${repoParts.map(encodeURIComponent).join('/')}`;
  const candidates = [];
  let start = 'tip';
  while (scan > 0) {
    // hgweb's keyword search does not filter commit messages, so walk recent
    // tip commits like the Gitiles history does and match client-side.
    const count = Math.min(scan, 100);
    const params = new URLSearchParams({ revcount: count });
    const log = await requestJson(`${url}/json-log/${start}?${params}`,
      { timeout: 15_000, retries: 1, headers: hgHeaders });
    if (!Array.isArray(log?.changesets)) throw new Error(`Unexpected Mercurial log for ${repo}`);
    // Paging from a revision repeats it first; skip the overlap.
    let commits = log.changesets;
    if (start !== 'tip' && commits[0]?.node === start) commits = commits.slice(1);
    commits = commits.slice(0, scan);
    if (!commits.length) return;
    for (const commit of commits) {
      const date = new Date(commit.date[0] * 1000).toISOString().slice(0, 10);
      if (since && date < since) continue;
      const message = commit.desc ?? '';
      const match = {
        commit: commit.node,
        date,
        subject: message.split('\n', 1)[0],
        url: `${url}/rev/${commit.node}`,
      };
      if (message.includes(query)) yield match;
      else if (code && (commit.parents ?? []).length <= 1) candidates.push(match);
    }
    scan -= commits.length;
    if (log.changesets.length < count) return;
    start = commits.at(-1).node;
  }
  for (const match of candidates) {
    const patch = await request(`${url}/raw-rev/${match.commit}`,
      { timeout: 15_000, retries: 1, headers: hgHeaders });
    if (changesOccurrences(patch, query)) yield match;
  }
}

export async function searchFirefoxHistory(query, options = {}) {
  const { limit = 5, repo = 'mozilla-central', since, scan = 100, code = false, web = false } = options;
  const result = { hg_commits: [], errors: {} };
  const searches = [
    section(result, 'mercurial', async () => {
      if (limit <= 0) return;
      for await (const match of hgMatches(query, repo, since, code, scan)) {
        result.hg_commits.push(match);
        if (result.hg_commits.length >= limit) break;
      }
    }),
  ];
  if (web) {
    result.issues = [];
    searches.push(section(result, 'issue_search', async () => {
      result.issues = await searchFirefoxIssues(query, limit);
    }));
  }
  await Promise.all(searches);
  return result;
}
