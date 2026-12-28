import { appendFileSync, existsSync, linkSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { builtPack, freeBytes, installed, log, ps, release, sh, wsl } from './harness.mjs';

const setup = resolve('probe-setup');
const tag = readFileSync(join(setup, 'runtime-tag'), 'utf8').trim();

const runtime = 'nod-Runtime-win32-x64.tar.gz';
log(`Subject ${readFileSync('probe/subject', 'utf8').trim()}, runtime ${tag}.`);
log(
  await ps(
    'Set-MpPreference -DisableRealtimeMonitoring $false; foreach ($path in @((Get-MpPreference).ExclusionPath)) { if ($path) { Remove-MpPreference -ExclusionPath $path } }; Start-Sleep -Seconds 5; (Get-MpComputerStatus).RealTimeProtectionEnabled',
  ).catch((error) => error.message),
);
const pack = join(tag.startsWith('nod-v') ? release(tag, [runtime]) : builtPack(tag), runtime);
appendFileSync(process.env.GITHUB_ENV, `PROBE_PACK=${pack}\n`);
const group = process.argv[2];
if (group.startsWith('app-')) linkSync(pack, join(setup, runtime));
if (!/^app-(h3|s2|w9)/.test(group)) {
  const started = Date.now();
  await sh(join(setup, 'nod-Setup-x64.exe'), ['/S', `/D=${installed}`], { timeout: 900_000 });
  if (!existsSync(join(installed, 'nod.exe'))) throw new Error('Nod was not installed.');
  log(`Installed in ${Math.round((Date.now() - started) / 1000)} s.`);
}
for (const drive of ['C:\\', 'D:\\'])
  if (existsSync(drive))
    log(`${drive} has ${Math.round((await freeBytes(drive)) / 1024 ** 3)} GB free.`);
log(await wsl(['--status']));
