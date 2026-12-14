import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execGit } from '../core/git.mjs';
import { scanRepository } from '../core/scanner.mjs';

const DEMO_SESSION_BASE = `export interface SessionRecord {
  userId: string;
  tokenHash: string;
  expiresAt: number;
  tenantId: string;
}

export function verifySession(record: SessionRecord, now: number): boolean {
  if (!record.tokenHash) {
    return false;
  }
  return record.expiresAt > now;
}

export function refreshSessionToken(record: SessionRecord, ttlSeconds = 3600): SessionRecord {
  const nextExpiry = Date.now() + ttlSeconds * 1000;
  return {
    ...record,
    expiresAt: nextExpiry,
  };
}

export function revokeSession(record: SessionRecord): SessionRecord {
  return {
    ...record,
    tokenHash: '',
    expiresAt: 0,
  };
}
`;

const DEMO_SESSION_AUTH = `export interface SessionRecord {
  userId: string;
  tokenHash: string;
  expiresAt: number;
  tenantId: string;
}

export function verifySession(record: SessionRecord, now: number): boolean {
  if (!record.tokenHash) {
    return false;
  }
  return record.expiresAt > now;
}

export function refreshSessionToken(record: SessionRecord, ttlSeconds = 1800): SessionRecord {
  // Agent A (wt-auth): enforce strict sliding rotation with jitter window
  const jitterMs = 15_000;
  const nextExpiry = Date.now() + ttlSeconds * 1000 - jitterMs;
  return {
    ...record,
    tokenHash: \`rot_\${record.userId}_\${nextExpiry}\`,
    expiresAt: nextExpiry,
  };
}

export function revokeSession(record: SessionRecord): SessionRecord {
  return {
    ...record,
    tokenHash: '',
    expiresAt: 0,
  };
}
`;

const DEMO_SESSION_BILLING = `export interface SessionRecord {
  userId: string;
  tokenHash: string;
  expiresAt: number;
  tenantId: string;
}

export function verifySession(record: SessionRecord, now: number): boolean {
  if (!record.tokenHash) {
    return false;
  }
  return record.expiresAt > now;
}

export function refreshSessionToken(record: SessionRecord, ttlSeconds = 7200): SessionRecord {
  // Agent B (wt-billing): bind billing seat quota check to token refresh
  if (!record.tenantId) {
    throw new Error('Missing tenantId for metered session refresh');
  }
  const nextExpiry = Date.now() + ttlSeconds * 1000;
  return {
    ...record,
    expiresAt: nextExpiry,
  };
}

export function revokeSession(record: SessionRecord): SessionRecord {
  return {
    ...record,
    tokenHash: '',
    expiresAt: 0,
  };
}
`;

const DEMO_MIDDLEWARE_BASE = `export interface RequestContext {
  requestId: string;
  userId?: string;
  plan?: string;
}

export function attachAuthHeader(ctx: RequestContext): Record<string, string> {
  return {
    'x-request-id': ctx.requestId,
    'x-user-id': ctx.userId ?? 'anonymous',
  };
}

export function normalizePath(rawPath: string): string {
  return rawPath.replace(/\\/+$/, '') || '/';
}

export function isHealthCheck(path: string): boolean {
  return path === '/healthz' || path === '/readyz';
}

export function buildRateLimitKey(ctx: RequestContext): string {
  return \`rl:\${ctx.userId ?? 'anon'}\`;
}

export function extractBillingPlan(ctx: RequestContext): string {
  return ctx.plan ?? 'free';
}
`;

const DEMO_MIDDLEWARE_AUTH = `export interface RequestContext {
  requestId: string;
  userId?: string;
  plan?: string;
}

export function attachAuthHeader(ctx: RequestContext): Record<string, string> {
  return {
    'x-request-id': ctx.requestId,
    'x-user-id': ctx.userId ?? 'anonymous',
    'x-auth-mode': 'rotated-jwt',
  };
}

export function normalizePath(rawPath: string): string {
  return rawPath.replace(/\\/+$/, '') || '/';
}

export function isHealthCheck(path: string): boolean {
  return path === '/healthz' || path === '/readyz';
}

export function buildRateLimitKey(ctx: RequestContext): string {
  return \`rl:\${ctx.userId ?? 'anon'}\`;
}

export function extractBillingPlan(ctx: RequestContext): string {
  return ctx.plan ?? 'free';
}
`;

const DEMO_MIDDLEWARE_BILLING = `export interface RequestContext {
  requestId: string;
  userId?: string;
  plan?: string;
}

export function attachAuthHeader(ctx: RequestContext): Record<string, string> {
  return {
    'x-request-id': ctx.requestId,
    'x-user-id': ctx.userId ?? 'anonymous',
  };
}

export function normalizePath(rawPath: string): string {
  return rawPath.replace(/\\/+$/, '') || '/';
}

export function isHealthCheck(path: string): boolean {
  return path === '/healthz' || path === '/readyz';
}

export function buildRateLimitKey(ctx: RequestContext): string {
  return \`rl:\${ctx.userId ?? 'anon'}\`;
}

export function extractBillingPlan(ctx: RequestContext): string {
  return ctx.plan ?? 'pro-metered';
}
`;

const DEMO_INVOICE_FILE = `export function calculateProrationCents(dailyCents: number, remainingDays: number): number {
  return Math.max(0, Math.round(dailyCents * remainingDays));
}
`;

/**
 * Create a self-contained real 3-worktree Git repository (main + wt-auth + wt-billing)
 * demonstrating live LINE_OVERLAP, FILE_COLLISION, real git merge-tree conflict prediction,
 * and .env.local key-name drift, then scan it and guarantee cleanup in `finally`.
 */
