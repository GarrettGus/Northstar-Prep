import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { backupsConfigured, encryptBackup, decryptBackup } from '../server/backupCrypto.js';
import { encodeBackupRecord, decodeBackupRecord, backupPathname } from '../server/backupBlobStore.js';
import { createHandler, isCronRequest } from '../api/backup.js';
import { emptyState } from '../shared/schema.js';
import { token, cookie } from '../server/auth.js';

const noOffSite = {configured: () => false, upload: async () => {}, download: async () => undefined, remove: async () => {}};

process.env.SESSION_SECRET = 'test-only-secret-with-more-than-32-characters';
process.env.DATABASE_URL = 'postgres://test-only/db';
process.env.CRON_SECRET = 'test-only-cron-secret';
process.env.BACKUP_ENCRYPTION_KEY = randomBytes(32).toString('base64');

function response() { return {code:200,headers:{},setHeader(name,value){this.headers[name]=value;},status(code){this.code=code;return this;},json(data){this.data=data;return this;}}; }
function authedRequest(method, body) {
  return {method, headers:{'content-type':'application/json', cookie: cookie(token('user-1'))}, body};
}

test('encryptBackup/decryptBackup round-trips and reports the configured key state', () => {
  const previous = process.env.BACKUP_ENCRYPTION_KEY;
  const plaintext = JSON.stringify(emptyState());
  const record = encryptBackup(plaintext);
  assert.equal(decryptBackup(record), plaintext);
  assert.equal(backupsConfigured(), true);
  delete process.env.BACKUP_ENCRYPTION_KEY;
  assert.equal(backupsConfigured(), false);
  assert.throws(() => encryptBackup(plaintext));
  process.env.BACKUP_ENCRYPTION_KEY = previous;
});

test('decryptBackup detects tampered ciphertext, a wrong auth tag and a checksum mismatch', () => {
  const plaintext = JSON.stringify({ a: 1 });
  const record = encryptBackup(plaintext);
  const flipped = Buffer.from(record.ciphertext); flipped[0] ^= 0xff;
  assert.throws(() => decryptBackup({ ...record, ciphertext: flipped }));
  const flippedTag = Buffer.from(record.authTag); flippedTag[0] ^= 0xff;
  assert.throws(() => decryptBackup({ ...record, authTag: flippedTag }));
  assert.throws(() => decryptBackup({ ...record, checksum: 'not-the-real-checksum' }));
});

test('backupPathname namespaces off-site copies by household and backup ID', () => {
  assert.equal(backupPathname(42, 1), 'households/1/backups/42.json');
  assert.equal(backupPathname('42', 2), 'households/2/backups/42.json');
});

test('encodeBackupRecord/decodeBackupRecord round-trips a backup record for off-site storage', () => {
  const plaintext = JSON.stringify(emptyState());
  const record = encryptBackup(plaintext);
  const decoded = decodeBackupRecord(encodeBackupRecord(record));
  assert.deepEqual(decoded.iv, record.iv);
  assert.deepEqual(decoded.ciphertext, record.ciphertext);
  assert.deepEqual(decoded.authTag, record.authTag);
  assert.equal(decoded.checksum, record.checksum);
  assert.equal(decryptBackup(decoded), plaintext);
});

test('backup API: a valid cron secret creates a backup and prunes old backups and request metrics', async () => {
  const state = { ...emptyState(), inventory: [{id:'rice',name:'Rice',quantity:2,unit:'units',category:'Food',caloriesPerUnit:0,hoursPerUnit:0,capacityPerUnit:0,price:0,gallonsPerUnit:0,target:0,store:'',emoji:'',image:'',macroTag:'',fuelType:'',purchaseDate:'',expiryDate:''}] };
  let inserted = null, pruned = false, metricsRetention = null, credentialsPruned = false;
  const repository = {
    async readState() { return {data: state, version: 1}; },
    async insertBackupRecord(entry) { inserted = entry; return 42; },
    async updateBackupOffSiteStatus() {},
    async pruneBackups() { pruned = true; return []; },
    async pruneRequestMetrics(days) { metricsRetention = days; },
    async pruneExpiredCredentials() { credentialsPruned = true; },
  };
  const res = response();
  await createHandler(repository, undefined, noOffSite)({method:'GET', headers:{authorization:'Bearer test-only-cron-secret'}}, res);
  assert.equal(res.code, 200);
  assert.equal(res.data.status, 'success');
  assert.equal(inserted.status, 'success');
  assert.equal(inserted.inventoryCount, 1);
  assert.ok(pruned);
  assert.equal(metricsRetention, 14);
  assert.equal(res.data.metricsPruned, true);
  assert.equal(credentialsPruned, true, 'the daily run clears expired reset links and invitations');
  assert.equal(res.data.credentialsPruned, true);
  assert.equal(res.data.offSiteStatus, 'skipped');
});

