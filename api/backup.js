import { validSession, sameOrigin, secretsEqual } from '../server/auth.js';
import { readState, getMembership, listMembers, listPushSubscriptions, deletePushSubscription, insertBackupRecord, updateBackupOffSiteStatus, listBackupRecords, getBackupRecord, pruneBackups, pruneRequestMetrics, pruneExpiredCredentials, recordReadinessSnapshot, pruneReadinessHistory } from '../server/db.js';
import { backupsConfigured, encryptBackup, decryptBackup } from '../server/backupCrypto.js';
import { configured as offSiteConfigured, uploadBackupCopy, downloadBackupCopy, deleteBackupCopy } from '../server/backupBlobStore.js';
import { stateSchema, backupSchema } from '../shared/schema.js';
import { beginRequest, logFailure, logIssue, metricsRetentionDays, readinessRetentionDays, observe } from '../server/observability.js';
import { computeReadiness } from '../shared/readiness.js';
import { todayLocal } from '../shared/reminders.js';
import { appUrl, backupFailureEmail, emailConfigured, sendEmail } from '../server/email.js';
import { broadcast, pushConfigured } from '../server/push.js';
import { dailyDigest } from '../shared/digest.js';

const retainCount = 30;

// Vercel Cron always calls this path with GET, adding this header automatically once
// CRON_SECRET is configured as an environment variable. See README for setup.
export function isCronRequest(req) {
  const secret = process.env.CRON_SECRET;
  const header = req?.headers?.authorization;
  return Boolean(secret) && typeof header === 'string' && secretsEqual(header, `Bearer ${secret}`);
}

// Tells every owner that the daily backup failed, so a silent failure doesn't wait for someone to
// open Household settings. Best effort: a failed notice never changes the cron's own result.
async function notifyOwnersOfFailure(request, req, repository, mailer) {
  if (!mailer.configured() || !repository.listMembers) return;
  try {
    const owners = (await repository.listMembers()).filter(member => member.role === 'owner');
    const message = backupFailureEmail({url: appUrl(req)});
    await Promise.all(owners.map(owner => mailer.send({to: owner.email, ...message})));
  } catch (error) { logIssue(request, '/api/backup', 'backup_failure_email_failure', error); }
}