export async function runDemoScan(options = {}) {
  const tmpBase = await mkdtemp(join(tmpdir(), 'worktreeradar-demo-'));
  const mainDir = join(tmpBase, 'main');
  const authDir = join(tmpBase, 'wt-auth');
  const billingDir = join(tmpBase, 'wt-billing');

  try {
    await mkdir(join(mainDir, 'src'), { recursive: true });

    const git = (cwd, args) => execGit(args, { cwd, noOptionalLocks: false });
    await git(mainDir, ['init', '-b', 'main']);
    await git(mainDir, ['config', 'user.email', 'demo@worktreeradar.local']);
    await git(mainDir, ['config', 'user.name', 'WorktreeRadar Demo']);

    await writeFile(
      join(mainDir, '.gitignore'),
      '.env\n.env.local\n.env.*\n.claude/worktrees/\n.claude/rules/\n',
      'utf8',
    );
    await writeFile(
      join(mainDir, 'package.json'),
      JSON.stringify(
        {
          name: 'demo-saas-app',
          private: true,
          scripts: {
            dev: 'vite --port 3000',
          },
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );
    await writeFile(
      join(mainDir, 'wrangler.toml'),
      'name = "demo-saas-worker"\ncompatibility_date = "2026-01-01"\n\n[dev]\nport = 8787\n',
      'utf8',
    );
    await writeFile(join(mainDir, 'src', 'session.ts'), DEMO_SESSION_BASE, 'utf8');
    await writeFile(join(mainDir, 'src', 'middleware.ts'), DEMO_MIDDLEWARE_BASE, 'utf8');

    await git(mainDir, ['add', '.']);
    await git(mainDir, ['commit', '-m', 'chore: initial baseline']);

    // Ignored AI rules in main worktree (baseline for AI config parity check)
    await mkdir(join(mainDir, '.claude', 'rules'), { recursive: true });
    await writeFile(
      join(mainDir, '.claude', 'rules', 'security.md'),
      '# Security Rules\n- Never commit secrets.\n- Validate tenantId on session refresh.\n',
      'utf8',
    );
    await writeFile(
      join(mainDir, '.claude', 'rules', 'testing.md'),
      '# Testing Rules\n- Run integration tests before merge.\n',
      'utf8',
    );

    // Leftover unregistered orphan agent directory under .claude/worktrees/
    await mkdir(join(mainDir, '.claude', 'worktrees', 'stale-agent'), { recursive: true });
    await writeFile(
      join(mainDir, '.claude', 'worktrees', 'stale-agent', '.git'),
      'gitdir: /nonexistent/worktrees/stale-agent\n',
      'utf8',
    );
    await writeFile(
      join(mainDir, '.claude', 'worktrees', 'stale-agent', 'NOTES.md'),
      'Leftover agent workspace notes\n',
      'utf8',
    );

    // Baseline .env.local in main (ignored by git; only key names are ever read)
    await writeFile(
      join(mainDir, '.env.local'),
      [
        'DATABASE_URL=postgres://demo:not-a-real-secret@localhost:5432/app',
        'JWT_SIGNING_KEY=demo-jwt-placeholder',
        'REDIS_URL=redis://localhost:6379',
        'STRIPE_WEBHOOK_SECRET=demo-webhook-placeholder',
      ].join('\n') + '\n',
      'utf8',
    );

    // Worktree 1: wt-auth (committed middleware + uncommitted session.ts overlap + .env.local & .claude/rules drift)
    await git(mainDir, ['worktree', 'add', '-b', 'feat/auth-rotation', authDir]);
    await writeFile(join(authDir, 'src', 'middleware.ts'), DEMO_MIDDLEWARE_AUTH, 'utf8');
    await git(authDir, ['add', 'src/middleware.ts']);
    await git(authDir, ['commit', '-m', 'feat(auth): add rotated-jwt header']);
    await writeFile(join(authDir, 'src', 'session.ts'), DEMO_SESSION_AUTH, 'utf8');
    await writeFile(
      join(authDir, '.env.local'),
      [
        'DATABASE_URL=postgres://demo:not-a-real-secret@localhost:5432/app',
        'JWT_SIGNING_KEY=demo-jwt-placeholder',
        'AUTH_ROTATION_WINDOW=15',
      ].join('\n') + '\n',
      'utf8',
    );
    await mkdir(join(authDir, '.claude', 'rules'), { recursive: true });
    await writeFile(
      join(authDir, '.claude', 'rules', 'security.md'),
      '# Security Rules (outdated copy)\n- Never commit secrets.\n',
      'utf8',
    );

    // Worktree 2: wt-billing (uncommitted session.ts hard overlap + distant middleware.ts + clean invoice.ts + missing .env.local)
    await git(mainDir, ['worktree', 'add', '-b', 'feat/billing-v2', billingDir]);
    await writeFile(join(billingDir, 'src', 'session.ts'), DEMO_SESSION_BILLING, 'utf8');
    await writeFile(join(billingDir, 'src', 'middleware.ts'), DEMO_MIDDLEWARE_BILLING, 'utf8');
    await writeFile(join(billingDir, 'src', 'invoice.ts'), DEMO_INVOICE_FILE, 'utf8');

    const snapshot = await scanRepository(mainDir, options);

    if (typeof options.onReady === 'function') {
      await options.onReady({
        snapshot,
        paths: { tmpBase, mainDir, authDir, billingDir },
        sources: {
          sessionAuth: DEMO_SESSION_AUTH,
          sessionBilling: DEMO_SESSION_BILLING,
        },
      });
    }

    return snapshot;
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
}
