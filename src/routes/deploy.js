// Software deployment, patch management and scripting — the three modules that push
// work to a machine.
//
// All three share one shape: an operator creates an intent (a deployment, a patch
// rollout, a script run), the intent is expanded to concrete per-machine rows at
// creation time, and each row's lifecycle is driven by a job the agent claims. The
// expansion is done up front and frozen on purpose: if a group gains a machine
// mid-rollout, that machine does not silently join a deployment that was approved
// against a different membership picture. Re-running the expansion is an explicit
// operator action.

import { createHash, randomBytes } from 'node:crypto';
import { statSync, mkdirSync, createWriteStream, createReadStream, renameSync, rmSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { db, nowIso, insertReturning } from '../db.js';
import { audit, can } from '../auth.js';
import { sendJson, sendError, readBody } from '../http.js';

const STORAGE_DIR = resolve(process.env.UEM_STORAGE_DIR || join(process.cwd(), 'storage', 'packages'));
const MAX_UPLOAD = 512 * 1024 * 1024; // 512MB: the ceiling for an MSI/EXE bundle
const MAX_TARGETS = 20000;

// What may be uploaded. The agent downloads the package and executes it, so this list
// is a security boundary, not a convenience: anything outside it never reaches disk.
//
// .cmd and .bat are deliberately absent. agent/agent.mjs runs them as
// `cmd.exe /c <file> <args>`, which re-parses everything after the file as a command
// line — so x-package-silent-args ("& calc") became command injection, and the
// package path reached fleet-wide execution while the script path did not. Every
// remaining extension is invoked with a true argv, so an argument stays an argument.
const ALLOWED_PACKAGE_EXT = new Set(['.msi', '.msix', '.exe', '.zip', '.ps1']);

export function registerDeploymentRoutes(r) {
  // ---- packages ----------------------------------------------------------

  r.get('/api/packages', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const items = await db.all('SELECT * FROM packages ORDER BY created_at DESC LIMIT $1 OFFSET $2', [limit, offset]);
    const total = await db.get('SELECT COUNT(*) AS n FROM packages');
    sendJson(res, 200, { items, total: Number(total?.n || 0), limit, offset });
  });

  r.get('/api/packages/:id', async ({ res, params }) => {
    const p = await db.get('SELECT * FROM packages WHERE id = $1', [params.id]);
    if (!p) return sendError(res, 404, 'package not found');
    sendJson(res, 200, {
      package: p,
      deployments: await db.all(
        `SELECT d.*, (SELECT COUNT(*) FROM deployment_targets t WHERE t.deployment_id = d.id) AS target_count,
                (SELECT COUNT(*) FROM deployment_targets t WHERE t.deployment_id = d.id AND t.status = 'success') AS success_count
           FROM deployments d WHERE d.package_id = $1 ORDER BY d.created_at DESC`,
        [params.id]
      ),
    });
  });

  // Raw upload, streaming to disk. The SHA-256 is computed while streaming rather
  // than read back afterwards, so a 400MB installer is hashed once, not twice, and
  // the digest is what the agent verifies against before executing anything.
  r.post('/api/packages', async ({ req, res, user }) => {
    const name = String(req.headers['x-package-name'] || '').trim();
    const filename = String(req.headers['x-package-filename'] || '').trim();
    if (!name || !filename) return sendError(res, 400, 'x-package-name and x-package-filename headers are required');
    if (!/^[\w.\- ]{1,120}$/.test(filename)) return sendError(res, 400, 'invalid package filename');
    // Extension allowlist. The character pattern above only keeps the name safe to
    // store; it says nothing about what may be uploaded, so a .bat, .vbs, .js, .hta or
    // .jar was accepted and the agent then executes the download. `docs/PLAN.md` claimed
    // this list existed — it did not, and nothing tested it. The list is the documented
    // one: installers, archives, and scripts, which are the formats the agent's
    // runInstall knows how to launch.
    const ext = filename.slice(filename.lastIndexOf('.')).toLowerCase();
    if (!ALLOWED_PACKAGE_EXT.has(ext)) {
      return sendError(res, 400, `unsupported package type "${ext}"; allowed: ${[...ALLOWED_PACKAGE_EXT].join(' ')}`);
    }

    const declared = Number(req.headers['content-length'] || 0);
    if (declared > MAX_UPLOAD) return sendError(res, 413, 'package exceeds the 512MB limit');

    mkdirSync(STORAGE_DIR, { recursive: true });
    // Name the stored file after its own content digest, not after the upload time.
    // The digest is known before the file is written, so the download route can
    // reconstruct the exact same path from the DB row alone — no second column to
    // keep in sync, and an identical re-upload overwrites its own copy.
    const provisional = join(STORAGE_DIR, `upload-${randomBytes(8).toString('hex')}.part`);
    if (!resolve(provisional).startsWith(STORAGE_DIR + sep)) return sendError(res, 400, 'invalid package path');

    const declaredArgs = req.headers['x-package-args'];
    const silentArgs = req.headers['x-package-silent-args'];

    let bytes = 0;
    let tooBig = false;
    const hash = createHash('sha256');
    const out = createWriteStream(provisional);
    try {
      await new Promise((ok, fail) => {
        req.on('data', (c) => {
          bytes += c.length;
          if (bytes > MAX_UPLOAD) {
            tooBig = true;
            req.destroy();
            fail(Object.assign(new Error('package exceeds the 512MB limit'), { status: 413 }));
            return;
          }
          hash.update(c);
        });
        req.on('error', fail);
        out.on('error', fail);
        out.on('finish', ok);
        req.pipe(out);
      });
    } catch (e) {
      try { out.destroy(); } catch { /* already closed */ }
      if (tooBig) return sendError(res, 413, 'package exceeds the 512MB limit');
      throw e;
    }
    if (bytes === 0) {
      try { rmSync(provisional, { force: true }); } catch { /* best effort */ }
      return sendError(res, 400, 'empty upload');
    }

    const sha256 = hash.digest('hex');
    const size = statSync(provisional).size;
    const finalPath = join(STORAGE_DIR, sha256);
    // renameSync is atomic within a volume, so a download started by another request
    // either sees no file or sees the complete one.
    renameSync(provisional, finalPath);

    const existing = await db.get('SELECT id, name FROM packages WHERE sha256 = $1', [sha256]);
    if (existing)
      return sendJson(res, 200, { ...existing, deduplicated: true, message: 'identical package already uploaded' });

    const ins = await db.run(
      insertReturning(
        `INSERT INTO packages (name, filename, size_bytes, sha256, args, silent_args, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`
      ),
      [name, filename, size, sha256, declaredArgs ?? null, silentArgs ?? null, user?.id ?? null, nowIso()]
    );
    await audit(user, 'package.upload', name, { filename, size, sha256 }, null);
    sendJson(res, 201, await db.get('SELECT * FROM packages WHERE id = $1', [ins.lastID]));
  });

  r.delete('/api/packages/:id', async ({ res, user, params }) => {
    const p = await db.get('SELECT * FROM packages WHERE id = $1', [params.id]);
    if (!p) return sendError(res, 404, 'package not found');
    const active = await db.get(
      `SELECT COUNT(*) AS n FROM deployment_targets t JOIN deployments d ON d.id = t.deployment_id
        WHERE d.package_id = $1 AND t.status IN ('pending','installing')`,
      [params.id]
    );
    if (Number(active?.n || 0) > 0)
      return sendError(res, 409, 'cannot delete a package with deployments still in flight');
    await db.run('DELETE FROM packages WHERE id = $1', [params.id]);
    await audit(user, 'package.delete', params.id, { name: p.name }, null);
    sendJson(res, 200, { ok: true });
  });

  // ---- deployments -------------------------------------------------------

  r.get('/api/deployments', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const items = await db.all(
      `SELECT d.*, p.name AS package_name, p.filename,
              (SELECT COUNT(*) FROM deployment_targets t WHERE t.deployment_id = d.id) AS target_count,
              (SELECT COUNT(*) FROM deployment_targets t WHERE t.deployment_id = d.id AND t.status = 'success') AS success_count,
              (SELECT COUNT(*) FROM deployment_targets t WHERE t.deployment_id = d.id AND t.status = 'failed') AS failed_count,
              (SELECT COUNT(*) FROM deployment_targets t WHERE t.deployment_id = d.id AND t.status = 'pending') AS pending_count
         FROM deployments d JOIN packages p ON p.id = d.package_id
        ORDER BY d.created_at DESC LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const total = await db.get('SELECT COUNT(*) AS n FROM deployments');
    sendJson(res, 200, { items, total: Number(total?.n || 0), limit, offset });
  });

  r.get('/api/deployments/:id', async ({ res, params, query }) => {
    const d = await db.get(
      `SELECT d.*, p.name AS package_name, p.filename, p.sha256
         FROM deployments d JOIN packages p ON p.id = d.package_id WHERE d.id = $1`,
      [params.id]
    );
    if (!d) return sendError(res, 404, 'deployment not found');
    const status = query.get('status');
    const limit = Math.min(Number(query.get('limit')) || 200, 2000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    sendJson(res, 200, {
      deployment: d,
      items: await db.all(
        `SELECT t.*, c.hostname, c.os
           FROM deployment_targets t JOIN computers c ON c.id = t.computer_id
          WHERE t.deployment_id = $1${status ? ' AND t.status = $4' : ''}
          ORDER BY t.status, c.hostname LIMIT $2 OFFSET $3`,
        status ? [params.id, limit, offset, status] : [params.id, limit, offset]
      ),
    });
  });

  r.post('/api/deployments', async ({ req, res, user }) => {
    // Execution is separated from authoring, exactly as ROLE_RULES separates
    // POST /api/scripts (operator) from POST /api/scripts/:id/run (admin). The role
    // table cannot express this on its own: /api/deployments is both "write a
    // deployment record" and "make N machines run this now", and the second half is
    // the one that executes.
    if (!can(user, 'admin')) return sendError(res, 403, 'deploying to machines requires the admin role');
    const b = await readBody(req);
    const pkg = await db.get('SELECT * FROM packages WHERE id = $1', [b?.packageId]);
    if (!pkg) return sendError(res, 400, 'packageId does not exist');
    const scopeType = b?.scopeType || 'computer';
    if (!['computer', 'dynamic_group', 'all'].includes(scopeType))
      return sendError(res, 400, 'scopeType must be computer, dynamic_group or all');

    const targets = await resolveTargets(scopeType, b?.scopeId);
    if (targets.length === 0)
      return sendError(res, 400, 'scope resolves to zero machines; nothing to deploy');
    if (targets.length > MAX_TARGETS)
      return sendError(res, 400, `scope resolves to ${targets.length} machines, above the ${MAX_TARGETS} limit`);

    const silent = b?.silent !== false;
    const remoteName = `pkg-${pkg.id}-${pkg.filename}`;
    const result = await db.tx(async (t) => {
      const dep = await t.run(
        insertReturning(
          `INSERT INTO deployments (package_id, name, scope_type, scope_id, created_by, created_at)
           VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`
        ),
        [pkg.id, b.name ?? pkg.name, scopeType, b.scopeId ?? null, user?.id ?? null, nowIso()]
      );
      const ts = nowIso();
      // Ascending computer_id in the insert order: concurrent deployments over
      // overlapping scopes otherwise take the same rows in opposite orders.
      for (const id of targets) {
        await t.run(
          `INSERT INTO deployment_targets (deployment_id, computer_id, status)
           VALUES ($1,$2,'pending')`,
          [dep.lastID, id]
        );
        await t.run(
          `INSERT INTO job_queue (computer_id, kind, payload, state, attempts, max_attempts, created_at, run_after)
           VALUES ($1,'install',$2,'pending',0,2,$3,$3)`,
          [id, JSON.stringify({
            deploymentId: dep.lastID,
            packageId: pkg.id,
            filename: pkg.filename,
            remotePath: remoteName,
            url: `/api/agent/packages/${pkg.id}/file`,
            sha256: pkg.sha256,
            silent,
            silentArgs: pkg.silent_args ?? pkg.args ?? '',
          }), ts]
        );
      }
      return dep.lastID;
    });

    await audit(user, 'deployment.create', String(result), { packageId: pkg.id, targets: targets.length, scopeType }, null);
    sendJson(res, 201, { id: result, targetCount: targets.length });
  });

  // Served under /api/agent/ so the machine's own credential authenticates it.
  //
  // This used to live at GET /api/packages/:id/file, where it was unreachable: the
  // gate in server.js rejects any /api/ request carrying no *user* session, and an
  // agent only ever has a machine credential. Every install job therefore died on its
  // download with a 401, fleet-wide, while the deployment sat at 'pending'. The payload
  // URL is built in queueInstall below.
  r.get('/api/agent/packages/:id/file', async ({ agent, res, params }) => {
    // Scoped to the deployments addressed to the machine asking. Without this any
    // enrolled agent could download any package in the fleet by id.
    // Only the `install` job kind carries this URL; patch rollouts reference a KB, not
    // a package, so deployment_targets is the complete set of legitimate requesters.
    const permitted = await db.get(
      `SELECT 1 AS ok FROM deployment_targets t
         JOIN deployments d ON d.id = t.deployment_id
        WHERE t.computer_id = $1 AND d.package_id = $2
        LIMIT 1`,
      [agent?.computerId, params.id]
    );
    if (!permitted) return sendError(res, 403, 'no deployment of this package targets this machine');
    const pkg = await db.get('SELECT id, filename, sha256 FROM packages WHERE id = $1', [params.id]);
    if (!pkg) return sendError(res, 404, 'package not found');
    // Stored name is the content digest — see the upload route. Deriving it from the
    // sha256 column means a row edited by any other path cannot redirect the download
    // to a path outside the storage root.
    const full = resolve(STORAGE_DIR, safeName(pkg.sha256));
    if (!full.startsWith(STORAGE_DIR + sep)) return sendError(res, 400, 'invalid path');
    let st;
    try {
      st = statSync(full);
    } catch {
      return sendError(res, 404, 'package file missing from storage');
    }
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-length': st.size,
      'content-disposition': `attachment; filename="${safeName(pkg.filename)}"`,
      'x-content-sha256': pkg.sha256,
    });
    createReadStream(full).pipe(res);
  });

  // ---- patches -----------------------------------------------------------

  r.get('/api/patches', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const items = await db.all(
      `SELECT p.*,
              (SELECT COUNT(*) FROM patch_targets t WHERE t.patch_id = p.id) AS target_count,
              (SELECT COUNT(*) FROM patch_targets t WHERE t.patch_id = p.id AND t.status = 'installed') AS installed_count,
              (SELECT COUNT(*) FROM patch_targets t WHERE t.patch_id = p.id AND t.status = 'failed') AS failed_count
         FROM patches p ORDER BY p.released_at DESC, p.kb LIMIT $1 OFFSET $2`,
      [limit, offset]
    );
    const total = await db.get('SELECT COUNT(*) AS n FROM patches');
    sendJson(res, 200, { items, total: Number(total?.n || 0), limit, offset });
  });

  r.post('/api/patches', async ({ req, res, user }) => {
    const b = await readBody(req);
    const kb = String(b?.kb || '').trim();
    if (!kb) return sendError(res, 400, 'kb required');
    if (await db.get('SELECT id FROM patches WHERE kb = $1', [kb]))
      return sendError(res, 409, 'that KB is already tracked');
    if (!['critical', 'high', 'medium', 'low'].includes(b?.severity || 'medium'))
      return sendError(res, 400, 'severity must be critical, high, medium or low');
    const ins = await db.run(
      insertReturning(
        `INSERT INTO patches (kb, title, severity, reboot, approved, released_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`
      ),
      [kb, b.title ?? null, b.severity || 'medium', b.reboot === false ? 0 : 1,
       b.approved ? 1 : 0, b.releasedAt ?? nowIso(), nowIso()]
    );
    await audit(user, 'patch.create', kb, null, null);
    sendJson(res, 201, await db.get('SELECT * FROM patches WHERE id = $1', [ins.lastID]));
  });

  // Roll a patch out. Approved-gate: an unapproved patch is rejected unless the
  // caller explicitly passes overrideApproved, which is itself audited. This is the
  // only place a rollout can be started, so it is the only place the gate needs to be.
  r.post('/api/patches/:id/deploy', async ({ req, res, user, params }) => {
    // Same separation as POST /api/deployments: a patch rollout reboots and patches
    // real machines. Operator may author the patch; admin starts the rollout.
    if (!can(user, 'admin')) return sendError(res, 403, 'deploying a patch requires the admin role');
    const b = await readBody(req);
    const patch = await db.get('SELECT * FROM patches WHERE id = $1', [params.id]);
    if (!patch) return sendError(res, 404, 'patch not found');
    if (!patch.approved && !b?.overrideApproved)
      return sendError(res, 409, 'patch is not approved for deployment; pass overrideApproved to force');

    const scopeType = b?.scopeType || 'dynamic_group';
    const targets = await resolveTargets(scopeType, b?.scopeId);
    if (!targets.length) return sendError(res, 400, 'scope resolves to zero machines');

    const ts = nowIso();
    const result = await db.tx(async (t) => {
      for (const id of targets) {
        // Re-targeting an already-targeted machine must reset the row, not collide
        // on the (patch, computer) unique key.
        await t.run(
          `INSERT INTO patch_targets (patch_id, computer_id, status) VALUES ($1,$2,'pending')
           ON CONFLICT (patch_id, computer_id) DO UPDATE SET status = 'pending', result = NULL, applied_at = NULL`,
          [params.id, id]
        );
        await t.run(
          `INSERT INTO job_queue (computer_id, kind, payload, state, attempts, max_attempts, created_at, run_after)
           VALUES ($1,'patch',$2,'pending',0,2,$3,$3)`,
          [id, JSON.stringify({ patchId: Number(params.id), kb: patch.kb, title: patch.title, reboot: !!patch.reboot }), ts]
        );
      }
      return targets.length;
    });
    await audit(user, 'patch.deploy', patch.kb, { targets: targets.length, overrideApproved: !!b?.overrideApproved }, null);
    sendJson(res, 201, { patchId: Number(params.id), targetCount: result });
  });

  // Approve or withdraw a patch. Approval was settable only at creation, so a patch
  // added to the catalog for review could never be approved afterwards -- the deploy
  // gate reads `approved` and the only way to move it was overrideApproved, which is a
  // per-deploy escape hatch, not approval. For a patch management module, "add it,
  // review it, then approve it" is the whole workflow, and it was missing.
  r.patch('/api/patches/:id', async ({ req, res, user, params }) => {
    const b = await readBody(req);
    const patch = await db.get('SELECT id, kb, approved FROM patches WHERE id = $1', [params.id]);
    if (!patch) return sendError(res, 404, 'patch not found');
    if (b?.approved === undefined) return sendError(res, 400, 'approved must be a boolean');
    const approved = b.approved ? 1 : 0;
    if (Number(patch.approved) === approved) {
      // Not an error, and not a spurious audit row: the state already matches.
      return sendJson(res, 200, { id: Number(patch.id), kb: patch.kb, approved });
    }
    await db.run('UPDATE patches SET approved = $1 WHERE id = $2', [approved, params.id]);
    await audit(user, approved ? 'patch.approve' : 'patch.withdraw', patch.kb, null, null);
    sendJson(res, 200, { id: Number(patch.id), kb: patch.kb, approved });
  });

  // Declared in ROLE_RULES since the first pass but never implemented -- the same gap
  // that hid PATCH/DELETE /api/scripts/:id until scripts/audit-role-rules.mjs checked
  // the declared rules against the registered routes. This one had no dead console
  // button behind it, so nothing in the UI ever reached for it and it stayed invisible.
  //
  // patch_targets cascades on delete (migration 0001), so the target rows would go with
  // it -- which is why an installed patch is refused rather than deleted. Once a patch
  // has installed on a machine, those rows ARE the record of what the fleet received;
  // cascading them away would leave no way to answer "did this machine get this KB?".
  // An unapproved catalogue entry with no installs is safe to remove.
  r.delete('/api/patches/:id', async ({ req, res, user, params }) => {
    const patch = await db.get('SELECT id, kb, approved FROM patches WHERE id = $1', [params.id]);
    if (!patch) return sendError(res, 404, 'patch not found');

    const installs = Number(
      (await db.get(`SELECT COUNT(*) AS n FROM patch_targets
                      WHERE patch_id = $1 AND status IN ('installed','reboot_pending')`, [params.id]))?.n || 0
    );
    if (installs > 0) {
      return sendError(res, 409,
        `this patch is installed on ${installs} machine${installs === 1 ? '' : 's'}; `
        + 'delete is refused so the rollout history stays readable — withdraw it instead');
    }

    // An approved patch has been dispatched; deleting it would silently retract the
    // approval that is already in the audit trail.
    if (Number(patch.approved) === 1) {
      return sendError(res, 409,
        'this patch is approved and may already have been dispatched; withdraw it before deleting');
    }

    await db.run('DELETE FROM patches WHERE id = $1', [params.id]);
    await audit(user, 'patch.delete', patch.kb, null, null);
    sendJson(res, 200, { ok: true, deleted: Number(patch.id) });
  });

  r.get('/api/patches/:id', async ({ res, params, query }) => {
    const patch = await db.get('SELECT * FROM patches WHERE id = $1', [params.id]);
    if (!patch) return sendError(res, 404, 'patch not found');
    const limit = Math.min(Number(query.get('limit')) || 200, 2000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    sendJson(res, 200, {
      patch,
      items: await db.all(
        `SELECT t.*, c.hostname, c.os_build
           FROM patch_targets t JOIN computers c ON c.id = t.computer_id
          WHERE t.patch_id = $1 ORDER BY t.status, c.hostname LIMIT $2 OFFSET $3`,
        [params.id, limit, offset]
      ),
    });
  });

  // Edit and delete. Both were declared in ROLE_RULES and both were wired to console
  // buttons (public/app.js "delete" on the scripts page), but neither route existed --
  // so the button always answered 405 Method Not Allowed, before the role gate could
  // even run. Declaring a rule is not implementing the route behind it.
  //
  // Delete is refused once the script has been run, because script_runs is the audit
  // trail for what actually executed on the fleet. Removing the script would leave rows
  // naming something that no longer exists, with no way to see what it contained.
  r.patch('/api/scripts/:id', async ({ req, res, user, params }) => {
    const b = await readBody(req);
    const script = await db.get('SELECT id, name, kind FROM scripts WHERE id = $1', [params.id]);
    if (!script) return sendError(res, 404, 'script not found');

    const sets = [];
    const vals = [];
    const push = (col, v) => { sets.push(`${col} = $${vals.push(v)}`); };

    if (b?.name !== undefined) {
      const name = String(b.name).trim();
      if (!name) return sendError(res, 400, 'name cannot be empty');
      push('name', name);
    }
    if (b?.content !== undefined) {
      const content = String(b.content);
      if (!content.trim()) return sendError(res, 400, 'content cannot be empty');
      if (content.length > 256 * 1024) return sendError(res, 400, 'script exceeds 256KB');
      push('content', content);
    }
    if (b?.kind !== undefined) {
      if (!['powershell', 'cmd', 'batch'].includes(b.kind))
        return sendError(res, 400, 'kind must be powershell, cmd or batch');
      push('kind', b.kind);
    }
    if (b?.timeoutSeconds !== undefined) {
      const t = Number(b.timeoutSeconds);
      if (!Number.isFinite(t) || t <= 0) return sendError(res, 400, 'timeoutSeconds must be positive');
      push('timeout_s', Math.min(Math.floor(t), 3600));
    }
    if (!sets.length) return sendError(res, 400, 'nothing to update');

    await db.run(`UPDATE scripts SET ${sets.join(', ')} WHERE id = $${vals.push(params.id)}`, vals);
    await audit(user, 'script.update', String(script.name), { fields: sets.length }, null);
    sendJson(res, 200, await db.get('SELECT * FROM scripts WHERE id = $1', [params.id]));
  });

  r.delete('/api/scripts/:id', async ({ req, res, user, params }) => {
    const script = await db.get('SELECT id, name FROM scripts WHERE id = $1', [params.id]);
    if (!script) return sendError(res, 404, 'script not found');
    const runs = Number((await db.get('SELECT COUNT(*) AS n FROM script_runs WHERE script_id = $1', [params.id]))?.n || 0);
    if (runs > 0) {
      return sendError(res, 409, `this script has ${runs} recorded run${runs === 1 ? '' : 's'}; delete is refused so the execution history stays readable`);
    }
    await db.run('DELETE FROM scripts WHERE id = $1', [params.id]);
    await audit(user, 'script.delete', String(script.name), null, null);
    sendJson(res, 200, { ok: true, deleted: Number(script.id) });
  });

  // ---- scripts -----------------------------------------------------------

  r.get('/api/scripts', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    // content is deliberately absent. SELECT * here handed every script's full source
    // to any session that could open the list, and the console never reads it from
    // there -- the list only draws name/kind/timeout_s (app.js), and the editor loads
    // the body from GET /api/scripts/:id. The payload grows with every script saved,
    // so this was the largest response in the console for no reader.
    const items = await db.all(
      'SELECT id, name, kind, timeout_s, created_by, created_at FROM scripts ORDER BY created_at DESC LIMIT $1 OFFSET $2',
      [limit, offset]
    );
    const total = await db.get('SELECT COUNT(*) AS n FROM scripts');
    sendJson(res, 200, { items, total: Number(total?.n || 0), limit, offset });
  });

  r.post('/api/scripts', async ({ req, res, user }) => {
    const b = await readBody(req);
    const name = String(b?.name || '').trim();
    const content = String(b?.content || '');
    if (!name) return sendError(res, 400, 'name required');
    if (!content.trim()) return sendError(res, 400, 'content required');
    if (content.length > 256 * 1024) return sendError(res, 400, 'script exceeds 256KB');
    if (!['powershell', 'cmd', 'batch'].includes(b?.kind || 'powershell'))
      return sendError(res, 400, 'kind must be powershell, cmd or batch');
    const ins = await db.run(
      insertReturning(
        `INSERT INTO scripts (name, kind, content, timeout_s, created_by, created_at)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`
      ),
      [name, b.kind || 'powershell', content, Math.min(Number(b.timeoutSeconds) || 300, 3600), user?.id ?? null, nowIso()]
    );
    await audit(user, 'script.create', name, null, null);
    sendJson(res, 201, await db.get('SELECT * FROM scripts WHERE id = $1', [ins.lastID]));
  });

  r.get('/api/scripts/:id', async ({ res, params }) => {
    const s = await db.get('SELECT * FROM scripts WHERE id = $1', [params.id]);
    if (!s) return sendError(res, 404, 'script not found');
    sendJson(res, 200, {
      script: s,
      recentRuns: await db.all(
        `SELECT r.*, c.hostname FROM script_runs r JOIN computers c ON c.id = r.computer_id
          WHERE r.script_id = $1 ORDER BY r.id DESC LIMIT 50`,
        [params.id]
      ),
    });
  });

  // Run a script against a scope. This is the highest-privilege operation in the
  // console, so it is admin-only, fully audited, and returns the run ids up front so
  // the operator has a handle on the result before the jobs have run.
  r.post('/api/scripts/:id/run', async ({ req, res, user, params }) => {
    if (!user || user.role !== 'admin')
      return sendError(res, 403, 'running scripts requires the admin role');
    const script = await db.get('SELECT * FROM scripts WHERE id = $1', [params.id]);
    if (!script) return sendError(res, 404, 'script not found');
    const b = await readBody(req);
    const scopeType = b?.scopeType || 'computer';
    const targets = await resolveTargets(scopeType, b?.scopeId);
    if (!targets.length) return sendError(res, 400, 'scope resolves to zero machines');

    const ts = nowIso();
    const runIds = await db.tx(async (t) => {
      const ids = [];
      for (const id of targets) {
        const run = await t.run(
          insertReturning(
            `INSERT INTO script_runs (script_id, computer_id, status) VALUES ($1,$2,'pending') RETURNING id`
          ),
          [params.id, id]
        );
        ids.push(run.lastID);
        await t.run(
          `INSERT INTO job_queue (computer_id, kind, payload, state, attempts, max_attempts, created_at, run_after)
           VALUES ($1,'script',$2,'pending',0,1,$3,$3)`,
          [id, JSON.stringify({
            runId: run.lastID, scriptId: Number(params.id), name: script.name,
            kind: script.kind, content: script.content, timeoutSeconds: script.timeout_s,
          }), ts]
        );
      }
      return ids;
    });
    await audit(user, 'script.run', script.name, { scopeType, targets: targets.length, runIds }, null);
    sendJson(res, 201, { runIds, targetCount: targets.length });
  });

  r.get('/api/script-runs', async ({ res, query }) => {
    const limit = Math.min(Number(query.get('limit')) || 100, 1000);
    const offset = Math.max(Number(query.get('offset')) || 0, 0);
    const where = [];
    const params = [];
    if (query.get('status')) { params.push(query.get('status')); where.push(`status = $${params.length}`); }
    if (query.get('scriptId')) { params.push(query.get('scriptId')); where.push(`script_id = $${params.length}`); }
    if (query.get('computerId')) { params.push(query.get('computerId')); where.push(`computer_id = $${params.length}`); }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    sendJson(res, 200, {
      items: await db.all(
        `SELECT r.*, c.hostname, s.name AS script_name FROM script_runs r
           JOIN computers c ON c.id = r.computer_id JOIN scripts s ON s.id = r.script_id
          ${clause} ORDER BY r.id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      total: Number((await db.get(`SELECT COUNT(*) AS n FROM script_runs ${clause}`, params))?.n || 0),
      limit,
      offset,
    });
  });

  r.get('/api/script-runs/:id', async ({ res, params }) => {
    const row = await db.get(
      `SELECT r.*, c.hostname, s.name AS script_name, s.kind, s.content
         FROM script_runs r JOIN computers c ON c.id = r.computer_id JOIN scripts s ON s.id = r.script_id
        WHERE r.id = $1`,
      [params.id]
    );
    if (!row) return sendError(res, 404, 'run not found');
    sendJson(res, 200, row);
  });
}

// ---- shared helpers ------------------------------------------------------

// Expand a scope to concrete machine ids. Frozen at creation time so a rollout does
// not change shape underneath the operator.
export async function resolveTargets(scopeType, scopeId) {
  if (scopeType === 'all')
    return (await db.all('SELECT id FROM computers WHERE decommissioned_at IS NULL ORDER BY id')).map((r) => Number(r.id));
  if (scopeType === 'computer') {
    const c = await db.get('SELECT id FROM computers WHERE id = $1 AND decommissioned_at IS NULL', [scopeId]);
    return c ? [Number(c.id)] : [];
  }
  if (scopeType === 'dynamic_group') {
    const members = await db.all(
      'SELECT computer_id FROM dynamic_group_members WHERE group_id = $1 ORDER BY computer_id',
      [scopeId]
    );
    return members.map((m) => Number(m.computer_id));
  }
  return [];
}

function safeName(name) {
  return String(name).replace(/[^\w.\-]/g, '_');
}
