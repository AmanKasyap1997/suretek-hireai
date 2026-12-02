import 'reflect-metadata';
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { INestApplicationContext } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../src/app.module';
import { DbService } from '../src/platform/database/db.service';
import { runWithTenant } from '../src/platform/database/tenant-context';
import { Actor, Role } from '../src/shared/actor';
import { ADMIN_ROLES } from '../src/shared/role-groups';
import { forEveryOrganization } from './maintenance-organizations';
import {
  DocumentsScanService,
  HiringAutomationService,
} from '../src/modules/talent-acquisition';
/**
 * The virus scan, and the coding round's housekeeping (finishing tests that
 * ran out of time, deleting old screen recordings). Each runs even if the
 * other fails; a failure is still reported afterwards.
 */
async function housekeeping(
  app: INestApplicationContext,
  actor: Actor,
  limit: number,
) {
  let result = {};
  let failure: unknown;
  try {
    result = await app
      .get(HiringAutomationService)
      .codingMaintenance(actor.tenantId);
  } catch (error) {
    failure = error;
  }
  try {
    result = {
      ...(await app.get(DocumentsScanService).sweep(actor, limit)),
      ...result,
    };
  } catch (error) {
    failure ??= error;
  }
  if (failure) throw failure;
  return result;
}
async function main() {
  const { values } = parseArgs({
    options: {
      'tenant-id': { type: 'string' },
      'actor-id': { type: 'string' },
      // Every organization, each as its own earliest active administrator.
      'all-organizations': { type: 'boolean', default: false },
      limit: { type: 'string', default: '100' },
    },
    strict: true,
  });
  const all = values['all-organizations'];
  if (all && (values['tenant-id'] || values['actor-id']))
    throw new Error('Use either --all-organizations or --tenant-id/--actor-id');
  const tenantId = all ? '' : z.string().uuid().parse(values['tenant-id']),
    userId = all ? '' : z.string().uuid().parse(values['actor-id']);
  const limit = z.coerce.number().int().min(1).max(1000).parse(values.limit);
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: false,
  });
  try {
    const runtime = await app
      .get(DbService)
      .one<{ name: string }>('SELECT current_user AS name');
    if (runtime?.name !== 'hireai_app')
      throw new Error(
        'Document scan requires the hireai_app runtime connection',
      );
    if (all) {
      const summary = await forEveryOrganization(app, (actor) =>
        housekeeping(app, actor, limit),
      );
      console.log(JSON.stringify(summary));
      if (summary.failedOrganizations.length) process.exitCode = 1;
      return;
    }
    await runWithTenant(tenantId, async () => {
      const user = await app
        .get(DbService)
        .one<{ role: Role }>(
          'SELECT role FROM users WHERE tenant_id=$1 AND id=$2 AND active=true',
          [tenantId, userId],
        );
      if (!user || !ADMIN_ROLES.includes(user.role))
        throw new Error(
          'Document scan requires an active administrator in the selected tenant',
        );
      const actor: Actor = { tenantId, userId, role: user.role };
      console.log(JSON.stringify(await housekeeping(app, actor, limit)));
    });
  } finally {
    await app.close();
  }
}
main().catch((error: unknown) => {
  console.error(
    process.env.NODE_ENV === 'production'
      ? JSON.stringify({ event: 'document_scan_failed', level: 'error' })
      : error instanceof Error
        ? error.message
        : 'Document scan failed',
  );
  process.exitCode = 1;
});
