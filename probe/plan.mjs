import { appendFileSync, readFileSync } from 'node:fs';

const read = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const plan = JSON.parse(read('plan.json'));
const names = read('run').split(/\s+/).filter(Boolean);
const known = Object.values(plan)
  .flat()
  .map((group) => group.name);
const unknown = names.filter((name) => name !== 'all' && !known.includes(name));
if (unknown.length) throw new Error(`Unknown groups: ${unknown.join(', ')}`);
const lines = [`subject=${read('subject').trim()}`];
for (const [kind, groups] of Object.entries(plan)) {
  const chosen = groups.filter((group) => names.includes('all') || names.includes(group.name));
  lines.push(`${kind}=${JSON.stringify(chosen)}`);
}
const versions = new Set(['subject']);
for (const group of plan.selfhost)
  if (group.old && (names.includes('all') || names.includes(group.name))) versions.add(group.old);
const selfhost = plan.selfhost.some((group) => names.includes('all') || names.includes(group.name));
lines.push(`bundles=${JSON.stringify(selfhost ? [...versions] : [])}`);
appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join('\n')}\n`);
console.log(lines.join('\n'));
