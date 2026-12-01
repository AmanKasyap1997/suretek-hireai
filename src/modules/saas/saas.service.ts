import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { createHash, randomBytes } from 'node:crypto';
import { DbService, DbClient } from '../../platform/database/db.service';
import {
  runWithTenant,
  setTenantId,
} from '../../platform/database/tenant-context';
import { audit } from '../../platform/audit/audit';
import { readConfig } from '../../platform/config';
import { Actor, Role } from '../../shared/actor';
import { EmailPort, InvitationEmail } from '../../integrations';
import { hashPassword } from '../auth';
import {
  AcceptInvitationInput,
  CreateOrganizationInput,
  InviteStaffInput,
  ListInput,
  ORGANIZATION_STAFF_ROLES,
  OrganizationAdminInput,
} from './saas.schemas';
const digest = (token: string) =>
  createHash('sha256').update(token).digest('hex');
function secret() {
  const token = randomBytes(32).toString('base64url');
  return {
    token,
    hash: digest(token),
    expiresAt: new Date(
      Date.now() + readConfig().INVITATION_TTL_SECONDS * 1000,
    ),
  };
}
/** Switches this transaction's row-level-security scope. */
const scope = (tx: DbClient, tenantId: string) =>
  tx.query("SELECT set_config('app.tenant_id',$1,true)", [tenantId]);
function emailTaken(error: unknown): never {
  if ((error as { code?: string }).code === '23505')
    throw new ConflictException(
      'Another account in this organization already uses this email',
    );
  throw error;
}
interface AdminOrganization {
  organization_id: string;
  admin_user_id: string | null;
  name: string;
  slug: string;
  status: string;
}
type Invitation = Awaited<ReturnType<SaasService['rotateInTransaction']>>;
function conflict(error: unknown): never {
  if ((error as { code?: string }).code === '23505')
    throw new ConflictException('Organization or account already exists');
  throw error;
}
@Injectable()
export class SaasService {
  constructor(
    private readonly db: DbService,
    private readonly email: EmailPort,
  ) {}

