import { spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  writeFileSync,
  rmSync,
  chmodSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

describe('production deployment preflight', () => {
  let dir: string;
  let cfg: Record<string, string>;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'hireai-preflight-'));
    cfg = {
      DOMAIN: 'careers.suretek.test',
      ACME_EMAIL: 'ops@suretek.test',
      IMAGE_TAG: 'v1.2.3',
      JWT_SECRET: 'a'.repeat(64),
      POSTGRES_ADMIN_PASSWORD: 'b'.repeat(64),
      HIREAI_OWNER_PASSWORD: 'c'.repeat(64),
      HIREAI_APP_PASSWORD: 'd'.repeat(64),
      MALWARE_SCANNER: 'clamav',
      CAPTCHA_PROVIDER: 'turnstile',
      TURNSTILE_SITE_KEY: 'test-site-key',
      TURNSTILE_SECRET_KEY: 'test-key',
      EMAIL_ADAPTER: 'smtp',
      SMTP_HOST: 'smtp.suretek.test',
      SMTP_USER: 'pilot',
      SMTP_PASSWORD: 'test-smtp-secret',
      SMTP_FROM: 'verify@suretek.test',
      PUBLIC_WEB_BASE_URL: 'https://careers.suretek.test',
      CORS_ORIGINS: 'https://careers.suretek.test',
      BACKUP_AGE_RECIPIENT: 'age1' + 'a'.repeat(58),
      BACKUP_RSYNC_DEST: 'backup@offsite.test:/backups/hireai/',
      TENANT_ID: '10000000-0000-4000-8000-000000000001',
      MAINTENANCE_ACTOR_ID: '10000000-0000-4000-8000-000000000002',
      RESUME_STORAGE_ALLOW_LOCAL_IN_PRODUCTION: 'true',
      TRUST_PROXY: '1',
      STATE_DIR: join(dir, 'state'),
    };
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  function run(mode = 0o600) {
    const file = join(dir, '.env');
    writeFileSync(
      file,
      Object.entries(cfg)
        .map(([k, v]) => `${k}='${v}'`)
        .join('\n'),
      { mode },
    );
    chmodSync(file, mode);
    return spawnSync('bash', [resolve('deploy/preflight.sh')], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ENV_FILE: file },
    });
  }
  it('accepts complete pilot configuration', () => {
    expect(run().status).toBe(0);
  });
  it.each([
    'DOMAIN',
    'JWT_SECRET',
    'MALWARE_SCANNER',
    'TURNSTILE_SITE_KEY',
    'TURNSTILE_SECRET_KEY',
    'SMTP_HOST',
    'SMTP_PASSWORD',
    'BACKUP_AGE_RECIPIENT',
    'BACKUP_RSYNC_DEST',
  ])('refuses missing %s', (key) => {
    delete cfg[key];
    expect(run().status).not.toBe(0);
  });
  it.each([
    ['POSTGRES_ADMIN_PASSWORD', 'postgres_dev_only'],
    ['HIREAI_APP_PASSWORD', 'hireai_app_dev_only'],
    ['JWT_SECRET', 'short'],
    ['MALWARE_SCANNER', 'pending'],
    ['CAPTCHA_PROVIDER', 'disabled'],
    ['EMAIL_ADAPTER', 'log'],
    ['CORS_ORIGINS', '*'],
    ['CORS_ORIGINS', 'https://careers.suretek.test/path'],
    ['PUBLIC_WEB_BASE_URL', 'http://careers.suretek.test'],
    ['IMAGE_TAG', 'latest'],
    ['BACKUP_RETENTION_DAYS', '0'],
    ['BACKUP_RSYNC_DEST', '/local/only'],
    ['TRUST_PROXY', 'false'],
    ['RESUME_STORAGE_ALLOW_LOCAL_IN_PRODUCTION', 'false'],
  ])('refuses unsafe %s=%s', (key, value) => {
    cfg[key] = value;
    expect(run().status).not.toBe(0);
  });
  describe('behind another web server', () => {
    const behind = {
      CADDYFILE: 'Caddyfile.behind-proxy',
      TRUST_PROXY: '2',
      CADDY_HTTP_PORT: '127.0.0.1:8081',
      CADDY_HTTPS_PORT: '127.0.0.1:8444',
    };
    it('accepts local-only ports and two proxy hops', () => {
      Object.assign(cfg, behind);
      expect(run().status).toBe(0);
    });
    it.each([
      ['TRUST_PROXY', '1'],
      ['CADDY_HTTP_PORT', '8081'],
      ['CADDY_HTTP_PORT', '0.0.0.0:8081'],
      ['CADDY_HTTPS_PORT', ''],
      ['CADDY_HTTPS_PORT', '127.0.0.1:8081'],
      ['CADDYFILE', 'Caddyfile.custom'],
    ])('refuses %s=%s', (key, value) => {
      Object.assign(cfg, behind, { [key]: value });
      expect(run().status).not.toBe(0);
    });
    it('refuses its ports or two hops with the direct Caddyfile', () => {
      cfg.CADDY_HTTP_PORT = '127.0.0.1:8081';
      expect(run().status).not.toBe(0);
      delete cfg.CADDY_HTTP_PORT;
      cfg.TRUST_PROXY = '2';
      expect(run().status).not.toBe(0);
    });
  });
  describe('DEPLOY_MODE=pm2', () => {
    const pm2 = () => ({
      DEPLOY_MODE: 'pm2',
      NODE_ENV: 'production',
      HOST: '127.0.0.1',
      PORT: '3000',
      SWAGGER_ENABLED: 'false',
      DATA_DIR: '/srv/hireai/data',
      RESUME_STORAGE_ROOT: '/srv/hireai/data/resumes',
      TURNSTILE_EXPECTED_HOSTNAME: cfg.DOMAIN,
      TURNSTILE_EXPECTED_ACTION: 'apply',
      PUBLIC_API_BASE_URL: `https://${cfg.DOMAIN}`,
      DATABASE_URL: `postgresql://hireai_app:${cfg.HIREAI_APP_PASSWORD}@127.0.0.1:5432/hireai`,
      DATABASE_MIGRATION_URL: `postgresql://hireai_owner:${cfg.HIREAI_OWNER_PASSWORD}@127.0.0.1:5432/hireai`,
      DATABASE_ADMIN_URL:
        'postgresql://stkadmin:admin%40Pass@127.0.0.1:5432/postgres',
    });
    it('accepts a complete configuration without image or certificate settings', () => {
      Object.assign(cfg, pm2());
      delete cfg.IMAGE_TAG;
      delete cfg.ACME_EMAIL;
      expect(run().status).toBe(0);
    });
    it.each([
      ['DEPLOY_MODE', 'kubernetes'],
      ['HOST', '0.0.0.0'],
      ['NODE_ENV', 'development'],
      ['SWAGGER_ENABLED', 'true'],
      ['RESUME_STORAGE_ROOT', 'var/private/resumes'],
      ['TURNSTILE_EXPECTED_HOSTNAME', 'other.suretek.test'],
      ['PUBLIC_API_BASE_URL', 'http://careers.suretek.test'],
      ['CLAMAV_HOST', 'clamav.example.test'],
      ['TRUST_PROXY', '2'],
    ])('refuses %s=%s', (key, value) => {
      Object.assign(cfg, pm2(), { [key]: value });
      expect(run().status).not.toBe(0);
    });
    it('refuses without its database or with the Docker host name', () => {
      Object.assign(cfg, pm2());
      delete cfg.DATABASE_URL;
      expect(run().status).not.toBe(0);
      Object.assign(cfg, pm2());
      for (const key of [
        'DATABASE_URL',
        'DATABASE_MIGRATION_URL',
        'DATABASE_ADMIN_URL',
      ])
        cfg[key] = cfg[key].replace('127.0.0.1', 'host.docker.internal');
      expect(run().status).not.toBe(0);
    });
  });
  describe('external PostgreSQL', () => {
    const external = () => ({
      DATABASE_URL: `postgresql://hireai_app:${cfg.HIREAI_APP_PASSWORD}@host.docker.internal:5432/hireai`,
      DATABASE_MIGRATION_URL: `postgresql://hireai_owner:${cfg.HIREAI_OWNER_PASSWORD}@host.docker.internal:5432/hireai`,
      DATABASE_ADMIN_URL:
        'postgresql://stkadmin:admin%40Pass@host.docker.internal:5432/postgres',
    });
    it('accepts the limited roles with the generated passwords', () => {
      Object.assign(cfg, external());
      expect(run().status).toBe(0);
    });
    it.each<[string, (urls: Record<string, string>) => void]>([
      [
        'the app connecting as an admin',
        (u) => {
          u.DATABASE_URL = u.DATABASE_ADMIN_URL.replace('/postgres', '/hireai');
        },
      ],
      [
        'a password other than HIREAI_APP_PASSWORD',
        (u) => {
          u.DATABASE_URL = u.DATABASE_URL.replace(
            ':' + 'd'.repeat(64),
            ':other',
          );
        },
      ],
      [
        'migrations as hireai_app',
        (u) => {
          u.DATABASE_MIGRATION_URL = u.DATABASE_URL;
        },
      ],
      [
        'migrations on another database',
        (u) => {
          u.DATABASE_MIGRATION_URL = u.DATABASE_MIGRATION_URL.replace(
            /hireai$/,
            'other',
          );
        },
      ],
      [
        'an admin URL on another server',
        (u) => {
          u.DATABASE_ADMIN_URL = u.DATABASE_ADMIN_URL.replace(
            'host.docker.internal',
            'db.example.test',
          );
        },
      ],
      [
        'hireai_owner as the admin',
        (u) => {
          u.DATABASE_ADMIN_URL = u.DATABASE_MIGRATION_URL;
        },
      ],
      [
        'a missing admin URL',
        (u) => {
          delete u.DATABASE_ADMIN_URL;
        },
      ],
      [
        'an unencoded @ in the admin password',
        (u) => {
          u.DATABASE_ADMIN_URL = u.DATABASE_ADMIN_URL.replace('%40', '@');
        },
      ],
      [
        'the bundled database host',
        (u) => {
          u.DATABASE_URL = u.DATABASE_URL.replace(
            'host.docker.internal',
            'postgres',
          );
        },
      ],
      [
        'the postgres maintenance database',
        (u) => {
          u.DATABASE_URL = u.DATABASE_URL.replace(/hireai$/, 'postgres');
          u.DATABASE_MIGRATION_URL = u.DATABASE_MIGRATION_URL.replace(
            /hireai$/,
            'postgres',
          );
        },
      ],
    ])('refuses %s', (_name, change) => {
      const urls = external();
      change(urls);
      Object.assign(cfg, urls);
      if (!urls.DATABASE_ADMIN_URL) delete cfg.DATABASE_ADMIN_URL;
      expect(run().status).not.toBe(0);
    });
  });
  describe('backups turned off', () => {
    it('needs no backup settings once explicitly acknowledged', () => {
      delete cfg.BACKUP_AGE_RECIPIENT;
      delete cfg.BACKUP_RSYNC_DEST;
      cfg.BACKUP_DISABLED_ACKNOWLEDGED = 'true';
      expect(run().status).toBe(0);
    });
    it('still requires them without the acknowledgement', () => {
      delete cfg.BACKUP_RSYNC_DEST;
      cfg.BACKUP_DISABLED_ACKNOWLEDGED = 'false';
      expect(run().status).not.toBe(0);
    });
    it('refuses an unclear acknowledgement', () => {
      cfg.BACKUP_DISABLED_ACKNOWLEDGED = 'yes';
      expect(run().status).not.toBe(0);
    });
  });
  it('needs no organization for maintenance jobs (they cover every organization)', () => {
    delete cfg.TENANT_ID;
    delete cfg.MAINTENANCE_ACTOR_ID;
    expect(run().status).toBe(0);
  });
  it('refuses a readable-by-others env file', () => {
    expect(run(0o644).status).not.toBe(0);
  });
  it('generates unique strong secrets in mode 600 and refuses overwrite', () => {
    const file = join(dir, 'generated');
    const script = resolve('deploy/generate-secrets.sh');
    expect(spawnSync('bash', [script, file]).status).toBe(0);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const secrets = readFileSync(file, 'utf8')
      .split('\n')
      .filter((line) =>
        /^(JWT_SECRET|POSTGRES_ADMIN_PASSWORD|HIREAI_OWNER_PASSWORD|HIREAI_APP_PASSWORD)=/.test(
          line,
        ),
      )
      .map((line) => line.split('=')[1]);
    expect(secrets).toHaveLength(4);
    expect(new Set(secrets).size).toBe(4);
    secrets.forEach((secret) => expect(secret).toMatch(/^[0-9a-f]{64}$/));
    expect(spawnSync('bash', [script, file]).status).not.toBe(0);
  });
});