export function createHandler(
  repository = {readState, getMembership, listMembers, listPushSubscriptions, deletePushSubscription, insertBackupRecord, updateBackupOffSiteStatus, listBackupRecords, getBackupRecord, pruneBackups, pruneRequestMetrics, pruneExpiredCredentials, recordReadinessSnapshot, pruneReadinessHistory},
  authenticate = validSession,
  offSite = {configured: offSiteConfigured, upload: uploadBackupCopy, download: downloadBackupCopy, remove: deleteBackupCopy},
  mailer = {configured: emailConfigured, send: sendEmail},
  push = {configured: pushConfigured, broadcast},
) {
  return async function handler(req, res) {
    const request = beginRequest(req, res);
    res.setHeader('Cache-Control', 'no-store');

    if (req.method === 'GET' && isCronRequest(req)) {
      try {
        let state;
        try { ({data: state} = await repository.readState()); }
        catch (error) { await repository.insertBackupRecord({status: 'failed', error: error.message}).catch(() => {}); throw error; }
        const plaintext = JSON.stringify(state);
        const {iv, ciphertext, authTag, checksum} = encryptBackup(plaintext);
        const backupId = await repository.insertBackupRecord({
          status: 'success', checksum, sizeBytes: ciphertext.length,
          inventoryCount: state.inventory.length, shoppingCount: state.shoppingList.length,
          applianceCount: state.appliances.length, hasPlan: state.plan !== null,
          iv, authTag, ciphertext,
        });
        // A failed off-site copy never fails the backup itself: the Postgres copy the cron
        // exists for is already safely written by this point.
        let offSiteStatus = 'skipped';
        if (offSite.configured()) {
          try { await offSite.upload(backupId, {iv, ciphertext, authTag, checksum}); offSiteStatus = 'success'; }
          catch (error) { offSiteStatus = 'failed'; logIssue(request, '/api/backup', 'off_site_copy_failure', error); }
        }
        try { await repository.updateBackupOffSiteStatus(backupId, {status: offSiteStatus, error: offSiteStatus === 'failed' ? 'Off-site copy failed; the Postgres copy is unaffected.' : null}); }
        catch (error) { logIssue(request, '/api/backup', 'off_site_status_write_failure', error); }

        const prunedIds = await repository.pruneBackups(1, retainCount);
        if (offSite.configured() && prunedIds.length > 0) {
          await Promise.allSettled(prunedIds.map(id => offSite.remove(id))).then(results => {
            for (const result of results) if (result.status === 'rejected') logIssue(request, '/api/backup', 'off_site_prune_failure', result.reason);
          });
        }
        // The daily cron doubles as the maintenance run for request metrics, so operational
        // history stays bounded without a second scheduled job (Vercel Hobby allows one).
        let metricsPruned = true;
        try { await repository.pruneRequestMetrics(metricsRetentionDays()); }
        catch (error) { metricsPruned = false; logIssue(request, '/api/backup', 'metrics_prune_failure', error); }
        // Expired reset links and invitations are cleared out by the same run.
        let credentialsPruned = true;
        try { await repository.pruneExpiredCredentials(); }
        catch (error) { credentialsPruned = false; logIssue(request, '/api/backup', 'credential_prune_failure', error); }
        // The same run records the day's readiness snapshot, for the same reason: the Hobby plan
        // allows one scheduled run a day, so this is the only cron there is. A snapshot failure
        // must never fail the backup the cron exists for, so it is logged and reported instead.
        let readinessRecorded = true;
        try {
          const stats = computeReadiness(state, state.settings);
          await repository.recordReadinessSnapshot({
            day: todayLocal(),
            waterDays: stats.waterDays, foodDays: stats.foodDays, powerDays: stats.powerDays,
            fuelHours: stats.totalFuelHours, itemCount: state.inventory.length,
            lowStock: stats.lowStock, expired: stats.expired,
          });
          await repository.pruneReadinessHistory(readinessRetentionDays());
        } catch (error) { readinessRecorded = false; logIssue(request, '/api/backup', 'readiness_snapshot_failure', error); }
        // And it sends the daily push digest (counts only, see shared/digest.js), for the same
        // one-cron reason. Like the snapshot, it can never fail the backup.
        let pushDigest = 'skipped';
        if (push.configured()) {
          try {
            const {notification} = dailyDigest(state);
            if (!notification) pushDigest = 'nothing_due';
            else {
              const subscriptions = await repository.listPushSubscriptions();
              pushDigest = await push.broadcast(subscriptions, notification, {
                remove: id => repository.deletePushSubscription(id), onError: error => logIssue(request, '/api/backup', 'push_send_failure', error),
              });
            }
          } catch (error) { pushDigest = 'failed'; logIssue(request, '/api/backup', 'push_digest_failure', error); }
        }
        return res.status(200).json({status: 'success', checksum, sizeBytes: ciphertext.length, metricsPruned, credentialsPruned, readinessRecorded, offSiteStatus, pushDigest});
      } catch (error) {
        logFailure(request, '/api/backup', 500, error);
        await notifyOwnersOfFailure(request, req, repository, mailer);
        return res.status(500).json({status: 'failed', error: error.message});
      }
    }

    if (!['GET', 'POST'].includes(req.method)) return res.status(405).json({error: 'Method not allowed.'});
    const session = authenticate(req);
    if (!session) { logFailure(request, '/api/backup', 401); return res.status(401).json({error: 'Please sign in again.'}); }
    if (req.method === 'POST' && !sameOrigin(req)) return res.status(403).json({error: 'Request origin rejected.'});
    try {
      const membership = await repository.getMembership(session.userId, 1, session.version);
      if (!membership) return res.status(403).json({error: 'Not a member of this household.'});

      if (req.method === 'GET') {
        const backups = await repository.listBackupRecords();
        return res.status(200).json({backups, configured: backupsConfigured()});
      }

      const id = Number(req.body?.id);
      if (req.body?.type !== 'restore' || !Number.isInteger(id)) return res.status(400).json({error: 'Unknown request.'});
      const record = await repository.getBackupRecord(id);
      if (!record) return res.status(404).json({error: 'Backup not found.'});
      let plaintext;
      try { plaintext = decryptBackup(record); }
      catch {
        // The Postgres copy is corrupted or was tampered with; fall back to the off-site copy
        // of the same backup, if one exists, before giving up. Same decrypt/checksum pipeline
        // either way, so a recovered backup gets exactly the same validation as normal.
        let offSiteRecord;
        if (offSite.configured()) { try { offSiteRecord = await offSite.download(id); } catch { offSiteRecord = undefined; } }
        if (!offSiteRecord) return res.status(422).json({error: 'This backup could not be verified. It may be corrupted or the encryption key changed.'});
        try { plaintext = decryptBackup(offSiteRecord); }
        catch { return res.status(422).json({error: 'This backup could not be verified. It may be corrupted or the encryption key changed.'}); }
      }
      let backup;
      try { backup = backupSchema.parse(stateSchema.parse(JSON.parse(plaintext))); }
      catch { return res.status(422).json({error: 'This backup failed validation and was not restored.'}); }
      return res.status(200).json({backup});
    } catch (error) {
      logFailure(request, '/api/backup', 503, error);
      return res.status(503).json({error: 'Backup history is unavailable.'});
    }
  };
}
export default observe('/api/backup', createHandler());
