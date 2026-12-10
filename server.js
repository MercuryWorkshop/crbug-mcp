#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod/v4';
import { forIssue, getIssue, getPatch, searchChanges, searchHistory, searchIssues } from './client.js';

const { name, version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
const reference = z.union([z.string(), z.number().int().positive()]);
const query = z.string();
const count = z.number().int().positive();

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
  return server;
});
