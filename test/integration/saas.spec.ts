import { createHash, randomUUID } from 'node:crypto';
import { JwtService } from '@nestjs/jwt';
import request from 'supertest';
import { Role } from '../../src/shared/enums';
import { EmailPort, InvitationEmail } from '../../src/integrations';
import { DbService } from '../../src/platform/database/db.service';
import { runWithTenant } from '../../src/platform/database/tenant-context';
import { SaasService } from '../../src/modules/saas';
import { useApiFixture, api } from '../helpers/api-fixtures';
import { getStorageToken, ThrottlerStorageService } from '@nestjs/throttler';

describe('SaaS platform provisioning and organization invitations', () => {
  const f = useApiFixture();
  let platformToken: string, platformUser: string;
  let emails: InvitationEmail[] = [];
  const created: string[] = [];
  const password = 'Invitation-password-2026!';
  const origin = 'http://localhost:5173';
  async function token(userId: string, tenantId: string) {
    return f.app!.get(JwtService).signAsync(
      { sub: userId, tenantId },
      {
        expiresIn: 900,
        algorithm: 'HS256',
        issuer: 'suretek-hireai',
        audience: 'suretek-api',
      },
    );
  }
  const client = () => request(f.app!.getHttpServer());
  beforeAll(async () => {
    await f.pool.query('UPDATE tenants SET is_platform=true WHERE id=$1', [
      f.tenantA,
    ]);
    const u = await f.user(f.tenantA, Role.SUPER_ADMIN);
    platformUser = u.id;
    platformToken = await token(u.id, f.tenantA);
    jest
      .spyOn(f.app!.get(EmailPort), 'sendInvitation')
      .mockImplementation(async (message) => {
        emails.push(message);
        return true;
      });
  });
  afterEach(async () => {
    for (const id of created.splice(0)) {
      await f.pool.query(
        'DELETE FROM platform_organizations WHERE organization_id=$1',
        [id],
      );
      for (const table of ['user_invitations', 'audit_events', 'users'])
        await f.pool.query(`DELETE FROM ${table} WHERE tenant_id=$1`, [id]);
      await f.pool.query('DELETE FROM tenants WHERE id=$1', [id]);
    }
    emails = [];
  });
  async function provision() {
    const slug = `org-${randomUUID()}`;
    const response = await client()
      .post(`${api}/saas/organizations`)
      .auth(platformToken, { type: 'bearer' })
      .send({
        name: 'Example organization',
        slug,
        adminName: 'Organization admin',
        adminEmail: 'admin@organization.test',
      })
      .expect(201);
    created.push(response.body.id);
    return { id: response.body.id, slug, response };
  }
  async function accept(mail: InvitationEmail, extra = {}) {
    return client()
      .post(`${api}/saas/invitations/accept`)
      .set('Origin', origin)
      .send({
        organizationSlug: mail.organizationSlug,
        token: mail.token,
        password,
        ...extra,
      });
  }
  it('limits platform administrators to organizations and denies platform access to other accounts', async () => {
    await client()
      .get(`${api}/saas/organizations`)
      .auth(platformToken, { type: 'bearer' })
      .expect(200);
    for (const path of ['/jobs', '/candidates', '/employees', '/saas/users'])
      await client()
        .get(`${api}${path}`)
        .auth(platformToken, { type: 'bearer' })
        .expect(403);
    await client()
      .get(`${api}/saas/organizations`)
      .auth(f.tokenB, { type: 'bearer' })
      .expect(403);
    await client()
      .post(`${api}/saas/organizations`)
      .auth(f.tokenB, { type: 'bearer' })
      .send({})
      .expect(403);
    const legacy = await f.user(f.tenantB, Role.SUPER_ADMIN);
    await client()
      .get(`${api}/saas/organizations`)
      .auth(await token(legacy.id, f.tenantB), { type: 'bearer' })
      .expect(403);
    const db = f.app!.get(DbService);
    await expect(
      runWithTenant(f.tenantB, () =>
        db.query('SELECT * FROM provision_organization($1,$2,$3,$4,$5,$6,$7)', [
          f.adminB.id,
          'No',
          'not-allowed',
          'No',
          'n@example.test',
          '0'.repeat(64),
          new Date(Date.now() + 60000),
        ]),
      ),
    ).rejects.toMatchObject({ code: '42501' });
  });
  it('creates a separate organization with an inactive admin, emails an invitation and accepts it once', async () => {
    const org = await provision();
    const mail = emails[0];
    expect(org.response.body.deliveryStatus).toBe('SENT');
    expect(JSON.stringify(org.response.body)).not.toContain(mail.token);
    const user = (
      await f.pool.query('SELECT * FROM users WHERE tenant_id=$1', [org.id])
    ).rows[0];
    expect(user).toMatchObject({
      role: Role.HR_ADMIN,
      active: false,
      invitation_pending: true,
    });
    const invitation = (
      await f.pool.query('SELECT * FROM user_invitations WHERE tenant_id=$1', [
        org.id,
      ])
    ).rows[0];
    expect(invitation.token_hash).toBe(
      createHash('sha256').update(mail.token).digest('hex'),
    );
    expect(JSON.stringify(invitation)).not.toContain(mail.token);
    await client()
      .post(`${api}/auth/session`)
      .set('Origin', origin)
      .send({ organizationSlug: org.slug, email: mail.to, password })
      .expect(401);
    await accept(mail, { role: Role.SUPER_ADMIN }).then((r) =>
      expect(r.status).toBe(400),
    );
    await accept(mail).then((r) => expect(r.status).toBe(200));
    await accept(mail).then((r) => expect(r.status).toBe(400));
    const agent = request.agent(f.app!.getHttpServer());
    await agent
      .post(`${api}/auth/session`)
      .set('Origin', origin)
      .send({ organizationSlug: org.slug, email: mail.to, password })
      .expect(200);
    const session = await agent.get(`${api}/auth/session`).expect(200);
    expect(session.body.user).toMatchObject({
      role: Role.HR_ADMIN,
      tenant_id: org.id,
      organization_slug: org.slug,
      platform_admin: false,
    });
    await agent.get(`${api}/saas/organizations`).expect(403);
    const members = await agent.get(`${api}/saas/users`).expect(200);
    expect(members.body.data.map((u: { id: string }) => u.id)).toEqual([
      user.id,
    ]);
    await client()
      .get(`${api}/saas/users`)
      .auth(f.tokenB, { type: 'bearer' })
      .expect(200)
      .then((r) => expect(JSON.stringify(r.body)).not.toContain(user.id));
  });
  it('forces the initial admin role and rolls back duplicate organization creation', async () => {
    const org = await provision();
    const requestBody = {
      name: 'Duplicate',
      slug: org.slug,
      adminName: 'Other',
      adminEmail: 'other@organization.test',
    };
    await client()
      .post(`${api}/saas/organizations`)
      .auth(platformToken, { type: 'bearer' })
      .send({ ...requestBody, adminRole: Role.SUPER_ADMIN })
      .expect(400);
    await client()
      .post(`${api}/saas/organizations`)
      .auth(platformToken, { type: 'bearer' })
      .send(requestBody)
      .expect(409);
    expect(
      (
        await f.pool.query(
          'SELECT count(*)::int AS count FROM tenants WHERE slug=$1',
          [org.slug],
        )
      ).rows[0].count,
    ).toBe(1);
  });
  it('resends failed or expired invitations, invalidates old links, and does not reset accepted accounts', async () => {
    jest
      .mocked(f.app!.get(EmailPort).sendInvitation)
      .mockResolvedValueOnce(false);
    const org = await provision();
    expect(org.response.body.deliveryStatus).toBe('FAILED');
    await client()
      .post(`${api}/saas/organizations/${org.id}/admin-invitation`)
      .auth(platformToken, { type: 'bearer' })
      .expect(201);
    const old = emails.at(-1)!;
    await f.pool.query(
      "UPDATE user_invitations SET expires_at=now()-interval '1 second' WHERE tenant_id=$1",
      [org.id],
    );
    await accept(old).then((r) => expect(r.status).toBe(400));
    await client()
      .post(`${api}/saas/organizations/${org.id}/admin-invitation`)
      .auth(platformToken, { type: 'bearer' })
      .expect(201);
    const latest = emails.at(-1)!;
    await accept(old).then((r) => expect(r.status).toBe(400));
    await accept(latest).then((r) => expect(r.status).toBe(200));
    await client()
      .post(`${api}/saas/organizations/${org.id}/admin-invitation`)
      .auth(platformToken, { type: 'bearer' })
      .expect(409);
  });
  it('allows org admins to invite staff roles only, and refuses cross-organization management', async () => {
    const roles = [
      Role.RECRUITER,
      Role.HIRING_MANAGER,
      Role.INTERVIEWER,
      Role.CANDIDATE,
      Role.EMPLOYEE,
      Role.REPORTING_MANAGER,
      Role.PAYROLL_FINANCE,
      Role.IT_ASSET_ADMIN,
    ] as const;
    const service = f.app!.get(SaasService);
    for (const role of roles) {
      const actor = {
        tenantId: f.tenantB,
        userId: f.adminB.id,
        role: Role.HR_ADMIN,
      };
      const result = await runWithTenant(f.tenantB, () =>
        service.inviteStaff(actor, {
          fullName: 'Invited staff',
          email: `${role.toLowerCase()}@invite.test`,
          role,
        }),
      );
      const saved = (
        await f.pool.query(
          'SELECT role,active,invitation_pending FROM users WHERE tenant_id=$1 AND id=$2',
          [f.tenantB, result.id],
        )
      ).rows[0];
      expect(saved).toEqual({ role, active: false, invitation_pending: true });
    }
    for (const role of [Role.SUPER_ADMIN, Role.HR_ADMIN])
      await client()
        .post(`${api}/saas/invitations`)
        .auth(f.tokenB, { type: 'bearer' })
        .send({
          fullName: 'Forbidden admin',
          email: 'escalate@example.test',
          role,
        })
        .expect(400);
    await client()
      .post(`${api}/auth/users`)
      .auth(f.tokenB, { type: 'bearer' })
      .send({
        fullName: 'Forbidden admin',
        email: 'escalate@example.test',
        password,
        role: Role.SUPER_ADMIN,
      })
      .expect(403);
    await client()
      .post(`${api}/saas/users/${f.adminA.id}/invitation`)
      .auth(f.tokenB, { type: 'bearer' })
      .expect(404);
    await client()
      .patch(`${api}/auth/users/${f.adminA.id}/status`)
      .auth(f.tokenB, { type: 'bearer' })
      .send({ active: false })
      .expect(404);
    await client()
      .post(`${api}/saas/invitations`)
      .auth(f.employeeToken, { type: 'bearer' })
      .send({})
      .expect(403);
  });
  it('rejects cancelled invitations and permits explicit re-invitation without reviving deactivated accepted users', async () => {
    const invited = await client()
      .post(`${api}/saas/invitations`)
      .auth(f.tokenB, { type: 'bearer' })
      .send({
        fullName: 'Cancelled staff',
        email: 'cancelled@invite.test',
        role: Role.RECRUITER,
      })
      .expect(201);
    const old = emails.at(-1)!;
    await client()
      .patch(`${api}/auth/users/${invited.body.id}/status`)
      .auth(f.tokenB, { type: 'bearer' })
      .send({ active: false })
      .expect(200);
    await accept(old).then((r) => expect(r.status).toBe(400));
    await client()
      .patch(`${api}/auth/users/${invited.body.id}/status`)
      .auth(f.tokenB, { type: 'bearer' })
      .send({ active: true })
      .expect(403);
    await client()
      .post(`${api}/saas/users/${invited.body.id}/invitation`)
      .auth(f.tokenB, { type: 'bearer' })
      .expect(201);
    const newest = emails.at(-1)!;
    const replies = await Promise.all([accept(newest), accept(newest)]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 400]);
    await client()
      .patch(`${api}/auth/users/${invited.body.id}/status`)
      .auth(f.tokenB, { type: 'bearer' })
      .send({ active: false })
      .expect(200);
    await client()
      .post(`${api}/saas/users/${invited.body.id}/invitation`)
      .auth(f.tokenB, { type: 'bearer' })
      .expect(409);
    await accept(newest).then((r) => expect(r.status).toBe(400));
  });
  describe('correcting an organization admin', () => {
    // Each case signs in several times; the real per-minute limits stay on.
    beforeEach(() => {
      f.app!.get<ThrottlerStorageService>(
        getStorageToken(),
      ).onApplicationShutdown();
    });
    const superAdmin = (
      method: 'patch' | 'post' | 'get',
      path: string,
      as = platformToken,
    ) => {
      const http = client();
      return http[method](`${api}/super-admin/organizations${path}`).auth(as, {
        type: 'bearer',
      });
    };
    const login = (tenantId: string, email: string, pass = password) =>
      client()
        .post(`${api}/auth/login`)
        .send({ tenantId, email, password: pass });
    async function activeAdmin() {
      const org = await provision();
      await accept(emails.at(-1)!).then((r) => expect(r.status).toBe(200));
      const admin = (
        await f.pool.query<{ id: string }>(
          'SELECT id FROM users WHERE tenant_id=$1',
          [org.id],
        )
      ).rows[0];
      const session = await token(admin.id, org.id);
      await f.authorized('get', '/auth/me', session).expect(200);
      return { org, admin, session };
    }

    it('moves an accepted account to a corrected email: old password and sessions stop, only the new address can set one', async () => {
      const { org, session } = await activeAdmin();
      const sent = emails.length;
      const r = await superAdmin('patch', `/${org.id}/admin`)
        .send({ fullName: 'Correct Admin', email: 'Right@Organization.test' })
        .expect(200);
      expect(r.body).toEqual({ accessReset: true, deliveryStatus: 'SENT' });
      // Signed-in sessions end at once; the old password works for neither email.
      await f.authorized('get', '/auth/me', session).expect(401);
      await login(org.id, 'admin@organization.test').expect(401);
      await login(org.id, 'right@organization.test').expect(401);
      expect(emails).toHaveLength(sent + 1);
      const link = emails.at(-1)!;
      expect(link).toMatchObject({
        to: 'right@organization.test',
        fullName: 'Correct Admin',
        role: Role.HR_ADMIN,
      });
      const newPassword = 'Corrected-password-2026!';
      await accept(link, { password: newPassword }).then((x) =>
        expect(x.status).toBe(200),
      );
      await login(org.id, 'right@organization.test', newPassword).expect(200);
      const detail = await superAdmin('get', `/${org.id}`).expect(200);
      expect(detail.body).toMatchObject({
        admin_email: 'right@organization.test',
        admin_name: 'Correct Admin',
        delivery_status: 'SENT',
      });
      const audit = await f.pool.query(
        "SELECT metadata FROM audit_events WHERE tenant_id=$1 AND action='organization.admin_updated'",
        [f.tenantA],
      );
      expect(audit.rows.at(-1).metadata).toMatchObject({
        emailChanged: true,
        accessReset: true,
      });
    });

    it('renames without touching access, and refuses no-op changes', async () => {
      const { org, session } = await activeAdmin();
      const sent = emails.length;
      await superAdmin('patch', `/${org.id}/admin`)
        .send({ fullName: 'Renamed Admin', email: 'admin@organization.test' })
        .expect(200)
        .expect({ accessReset: false, deliveryStatus: null });
      await f.authorized('get', '/auth/me', session).expect(200);
      await login(org.id, 'admin@organization.test').expect(200);
      expect(emails).toHaveLength(sent);
      await superAdmin('patch', `/${org.id}/admin`)
        .send({ fullName: 'Renamed Admin', email: 'ADMIN@organization.test' })
        .expect(400);
    });

    it('resets access with a set-password link to the same email', async () => {
      const { org, session } = await activeAdmin();
      await superAdmin('post', `/${org.id}/admin/password-reset`)
        .expect(201)
        .expect({ accessReset: true, deliveryStatus: 'SENT' });
      await f.authorized('get', '/auth/me', session).expect(401);
      await login(org.id, 'admin@organization.test').expect(401);
      const link = emails.at(-1)!;
      expect(link.to).toBe('admin@organization.test');
      await accept(link, { password: 'Reset-password-2026!!' }).then((x) =>
        expect(x.status).toBe(200),
      );
      await login(
        org.id,
        'admin@organization.test',
        'Reset-password-2026!!',
      ).expect(200);
      // The link works once.
      await accept(link).then((x) => expect(x.status).toBe(400));
    });

    it('re-addresses a pending invitation: the old link stops working', async () => {
      const org = await provision();
      const first = emails.at(-1)!;
      await superAdmin('patch', `/${org.id}/admin`)
        .send({
          fullName: 'Organization admin',
          email: 'fixed@organization.test',
        })
        .expect(200);
      await accept(first).then((r) => expect(r.status).toBe(400));
      const second = emails.at(-1)!;
      expect(second.to).toBe('fixed@organization.test');
      await accept(second).then((r) => expect(r.status).toBe(200));
      await login(org.id, 'fixed@organization.test').expect(200);
    });

    it('refuses another account’s email, suspended organizations and non-platform users', async () => {
      const { org } = await activeAdmin();
      const colleague = await f.user(org.id, Role.RECRUITER);
      await superAdmin('patch', `/${org.id}/admin`)
        .send({ fullName: 'Organization admin', email: colleague.email })
        .expect(409);
      // Nothing changed: the admin still signs in as before.
      await login(org.id, 'admin@organization.test').expect(200);
      await superAdmin(
        'post',
        `/${org.id}/admin/password-reset`,
        f.tokenB,
      ).expect(403);
      await superAdmin('patch', `/${org.id}/admin`, f.tokenB)
        .send({ fullName: 'X Y', email: 'x@organization.test' })
        .expect(403);
      await superAdmin('patch', `/${org.id}/admin`)
        .send({ fullName: 'X Y', email: 'not-an-email' })
        .expect(400);
      await f.pool.query(
        "UPDATE platform_organizations SET status='suspended' WHERE organization_id=$1",
        [org.id],
      );
      await superAdmin('post', `/${org.id}/admin/password-reset`).expect(409);
      await superAdmin('post', `/${randomUUID()}/admin/password-reset`).expect(
        404,
      );
    });

    describe('more than one HR Admin', () => {
      async function addAdmin(orgId: string, email: string, pass = password) {
        const r = await superAdmin('post', `/${orgId}/admins`)
          .send({ fullName: 'Second Admin', email })
          .expect(201);
        expect(r.body.deliveryStatus).toBe('SENT');
        const link = emails.at(-1)!;
        expect(link).toMatchObject({ to: email, role: Role.HR_ADMIN });
        await accept(link, { password: pass }).then((x) =>
          expect(x.status).toBe(200),
        );
        return r.body.id as string;
      }
      const statusOf = async (orgId: string) =>
        Object.fromEntries(
          (await superAdmin('get', `/${orgId}`).expect(200)).body.admins.map(
            (a: { email: string; status: string }) => [a.email, a.status],
          ),
        );

      it('invites another HR Admin who then signs in with full admin rights', async () => {
        const { org } = await activeAdmin();
        const second = await addAdmin(org.id, 'second@organization.test');
        await login(org.id, 'second@organization.test').expect(200);
        const session = await token(second, org.id);
        await f.authorized('get', '/saas/users', session).expect(200);
        expect(await statusOf(org.id)).toEqual({
          'admin@organization.test': 'active',
          'second@organization.test': 'active',
        });
        // The first admin stays the organization's listed contact.
        const detail = await superAdmin('get', `/${org.id}`).expect(200);
        expect(detail.body.admin_email).toBe('admin@organization.test');
      });

      it('corrects, resets, deactivates and reactivates one admin without touching the other', async () => {
        const { org, session: first } = await activeAdmin();
        const second = await addAdmin(org.id, 'second@organization.test');
        await superAdmin('patch', `/${org.id}/admins/${second}`)
          .send({ fullName: 'Second Admin', email: 'two@organization.test' })
          .expect(200)
          .expect({ accessReset: true, deliveryStatus: 'SENT' });
        expect(emails.at(-1)!.to).toBe('two@organization.test');
        await login(org.id, 'second@organization.test').expect(401);
        await accept(emails.at(-1)!).then((x) => expect(x.status).toBe(200));
        await login(org.id, 'two@organization.test').expect(200);
        // The other admin and the organization's listed contact are untouched.
        await f.authorized('get', '/auth/me', first).expect(200);
        expect(
          (await superAdmin('get', `/${org.id}`).expect(200)).body.admin_email,
        ).toBe('admin@organization.test');

        await superAdmin('post', `/${org.id}/admins/${second}/password-reset`)
          .expect(201)
          .expect({ accessReset: true, deliveryStatus: 'SENT' });
        await login(org.id, 'two@organization.test').expect(401);
        await accept(emails.at(-1)!).then((x) => expect(x.status).toBe(200));

        const secondSession = await token(second, org.id);
        await superAdmin('post', `/${org.id}/admins/${second}/status`)
          .send({ active: false })
          .expect(201)
          .expect({ id: second, active: false });
        await f.authorized('get', '/auth/me', secondSession).expect(401);
        await login(org.id, 'two@organization.test').expect(401);
        await superAdmin('post', `/${org.id}/admins/${second}/status`)
          .send({ active: true })
          .expect(201);
        await login(org.id, 'two@organization.test').expect(200);
        await f.authorized('get', '/auth/me', first).expect(200);
      });

      it('always keeps one active HR Admin', async () => {
        const { org, admin } = await activeAdmin();
        await superAdmin('post', `/${org.id}/admins/${admin.id}/status`)
          .send({ active: false })
          .expect(409);
        const second = await addAdmin(org.id, 'second@organization.test');
        await superAdmin('post', `/${org.id}/admins/${admin.id}/status`)
          .send({ active: false })
          .expect(201);
        await superAdmin('post', `/${org.id}/admins/${second}/status`)
          .send({ active: false })
          .expect(409);
        await login(org.id, 'second@organization.test').expect(200);
      });

      it('resends or cancels a pending admin invitation', async () => {
        const { org } = await activeAdmin();
        const r = await superAdmin('post', `/${org.id}/admins`)
          .send({
            fullName: 'Pending Admin',
            email: 'pending@organization.test',
          })
          .expect(201);
        const first = emails.at(-1)!;
        await superAdmin('post', `/${org.id}/admins/${r.body.id}/invitation`)
          .expect(201)
          .expect({ deliveryStatus: 'SENT' });
        await accept(first).then((x) => expect(x.status).toBe(400));
        const second = emails.at(-1)!;
        // Cancelled: the latest link stops working too.
        await superAdmin('post', `/${org.id}/admins/${r.body.id}/status`)
          .send({ active: false })
          .expect(201);
        await accept(second).then((x) => expect(x.status).toBe(400));
        expect((await statusOf(org.id))['pending@organization.test']).toBe(
          'disabled',
        );
        // Without a password it can't simply be switched back on.
        await superAdmin('post', `/${org.id}/admins/${r.body.id}/status`)
          .send({ active: true })
          .expect(409);
        await superAdmin(
          'post',
          `/${org.id}/admins/${r.body.id}/invitation`,
        ).expect(201);
        await accept(emails.at(-1)!).then((x) => expect(x.status).toBe(200));
        await login(org.id, 'pending@organization.test').expect(200);
      });

      it('keeps admin rights under platform control', async () => {
        const { org, session } = await activeAdmin();
        const second = await addAdmin(org.id, 'second@organization.test');
        // An organization's own HR Admin can't manage another HR Admin.
        await f
          .authorized('patch', `/auth/users/${second}/status`, session)
          .send({ active: false })
          .expect(403);
        await superAdmin('post', `/${org.id}/admins`, session)
          .send({ fullName: 'Sneaky', email: 'sneaky@organization.test' })
          .expect(403);
        await superAdmin('post', `/${org.id}/admins`, f.tokenB)
          .send({ fullName: 'Sneaky', email: 'sneaky@organization.test' })
          .expect(403);
        // Only HR Admins are managed here; other staff and unknown ids aren't.
        const recruiter = await f.user(org.id, Role.RECRUITER);
        for (const path of [
          `/${org.id}/admins/${recruiter.id}/password-reset`,
          `/${org.id}/admins/${randomUUID()}/password-reset`,
        ])
          await superAdmin('post', path).expect(404);
        await superAdmin('post', `/${org.id}/admins`)
          .send({ fullName: 'Duplicate', email: recruiter.email })
          .expect(409);
        await f.pool.query(
          "UPDATE platform_organizations SET status='suspended' WHERE organization_id=$1",
          [org.id],
        );
        await superAdmin('post', `/${org.id}/admins`)
          .send({ fullName: 'Later', email: 'later@organization.test' })
          .expect(409);
      });
    });
  });
  it('keeps invitation and control-plane tables under forced RLS', async () => {
    const db = f.app!.get(DbService);
    await expect(
      runWithTenant(f.tenantB, () =>
        db.query('SELECT * FROM platform_organizations'),
      ),
    ).resolves.toEqual([]);
    const other = await runWithTenant(f.tenantA, () =>
      db.query('SELECT * FROM user_invitations'),
    );
    expect(other).toEqual([]);
    expect(platformUser).toBeTruthy();
  });
});
