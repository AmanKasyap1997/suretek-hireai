-- A Super Admin corrects an organization admin's name or email, or sends them a
-- password reset link (deploy/README.md, docs/saas-onboarding.md). The runtime
-- role may change only these columns; who may do it is enforced by the API.
GRANT UPDATE(email,full_name) ON users TO hireai_app;
GRANT UPDATE(admin_email,admin_name) ON platform_organizations TO hireai_app;
