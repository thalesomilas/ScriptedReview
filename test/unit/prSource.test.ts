import { describe, it, expect } from 'vitest';
import { detectHost, parseRemoteUrl, parsePrInput, refspecFor } from '../../src/core/prSource';
import type { LoadPrInput, PrSpec } from '../../src/core/types';

const remotesGithub = [{ name: 'origin', url: 'git@github.com:acme/widgets.git' }];
const remotesGitlab = [{ name: 'origin', url: 'https://gitlab.com/grp/proj.git' }];
const opts = (over: Record<string, unknown> = {}) => ({
  hostSetting: 'auto' as const,
  remotes: remotesGithub,
  defaultRemote: 'origin',
  ...over,
});

/** parsePrInput takes the LoadPrInput shape of the tool, so a PR string travels as { pr }. */
const pr = (s: string): LoadPrInput => ({ pr: s });

describe('detectHost', () => {
  it.each([
    ['https://github.com/acme/widgets.git', 'github'],
    ['git@github.com:acme/widgets.git', 'github'],
    ['https://gitlab.com/grp/sub/proj.git', 'gitlab'],
    ['git@gitlab.com:grp/sub/proj.git', 'gitlab'],
    ['https://gitlab.example.com/grp/proj.git', 'gitlab'],
    ['git@gitlab.example.com:team/app.git', 'gitlab'],
  ])('detects the host of %s', (url, host) => {
    expect(detectHost(url)).toBe(host);
  });

  it('falls back to git for an unknown host', () => {
    expect(detectHost('https://code.example.org/x/y.git')).toBe('git');
  });
});

describe('parseRemoteUrl', () => {
  it('parses an https GitHub URL', () => {
    expect(parseRemoteUrl('https://github.com/acme/widgets.git')).toMatchObject({
      hostname: 'github.com',
      projectPath: 'acme/widgets',
    });
  });

  it('parses an ssh GitHub URL', () => {
    expect(parseRemoteUrl('git@github.com:acme/widgets.git')).toMatchObject({
      hostname: 'github.com',
      projectPath: 'acme/widgets',
    });
  });

  it('parses a GitLab URL with subgroups', () => {
    expect(parseRemoteUrl('https://gitlab.com/grp/sub/proj.git')).toMatchObject({
      hostname: 'gitlab.com',
      projectPath: 'grp/sub/proj',
    });
  });

  it('parses a self-hosted GitLab ssh URL', () => {
    expect(parseRemoteUrl('git@gitlab.example.com:team/app.git')).toMatchObject({
      hostname: 'gitlab.example.com',
      projectPath: 'team/app',
    });
  });
});

describe('parsePrInput', () => {
  it("parses '42' using the default remote host (github)", () => {
    const spec = parsePrInput(pr('42'), opts());
    expect(spec.host).toBe('github');
    expect(spec.number).toBe(42);
    expect(spec.remote).toBe('origin');
  });

  it("parses '#42' as a GitHub PR number", () => {
    expect(parsePrInput(pr('#42'), opts())).toMatchObject({ host: 'github', number: 42 });
  });

  it("parses '!42' as a GitLab MR number", () => {
    const spec = parsePrInput(pr('!42'), opts({ remotes: remotesGitlab }));
    expect(spec).toMatchObject({ host: 'gitlab', number: 42 });
  });

  it('honours hostSetting over the remote for a bare number', () => {
    expect(parsePrInput(pr('7'), opts({ hostSetting: 'gitlab' }))).toMatchObject({ host: 'gitlab', number: 7 });
  });

  it('parses a GitHub pull URL', () => {
    const spec = parsePrInput(pr('https://github.com/acme/widgets/pull/42'), opts());
    expect(spec).toMatchObject({ host: 'github', number: 42, url: 'https://github.com/acme/widgets/pull/42' });
  });

  // A URL resolves against the remote that points at the same project (see prSource).
  it('parses a GitLab merge_requests URL with subgroups', () => {
    const remotes = [{ name: 'upstream', url: 'https://gitlab.com/grp/sub/proj.git' }];
    const spec = parsePrInput(pr('https://gitlab.com/grp/sub/proj/-/merge_requests/7'), opts({ remotes }));
    expect(spec).toMatchObject({ host: 'gitlab', number: 7, remote: 'upstream' });
  });

  it('parses a self-hosted GitLab merge_requests URL', () => {
    const remotes = [{ name: 'origin', url: 'git@gitlab.example.com:team/app.git' }];
    const spec = parsePrInput(pr('https://gitlab.example.com/team/app/-/merge_requests/9'), opts({ remotes }));
    expect(spec).toMatchObject({ host: 'gitlab', number: 9 });
  });

  it('parses an explicit { head, base } ref pair as git mode', () => {
    const spec = parsePrInput({ head: 'feature', base: 'main' }, opts());
    expect(spec).toMatchObject({ host: 'git', headRef: 'feature', baseRef: 'main' });
  });

  it("parses 'main..feature' as base..head", () => {
    const spec = parsePrInput(pr('main..feature'), opts());
    expect(spec).toMatchObject({ host: 'git', baseRef: 'main', headRef: 'feature' });
  });

  it.each(['', 'not a pr', 'https://example.com/random/page', '4x2', '#', '!'])(
    'rejects invalid input %j with a helpful message',
    (input) => {
      let message = '';
      try {
        parsePrInput(pr(input), opts());
      } catch (e) {
        message = e instanceof Error ? e.message : String(e);
      }
      expect(message.length).toBeGreaterThan(10);
      expect(message).toMatch(/PR|MR|ref|number|URL/i);
    },
  );
});

describe('refspecFor', () => {
  const spec = (over: Partial<PrSpec>): PrSpec => ({ host: 'git', ...over });

  it('builds the GitHub pull refspec', () => {
    expect(refspecFor(spec({ host: 'github', number: 42 }))).toBe('+refs/pull/42/head:refs/scriptedreview/pr/42');
  });

  it('builds the GitLab merge-request refspec', () => {
    expect(refspecFor(spec({ host: 'gitlab', number: 7 }))).toBe('+refs/merge-requests/7/head:refs/scriptedreview/mr/7');
  });

  it('returns undefined in git mode', () => {
    expect(refspecFor(spec({ host: 'git', headRef: 'feature' }))).toBeUndefined();
  });
});
