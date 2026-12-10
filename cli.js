#!/usr/bin/env node
import { parseArgs } from 'node:util';
import {
  forIssue, getIssue, getPatch, issuesUrl, parseIssueId, searchChanges, searchHistory, searchIssues,
} from './client.js';

const commands = {
  get: { argument: '<issue>', flags: ['json'] },
  search: { argument: '<query>', flags: ['limit', 'all'], limit: 10 },
  patches: { argument: '<query>', flags: ['limit', 'open'], limit: 10 },
  patch: { argument: '<change>', flags: ['file'] },
  'for-issue': { argument: '<issue>', flags: ['limit'], limit: 5 },
  history: { argument: '<query>', flags: ['limit', 'repo', 'since', 'scan', 'code', 'web'], limit: 5 },
};
const flagValues = { limit: 'N', file: 'PATH', repo: 'REPO', since: 'YYYY-MM-DD', scan: 'N' };

function usage(command) {
  const { argument, flags } = commands[command];
  const options = flags.map(flag => `[--${flag}${flagValues[flag] ? ` ${flagValues[flag]}` : ''}]`);
  return ['crbug', command, argument, ...options].join(' ');
}

function showIssue(issue) {
  console.log(`#${issue.id}  ${issue.title}`);
  const component = issue.component ? `   Component: ${issue.component}` : '';
  console.log(`Status: ${issue.status}   Priority: ${issue.priority}${component}`);
  if (issue.reward) console.log(`Reward: $${issue.reward}`);
  console.log(`URL: ${issuesUrl}/issues/${issue.id}`);
  if (issue.description) console.log(`\n--- description ---\n${issue.description.trim()}`);
  if (issue.links.length) console.log(`\n--- links ---\n${issue.links.join('\n')}`);
}

function showIssueSearch(results, query, allSites = false) {
  if (!results.length) {
    const webQuery = allSites ? query : `site:issues.chromium.org ${query}`;
    console.log(`No search results (try the \`websearch\` tool with: ${webQuery})`);
  }
  for (const { url, title } of results) {
    const id = parseIssueId(url);
    console.log([id ? `#${id}` : '', title, url].join('\t'));
  }
}

function showChanges(changes, showProject = true) {
  for (const { number, project, status, subject, bug, url } of changes) {
    const columns = showProject ? [number, project, status, subject] : [number, status, subject];
    if (bug) columns.push(bug);
    console.log(columns.join('\t'));
    if (showProject) console.log(`  ${url}`);
  }
}

function showPatchMatches(changes, query) {
  if (changes.length) {
    showChanges(changes);
  } else {
    console.log(`No Gerrit changes for: ${query}`);
    console.log('Try a shorter/keyword query, or `search` to find the issue first.');
  }
}

function showError(error, source, show) {
  if (error) console.log(`(${source} failed: ${error})`);
  else show();
}

function parseCount(value, name) {
  if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`--${name} expects an integer`);
  }
  return Number(value);
}

function signedCounts(args) {
  const normalized = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--') return normalized.concat(args.slice(index));
    const next = args[index + 1];
    if ((arg === '--limit' || arg === '--scan') && /^-\d+$/.test(next)) {
      normalized.push(`${arg}=${next}`);
      index++;
    } else {
      normalized.push(arg);
    }
  }
  return normalized;
}

async function main([command, ...args]) {
  if (command === '--help' || command === '-h' || !command) {
    console.log('Usage:\n' + Object.keys(commands).map(name => `  ${usage(name)}`).join('\n'));
    if (!command) process.exitCode = 2;
    return;
  }
  if (!Object.hasOwn(commands, command)) throw new Error(`Unknown command: ${command}`);

  const options = { help: { type: 'boolean', short: 'h' } };
  for (const flag of commands[command].flags) {
    options[flag] = { type: flagValues[flag] ? 'string' : 'boolean' };
  }
  const { values, positionals } = parseArgs({ args: signedCounts(args), options, allowPositionals: true });
  if (values.help) return console.log(`Usage: ${usage(command)}`);
  if (positionals.length !== 1) throw new Error(`Usage: ${usage(command)}`);
  const [query] = positionals;
  const limit = values.limit === undefined ? commands[command].limit : parseCount(values.limit, 'limit');

  switch (command) {
    case 'get': {
      const issue = await getIssue(query);
      if (values.json) console.log(JSON.stringify(issue, null, 2));
      else showIssue(issue);
      break;
    }
    case 'search':
      showIssueSearch(await searchIssues(query, limit, values.all), query, values.all);
      break;
    case 'patches':
      showPatchMatches(await searchChanges(query, limit, values.open), query);
      break;
    case 'patch': {
      const result = await getPatch(query, values.file);
      console.log(`${result.number}  ${result.subject}\n${result.project}  ${result.status}  ${result.url}`);
      if (result.message) console.log(`\n--- commit message ---\n${result.message.trim()}`);
      if (values.file && !result.patch) console.log(`\nNo diff for file containing: ${values.file}`);
      else console.log(`\n--- patch ---\n${result.patch}`);
      break;
    }
    case 'for-issue': {
      const result = await forIssue(query, limit, 5);
      console.log(`# ${result.issue.id}: ${result.issue.title}\n\n--- duplicate / existing issue search ---`);
      showError(result.errors.issue_search, 'issue search', () => {
        showIssueSearch(result.related_issues, result.issue.title);
      });
      console.log('\n--- candidate patches (Gerrit, merged) ---');
      showError(result.errors.gerrit, 'gerrit', () => {
        if (result.change_query) {
          console.log(`query: ${result.change_query}\n`);
          showPatchMatches(result.changes, result.change_query);
        } else {
          console.log(`No Gerrit changes for #${result.issue.id}.`);
        }
      });
      if (result.issue.links.length) {
        console.log(`\n--- links in issue ---\n${result.issue.links.join('\n')}`);
      }
      break;
    }
    case 'history': {
      const { repo = 'chromium/src', since, code, web } = values;
      const scan = values.scan === undefined ? 100 : parseCount(values.scan, 'scan');
      if (since !== undefined) {
        const date = new Date(`${since}T00:00:00Z`);
        const validDate = /^\d{4}-\d{2}-\d{2}$/.test(since) && Number.isFinite(+date)
          && date.toISOString().slice(0, 10) === since;
        if (!validDate) {
          throw new Error('--since expects a date in YYYY-MM-DD format');
        }
      }
      const result = await searchHistory(query, { limit, repo, since, scan, code, web });
      console.log(`# history: ${query}\n\n--- Gerrit (merged + open) ---`);
      showError(result.errors.gerrit, 'gerrit', () => {
        if (result.gerrit_changes.length) showChanges(result.gerrit_changes, false);
        else console.log('(no Gerrit changes)');
      });
      console.log(`\n--- Gitiles: ${repo} (up to ${scan} default-branch commits) ---`);
      for (const { commit, date, subject } of result.gitiles_commits) {
        console.log([commit.slice(0, 12), date, subject].join('\t'));
      }
      if (result.errors.gitiles) console.log(`(Gitiles failed: ${result.errors.gitiles})`);
      else if (!result.gitiles_commits.length) console.log('(no matching commits in the scanned history)');
      if (web) {
        console.log('\n--- issue web search (best effort) ---');
        showError(result.errors.issue_search, 'web search', () => showIssueSearch(result.issues, query));
      }
      break;
    }
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message);
  process.exitCode = error.code?.startsWith('ERR_PARSE_ARGS') ? 2 : 1;
});
