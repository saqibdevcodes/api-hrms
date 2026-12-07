# Deploy api-hrms to Webuzo with Passenger

The GitHub Actions workflow in `.github/workflows/deploy.yml` checks pull requests,
builds and tests pushes to `main`, and deploys successful builds to the VPS over
SSH. It belongs in the **api-hrms GitHub repository root**, alongside package.json.
It can also be started from Actions > CI and deploy to Webuzo > Run workflow.
Manual deployments must select `main`.

## 1. Webuzo settings

Keep these settings from the application screen:

| Setting | Value |
| --- | --- |
| Manager | Passenger |
| Application name | api-hr |
| Deployment domain | api-hr.iriscommunications.cloud |
| Application type | Node.js 22 |
| Application startup file | dist/index.js |
| Deployment environment | Production |
| Port displayed in Webuzo | 30007 |

Use the **complete application path** displayed by Webuzo for `VPS_APP_PATH`.
The screenshot appears to show
`/home/saqib/public_html/api-hr.iriscommunications.cloud`; confirm the end of the
path in the panel because the screenshot truncates it.

Passenger handles the app's port binding and restarts; PM2 and a second Node
service are unnecessary. Do not set `VERCEL=1`: it prevents this app from listening.
The pipeline restarts Passenger by touching `APP_PATH/tmp/restart.txt`.

