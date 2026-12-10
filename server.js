#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod/v4';
import {
  forIssue, getIssue, getPatch, listAttachments, listComments, openAttachment, searchChanges, searchHistory,
  searchIssues,
} from './client.js';
import {
  getFirefoxIssue, listFirefoxAttachments, listFirefoxComments, openFirefoxAttachment,
  searchFirefoxHistory, searchFirefoxIssues,
} from './bugzilla.js';

async function readAttachmentResource(uri, response, tool) {
  const tooBig = `Attachment exceeds the 4 MiB MCP limit. Use the download URL from ${tool}.`;
  if (Number(response.headers.get('content-length')) > maxAttachmentBytes) {
    await response.body.cancel();
    throw new Error(tooBig);
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > maxAttachmentBytes) throw new Error(tooBig);
    chunks.push(chunk);
  }
  return {
    contents: [{
      uri: uri.href,
      mimeType: response.headers.get('content-type') || 'application/octet-stream',
      blob: Buffer.concat(chunks, size).toString('base64'),
    }],
  };
}

const { name, version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const reference = z.union([z.string(), z.number().int().positive()]);
const query = z.string();
const count = z.number().int().positive();
const maxAttachmentBytes = 4 * 1024 * 1024;

serveStdio(() => {
  const server = new McpServer({ name, version });

  function tool(name, description, input, run) {
    server.registerTool(name, {
      description,
      inputSchema: z.object(input),
      outputSchema: z.record(z.string(), z.unknown()),
      annotations: { readOnlyHint: true },
    }, async args => {
      try {
        const result = await run(args);
        return {
          structuredContent: result,
          content: [{ type: 'text', text: JSON.stringify(result) }],
        };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    });
  }

  tool(
    'get_issue',
    'Read a public Buganizer issue by number or Chromium issue URL.',
    { reference },
    args => getIssue(args.reference),
  );
  tool(
    'list_attachments',
    'List public attachments for an issue. Use resource_uri to read a file or url to download it.',
    { reference },
    async ({ reference }) => {
      const { issue_id, attachments } = await listAttachments(reference);
      return {
        issue_id,
        attachments: attachments.map(file => ({
          ...file,
          resource_uri: `crbug://issues/${issue_id}/attachments/${file.id}`,
        })),
      };
    },
  );
  tool(
    'list_comments',
    'Read the full conversation on a public issue, oldest first, with comment text and attachment details.',
    { reference },
    args => listComments(args.reference),
  );
  tool(
    'search_issues',
    'Find public Chromium issues by keyword. Set all_sites to search the wider web.',
    { query, limit: count.default(10), all_sites: z.boolean().default(false) },
    async args => ({ results: await searchIssues(args.query, args.limit, args.all_sites) }),
  );
  tool(
    'search_changes',
    'Run a Chromium Gerrit query. Defaults to merged changes; include_open removes that filter.',
    { query, limit: count.default(10), include_open: z.boolean().default(false) },
    async args => ({ changes: await searchChanges(args.query, args.limit, args.include_open) }),
  );
  tool(
    'get_patch',
    'Read a Gerrit change and its current diff, optionally filtering by a file path substring.',
    { change: reference, file: z.string().default('') },
    async ({ change, file }) => {
      const result = await getPatch(change, file);
      if (file && !result.patch) throw new Error(`No diff for file containing: ${file}`);
      return result;
    },
  );
  tool(
    'for_issue',
    'Read an issue and find related issues and candidate merged Gerrit changes.',
    { reference, limit: count.default(5) },
    args => forIssue(args.reference, args.limit),
  );
  tool(
    'search_history',
    'Search Gerrit and recent Gitiles commits. Use since to filter by date, scan to bound the scan, ' +
    'code to check diffs, and web to search issues too.',
    {
      query,
      limit: count.default(5),
      repo: z.string().default('chromium/src'),
      since: z.iso.date().nullish(),
      scan: count.default(100),
      code: z.boolean().default(false),
      web: z.boolean().default(false),
    },
    args => searchHistory(args.query, args),
  );
  tool(
    'get_firefox_issue',
    'Read a public Firefox bug by number or Bugzilla URL.',
    { reference },
    args => getFirefoxIssue(args.reference),
  );
  tool(
    'list_firefox_comments',
    'Read the full conversation on a public Firefox bug, oldest first.',
    { reference },
    args => listFirefoxComments(args.reference),
  );
  tool(
    'list_firefox_attachments',
    'List public attachments for a Firefox bug. Use resource_uri to read a file or url to download it.',
    { reference },
    async ({ reference }) => {
      const { issue_id, attachments } = await listFirefoxAttachments(reference);
      return {
        issue_id,
        attachments: attachments.map(file => ({
          ...file,
          resource_uri: `crbug://firefox/${issue_id}/attachments/${file.id}`,
        })),
      };
    },
  );
  tool(
    'search_firefox_issues',
    'Find public Firefox bugs by keyword.',
    { query, limit: count.default(10) },
    async args => ({ results: await searchFirefoxIssues(args.query, args.limit) }),
  );
  tool(
    'search_firefox_history',
    'Search recent Mercurial commits. Use since to filter by date, scan to bound the scan, ' +
    'code to check diffs, and web to search bugs too.',
    {
      query,
      limit: count.default(5),
      repo: z.string().default('mozilla-central'),
      since: z.iso.date().nullish(),
      scan: count.default(100),
      code: z.boolean().default(false),
      web: z.boolean().default(false),
    },
    args => searchFirefoxHistory(args.query, args),
  );

  server.registerResource(
    'issue_attachment',
    new ResourceTemplate('crbug://issues/{issue}/attachments/{attachment}', { list: undefined }),
    { description: 'Read a public Chromium issue attachment. Files larger than 4 MiB need a direct download.' },
    async (uri, { issue, attachment }) => readAttachmentResource(uri,
      await openAttachment(issue, attachment, { download: false }), 'list_attachments'),
  );
  server.registerResource(
    'firefox_attachment',
    new ResourceTemplate('crbug://firefox/{issue}/attachments/{attachment}', { list: undefined }),
    { description: 'Read a public Firefox bug attachment. Files larger than 4 MiB need a direct download.' },
    async (uri, { issue, attachment }) => readAttachmentResource(uri,
      await openFirefoxAttachment(issue, attachment), 'list_firefox_attachments'),
  );
  return server;
});
