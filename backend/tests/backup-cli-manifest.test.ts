import { afterEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { SCHEMA_SQL } from '../src/db/schema.js';
import { CURRENT_SCHEMA_VERSION } from '../src/db/migrations.js';

const backendRoot = path.resolve(import.meta.dirname, '..');
const tsxCli = path.join(backendRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const cli = path.join(backendRoot, 'src', 'backup-cli.ts');
const PASSPHRASE = 'packaged-backup-manifest-test';
const dirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keygate-cli-manifest-'));
  dirs.push(dir);
  return dir;
}

function createDatabase(file: string): void {
  const db = new Database(file);
  db.exec(SCHEMA_SQL);
  db.pragma(`user_version = ${CURRENT_SCHEMA_VERSION}`);
  db.prepare('INSERT INTO providers (id, name, description, spec_yaml) VALUES (?, ?, ?, ?)').run(
    'manifest-provider',
    'Manifest Provider',
    null,
    'name: manifest\n'
  );
  db.close();
}

function runCli(args: string[], env: NodeJS.ProcessEnv): string {
  return execFileSync(process.execPath, [tsxCli, cli, ...args], {
    cwd: backendRoot,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('backup CLI packaged manifests', () => {
  it('uploads an encrypted compressed backup with its manifest and verifies it offsite', () => {
    const dir = tempDir();
    const dbPath = path.join(dir, 'live.sqlite');
    const localDir = path.join(dir, 'local');
    const offsiteDir = path.join(dir, 'offsite');
    fs.mkdirSync(offsiteDir);
    createDatabase(dbPath);

    // The upload command runs once for the archive and once for its sidecar. Keep its script
    // whitespace-free because the CLI accepts a simple argv string rather than a shell command.
    const uploadScript =
      "require('fs').copyFileSync(process.argv[1],process.env.KEYGATE_TEST_UPLOAD_DIR+'/'+require('path').basename(process.argv[1]))";
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NODE_ENV: 'test',
      KEYGATE_DB_PATH: dbPath,
      KEYGATE_BACKUP_PASSPHRASE: PASSPHRASE,
      KEYGATE_TEST_UPLOAD_DIR: offsiteDir,
    };

    runCli(
      [
        'backup',
        '--out',
        localDir,
        '--compress',
        '--encrypt',
        '--upload-cmd',
        `node -e ${uploadScript} {}`,
      ],
      env
    );

    const archiveName = fs.readdirSync(offsiteDir).find((name) => name.endsWith('.sqlite.gz.enc'));
    expect(archiveName).toBeDefined();
    const archive = path.join(offsiteDir, archiveName!);
    expect(fs.existsSync(`${archive}.manifest.json`)).toBe(true);

    // Simulate an offsite-only restore: remove the uncompressed snapshot and its original sidecar.
    for (const name of fs.readdirSync(localDir)) {
      if (name.endsWith('.sqlite') || name.endsWith('.sqlite.manifest.json')) {
        fs.rmSync(path.join(localDir, name));
      }
    }

    const output = runCli(
      ['verify', archive, '--decrypt', '--decompress', '--deep', '--require-manifest'],
      env
    );
    expect(output).toMatch(/Manifest OK: schema=\d+/);
    expect(output).toMatch(/Backup OK \(deep\)/);
  });
});