Official references: [Webuzo Application Manager](https://webuzo.com/docs/enduser-applications/application-manager/),
[Passenger port binding](https://www.phusionpassenger.com/docs/advanced_guides/in_depth/node/reverse_port_binding.html),
[Passenger restart configuration](https://www.phusionpassenger.com/docs/references/config_reference/#passenger_restart_dir).

## 2. Prepare the server once

SSH access must be enabled for the Webuzo account that owns the app (`saqib` in
the screenshot). Deploy as that user. The workflow does not use sudo or root.
The VPS must allow SSH connections from GitHub-hosted runners and outbound HTTPS
to npm and Prisma's download services. Install `curl`, `tar`, and `flock` if absent.

Check Webuzo's Node binary:

```bash
/usr/local/apps/nodejs22/bin/node --version
```

It must be **22.12.0 or newer within Node 22** for Prisma 7. Update Node.js 22
through Webuzo if necessary. See [Prisma system requirements](https://www.prisma.io/docs/orm/v7/reference/system-requirements).

Create a production `.env` directly in the application directory, using the
sanitized `.env.example` as a checklist. Keep existing production values if the
app is already running. The `DATABASE_URL` used by migrations and the separate
`DATABASE_HOST`, `DATABASE_USER`, `DATABASE_PASSWORD`, `DATABASE_NAME` used by the
runtime must refer to the same MySQL database. URL-encode the password in the URL.
The deploy script requires this server file because SSH sessions do not inherit
environment variables configured only inside Webuzo's Passenger process.

```bash
cd /home/saqib/public_html/api-hr.iriscommunications.cloud
chmod 600 .env
mkdir -p tmp uploads
```

Both `tmp/` and any existing `tmp/restart.txt` must be writable by the application
owner. If deployment reports permission denied when touching the restart file,
run these commands as root in the VPS console (confirm the application path):

```bash
cd /home/saqib/public_html/api-hr.iriscommunications.cloud
mkdir -p tmp
chown saqib:saqib tmp
chmod 755 tmp
touch tmp/restart.txt
chown saqib:saqib tmp/restart.txt
chmod 644 tmp/restart.txt
runuser -u saqib -- touch tmp/restart.txt
```

This changes only the restart directory and file, without recursively changing
ownership or permissions of the application. The script checks restart permissions
before preparing a release; a failed rollback restart is reported separately.

Existing `.env` and `uploads/` remain in place across deployments. Webuzo's files,
including `.htaccess`, are preserved. Never upload the local development `.env`.
Ensure the domain has working HTTPS before the first deployment.

Create a dedicated SSH key on your trusted computer:

```bash
ssh-keygen -t ed25519 -C github-api-hrms-deploy -f api-hrms-deploy
```

For unattended use, leave the passphrase empty. Append the contents of
`api-hrms-deploy.pub` to the server user's `~/.ssh/authorized_keys`. Keep that file
at mode 600 and `~/.ssh` at mode 700. Store the private key only as the GitHub
secret below; do not add either key to this repository.

## 3. GitHub configuration

In the api-hrms GitHub repository, create a **production** environment under
Settings > Environments. Restrict its deployment branches to `main`.
Under that environment's secrets and variables, add:

| Type | Name | Value |
| --- | --- | --- |
| Secret | VPS_HOST | Your VPS IP address or SSH hostname |
| Secret | VPS_USER | saqib (the application owner) |
| Secret | VPS_PORT | Your SSH port, usually 22 |
| Secret | VPS_SSH_KEY | Entire contents of the dedicated private key |
| Secret | VPS_KNOWN_HOSTS | Verified SSH known_hosts line(s) for the VPS |
| Secret or variable | VPS_APP_PATH | Full absolute application path from Webuzo; secret takes precedence if both exist |
| Variable | HEALTH_URL | https://api-hr.iriscommunications.cloud/health |

Obtain the known_hosts line on your trusted computer:

```bash
ssh-keyscan -p 22 YOUR_VPS_HOST > vps-known-hosts
ssh-keygen -lf vps-known-hosts
```

Compare the fingerprint with the server host key fingerprint shown through a
trusted VPS console before storing the file contents. `ssh-keyscan` alone does
not authenticate the server. For a custom SSH port, use that port in both this
command and `VPS_PORT`; keep the `[host]:port` format generated by ssh-keyscan.

## 4. Deploy and migrations

Commit the new pipeline files and push to `main` after configuring the environment.
Each run installs the locked dependencies with lifecycle scripts disabled,
generates Prisma explicitly, compiles TypeScript and runs the database-free tests.
CI uses dummy database settings; no production database credentials are required
in GitHub. The PDR parity and employee-company-scope tests depend on the separate
frontend repository; the attendance-policy test uses a live database. These are
excluded from CI.

Only `dist/`, `package.json`, `package-lock.json`, `prisma/`, and
`prisma.config.ts` are packaged. Dependencies are installed for Linux on the VPS;
Windows node_modules are never uploaded. The server deliberately retains dev
dependencies so the locked Prisma CLI remains available for generation/migrations.

Releases are prepared privately under `~/.api-hrms-deploy/releases/`. Once ready,
the script switches `APP_PATH/dist` to a symlink to the new compiled output and
requests a Passenger restart. Each release resolves its own node_modules.
The existing output is backed up on the first deployment. The health endpoint
must return the new Git commit; a response from an old worker does not count.
Failed activation restores the previous output and requests another restart.
First deployments have no previous output if the application has never been built.
This is not a guarantee of zero downtime.

Normal pushes **do not run database migrations**. For a reviewed schema change,
back up MySQL, then run the workflow manually on `main` with **run_migrations**
checked. It runs `prisma migrate deploy` before activation; it never runs
`migrate dev`, `db push`, or seed scripts. Existing databases must have a correct
Prisma migration baseline before enabling this option. Migrations are not reversed
when code rolls back, so deploy backward-compatible migrations.

Old releases and upload archives are retained for recovery. Monitor disk space
and remove obsolete releases manually only after checking the target of
`readlink -f APP_PATH/dist`. The current release and any release needed for
rollback must remain.

## Credential cleanup before publishing

This repository already tracks `.env`; adding it to `.gitignore` does not untrack
it. The workflow discards that file in CI and excludes it from deployment archives.
Before publishing these changes, run `git rm --cached .env` and commit that removal
to keep the local file while removing it from future checkouts. Rotate credentials
that were committed, including values formerly present in `.env.example`; removing
them in a new commit does not remove them from repository history.
