import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const mock = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const command = path.basename(process.argv[1]), args = process.argv.slice(2);
const fail = process.env.FAIL_STAGE;
if (command === 'stat') { console.log(args[1] === '%u' ? process.getuid() : '600'); process.exit(0); }
if (command === 'docker') {
  const text = args.join(' '), fresh = process.env.WEB_IMAGE === 'web:new';
  fs.appendFileSync(process.env.MOCK_LOG, JSON.stringify({args, web:process.env.WEB_IMAGE, ai:process.env.AI_ENGINE_IMAGE,
    config:fs.readFileSync(path.join(process.env.DEPLOY_PATH,'infra/nginx.conf'),'utf8'),
    marker:fs.readFileSync(path.join(process.env.DEPLOY_PATH,'.deployed-image-tag'),'utf8')})+'\\n');
  if (args[0] === 'inspect') { console.log(text.includes('repair-repair') ? 'repair:old' : text.includes('ai-engine') ? 'ai:old' : 'web:old'); process.exit(0); }
  if (text.includes('ps --status running --services')) console.log('postgres');
  if (text.includes('pg_dump')) { if(fail==='backup')process.exit(1); console.log('SQL snapshot'); }
  if (text.includes('config --quiet') && fail==='config') process.exit(1);
  if (args.includes('migrate') && args.includes('deploy') && fail==='migration') process.exit(1);
  if (args.includes('--wait') && fail==='postgres') process.exit(1);
  if (text.includes(' pull ') && fail==='pull') {
    if(args.at(-1)==='web'){const p=path.join(process.env.DEPLOY_PATH,'.env');fs.writeFileSync(p,fs.readFileSync(p,'utf8').replace('OTHER=preserve','OTHER=concurrent-edit'));}process.exit(1);
  }
  if (text.includes(' up ') && args.at(-1)!=='postgres' && !text.includes('--pull never') && fail==='start' && fresh) process.exit(1);
  if (text.includes('docker-compose.radar-repair.yml') && fail==='worker' && process.env.AI_ENGINE_IMAGE==='ai:new') process.exit(1);
  process.exit(0);
}
if (command === 'curl') {
  if(args.includes('%{http_code}')) { console.log(fail==='isolation' ? '200' : '404'); process.exit(0); }
  process.exit(fail==='health' && process.env.WEB_IMAGE==='web:new' ? 1 : 0);
}
`;

function release(failure = '', retentionFixture = false) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-deploy-rollback-'));
  const bin = join(dir, 'bin'), live = join(dir, 'infra'), stage = join(dir, '.releases/candidate');
  for (const folder of [bin, live, stage]) mkdirSync(folder, { recursive: true });
  const files = readFileSync(join(repo, 'infra/deploy-files.txt'), 'utf8').trim().split('\n');
  for (const name of files) {
    writeFileSync(join(live, name), `old:${name}\n`);
    writeFileSync(join(stage, name), `new:${name}\n`);
  }
  writeFileSync(join(stage, 'introduced.conf'), 'new file');
  writeFileSync(join(stage, 'deploy-files.txt'), [...files, 'introduced.conf'].join('\n') + '\n');
  const oldEnv = 'WEB_IMAGE=web:old\nAI_ENGINE_IMAGE=ai:old\nREADING_EXTENSION_BETA_URL=https://old.example/archive.zip\nREADING_EXTENSION_BETA_VERSION=0.1.0\nREADING_EXTENSION_BETA_SHA256='+'a'.repeat(64)+'\nOTHER=preserve\n';
  writeFileSync(join(dir, '.env'), oldEnv, { mode: 0o600 });
  writeFileSync(join(dir, '.deployed-image-tag'), '1'.repeat(40)+'\n');
  writeFileSync(join(dir, '.radar-repair-enabled'), '');
  for (const name of ['docker', 'curl', 'stat']) { writeFileSync(join(bin, name), mock); chmodSync(join(bin, name), 0o755); }
  for (const name of ['sleep', 'chgrp']) { writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n'); chmodSync(join(bin, name), 0o755); }
  writeFileSync(join(bin, 'timeout'), '#!/bin/sh\nwhile [ "$1" != docker ]; do shift; done\nexec "$@"\n'); chmodSync(join(bin, 'timeout'), 0o755);
  if (retentionFixture) {
    const backups = join(live, 'backups'); mkdirSync(backups);
    for (let i = 0; i < 9; i++) {
      const file = join(backups, `pre-deploy-${String(i).repeat(40)}-20260101-000000.sql.gz`);
      writeFileSync(file, gzipSync('SELECT 1;'));
      // Newest SHA sorts opposite to newest mtime: retention must use time.
      utimesSync(file, new Date(2026, 0, 10 - i), new Date(2026, 0, 10 - i));
    }
    writeFileSync(join(backups, 'pre-deploy-diagnostic.sql.gz.partial'), 'partial');
    writeFileSync(join(backups, 'pre-deploy-corrupt.sql.gz'), 'corrupt');
    writeFileSync(join(backups, 'deep_research-daily.sql.gz'), gzipSync('daily'));
  }
  const log = join(dir, 'commands.jsonl');
  const result = spawnSync('bash', [join(repo, 'infra/deploy-release.sh')], {
    encoding: 'utf8', timeout: 30_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, DEPLOY_PATH: dir, CANDIDATE_INFRA: stage,
      IMAGE_TAG: '2'.repeat(40), WEB_IMAGE: 'web:new', AI_ENGINE_IMAGE: 'ai:new',
      READER_BETA_URL: 'https://new.example/archive.zip', READER_BETA_VERSION: '0.2.0', READER_BETA_SHA256: 'b'.repeat(64),
      MOCK_LOG: log, FAIL_STAGE: failure },
  });
  return { dir, files, oldEnv, result, commands: readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)) };
}

test('successful release switches configuration and records success after the optional worker', () => {
  const r = release();
  assert.equal(r.result.status, 0, r.result.stderr + r.result.stdout);
  assert.equal(readFileSync(join(r.dir, '.deployed-image-tag'), 'utf8').trim(), '2'.repeat(40));
  assert.match(readFileSync(join(r.dir, '.env'), 'utf8'), /WEB_IMAGE=web:new/);
  assert.equal(readFileSync(join(r.dir, 'infra/nginx.conf'), 'utf8'), 'new:nginx.conf\n');
  const worker = r.commands.find(command => command.args.includes('infra/docker-compose.radar-repair.yml'));
  assert.equal(worker.marker.trim(), '1'.repeat(40));
  const backup = readdirSync(join(r.dir, '.releases')).find(name => name.startsWith('rollback-'));
  assert.equal(readFileSync(join(r.dir, '.releases', backup, 'infra/nginx.conf'), 'utf8'), 'old:nginx.conf\n');
  const backupIndex = r.commands.findIndex(command => command.args.includes('pg_dump'));
  const postgresIndex = r.commands.findIndex(command => command.args.includes('--wait') && command.args.at(-1) === 'postgres');
  const migrationIndex = r.commands.findIndex(command => command.args.includes('migrate'));
  const startIndex = r.commands.findIndex(command => command.args.includes('up') && command.args.at(-1) === '--no-build');
  assert.ok(backupIndex >= 0 && backupIndex < postgresIndex && postgresIndex < migrationIndex && migrationIndex < startIndex);
  const migration = r.commands[migrationIndex];
  assert.equal(migration.web, 'web:new');
  assert.ok(migration.args.includes('--no-deps'));
  assert.ok(migration.args.includes('--entrypoint'));
  assert.ok(migration.args.includes('/app/apps/web/prisma/schema.prisma'));
});

for (const failure of ['config', 'backup', 'pull', 'postgres', 'migration', 'start', 'health', 'isolation', 'worker']) {
  test(`${failure} failure restores live files, release environment, actual old images, and marker`, () => {
    const r = release(failure);
    assert.notEqual(r.result.status, 0, r.result.stdout);
    assert.equal(readFileSync(join(r.dir, '.deployed-image-tag'), 'utf8').trim(), '1'.repeat(40));
    for (const name of r.files) assert.equal(readFileSync(join(r.dir, 'infra', name), 'utf8'), `old:${name}\n`, name);
    assert.equal(existsSync(join(r.dir, 'infra/introduced.conf')), false);
    assert.equal(readFileSync(join(r.dir, '.env'), 'utf8'), failure === 'pull' ? r.oldEnv.replace('OTHER=preserve', 'OTHER=concurrent-edit') : r.oldEnv);
    const rollback = r.commands.find(command => command.args.includes('up') && command.args.includes('never'));
    assert.equal(rollback.web, 'web:old');
    assert.equal(rollback.ai, 'ai:old');
    assert.equal(rollback.config, 'old:nginx.conf\n');
    const worker = r.commands.find(command => command.args.includes('infra/docker-compose.radar-repair.yml') && command.ai === 'repair:old');
    assert.ok(worker, 'restore the optional worker actual image as well');
    if (failure === 'migration' || failure === 'postgres') {
      assert.equal(r.commands.some(command => command.args.includes('migrate')), failure === 'migration');
      assert.equal(r.commands.some(command => command.web === 'web:new' && command.args.includes('up') && command.args.at(-1) !== 'postgres'), false,
        'a failed migration must not start candidate application services');
    }
  });
}

test('healthy release retains seven valid snapshots by time and preserves diagnostic/daily files', () => {
  const r = release('', true);
  assert.equal(r.result.status, 0, r.result.stderr + r.result.stdout);
  const backups = readdirSync(join(r.dir, 'infra/backups'));
  assert.ok(backups.includes('pre-deploy-diagnostic.sql.gz.partial'));
  assert.ok(backups.includes('pre-deploy-corrupt.sql.gz'));
  assert.ok(backups.includes('deep_research-daily.sql.gz'));
  for (let i = 0; i < 9; i++) {
    assert.equal(backups.includes(`pre-deploy-${String(i).repeat(40)}-20260101-000000.sql.gz`), i < 6);
  }
  assert.ok(backups.some(name => name.startsWith('pre-deploy-' + '2'.repeat(40)) && name.endsWith('.sql.gz')));
});
test('failed release never prunes existing snapshots', () => {
  const r = release('health', true);
  assert.notEqual(r.result.status, 0);
  assert.equal(readdirSync(join(r.dir, 'infra/backups')).filter(name => /^pre-deploy-[0-9]{40}-20260101/.test(name)).length, 9);
});
