import { describe, it, expect } from 'vitest';
import { APPS, AppValidationError, buildAppDeployment, databaseEnvFor, getApp, IMAGE_TAG, uploadOwnerFor } from './catalogue.js';
import { versionsFromTags } from './imageVersions.js';

const creds = { engine: 'mariadb' as const, host: 'blog_db1', port: 3306, name: 'blog_db1', user: 'u_blog_ab12cd', password: 'pw' };

describe('the app catalogue', () => {
  it('has unique ids, and every entry is complete', () => {
    expect(new Set(APPS.map((a) => a.id)).size).toBe(APPS.length);
    for (const app of APPS) {
      expect(app.port, app.id).toBeGreaterThan(0);
      expect(app.versions.fallback.length, app.id).toBeGreaterThan(0);
      expect(app.versions.tagTemplate, app.id).toContain('{v}');
      for (const path of app.persistPaths) expect(path.startsWith('/'), `${app.id} ${path}`).toBe(true);
      if (app.database?.required) expect(app.database.engines.length, app.id).toBeGreaterThan(0);
    }
  });

  it('has fallback versions its own tag pattern accepts — the offline list is a real tag', () => {
    for (const app of APPS) {
      const tags = app.versions.fallback.map((v) => app.versions.tagTemplate.replace('{v}', v));
      expect(versionsFromTags(tags, app.versions.tagPattern).sort(), app.id).toEqual([...app.versions.fallback].sort());
      for (const tag of tags) expect(IMAGE_TAG.test(tag), tag).toBe(true);
    }
  });

  it('offers the two website kinds', () => {
    expect(APPS.filter((a) => a.kind === 'website').map((a) => a.id)).toEqual(['static-site', 'php-site']);
  });
});

describe('web roots', () => {
  it('are on the static and PHP sites, nginx and Apache — never WordPress', () => {
    expect(APPS.filter((a) => a.webRoot).map((a) => a.id).sort()).toEqual(['apache', 'nginx', 'php-site', 'static-site']);
    for (const app of APPS.filter((a) => a.webRoot)) expect(app.persistPaths, app.id).toContain(app.webRoot!.path);
  });

  it('own a PHP site\'s uploads as the image\'s application user, inside its web root only', () => {
    expect(uploadOwnerFor('app:php-site', '/app')).toEqual({ uid: 1000, gid: 1000 });
    expect(uploadOwnerFor('app:php-site', '/app/public/')).toEqual({ uid: 1000, gid: 1000 });
    expect(uploadOwnerFor('app:php-site', '/application')).toBeNull();
    expect(uploadOwnerFor('app:php-site', '/app/../etc')).toBeNull();
    expect(uploadOwnerFor('app:php-site', '/tmp')).toBeNull();
  });

  it('leave everything else root\'s', () => {
    expect(uploadOwnerFor('app:static-site', '/usr/share/nginx/html')).toBeNull();
    expect(uploadOwnerFor('app:wordpress', '/var/www/html')).toBeNull();
    expect(uploadOwnerFor('minecraft-java', '/data')).toBeNull();
  });
});

describe('buildAppDeployment', () => {
  it('builds the image from the tag asked for, the port from the entry, auto on the host', () => {
    const built = buildAppDeployment(getApp('php-site')!, { tag: '8.6-alpine' });
    expect(built).toMatchObject({ dockerImage: 'webdevops/php-nginx:8.6-alpine', ports: { auto: '80' }, persistPaths: ['/app'], type: 'app:php-site' });
    expect(built.env).toEqual({ WEB_DOCUMENT_ROOT: '/app' });
  });

  it('takes the newest baked version when none is named, and a chosen host port', () => {
    const built = buildAppDeployment(getApp('static-site')!, { hostPort: 8081 });
    expect(built.dockerImage).toMatch(/^nginx:\d+\.\d+-alpine$/);
    expect(built.ports).toEqual({ '8081': '80' });
  });

  it('refuses a tag that is not a tag, and a port that is not a port', () => {
    const php = getApp('php-site')!;
    expect(() => buildAppDeployment(php, { tag: '8.6 --privileged' })).toThrow(AppValidationError);
    expect(() => buildAppDeployment(php, { tag: '../evil' })).toThrow(AppValidationError);
    expect(() => buildAppDeployment(php, { tag: 8.6 })).toThrow(AppValidationError);
    expect(() => buildAppDeployment(php, { hostPort: 70000 })).toThrow(AppValidationError);
  });

  it('fills an app’s own database variables', () => {
    const built = buildAppDeployment(getApp('wordpress')!, { tag: '7.1-apache', database: creds });
    expect(built.env).toEqual({ WORDPRESS_DB_HOST: 'blog_db1:3306', WORDPRESS_DB_NAME: 'blog_db1', WORDPRESS_DB_USER: 'u_blog_ab12cd', WORDPRESS_DB_PASSWORD: 'pw' });
  });

  it('gives the PHP website plain DB_* variables', () => {
    const built = buildAppDeployment(getApp('php-site')!, { database: { ...creds, engine: 'postgres', port: 5432 } });
    expect(built.env).toMatchObject({ DB_HOST: 'blog_db1', DB_PORT: '5432', DB_NAME: 'blog_db1', DB_USER: 'u_blog_ab12cd', DB_PASSWORD: 'pw' });
  });

  it('uses the engine’s own variables where an app has them', () => {
    const gitea = getApp('gitea')!.database!;
    expect(databaseEnvFor(gitea, { ...creds, engine: 'postgres', port: 5432 })).toMatchObject({ GITEA__database__DB_TYPE: 'postgres', GITEA__database__HOST: 'blog_db1:5432' });
    expect(databaseEnvFor(gitea, creds).GITEA__database__DB_TYPE).toBe('mysql');
  });

  it('refuses a missing required database, an unused one, and an engine the app cannot use', () => {
    expect(() => buildAppDeployment(getApp('wordpress')!, {})).toThrow(/needs a database/);
    expect(() => buildAppDeployment(getApp('static-site')!, { database: creds })).toThrow(/does not use a database/);
    expect(() => buildAppDeployment(getApp('wordpress')!, { database: { ...creds, engine: 'postgres' } })).toThrow(/works with/);
  });

  it('generates each secret fresh', () => {
    let n = 0;
    const built = buildAppDeployment(getApp('postgres')!, {}, () => `secret${++n}`);
    expect(built.env.POSTGRES_PASSWORD).toBe('secret1');
  });
});
