import { INestApplicationContext } from '@nestjs/common';
import { forEveryOrganization } from '../scripts/maintenance-organizations';
import { DbService } from '../src/platform/database/db.service';
import { tenantContext } from '../src/platform/database/tenant-context';
import { Actor, Role } from '../src/shared/actor';

const ORG_A = '10000000-0000-4000-8000-00000000000a';
const ORG_B = '10000000-0000-4000-8000-00000000000b';
const PLATFORM = '10000000-0000-4000-8000-0000000000ff';
const ORG_C = '10000000-0000-4000-8000-00000000000c';

function setup(admins: Record<string, string | undefined>) {
  const db = {
    query: jest.fn(async () =>
      [ORG_A, PLATFORM, ORG_B, ORG_C].map((id) => ({ id })),
    ),
    one: jest.fn(async (_sql: string, params: unknown[]) => {
      const tenantId = params[0] as string;
      // Lookups must run inside that organization's tenant context.
      expect(tenantContext.getStore()?.tenantId).toBe(tenantId);
      const id = admins[tenantId];
      return id ? { id, role: Role.HR_ADMIN } : null;
    }),
  };
  const app = {
    get: (token: unknown) => (token === DbService ? db : undefined),
  } as unknown as INestApplicationContext;
  return { app, db };
}

describe('maintenance jobs for every organization', () => {
  it('runs once per organization as its administrator, in its tenant context', async () => {
    const { app, db } = setup({
      [ORG_A]: 'admin-a',
      [ORG_B]: 'admin-b',
      [ORG_C]: 'admin-c',
    });
    const seen: Actor[] = [];
    const summary = await forEveryOrganization(app, async (actor) => {
      expect(tenantContext.getStore()?.tenantId).toBe(actor.tenantId);
      seen.push(actor);
      return { scanned: 2, clean: 1, note: 'ignored' };
    });
    expect(db.query).toHaveBeenCalledWith(
      'SELECT recovery_organizations($1) AS id',
      [10000],
    );
    expect(seen).toEqual([
      { tenantId: ORG_A, userId: 'admin-a', role: Role.HR_ADMIN },
      { tenantId: ORG_B, userId: 'admin-b', role: Role.HR_ADMIN },
      { tenantId: ORG_C, userId: 'admin-c', role: Role.HR_ADMIN },
    ]);
    expect(summary).toEqual({
      organizations: 4,
      processed: 3,
      // The platform account has no HR Admin.
      skippedNoAdmin: 1,
      failedOrganizations: [],
      totals: { scanned: 6, clean: 3 },
    });
  });

  it('only picks active administrators', async () => {
    const { app, db } = setup({ [ORG_A]: 'admin-a' });
    await forEveryOrganization(app, async () => ({}));
    const [sql, params] = db.one.mock.calls[0];
    expect(sql).toMatch(/active=true/);
    expect(sql).toMatch(/role=ANY\(\$2::text\[\]\)/);
    expect(params).toEqual([ORG_A, [Role.HR_ADMIN]]);
  });

  it("keeps going when one organization's run fails, and reports it", async () => {
    const { app } = setup({
      [ORG_A]: 'admin-a',
      [ORG_B]: 'admin-b',
      [ORG_C]: 'admin-c',
    });
    const summary = await forEveryOrganization(app, async (actor) => {
      if (actor.tenantId === ORG_B) throw new Error('scanner down');
      return { erased: 1 };
    });
    expect(summary.processed).toBe(2);
    expect(summary.failedOrganizations).toEqual([ORG_B]);
    expect(summary.totals).toEqual({ erased: 2 });
  });
});