test('a failure pruning expired credentials is reported but never fails the backup the cron exists for', async () => {
  let inserted = null;
  const repository = {
    async readState() { return {data: emptyState(), version: 3}; },
    async insertBackupRecord(entry) { inserted = entry; return 43; },
    async updateBackupOffSiteStatus() {},
    async pruneBackups() { return []; },
    async pruneRequestMetrics() {},
    async pruneExpiredCredentials() { throw new Error('credential tables unavailable'); },
    async recordReadinessSnapshot() {},
    async pruneReadinessHistory() {},
  };
  const res = response();
  const originalError = console.error; console.error = () => {};
  try { await createHandler(repository, undefined, noOffSite)({method: 'GET', headers: {authorization: 'Bearer test-only-cron-secret'}}, res); }
  finally { console.error = originalError; }
  assert.equal(res.code, 200);
  assert.equal(res.data.status, 'success');
  assert.equal(inserted.status, 'success');
  assert.equal(res.data.credentialsPruned, false);
});

test('backup API: the same cron run records a readiness snapshot and prunes old ones', async () => {
  const state = {
    ...emptyState(),
    inventory: [
      {id:'water',name:'Water',quantity:14,unit:'gal',category:'Water',caloriesPerUnit:0,hoursPerUnit:0,capacityPerUnit:0,price:0,gallonsPerUnit:1,target:14,store:'',emoji:'',image:'',macroTag:'',fuelType:'',purchaseDate:'',expiryDate:'',barcode:'',recurringDays:0},
      {id:'old',name:'Lapsed',quantity:1,unit:'units',category:'Food',caloriesPerUnit:0,hoursPerUnit:0,capacityPerUnit:0,price:0,gallonsPerUnit:0,target:1,store:'',emoji:'',image:'',macroTag:'',fuelType:'',purchaseDate:'',expiryDate:'2020-01-01',barcode:'',recurringDays:0},
    ],
  };
  let snapshot = null, snapshotRetention = null;
  const repository = {
    async readState() { return {data: state, version: 1}; },
    async insertBackupRecord() { return 1; },
    async updateBackupOffSiteStatus() {},
    async pruneBackups() { return []; },
    async pruneRequestMetrics() {},
    async pruneExpiredCredentials() {},
    async recordReadinessSnapshot(entry) { snapshot = entry; },
    async pruneReadinessHistory(days) { snapshotRetention = days; },
  };
  const res = response();
  await createHandler(repository, undefined, noOffSite)({method:'GET', headers:{authorization:'Bearer test-only-cron-secret'}}, res);
  assert.equal(res.data.readinessRecorded, true);
  // 14 gallons against the default 4 gal/day household need.
  assert.equal(snapshot.waterDays, 3.5);
  assert.equal(snapshot.itemCount, 2);
  assert.equal(snapshot.expired, 1);
  assert.match(snapshot.day, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(snapshotRetention, 365);
  // Aggregates only: nothing identifying what the household actually stores may be recorded.
  assert.deepEqual(Object.keys(snapshot).sort(), ['day','expired','foodDays','fuelHours','itemCount','lowStock','powerDays','waterDays']);
  assert.ok(!JSON.stringify(snapshot).includes('Water'));
});

test('backup API: a failed readiness snapshot is reported without failing the backup', async () => {
  let inserted = null;
  const repository = {
    async readState() { return {data: emptyState(), version: 1}; },
    async insertBackupRecord(entry) { inserted = entry; return 1; },
    async updateBackupOffSiteStatus() {},
    async pruneBackups() { return []; },
    async pruneRequestMetrics() {},
    async pruneExpiredCredentials() {},
    async recordReadinessSnapshot() { throw new Error('snapshot table missing'); },
    async pruneReadinessHistory() {},
  };
  const res = response();
  await createHandler(repository, undefined, noOffSite)({method:'GET', headers:{authorization:'Bearer test-only-cron-secret'}}, res);
  // The backup the cron exists for still succeeded.
  assert.equal(res.code, 200);
  assert.equal(res.data.status, 'success');
  assert.equal(inserted.status, 'success');
  assert.equal(res.data.readinessRecorded, false);
});

test('backup API: cron creation failure while reading state is recorded and surfaced', async () => {
  let recordedError = null;
  const repository = {
    async readState() { throw new Error('Database unavailable.'); },
    async insertBackupRecord(entry) { recordedError = entry; },
  };
  const res = response();
  await createHandler(repository, undefined, noOffSite)({method:'GET', headers:{authorization:'Bearer test-only-cron-secret'}}, res);
  assert.equal(res.code, 500);
  assert.equal(recordedError.status, 'failed');
  assert.match(recordedError.error, /Database unavailable/);
});

test('backup API: an invalid cron secret falls through to normal session auth and is rejected', async () => {
  const res = response();
  await createHandler({}, () => false)({method:'GET', headers:{authorization:'Bearer wrong-secret'}}, res);
  assert.equal(res.code, 401);
});

test('isCronRequest accepts the configured bearer secret and rejects missing, wrong, or mismatched-length headers', () => {
  const previous = process.env.CRON_SECRET;
  process.env.CRON_SECRET = 'test-only-cron-secret';
  try {
    assert.equal(isCronRequest({headers:{authorization:'Bearer test-only-cron-secret'}}), true);
    assert.equal(isCronRequest({headers:{authorization:'Bearer wrong-secret'}}), false);
    assert.equal(isCronRequest({headers:{authorization:'Bearer x'}}), false);
    assert.equal(isCronRequest({headers:{authorization:`Bearer ${'x'.repeat(200)}`}}), false);
    assert.equal(isCronRequest({headers:{authorization:'test-only-cron-secret'}}), false);
    assert.equal(isCronRequest({headers:{}}), false);
    assert.equal(isCronRequest({headers:{authorization:['Bearer test-only-cron-secret']}}), false);
    delete process.env.CRON_SECRET;
    assert.equal(isCronRequest({headers:{authorization:'Bearer test-only-cron-secret'}}), false);
  } finally {
    process.env.CRON_SECRET = previous;
  }
});

test('backup API: a cron secret of a different length is rejected without throwing', async () => {
  const short = response();
  await createHandler({}, () => false)({method:'GET', headers:{authorization:'Bearer x'}}, short);
  assert.equal(short.code, 401);

  const long = response();
  await createHandler({}, () => false)({method:'GET', headers:{authorization:`Bearer ${'x'.repeat(200)}`}}, long);
  assert.equal(long.code, 401);

  const missing = response();
  await createHandler({}, () => false)({method:'GET', headers:{}}, missing);
  assert.equal(missing.code, 401);
});

test('backup API: authenticated members list backup history without exposing ciphertext', async () => {
  const repository = {
    async getMembership() { return {role:'member'}; },
    async listBackupRecords() { return [{id:1, created_at:'now', status:'success', checksum:'abc', size_bytes:10, inventory_count:2, shopping_count:0, appliance_count:0, has_plan:false}]; },
  };
  const res = response();
  await createHandler(repository, () => ({userId:'user-1'}))(authedRequest('GET'), res);
  assert.equal(res.code, 200);
  assert.equal(res.data.backups.length, 1);
  assert.equal('ciphertext' in res.data.backups[0], false);
  assert.equal(typeof res.data.configured, 'boolean');
});

test('backup API: non-members are denied and unauthenticated requests are rejected', async () => {
  const deniedMember = response();
  await createHandler({async getMembership() { return undefined; }}, () => ({userId:'user-1'}))(authedRequest('GET'), deniedMember);
  assert.equal(deniedMember.code, 403);

  const unauthed = response();
  await createHandler({}, () => false)({method:'GET', headers:{}}, unauthed);
  assert.equal(unauthed.code, 401);
});

test('backup API: restoring a valid backup validates it and returns a mergeable preview', async () => {
  const state = { ...emptyState(), inventory: [{id:'rice',name:'Rice',quantity:2,unit:'units',category:'Food',caloriesPerUnit:0,hoursPerUnit:0,capacityPerUnit:0,price:0,gallonsPerUnit:0,target:0,store:'',emoji:'',image:'',macroTag:'',fuelType:'',purchaseDate:'',expiryDate:''}] };
  const encrypted = encryptBackup(JSON.stringify(state));
  const repository = {
    async getMembership() { return {role:'owner'}; },
    async getBackupRecord(id) { return id === 7 ? encrypted : undefined; },
  };
  const res = response();
  await createHandler(repository, () => ({userId:'user-1'}), noOffSite)(authedRequest('POST', {type:'restore', id:7}), res);
  assert.equal(res.code, 200);
  assert.equal(res.data.backup.inventory.length, 1);
  assert.equal(res.data.backup.inventory[0].id, 'rice');
});

test('backup API: restoring a missing or corrupted backup fails safely without applying anything', async () => {
  const encrypted = encryptBackup(JSON.stringify(emptyState()));
  const tamperedCiphertext = Buffer.from(encrypted.ciphertext); tamperedCiphertext[0] ^= 0xff;
  const tampered = { ...encrypted, ciphertext: tamperedCiphertext };
  const repository = {
    async getMembership() { return {role:'owner'}; },
    async getBackupRecord(id) { return {1: tampered}[id]; },
  };
  const notFound = response();
  await createHandler(repository, () => ({userId:'user-1'}), noOffSite)(authedRequest('POST', {type:'restore', id:999}), notFound);
  assert.equal(notFound.code, 404);

  const corrupted = response();
  await createHandler(repository, () => ({userId:'user-1'}), noOffSite)(authedRequest('POST', {type:'restore', id:1}), corrupted);
  assert.equal(corrupted.code, 422);
});

test('backup API: off-site upload success and failure are recorded without affecting backup status', async () => {
  const state = emptyState();
  const succeeding = {
    async readState() { return {data: state, version: 1}; },
    async insertBackupRecord() { return 11; },
    async updateBackupOffSiteStatus(id, {status, error}) { succeeding.recorded = {id, status, error}; },
    async pruneBackups() { return []; },
    async pruneRequestMetrics() {},
    async pruneExpiredCredentials() {},
    async recordReadinessSnapshot() {},
    async pruneReadinessHistory() {},
  };
  let uploadedId = null;
  const workingOffSite = {configured: () => true, upload: async id => { uploadedId = id; }, download: async () => undefined, remove: async () => {}};
  const okRes = response();
  await createHandler(succeeding, undefined, workingOffSite)({method:'GET', headers:{authorization:'Bearer test-only-cron-secret'}}, okRes);
  assert.equal(okRes.data.status, 'success');
  assert.equal(okRes.data.offSiteStatus, 'success');
  assert.equal(uploadedId, 11);
  assert.deepEqual(succeeding.recorded, {id: 11, status: 'success', error: null});

  const failing = {
    async readState() { return {data: state, version: 1}; },
    async insertBackupRecord() { return 12; },
    async updateBackupOffSiteStatus(id, {status, error}) { failing.recorded = {id, status, error}; },
    async pruneBackups() { return []; },
    async pruneRequestMetrics() {},
    async pruneExpiredCredentials() {},
    async recordReadinessSnapshot() {},
    async pruneReadinessHistory() {},
  };
  const brokenOffSite = {configured: () => true, upload: async () => { throw new Error('network error'); }, download: async () => undefined, remove: async () => {}};
  const failRes = response();
  await createHandler(failing, undefined, brokenOffSite)({method:'GET', headers:{authorization:'Bearer test-only-cron-secret'}}, failRes);
  // The off-site copy failed, but the Postgres backup the cron exists for still succeeded.
  assert.equal(failRes.code, 200);
  assert.equal(failRes.data.status, 'success');
  assert.equal(failRes.data.offSiteStatus, 'failed');
  assert.equal(failing.recorded.status, 'failed');
  assert.ok(failing.recorded.error);
});

test('backup API: pruned backups also have their off-site copies removed', async () => {
  const removedIds = [];
  const repository = {
    async readState() { return {data: emptyState(), version: 1}; },
    async insertBackupRecord() { return 99; },
    async updateBackupOffSiteStatus() {},
    async pruneBackups() { return [1, 2, 3]; },
    async pruneRequestMetrics() {},
    async pruneExpiredCredentials() {},
    async recordReadinessSnapshot() {},
    async pruneReadinessHistory() {},
  };
  const offSite = {configured: () => true, upload: async () => {}, download: async () => undefined, remove: async id => { removedIds.push(id); }};
  const res = response();
  await createHandler(repository, undefined, offSite)({method:'GET', headers:{authorization:'Bearer test-only-cron-secret'}}, res);
  assert.equal(res.data.status, 'success');
  assert.deepEqual(removedIds.sort(), [1, 2, 3]);
});

test('backup API: restore falls back to the off-site copy when the Postgres copy is corrupted', async () => {
  const state = { ...emptyState(), inventory: [{id:'rice',name:'Rice',quantity:2,unit:'units',category:'Food',caloriesPerUnit:0,hoursPerUnit:0,capacityPerUnit:0,price:0,gallonsPerUnit:0,target:0,store:'',emoji:'',image:'',macroTag:'',fuelType:'',purchaseDate:'',expiryDate:''}] };
  const good = encryptBackup(JSON.stringify(state));
  const tamperedCiphertext = Buffer.from(good.ciphertext); tamperedCiphertext[0] ^= 0xff;
  const corruptedInPostgres = { ...good, ciphertext: tamperedCiphertext };
  const repository = {
    async getMembership() { return {role:'owner'}; },
    async getBackupRecord(id) { return id === 5 ? corruptedInPostgres : undefined; },
  };
  const offSite = {configured: () => true, upload: async () => {}, download: async id => id === 5 ? good : undefined, remove: async () => {}};
  const res = response();
  await createHandler(repository, () => ({userId:'user-1'}), offSite)(authedRequest('POST', {type:'restore', id:5}), res);
  assert.equal(res.code, 200);
  assert.equal(res.data.backup.inventory[0].id, 'rice');
});

test('backup API: restore fails safely when both the Postgres and off-site copies are corrupted or missing', async () => {
  const good = encryptBackup(JSON.stringify(emptyState()));
  const tamperedCiphertext = Buffer.from(good.ciphertext); tamperedCiphertext[0] ^= 0xff;
  const corrupted = { ...good, ciphertext: tamperedCiphertext };
  const repository = {
    async getMembership() { return {role:'owner'}; },
    async getBackupRecord() { return corrupted; },
  };
  const noCopyAvailable = {configured: () => true, upload: async () => {}, download: async () => undefined, remove: async () => {}};
  const res = response();
  await createHandler(repository, () => ({userId:'user-1'}), noCopyAvailable)(authedRequest('POST', {type:'restore', id:5}), res);
  assert.equal(res.code, 422);
});

test('backup API: restore mutations reject cross-site origins', async () => {
  const repository = {async getMembership() { return {role:'owner'}; }};
  const res = response();
  await createHandler(repository, () => ({userId:'user-1'}))({method:'POST', headers:{'content-type':'application/json', origin:'https://evil.com', host:'example.com'}, body:{type:'restore', id:1}}, res);
  assert.equal(res.code, 403);
});
