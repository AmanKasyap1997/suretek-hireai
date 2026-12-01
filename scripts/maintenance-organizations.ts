import { INestApplicationContext } from '@nestjs/common';
import { DbService } from '../src/platform/database/db.service';
import { runWithTenant } from '../src/platform/database/tenant-context';
import { Actor, Role } from '../src/shared/actor';
import { ADMIN_ROLES } from '../src/shared/role-groups';

/** Per-run totals of the numeric fields every organization's result reports. */
export interface OrganizationsSummary {
  organizations: number;
  processed: number;
  /** Organizations with no active administrator to act as: nothing ran there. */
  skippedNoAdmin: number;
  /** Organizations whose run failed; the others still ran. */
  failedOrganizations: string[];
  totals: Record<string, number>;
}

/**
 * Runs a maintenance job once for every organization, each in its own tenant
 * context (row-level security as for any request), acting as that
 * organization's earliest active administrator. Organizations without one
 * (such as the platform account) are skipped and counted. One organization's
 * failure does not stop the others.
 */
export async function forEveryOrganization(
  app: INestApplicationContext,
  job: (actor: Actor) => Promise<object>,
): Promise<OrganizationsSummary> {
  const db = app.get(DbService);
  // The same id-only directory lookup the work-recovery sweep uses.
  const ids = await db.query<{ id: string }>(
    'SELECT recovery_organizations($1) AS id',
    [10000],
  );
  const summary: OrganizationsSummary = {
    organizations: ids.length,
    processed: 0,
    skippedNoAdmin: 0,
    failedOrganizations: [],
    totals: {},
  };
  for (const { id: tenantId } of ids) {
    await runWithTenant(tenantId, async () => {
      const admin = await db.one<{ id: string; role: Role }>(
        `SELECT id,role FROM users
         WHERE tenant_id=$1 AND active=true AND role=ANY($2::text[])
         ORDER BY created_at,id LIMIT 1`,
        [tenantId, ADMIN_ROLES],
      );
      if (!admin) {
        summary.skippedNoAdmin++;
        return;
      }
      try {
        const result = await job({
          tenantId,
          userId: admin.id,
          role: admin.role,
        });
        summary.processed++;
        for (const [key, value] of Object.entries(result))
          if (typeof value === 'number')
            summary.totals[key] = (summary.totals[key] ?? 0) + value;
      } catch {
        summary.failedOrganizations.push(tenantId);
      }
    });
  }
  return summary;
}
