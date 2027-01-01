/* A Claude Code allow rule in plain words. Where a rule's reach is unclear, its own text is shown. */
import { record } from './protocol.ts';

/** Rule text to show exactly as written, apart from the words around it. */
type Part = string | { exact: string };
const exact = (text: string): Part => ({ exact: text });

const SAVED: Record<string, string> = {
  localSettings: 'Saved for this project, for you only. It also counts in later sessions.',
  projectSettings: 'Saved in this project’s shared settings, so it counts for everyone who works on it with Claude Code.',
  userSettings: 'Saved for all your projects, in later sessions too.',
};

function command(content: string, kind: string): Part[] {
  const rule = content.replace(/:\*$/, ' *');
  if (!rule.includes('*')) return ['Run exactly this ', kind, ': ', exact(rule)];
  const start = rule.slice(0, -1);
  if (!rule.endsWith('*') || start.includes('*')) return ['Run any ', kind, ' of this form, where each * can be any text: ', exact(rule)];
  return start.endsWith(' ')
    ? ['Run ', exact(start.trimEnd()), ' with anything after it, or nothing']
    : ['Run any ', kind, ' that starts with ', exact(start)];
}

/** Claude Code reads //x from the top of the disk, ~/x from home, /x from where the rule is saved, and x from its current folder. */
function files(verb: string, content: string, destination: string): Part[] {
  let path = content;
  let place = ' in the folder Claude Code is working in';
  if (path.startsWith('//')) [path, place] = [path.slice(1), ''];
  else if (path.startsWith('~/')) place = '';
  else if (path.startsWith('/')) [path, place] = destination === 'userSettings' ? [`~/.claude${path}`, ''] : [path.slice(1), ' in this project'];
  else path = path.replace(/^\.\//, '');
  if (path === '**' || path === '/**') return [verb, ' any file', place];
  const folder = path.endsWith('/**') ? path.slice(0, -3) || '/' : undefined;
  if (folder && !/[*?[\\]/.test(folder)) return [verb, ' any file in the folder ', exact(folder), place, ', and in the folders inside it'];
  if (/[*?[\\]/.test(path)) return [verb, ' any file or folder that matches ', exact(path), place];
  return [verb, ' ', exact(path), place, ', and everything inside it if it is a folder'];
}

function site(content: string): Part[] {
  const host = content.slice('domain:'.length);
  const where: Part[] = host === '*' ? ['any website']
    : host.startsWith('*.') && !host.slice(2).includes('*') ? ['any site under ', exact(host.slice(2))]
    : host.includes('*') ? ['any site that matches ', exact(host)] : [exact(host)];
  return ['Fetch pages from ', ...where, ', and let commands in the sandbox connect there'];
}

const WHOLE: Record<string, string> = {
  Bash: 'Run any command',
  PowerShell: 'Run any PowerShell command',
  Read: 'Read any file',
  Edit: 'Change any file',
  Write: 'Create or overwrite any file',
  NotebookEdit: 'Change any notebook',
  WebFetch: 'Fetch any web page',
  WebSearch: 'Search the web for anything',
  Skill: 'Use any skill',
};

function words(tool: string, content: string, destination: string): Part[] {
  const mcp = /^mcp__(.+?)(?:__(.+))?$/.exec(tool);
  if (!content || content === '*') {
    if (Object.hasOwn(WHOLE, tool)) return [WHOLE[tool]];
    if (!mcp) return ['Use ', exact(tool), ' for anything'];
    if (tool.endsWith('__*')) return ['Use every tool of the MCP server ', exact(tool.slice('mcp__'.length, -'__*'.length))];
    const [, server, name] = mcp;
    if (!name) return ['Use every tool of the MCP server ', exact(server)];
    return [name.includes('*') ? 'Use every tool that matches ' : 'Use the tool ', exact(name), ' of the MCP server ', exact(server), ', for anything'];
  }
  if (tool === 'Bash') return command(content, 'command');
  if (tool === 'PowerShell') return command(content, 'PowerShell command');
  if (tool === 'Read' || tool === 'Edit') return files(tool === 'Read' ? 'Read' : 'Change', content, destination);
  if (tool === 'WebFetch' && content.startsWith('domain:')) return site(content);
  if (tool === 'Skill' && !content.slice(0, -2).includes('*') && !/[^ ]\*$/.test(content)) {
    return content.endsWith(' *')
      ? ['Use the skill ', exact(content.slice(0, -2)), ' with anything after it, and every skill grouped under that name']
      : ['Use the skill ', exact(content)];
  }
  return ['Use ', exact(tool), ' when it matches this rule: ', exact(content)];
}

/** What saving this suggestion would allow, as HTML; nothing when it is not an allow rule that can be put in words. */
export function allowWords(entry: Record<string, unknown> | undefined, escape: (text: string) => string): string | undefined {
  if (entry?.type !== 'addRules' || entry.behavior !== 'allow' || !Array.isArray(entry.rules) || !entry.rules.length) return;
  const destination = String(entry.destination);
  if (!Object.hasOwn(SAVED, destination)) return;
  const items: string[] = [];
  for (const rule of entry.rules.map(record)) {
    if (typeof rule?.toolName !== 'string' || !rule.toolName || !['string', 'undefined'].includes(typeof rule.ruleContent)) return;
    const parts = words(rule.toolName, (rule.ruleContent as string | undefined) ?? '', destination);
    items.push(`<li>${parts.map((part) => {
      if (typeof part === 'string') return part;
      // A command of several lines keeps its lines.
      return part.exact.includes('\n') ? `<pre>${escape(part.exact)}</pre>` : `<code>${escape(part.exact)}</code>`;
    }).join('')}</li>`);
  }
  return `<ul>${items.join('')}</ul><p>${SAVED[destination]}</p>`;
}
