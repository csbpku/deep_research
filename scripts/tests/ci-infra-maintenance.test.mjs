import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync, gunzipSync } from 'node:zlib';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'perf-infra-'));
  const bin = join(dir, 'bin'), out = join(dir, 'out');
  mkdirSync(bin); mkdirSync(out);
  return { dir, bin, out, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } };
}
function executable(f, name, source) {
  writeFileSync(join(f.bin, name), `#!/bin/sh\n${source}\n`);
  chmodSync(join(f.bin, name), 0o755);
}
for (const fail of [false, true]) {
  test(`streamed backup ${fail ? 'rejects partial pg_dump' : 'publishes valid SQL without a raw dump'}`, () => {
    const f = fixture();
    executable(f, 'pg_dump', `printf 'CREATE TABLE fixture(id int);\\n'; exit ${fail ? 7 : 0}`);
    const r = spawnSync('sh', [join(repo, 'infra/pg-backup.sh'), f.out], { env: f.env, encoding: 'utf8', timeout: 10_000 });
    assert.equal(r.status === 0, !fail, r.stderr);
    const files = readdirSync(f.out);
    if (fail) assert.deepEqual(files, []);
    else {
      assert.equal(files.length, 1);
      assert.match(files[0], /\.sql\.gz$/);
      assert.match(gunzipSync(readFileSync(join(f.out, files[0]))).toString(), /CREATE TABLE fixture/);
    }
  });
}
test('gzip failure never publishes or retains a partial backup', () => {
  const f = fixture();
  executable(f, 'pg_dump', "printf 'SQL'; sleep 1");
  executable(f, 'gzip', 'cat >/dev/null; exit 9');
  const r = spawnSync('sh', [join(repo, 'infra/pg-backup.sh'), f.out], { env: f.env, encoding: 'utf8', timeout: 10_000 });
  assert.notEqual(r.status, 0);
  assert.deepEqual(readdirSync(f.out), []);
});
test('restore validates archive before contacting DB; keeps production confirmation guard', () => {
  const f = fixture();
  const file = join(f.dir, 'dump.sql.gz'), calls = join(f.dir, 'psql-calls');
  executable(f, 'psql', `printf 'called\\n' >> '${calls}'; cat >/dev/null`);
  writeFileSync(file, 'corrupt gzip');
  const run = (db, extra = []) => spawnSync('bash', [join(repo, 'infra/pg-restore.sh'), file, db, '--yes', ...extra], { env: f.env, encoding: 'utf8' });
  assert.notEqual(run('fixture').status, 0);
  assert.equal(readdirSync(f.dir).includes('psql-calls'), false);
  writeFileSync(file, gzipSync('SELECT 1;\n'));
  assert.notEqual(run('deep_research').status, 0);
  assert.equal(readdirSync(f.dir).includes('psql-calls'), false);
  assert.equal(run('fixture').status, 0);
  assert.equal(readFileSync(calls, 'utf8').trim().split('\n').length, 3);
});
test('infra Python retention and fail-closed import cleanup policies', () => {
  const r = spawnSync('python3', ['-m', 'unittest', 'discover', '-s', 'infra', '-p', 'test_*.py'], { cwd: repo, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('late decompression failure never sends COMMIT to the restore transaction', () => {
  const f = fixture(), file = join(f.dir, 'dump.sql.gz'), sql = join(f.dir, 'received.sql');
  writeFileSync(file, gzipSync('SELECT 1;'));
  executable(f, 'gunzip', "printf 'SELECT 1;'; exit 7");
  executable(f, 'psql', `cat > '${sql}'`);
  const r = spawnSync('bash', [join(repo, 'infra/pg-restore.sh'), file, 'fixture', '--yes'], { env: f.env, encoding: 'utf8' });
  assert.notEqual(r.status, 0);
  const received = readFileSync(sql, 'utf8');
  assert.match(received, /^BEGIN;/);
  assert.doesNotMatch(received, /COMMIT/);
});