  private async platform(actor: Actor) {
    if (actor.role !== Role.SUPER_ADMIN) throw new ForbiddenException();
    const row = await this.db.one(
      'SELECT u.id FROM users u JOIN tenants t ON t.id=u.tenant_id WHERE u.tenant_id=$1 AND u.id=$2 AND u.active AND u.role=$3 AND t.is_platform',
      [actor.tenantId, actor.userId, Role.SUPER_ADMIN],
    );
    if (!row)
      throw new ForbiddenException(
        'Platform account is not provisioned. Run the platform bootstrap as an operator.',
      );
  }
  private async organization(actor: Actor) {
    if (actor.role !== Role.HR_ADMIN) throw new ForbiddenException();
    const row = await this.db.one<{ name: string; slug: string }>(
      'SELECT name,slug FROM tenants WHERE id=$1 AND NOT is_platform',
      [actor.tenantId],
    );
    if (!row) throw new ForbiddenException();
    return row;
  }
  async organizations(actor: Actor, page: ListInput) {
    await this.platform(actor);
    const data = await this.db.query(
      'SELECT organization_id AS id,name,slug,admin_name,admin_email,delivery_status,created_at FROM platform_organizations WHERE tenant_id=$1 AND deleted_at IS NULL ORDER BY created_at DESC,id LIMIT $2 OFFSET $3',
      [actor.tenantId, page.limit, page.offset],
    );
    const count = await this.db.one(
      'SELECT count(*)::int AS total FROM platform_organizations WHERE tenant_id=$1 AND deleted_at IS NULL',
      [actor.tenantId],
    );
    return { data, pagination: { ...page, total: count!.total } };
  }
  async createOrganization(actor: Actor, input: CreateOrganizationInput) {
    await this.platform(actor);
    const invitation = secret();
    let result: {
      organization_id: string;
      admin_id: string;
      invitation_id: string;
    };
    try {
      result = await this.db.transaction(async (tx) => {
        const created = (await tx.one(
          'SELECT * FROM provision_organization($1,$2,$3,$4,$5,$6,$7)',
          [
            actor.userId,
            input.name,
            input.slug,
            input.adminName,
            input.adminEmail,
            invitation.hash,
            invitation.expiresAt,
          ],
        ))!;
        await tx.query("SELECT set_config('app.tenant_id',$1,true)", [
          created.organization_id,
        ]);
        await tx.query(
          'UPDATE user_invitations SET invited_by=$3 WHERE tenant_id=$1 AND id=$2',
          [created.organization_id, created.invitation_id, actor.userId],
        );
        await tx.query("SELECT set_config('app.tenant_id',$1,true)", [
          actor.tenantId,
        ]);
        await tx.query(
          'UPDATE platform_organizations SET domain=$3,country=$4,timezone=$5,status=$6,plan=$7,enabled_modules=$8,limits=$9,trial_ends_at=$10,created_by=$11 WHERE tenant_id=$1 AND organization_id=$2',
          [
            actor.tenantId,
            created.organization_id,
            input.domain,
            input.country,
            input.timezone,
            input.status,
            input.plan,
            JSON.stringify(input.enabled_modules),
            JSON.stringify(input.limits),
            input.trial_ends_at,
            actor.userId,
          ],
        );
        await tx.query('SELECT govern_organization($1,$2,$3,$4,$5,$6)', [
          actor.userId,
          created.organization_id,
          input.name,
          input.status,
          JSON.stringify(input.enabled_modules),
          null,
        ]);
        await audit(
          tx,
          actor,
          'invitation.sent',
          'organization',
          created.organization_id,
        );
        return created;
      });
    } catch (error) {
      return conflict(error);
    }
    const deliveryStatus = await this.deliver(
      result.organization_id,
      result.invitation_id,
      {
        to: input.adminEmail,
        fullName: input.adminName,
        organizationName: input.name,
        organizationSlug: input.slug,
        role: Role.HR_ADMIN,
        token: invitation.token,
        expiresAt: invitation.expiresAt,
      },
    );
    await this.db.query(
      'UPDATE platform_organizations SET delivery_status=$3 WHERE tenant_id=$1 AND organization_id=$2 AND last_invitation_id=$4',
      [
        actor.tenantId,
        result.organization_id,
        deliveryStatus,
        result.invitation_id,
      ],
    );
    return {
      id: result.organization_id,
      name: input.name,
      slug: input.slug,
      deliveryStatus,
    };
  }
  async resendOrganizationAdmin(actor: Actor, organizationId: string) {
    await this.platform(actor);
    const { row, invite } = await this.db.transaction(async (tx) => {
      const row = await tx.one<{
        organization_id: string;
        admin_user_id: string;
        name: string;
        slug: string;
        status: string;
      }>(
        'SELECT organization_id,admin_user_id,name,slug,status FROM platform_organizations WHERE tenant_id=$1 AND organization_id=$2 AND deleted_at IS NULL FOR UPDATE',
        [actor.tenantId, organizationId],
      );
      if (!row) throw new NotFoundException();
      if (row.status === 'suspended')
        throw new ConflictException(
          'Reactivate the organization before resending invitations',
        );
      // Switch only this transaction's RLS scope, then restore the platform
      // scope before updating its directory. Token rotation and metadata commit together.
      await tx.query("SELECT set_config('app.tenant_id',$1,true)", [
        row.organization_id,
      ]);
      const invite = await this.rotateInTransaction(
        tx,
        row.organization_id,
        row.admin_user_id,
        null,
      );
      await tx.query(
        'UPDATE user_invitations SET invited_by=$3 WHERE tenant_id=$1 AND id=$2',
        [row.organization_id, invite.id, actor.userId],
      );
      await tx.query("SELECT set_config('app.tenant_id',$1,true)", [
        actor.tenantId,
      ]);
      await tx.query(
        'UPDATE platform_organizations SET last_invitation_id=$3,delivery_status=$4 WHERE tenant_id=$1 AND organization_id=$2',
        [actor.tenantId, organizationId, invite.id, 'PENDING'],
      );
      await audit(
        tx,
        actor,
        'organization.admin_invitation_resent',
        'organization',
        organizationId,
      );
      return { row, invite };
    });
    const deliveryStatus = await this.deliver(row.organization_id, invite.id, {
      to: invite.user.email,
      fullName: invite.user.full_name,
      organizationName: row.name,
      organizationSlug: row.slug,
      role: Role.HR_ADMIN,
      token: invite.token,
      expiresAt: invite.expiresAt,
    });
    await this.db.query(
      'UPDATE platform_organizations SET delivery_status=$3 WHERE tenant_id=$1 AND organization_id=$2 AND last_invitation_id=$4',
      [actor.tenantId, organizationId, deliveryStatus, invite.id],
    );
    return { deliveryStatus };
  }
  /**
   * Corrects an HR Admin's name or email (the organization's first admin when
   * no user is given). A new email also resets their access (see
   * resetOrganizationAdmin), so only the new address can get in.
   */
  updateOrganizationAdmin(
    actor: Actor,
    organizationId: string,
    input: OrganizationAdminInput,
    userId?: string,
  ) {
    return this.adminAccess(actor, organizationId, input, userId);
  }
  /**
   * Resets an HR Admin's access: their password stops working and current
   * sign-ins end at once (sessions need an active account), and a one-time
   * set-password link is emailed to them.
   */
  resetOrganizationAdmin(
    actor: Actor,
    organizationId: string,
    userId?: string,
  ) {
    return this.adminAccess(actor, organizationId, null, userId);
  }
  /**
   * Invites another HR Admin to an organization. Only a Super Admin adds HR
   * Admins: organization staff can never grant admin rights.
   */
  async inviteOrganizationAdmin(
    actor: Actor,
    organizationId: string,
    input: OrganizationAdminInput,
  ) {
    await this.platform(actor);
    const invitation = secret();
    let done: {
      row: AdminOrganization;
      userId: string;
      invitationId: string;
    };
    try {
      done = await this.db.transaction(async (tx) => {
        const row = await this.lockOrganization(
          tx,
          actor,
          organizationId,
          'adding admins',
        );
        await scope(tx, row.organization_id);
        const user = (await tx.one<{ id: string }>(
          "INSERT INTO users(tenant_id,email,password_hash,full_name,role,active,invitation_pending) VALUES($1,$2,'!invitation-pending',$3,$4,false,true) RETURNING id",
          [row.organization_id, input.email, input.fullName, Role.HR_ADMIN],
        ))!;
        const created = (await tx.one<{ id: string }>(
          'INSERT INTO user_invitations(tenant_id,user_id,token_hash,expires_at) VALUES($1,$2,$3,$4) RETURNING id',
          [row.organization_id, user.id, invitation.hash, invitation.expiresAt],
        ))!;
        await tx.query(
          'UPDATE user_invitations SET invited_by=$3 WHERE tenant_id=$1 AND id=$2',
          [row.organization_id, created.id, actor.userId],
        );
        await scope(tx, actor.tenantId);
        await audit(
          tx,
          actor,
          'organization.admin_invited',
          'organization',
          organizationId,
          { userId: user.id },
        );
        return { row, userId: user.id, invitationId: created.id };
      });
    } catch (error) {
      return emailTaken(error);
    }
    const deliveryStatus = await this.deliver(
      done.row.organization_id,
      done.invitationId,
      {
        to: input.email,
        fullName: input.fullName,
        organizationName: done.row.name,
        organizationSlug: done.row.slug,
        role: Role.HR_ADMIN,
        token: invitation.token,
        expiresAt: invitation.expiresAt,
      },
    );
    return { id: done.userId, deliveryStatus };
  }
  /** Sends an HR Admin who hasn't accepted yet a new invitation link. */
  async resendOrganizationAdminInvitation(
    actor: Actor,
    organizationId: string,
    userId: string,
  ) {
    await this.platform(actor);
    const { row, invite, primary } = await this.db.transaction(async (tx) => {
      const row = await this.lockOrganization(
        tx,
        actor,
        organizationId,
        'resending invitations',
      );
      await scope(tx, row.organization_id);
      await this.hrAdmin(tx, row.organization_id, userId);
      const invite = await this.rotateInTransaction(
        tx,
        row.organization_id,
        userId,
        null,
      );
      await tx.query(
        'UPDATE user_invitations SET invited_by=$3 WHERE tenant_id=$1 AND id=$2',
        [row.organization_id, invite.id, actor.userId],
      );
      await scope(tx, actor.tenantId);
      const primary = userId === row.admin_user_id;
      if (primary)
        await tx.query(
          'UPDATE platform_organizations SET last_invitation_id=$3,delivery_status=$4 WHERE tenant_id=$1 AND organization_id=$2',
          [actor.tenantId, organizationId, invite.id, 'PENDING'],
        );
      await audit(
        tx,
        actor,
        'organization.admin_invitation_resent',
        'organization',
        organizationId,
        { userId },
      );
      return { row, invite, primary };
    });
    return {
      deliveryStatus: await this.sendAdminLink(actor, row, invite, primary),
    };
  }
  /**
   * Deactivates an HR Admin (signed out at once; a pending invitation is
   * cancelled) or reactivates one who has set a password. The organization
   * always keeps at least one active HR Admin.
   */
  async setOrganizationAdminActive(
    actor: Actor,
    organizationId: string,
    userId: string,
    active: boolean,
  ) {
    await this.platform(actor);
    return this.db.transaction(async (tx) => {
      const row = await this.lockOrganization(
        tx,
        actor,
        organizationId,
        'changing its admins',
      );
      await scope(tx, row.organization_id);
      const user = await this.hrAdmin(tx, row.organization_id, userId);
      if (active) {
        if (
          user.invitation_pending ||
          !user.password_hash.startsWith('scrypt:')
        )
          throw new ConflictException(
            'This admin hasn’t set a password yet: resend their invitation instead',
          );
        await tx.query(
          'UPDATE users SET active=true WHERE tenant_id=$1 AND id=$2',
          [row.organization_id, userId],
        );
      } else {
        if (user.active) {
          const others = (await tx.one<{ count: number }>(
            'SELECT count(*)::int AS count FROM users WHERE tenant_id=$1 AND role=$2 AND active AND id<>$3',
            [row.organization_id, Role.HR_ADMIN, userId],
          ))!;
          if (!others.count)
            throw new ConflictException(
              'Keep at least one active HR Admin: add or reactivate another one first',
            );
        }
        // Deactivated, and any link they were sent stops working.
        await tx.query(
          'UPDATE users SET active=false,invitation_pending=false WHERE tenant_id=$1 AND id=$2',
          [row.organization_id, userId],
        );
        await tx.query(
          'UPDATE user_invitations SET revoked_at=now() WHERE tenant_id=$1 AND user_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL',
          [row.organization_id, userId],
        );
      }
      await scope(tx, actor.tenantId);
      await audit(
        tx,
        actor,
        'organization.admin_status_changed',
        'organization',
        organizationId,
        { userId, active },
      );
      return { id: userId, active };
    });
  }
  /** The organization's directory row, locked; refused while suspended. */
  private async lockOrganization(
    tx: DbClient,
    actor: Actor,
    organizationId: string,
    doing: string,
  ) {
    const row = await tx.one<AdminOrganization>(
      'SELECT organization_id,admin_user_id,name,slug,status FROM platform_organizations WHERE tenant_id=$1 AND organization_id=$2 AND deleted_at IS NULL FOR UPDATE',
      [actor.tenantId, organizationId],
    );
    if (!row) throw new NotFoundException();
    if (row.status === 'suspended')
      throw new ConflictException(
        `Reactivate the organization before ${doing}`,
      );
    return row;
  }
  /** An HR Admin of the organization (in its scope), locked. */
  private async hrAdmin(tx: DbClient, organizationId: string, userId: string) {
    const user = await tx.one<{
      email: string;
      full_name: string;
      role: Role;
      active: boolean;
      invitation_pending: boolean;
      password_hash: string;
    }>(
      'SELECT email,full_name,role,active,invitation_pending,password_hash FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
      [organizationId, userId],
    );
    if (!user || user.role !== Role.HR_ADMIN)
      throw new NotFoundException('HR Admin not found');
    return user;
  }
  /** Emails an HR Admin their link; the first admin's delivery is tracked. */
  private async sendAdminLink(
    actor: Actor,
    row: AdminOrganization,
    invite: Invitation,
    primary: boolean,
  ) {
    const deliveryStatus = await this.deliver(row.organization_id, invite.id, {
      to: invite.user.email,
      fullName: invite.user.full_name,
      organizationName: row.name,
      organizationSlug: row.slug,
      role: Role.HR_ADMIN,
      token: invite.token,
      expiresAt: invite.expiresAt,
    });
    if (primary)
      await this.db.query(
        'UPDATE platform_organizations SET delivery_status=$3 WHERE tenant_id=$1 AND organization_id=$2 AND last_invitation_id=$4',
        [actor.tenantId, row.organization_id, deliveryStatus, invite.id],
      );
    return deliveryStatus;
  }
  private async adminAccess(
    actor: Actor,
    organizationId: string,
    change: OrganizationAdminInput | null,
    userId?: string,
  ) {
    await this.platform(actor);
    let done: {
      row: AdminOrganization;
      invite: Invitation | null;
      primary: boolean;
    };
    try {
      done = await this.db.transaction(async (tx) => {
        const row = await this.lockOrganization(
          tx,
          actor,
          organizationId,
          'changing its admins',
        );
        const target = userId ?? row.admin_user_id;
        if (!target)
          throw new ConflictException('This organization has no admin account');
        const primary = target === row.admin_user_id;
        // The admin's own organization scope for their account, then back.
        await scope(tx, row.organization_id);
        const user = await this.hrAdmin(tx, row.organization_id, target);
        const emailChanged =
          !!change && change.email !== user.email.toLowerCase();
        const nameChanged = !!change && change.fullName !== user.full_name;
        if (change && !emailChanged && !nameChanged)
          throw new BadRequestException(
            'Change the name or email first; to send a new password link, use the reset instead.',
          );
        if (change)
          await tx.query(
            'UPDATE users SET email=$3,full_name=$4 WHERE tenant_id=$1 AND id=$2',
            [row.organization_id, target, change.email, change.fullName],
          );
        let invite: Invitation | null = null;
        if (!change || emailChanged) {
          // The old password stops working; only the emailed link sets a new one.
          await tx.query(
            "UPDATE users SET active=false,invitation_pending=true,password_hash='!invitation-pending' WHERE tenant_id=$1 AND id=$2",
            [row.organization_id, target],
          );
          invite = await this.rotateInTransaction(
            tx,
            row.organization_id,
            target,
            null,
          );
          await tx.query(
            'UPDATE user_invitations SET invited_by=$3 WHERE tenant_id=$1 AND id=$2',
            [row.organization_id, invite.id, actor.userId],
          );
        }
        await scope(tx, actor.tenantId);
        if (change && primary)
          await tx.query(
            'UPDATE platform_organizations SET admin_email=$3,admin_name=$4 WHERE tenant_id=$1 AND organization_id=$2',
            [actor.tenantId, organizationId, change.email, change.fullName],
          );
        if (invite && primary)
          await tx.query(
            'UPDATE platform_organizations SET last_invitation_id=$3,delivery_status=$4 WHERE tenant_id=$1 AND organization_id=$2',
            [actor.tenantId, organizationId, invite.id, 'PENDING'],
          );
        await audit(
          tx,
          actor,
          change
            ? 'organization.admin_updated'
            : 'organization.admin_access_reset',
          'organization',
          organizationId,
          {
            userId: target,
            emailChanged,
            nameChanged,
            accessReset: !!invite,
          },
        );
        return { row, invite, primary };
      });
    } catch (error) {
      return emailTaken(error);
    }
    const { row, invite, primary } = done;
    if (!invite) return { accessReset: false, deliveryStatus: null };
    return {
      accessReset: true,
      deliveryStatus: await this.sendAdminLink(actor, row, invite, primary),
    };
  }
  async changeRoles(actor: Actor, id: string, roles: Role[]) {
    await this.organization(actor);
    if (
      roles.some(
        (role) => !ORGANIZATION_STAFF_ROLES.some((allowed) => allowed === role),
      )
    )
      throw new ForbiddenException();
    return this.db.transaction(async (tx) => {
      const user = await tx.one(
        'SELECT role FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [actor.tenantId, id],
      );
      if (!user) throw new NotFoundException();
      if (!ORGANIZATION_STAFF_ROLES.includes(user.role))
        throw new ForbiddenException();
      await tx.query(
        'DELETE FROM user_roles WHERE tenant_id=$1 AND user_id=$2',
        [actor.tenantId, id],
      );
      await tx.query('UPDATE users SET role=$3 WHERE tenant_id=$1 AND id=$2', [
        actor.tenantId,
        id,
        roles[0],
      ]);
      for (const role of new Set(roles))
        await tx.query(
          'INSERT INTO user_roles(tenant_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT DO NOTHING',
          [actor.tenantId, id, role],
        );
      await audit(tx, actor, 'user.roles_changed', 'user', id, { roles });
      return { id, roles };
    });
  }
  async users(actor: Actor, page: ListInput) {
    await this.organization(actor);
    const data = await this.db.query(
      `SELECT u.id,u.full_name,u.email,u.role,u.active,u.invitation_pending,(u.password_hash LIKE 'scrypt:%') AS password_set,
      i.expires_at AS invitation_expires_at,i.delivery_status
      FROM users u LEFT JOIN LATERAL (SELECT expires_at,delivery_status FROM user_invitations WHERE tenant_id=u.tenant_id AND user_id=u.id AND revoked_at IS NULL AND accepted_at IS NULL ORDER BY created_at DESC LIMIT 1) i ON true
      WHERE u.tenant_id=$1 AND u.role<>$2 ORDER BY u.created_at DESC,u.id LIMIT $3 OFFSET $4`,
      [actor.tenantId, Role.SUPER_ADMIN, page.limit, page.offset],
    );
    const count = await this.db.one(
      'SELECT count(*)::int AS total FROM users WHERE tenant_id=$1 AND role<>$2',
      [actor.tenantId, Role.SUPER_ADMIN],
    );
    return { data, pagination: { ...page, total: count!.total } };
  }
  async inviteStaff(actor: Actor, input: InviteStaffInput) {
    const organization = await this.organization(actor);
    if (!ORGANIZATION_STAFF_ROLES.includes(input.role))
      throw new ForbiddenException();
    const invitation = secret();
    let result: { userId: string; id: string };
    try {
      result = await this.db.transaction(async (tx) => {
        await tx.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [
          actor.tenantId,
        ]);
        const user = await tx.one(
          'INSERT INTO users(tenant_id,email,password_hash,full_name,role,active,invitation_pending) VALUES($1,$2,$3,$4,$5,false,true) RETURNING id',
          [
            actor.tenantId,
            input.email,
            '!invitation-pending',
            input.fullName,
            input.role,
          ],
        );
        const row = await tx.one(
          'INSERT INTO user_invitations(tenant_id,user_id,token_hash,expires_at) VALUES($1,$2,$3,$4) RETURNING id',
          [actor.tenantId, user!.id, invitation.hash, invitation.expiresAt],
        );
        await tx.query(
          'UPDATE user_invitations SET invited_by=$3 WHERE tenant_id=$1 AND id=$2',
          [actor.tenantId, row!.id, actor.userId],
        );
        await audit(tx, actor, 'user.invited', 'user', user!.id, {
          role: input.role,
        });
        return { userId: user!.id, id: row!.id };
      });
    } catch (error) {
      return conflict(error);
    }
    const deliveryStatus = await this.deliver(actor.tenantId, result.id, {
      to: input.email,
      fullName: input.fullName,
      organizationName: organization.name,
      organizationSlug: organization.slug,
      role: input.role,
      token: invitation.token,
      expiresAt: invitation.expiresAt,
    });
    return { id: result.userId, deliveryStatus };
  }
  async resendStaff(actor: Actor, userId: string) {
    const organization = await this.organization(actor);
    const user = await this.db.one(
      'SELECT role FROM users WHERE tenant_id=$1 AND id=$2',
      [actor.tenantId, userId],
    );
    if (!user) throw new NotFoundException();
    if (!ORGANIZATION_STAFF_ROLES.includes(user.role))
      throw new ForbiddenException();
    const invitation = await this.rotate(actor.tenantId, userId, actor.userId);
    const deliveryStatus = await this.deliver(actor.tenantId, invitation.id, {
      to: invitation.user.email,
      fullName: invitation.user.full_name,
      organizationName: organization.name,
      organizationSlug: organization.slug,
      role: invitation.user.role,
      token: invitation.token,
      expiresAt: invitation.expiresAt,
    });
    return { deliveryStatus };
  }
  private async rotate(
    tenantId: string,
    userId: string,
    actorId: string | null,
  ) {
    return runWithTenant(tenantId, () =>
      this.db.transaction((tx) =>
        this.rotateInTransaction(tx, tenantId, userId, actorId),
      ),
    );
  }
  private async rotateInTransaction(
    tx: DbClient,
    tenantId: string,
    userId: string,
    actorId: string | null,
  ) {
    const invitation = secret();
    const user = await tx.one(
      'SELECT id,email,full_name,role,invitation_pending,active,password_hash FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
      [tenantId, userId],
    );
    if (!user) throw new NotFoundException();
    if (
      user.active ||
      (!user.invitation_pending && user.password_hash !== '!invitation-pending')
    )
      throw new ConflictException(
        'Account already accepted or invitation cancelled',
      );
    await tx.query(
      'UPDATE users SET invitation_pending=true WHERE tenant_id=$1 AND id=$2',
      [tenantId, userId],
    );
    await tx.query(
      'UPDATE user_invitations SET revoked_at=now() WHERE tenant_id=$1 AND user_id=$2 AND accepted_at IS NULL AND revoked_at IS NULL',
      [tenantId, userId],
    );
    const row = await tx.one(
      'INSERT INTO user_invitations(tenant_id,user_id,token_hash,expires_at) VALUES($1,$2,$3,$4) RETURNING id',
      [tenantId, userId, invitation.hash, invitation.expiresAt],
    );
    await tx.query(
      'UPDATE user_invitations SET invited_by=$3 WHERE tenant_id=$1 AND id=$2',
      [tenantId, row!.id, actorId],
    );
    await audit(
      tx,
      { tenantId, userId: actorId },
      'user.invitation_resent',
      'user',
      userId,
    );
    return { ...invitation, id: row!.id, user };
  }
  private async deliver(
    tenantId: string,
    invitationId: string,
    message: InvitationEmail,
  ) {
    let delivered = false;
    try {
      delivered = await this.email.sendInvitation(message);
    } catch {
      /* Never expose SMTP errors or invitation secrets. */
    }
    const status = delivered ? 'SENT' : 'FAILED';
    await runWithTenant(tenantId, () =>
      this.db.query(
        'UPDATE user_invitations SET delivery_status=$3 WHERE tenant_id=$1 AND id=$2',
        [tenantId, invitationId, status],
      ),
    );
    return status;
  }
  async accept(input: AcceptInvitationInput) {
    const resolved = await this.db.one<{ id: string | null }>(
      'SELECT resolve_public_tenant($1) AS id',
      [input.organizationSlug],
    );
    if (!resolved?.id)
      throw new BadRequestException('Invitation is invalid or expired');
    const tenantId = resolved.id;
    setTenantId(tenantId);
    const tenant = await this.db.one(
      'SELECT status,deleted_at FROM tenants WHERE id=$1',
      [tenantId],
    );
    if (!tenant || tenant.status === 'suspended' || tenant.deleted_at)
      throw new ForbiddenException('Organization is suspended');
    const policy = await this.db.one(
      "SELECT value FROM platform_settings WHERE key='defaults'",
    );
    if (input.password.length < (policy?.value.password_min_length ?? 12))
      throw new BadRequestException('Password is shorter than platform policy');
    const hash = await hashPassword(input.password);
    await this.db.transaction(async (tx) => {
      const candidate = await tx.one(
        'SELECT id,user_id FROM user_invitations WHERE tenant_id=$1 AND token_hash=$2',
        [tenantId, digest(input.token)],
      );
      if (!candidate)
        throw new BadRequestException('Invitation is invalid or expired');
      const user = await tx.one(
        'SELECT invitation_pending,active,role FROM users WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [tenantId, candidate.user_id],
      );
      const invitation = await tx.one(
        'SELECT accepted_at,revoked_at,expires_at FROM user_invitations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [tenantId, candidate.id],
      );
      if (
        !user?.invitation_pending ||
        user.active ||
        !invitation ||
        invitation.accepted_at ||
        invitation.revoked_at ||
        new Date(invitation.expires_at).getTime() <= Date.now() ||
        user.role === Role.SUPER_ADMIN
      )
        throw new BadRequestException('Invitation is invalid or expired');
      await tx.query(
        'UPDATE users SET password_hash=$3,active=true,invitation_pending=false WHERE tenant_id=$1 AND id=$2',
        [tenantId, candidate.user_id, hash],
      );
      await tx.query(
        'UPDATE user_invitations SET accepted_at=now() WHERE tenant_id=$1 AND id=$2',
        [tenantId, candidate.id],
      );
      await audit(
        tx,
        { tenantId, userId: candidate.user_id },
        'user.invitation_accepted',
        'user',
        candidate.user_id,
      );
    });
    return { organizationSlug: input.organizationSlug };
  }
}
