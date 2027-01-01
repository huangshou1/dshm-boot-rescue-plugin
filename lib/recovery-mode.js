/**
 * Recovery-mode primitives for the Host process. All operations are async and
 * use only Node built-ins. Callers own action locking and process lifecycle.
 * No function starts/restarts a process or creates a restart endpoint.
 */
import crypto from 'node:crypto';
import { constants } from 'node:fs';
import fsDefault from 'node:fs/promises';
import path from 'node:path';

const CHECKPOINT_VERSION = 1;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const CORE_STATE_LIMIT = 1024 * 1024;
const SAFE_FLAG_LIMIT = 16 * 1024;
const BOOT_DETAIL_LIMIT = 64 * 1024;
const FAILED_MARKER = '.dshm-boot-failed';
const CHECKPOINT_FILES = Object.freeze([
  Object.freeze({ key: 'state.json', base: 'core', rel: 'state.json', limit: CORE_STATE_LIMIT }),
  Object.freeze({ key: 'profile/package.json', base: 'profile', rel: 'package.json', limit: 1024 * 1024 }),
  Object.freeze({ key: 'profile/cordis.patch.yml', base: 'profile', rel: 'cordis.patch.yml', limit: MAX_FILE_BYTES }),
  Object.freeze({ key: 'profile/.dshm-plugin-rows.yml', base: 'profile', rel: '.dshm-plugin-rows.yml', limit: MAX_FILE_BYTES }),
  Object.freeze({ key: 'profile/.dsh-market/state.json', base: 'profile', rel: '.dsh-market/state.json', limit: MAX_FILE_BYTES }),
  Object.freeze({ key: 'home/cordis.patch.yml', base: 'home', rel: 'cordis.patch.yml', limit: MAX_FILE_BYTES }),
]);

class RecoveryError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}
function err(code, message, cause) { return new RecoveryError(code, message, cause); }
function getFs(opts = {}) { return opts.fs || fsDefault; }
function isAbs(p) { return typeof p === 'string' && p.length > 0 && path.isAbsolute(p); }
function validateAbsolutePath(p, label = 'path') {
  if (!isAbs(p) || p.includes('\0')) throw err('INVALID_PATH', `${label} must be an absolute path`);
  const parts = p.split(/[\\/]+/);
  if (parts.includes('..')) throw err('INVALID_PATH', `${label} contains a parent traversal component`);
  return path.resolve(p);
}
function inside(root, target) {
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}
function safeChild(root, rel, label = 'file') {
  if (typeof rel !== 'string' || rel.length === 0 || path.isAbsolute(rel) || rel.includes('\0')) throw err('INVALID_PATH', `${label} path is invalid`);
  const parts = rel.split(/[\\/]+/);
  if (parts.some((p) => !p || p === '.' || p === '..')) throw err('INVALID_PATH', `${label} path contains an invalid component`);
  const target = path.resolve(root, ...parts);
  if (!inside(root, target)) throw err('INVALID_PATH', `${label} escapes its root`);
  return target;
}
async function lstatOrNull(fs, p) {
  try { return await fs.lstat(p); } catch (e) { if (e && e.code === 'ENOENT') return null; throw e; }
}
async function assertNoSymlinkPath(fs, abs, { allowMissingLeaf = false } = {}) {
  const target = validateAbsolutePath(abs);
  const parsed = path.parse(target);
  let cursor = parsed.root;
  const parts = target.slice(parsed.root.length).split(path.sep).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i]);
    const st = await lstatOrNull(fs, cursor);
    if (!st) {
      if (allowMissingLeaf && i === parts.length - 1) return;
      // Missing ancestors are allowed only for future destinations; their existing
      // ancestors were still checked above.
      if (allowMissingLeaf) return;
      throw err('MISSING_PATH', 'required path does not exist');
    }
    if (st.isSymbolicLink()) throw err('SYMLINK_REJECTED', 'symbolic links are not accepted in recovery paths');
    if (i < parts.length - 1 && !st.isDirectory()) throw err('INVALID_PATH', 'a recovery path parent is not a directory');
  }
}
async function readRegular(fs, p, limit) {
  await assertNoSymlinkPath(fs, p);
  const st = await fs.lstat(p);
  if (!st.isFile()) throw err('INVALID_FILE', 'checkpoint entry is not a regular file');
  if (st.size > limit) throw err('SIZE_LIMIT', 'checkpoint entry exceeds its size limit');
  const bytes = await fs.readFile(p);
  if (bytes.length > limit) throw err('SIZE_LIMIT', 'checkpoint entry exceeds its size limit');
  return bytes;
}
async function readBoundedMetadata(fs, file, limit) {
  await assertNoSymlinkPath(fs, file);
  if (!(await fs.lstat(file)).isFile()) throw err('INVALID_FILE', 'recovery metadata is not a regular file');
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await handle.stat();
    if (!st.isFile()) throw err('INVALID_FILE', 'recovery metadata is not a regular file');
    if (st.size > limit) throw err('SIZE_LIMIT', 'recovery metadata exceeds its size limit');
    const bytes = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length > limit) throw err('SIZE_LIMIT', 'recovery metadata exceeds its size limit');
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}
function sha256(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function rootsFrom(opts) {
  const roots = {};
  for (const name of ['core', 'profile', 'home']) roots[name] = validateAbsolutePath(opts[`${name}Dir`], `${name}Dir`);
  return roots;
}
function targetFor(roots, spec) { return safeChild(roots[spec.base], spec.rel, spec.key); }
function parseJson(bytes, code, message) {
  try { return JSON.parse(bytes.toString('utf8')); } catch (e) { throw err(code, message, e); }
}

/**
 * Probe support using real filesystem evidence. recoveryDir must be the exact
 * DSHM_RECOVERY_DIR value and match expectedRecoveryDir (normally the Host's
 * derived <dsh>/recovery path); no directory is created by this probe.
 */
async function probeSupport(opts = {}) {
  const fs = getFs(opts);
  const env = opts.env || process.env;
  const supplied = typeof env.DSHM_RECOVERY_DIR === 'string' ? env.DSHM_RECOVERY_DIR.trim() : '';
  const expected = opts.expectedRecoveryDir;
  if (!supplied || !isAbs(supplied) || !expected || !isAbs(expected)) return { supported: false, reason: 'recovery-directory-evidence-missing' };
  let recoveryDir;
  try {
    recoveryDir = validateAbsolutePath(supplied, 'DSHM_RECOVERY_DIR');
    if (recoveryDir !== validateAbsolutePath(expected, 'expectedRecoveryDir')) return { supported: false, reason: 'recovery-directory-mismatch' };
    await assertNoSymlinkPath(fs, recoveryDir);
    const st = await fs.lstat(recoveryDir);
    if (!st.isDirectory()) return { supported: false, reason: 'recovery-directory-not-directory' };
    // Expected <dsh>/recovery layout is verified from both names and real parent.
    if (path.basename(recoveryDir) !== 'recovery' || path.basename(path.dirname(recoveryDir)) !== 'dsh') {
      return { supported: false, reason: 'unexpected-recovery-layout' };
    }
    return { supported: true, recoveryDir };
  } catch (e) {
    return { supported: false, reason: e.code === 'SYMLINK_REJECTED' ? 'symlink-rejected' : (e.code || 'filesystem-error') };
  }
}

function isRecord(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function isBackupId(value) { return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$/.test(value) && !value.includes('..'); }
function isOwnedFlagShape(flag) {
  if (!isRecord(flag) || flag.version !== 1 || flag.source !== 'external-boot-rescue' || !isBackupId(flag.backup)) return false;
  const at = flag.createdAt;
  if (typeof at !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(at) || !validIso(at)) return false;
  const date = at.slice(0, 10);
  return validIso(`${date}T00:00:00Z`)?.slice(0, 10) === date;
}
async function inspectSafeFlag(fs, opts) {
  if (!isAbs(opts.recoveryDir)) return { status: 'unavailable', exists: null };
  let exists = null;
  try {
    const file = safeChild(validateAbsolutePath(opts.recoveryDir), 'safe-mode.flag');
    await assertNoSymlinkPath(fs, path.dirname(file));
    const st = await lstatOrNull(fs, file);
    if (!st) return { status: 'missing', exists: false };
    exists = true;
    if (!st.isFile() || st.isSymbolicLink()) return { status: 'corrupt', exists };
    const bytes = await readBoundedMetadata(fs, file, SAFE_FLAG_LIMIT);
    const flag = parseJson(bytes, 'SAFE_FLAG_CORRUPT', 'safe-mode flag is malformed');
    if (!isRecord(flag) || flag.version !== 1) return { status: 'corrupt', exists };
    return { status: 'present', exists, flag, digest: sha256(bytes) };
  } catch (e) {
    return { status: ['SAFE_FLAG_CORRUPT', 'SIZE_LIMIT', 'SYMLINK_REJECTED', 'INVALID_FILE'].includes(e.code) ? 'corrupt' : 'unavailable', exists };
  }
}

/** Presence, ownership and actually running in safe-home are separate facts. */
async function readSafeModeStatus(opts = {}) {
  const { status } = await safeModeEvidenceFor(opts, await inspectSafeFlag(getFs(opts), opts));
  return status;
}
async function safeModeEvidenceFor(opts, inspected) {
  const env = opts.env || process.env;
  const runtime = opts.hostReadyRuntime || (isAbs(opts.homeDir) ? await readHomeStatus(opts) : null);
  const fs = getFs(opts);
  const runtimeHome = opts.runtimePaths && opts.runtimePaths.home;
  const source = String(env.DSHM_SAFE_MODE || '') === '1' ? 'environment'
    : (isAbs(runtimeHome) && isAbs(opts.expectedRecoveryDir) && runtimeHome === path.join(opts.expectedRecoveryDir, 'safe-home') ? 'runtime-home'
      : (runtime && runtime.ready === true && runtime.safeMode === true ? 'host-ready-runtime' : null));
  const flag = inspected.flag;
  const snapshotDigest = isOwnedFlagShape(flag) ? await verifyPrivateSnapshotDigest(fs, opts, flag.backup) : null;
  const owned = snapshotDigest !== null;
  const ownership = owned ? 'owned' : (!flag || flag.source === 'external-boot-rescue' ? 'unknown'
    : (flag.reason === 'native-recovery-page' || flag.source === 'native-recovery-page' ? 'native'
      : (typeof flag.source === 'string' && flag.source.trim() ? 'other' : 'unknown')));
  const active = source !== null;
  const pending = !active && inspected.status === 'present';
  const status = {
    state: active ? 'active' : (pending ? 'pending' : (inspected.status === 'missing' ? 'normal' : 'unknown')),
    active, pending, source, flagExists: inspected.exists, flagStatus: inspected.status, ownership, owned,
    canCancel: pending && owned,
    flag: flag ? { version: 1, createdAt: validIso(flag.createdAt), source: owned ? 'external-boot-rescue' : (ownership === 'native' ? 'native-recovery-page' : (ownership === 'other' ? 'other' : null)), backup: owned ? flag.backup : null } : null,
  };
  return { status, snapshotDigest };
}
/** Return a snapshot digest only if the manifest and the complete payload verify. */
async function verifyPrivateSnapshotDigest(fs, opts, backupId) {
  if (!opts.stateDir || !isBackupId(backupId)) return null;
  try {
    const dir = safeChild(validateAbsolutePath(opts.stateDir, 'stateDir'), `recovery-private-${backupId}`);
    await assertNoSymlinkPath(fs, dir);
    const st = await fs.lstat(dir);
    if (!st.isDirectory() || (st.mode & 0o077) !== 0) return null;
    const manifestBytes = await readRegular(fs, safeChild(dir, 'manifest.json'), 256 * 1024);
    const manifest = parseJson(manifestBytes, 'PRIVATE_SNAPSHOT_INVALID', 'private snapshot manifest is invalid');
    if (!manifest || manifest.version !== 1 || manifest.kind !== 'private-config-snapshot' || manifest.backupId !== backupId || !exactManifestKeys(manifest.files)) return null;
    const checked = new Map();
    const filesDir = safeChild(dir, 'files');
    await assertNoSymlinkPath(fs, filesDir);
    await assertOnlyEntries(fs, dir, new Set(['manifest.json', 'files']));
    for (const spec of CHECKPOINT_FILES) {
      const meta = manifest.files[spec.key];
      if (!meta || typeof meta.present !== 'boolean') return null;
      if (!meta.present) { if (meta.size !== 0 || meta.sha256 !== '') return null; checked.set(spec.key, null); continue; }
      const bytes = await readRegular(fs, safeChild(filesDir, spec.key), Math.min(spec.limit, MAX_FILE_BYTES));
      if (bytes.length !== meta.size || sha256(bytes) !== meta.sha256 || isCredentialBearingConfig(spec.key, bytes)) return null;
      checked.set(spec.key, bytes);
    }
    await assertAllowedEntries(fs, filesDir, new Set(['state.json', 'profile', 'home']));
    await assertExpectedTree(fs, filesDir, checked);
    // The exact manifest commits to each of the six verified payloads or their absence.
    return sha256(manifestBytes);
  } catch (_) { return null; }
}
/** Read only public, non-secret host-ready fields; tokens are never returned. */
async function readHomeStatus(opts = {}) {
  const fs = getFs(opts);
  const homeDir = validateAbsolutePath(opts.homeDir, 'homeDir');
  const file = safeChild(homeDir, 'host-ready.json');
  try {
    const parsed = parseJson(await readRegular(fs, file, 256 * 1024), 'HOST_READY_CORRUPT', 'host-ready status is malformed');
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { status: 'corrupt' };
    return {
      status: 'ready',
      ready: parsed.ready === true,
      safeMode: parsed.safeMode === true || !!(parsed.runtime && (parsed.runtime.safeMode === true || parsed.runtime.mode === 'safe-home')),
      version: cleanLabel(parsed.version || parsed.coreVersion),
      runtime: parsed.runtime && typeof parsed.runtime === 'object' && !Array.isArray(parsed.runtime) ? {
        version: cleanLabel(parsed.runtime.version),
        coreVersion: cleanLabel(parsed.runtime.coreVersion),
        mode: ['safe-home', 'normal'].includes(parsed.runtime.mode) ? parsed.runtime.mode : null,
        safeMode: parsed.runtime.safeMode === true || parsed.runtime.mode === 'safe-home',
      } : null,
      updatedAt: validIso(parsed.updatedAt || parsed.createdAt),
      // Deliberately omit token, endpoint, and arbitrary host-ready fields.
    };
  } catch (e) {
    return { status: e.code === 'MISSING_PATH' ? 'missing' : 'corrupt', error: publicError(e) };
  }
}
async function readConfigurationStatus(opts = {}) {
  const fs = getFs(opts); const roots = rootsFrom(opts); const files = {};
  for (const spec of CHECKPOINT_FILES) {
    const p = targetFor(roots, spec);
    try {
      await assertNoSymlinkPath(fs, p, { allowMissingLeaf: true });
      const st = await lstatOrNull(fs, p);
      if (!st) { files[spec.key] = { status: 'missing' }; continue; }
      if (!st.isFile() || st.isSymbolicLink()) { files[spec.key] = { status: 'invalid-type' }; continue; }
      if (st.size > spec.limit) { files[spec.key] = { status: 'oversize', size: st.size }; continue; }
      const bytes = await fs.readFile(p);
      if (isCredentialBearingConfig(spec.key, bytes)) { files[spec.key] = { status: 'unsafe-config' }; continue; }
      files[spec.key] = { status: 'present', size: bytes.length, sha256: sha256(bytes) };
    } catch (e) { files[spec.key] = { status: e.code === 'SYMLINK_REJECTED' ? 'symlink-rejected' : 'unavailable', code: e.code || 'FILESYSTEM_ERROR' }; }
  }
  return { status: Object.values(files).some((x) => ['unavailable', 'symlink-rejected', 'invalid-type', 'oversize', 'unsafe-config'].includes(x.status)) ? 'degraded' : 'ok', files };
}
// These files are configuration, but may contain embedded provider credentials.
// Conservatively refuse a snapshot rather than attempting lossy redaction.
function isCredentialBearingConfig(key, bytes) {
  if (!/cordis\.patch\.yml$|package\.json$|state\.json$/.test(key)) return false;
  const text = bytes.toString('utf8');
  return /(?:api[_-]?key|access[_-]?token|refresh[_-]?token|authorization|password|client[_-]?secret|private[_-]?key|cookie)\s*[:=]\s*(?:['"]?)(?!\s*(?:''|""|null|\[REDACTED\]))[^\s'"},#]{4,}/i.test(text)
    || /\bBearer\s+\S+/i.test(text)
    || /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/.test(text);
}
/** Create an immutable native-format checkpoint from current fixed-path inputs. */
async function createCheckpoint(opts = {}) {
  const fs = getFs(opts); const roots = opts.roots ? {
    core: validateAbsolutePath(opts.roots.coreDir || opts.roots.core, 'roots.coreDir'),
    profile: validateAbsolutePath(opts.roots.profileDir || opts.roots.profile, 'roots.profileDir'),
    home: validateAbsolutePath(opts.roots.homeDir || opts.roots.home, 'roots.homeDir'),
  } : rootsFrom(opts);
  const targetDir = validateAbsolutePath(opts.outputDir || opts.targetDir, 'outputDir');
  await assertNoSymlinkPath(fs, targetDir, { allowMissingLeaf: true });
  await fs.mkdir(path.dirname(targetDir), { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(fs, path.dirname(targetDir));
  const manifest = { version: CHECKPOINT_VERSION, coreVersion: cleanLabel(opts.coreVersion) || '', slot: cleanLabel(opts.slot), reason: cleanLabel(opts.reason), created: new Date().toISOString(), files: {} };
  const content = new Map();
  for (const spec of CHECKPOINT_FILES) {
    const src = targetFor(roots, spec);
    try {
      const st = await fs.lstat(src);
      if (st.isSymbolicLink() || !st.isFile()) throw err('INVALID_TARGET', `snapshot source is not a regular file: ${spec.key}`);
      if (st.size > spec.limit) throw err('SIZE_LIMIT', `snapshot source exceeds size limit: ${spec.key}`);
      const bytes = await fs.readFile(src);
      if (bytes.length > spec.limit) throw err('SIZE_LIMIT', `snapshot source exceeds size limit: ${spec.key}`);
      if (isCredentialBearingConfig(spec.key, bytes)) throw err('CREDENTIAL_CONFIG_REJECTED', `credential-shaped configuration cannot be checkpointed: ${spec.key}`);
      content.set(spec.key, bytes);
      manifest.files[spec.key] = { present: true, size: bytes.length, sha256: sha256(bytes) };
    } catch (e) {
      if (e.code === 'ENOENT') manifest.files[spec.key] = { present: false, size: 0, sha256: '' };
      else throw e;
    }
  }
  const temp = `${targetDir}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  await fs.mkdir(temp, { recursive: false, mode: 0o700 });
  try {
    const filesRoot = safeChild(temp, 'files'); await fs.mkdir(filesRoot, { mode: 0o700 });
    for (const spec of CHECKPOINT_FILES) {
      const bytes = content.get(spec.key); if (!bytes) continue;
      const p = safeChild(filesRoot, spec.key); await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
      await fs.writeFile(p, bytes, { mode: 0o600, flag: 'wx' });
    }
    await fs.writeFile(safeChild(temp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (await lstatOrNull(fs, targetDir)) throw err('TARGET_EXISTS', 'checkpoint target already exists');
    await fs.rename(temp, targetDir);
  } catch (e) { await fs.rm(temp, { recursive: true, force: true }).catch(() => {}); throw e; }
  return { ok: true, targetDir, manifest: summarizeManifest(manifest) };
}
/**
 * Write a private, immutable copy of the same fixed configuration set before
 * entering safe mode. `stateDir` must be a caller-designated private Host path.
 */
async function createPrivateConfigSnapshot(opts = {}) {
  const fs = getFs(opts); const roots = rootsFrom(opts);
  const stateDir = validateAbsolutePath(opts.stateDir, 'stateDir');
  await assertNoSymlinkPath(fs, stateDir, { allowMissingLeaf: true });
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(fs, stateDir);
  const backupId = cleanLabel(opts.backupId) || `safe-mode-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
  const backupDir = safeChild(stateDir, `recovery-private-${backupId}`);
  if (await lstatOrNull(fs, backupDir)) throw err('TARGET_EXISTS', 'private snapshot target already exists');
  const temp = safeChild(stateDir, `.private-snapshot-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  await fs.mkdir(temp, { mode: 0o700 });
  const manifest = { version: 1, kind: 'private-config-snapshot', backupId, createdAt: new Date().toISOString(), files: {} };
  try {
    const filesRoot = safeChild(temp, 'files'); await fs.mkdir(filesRoot, { mode: 0o700 });
    for (const spec of CHECKPOINT_FILES) {
      const source = targetFor(roots, spec);
      let bytes = null;
      try {
        await assertNoSymlinkPath(fs, source);
        const st = await fs.lstat(source);
        if (!st.isFile() || st.isSymbolicLink()) throw err('INVALID_TARGET', `private snapshot source is not a regular file: ${spec.key}`);
        if (st.size > Math.min(spec.limit, MAX_FILE_BYTES)) throw err('SIZE_LIMIT', `private snapshot source exceeds size limit: ${spec.key}`);
        bytes = await fs.readFile(source);
      } catch (e) { if (e.code !== 'MISSING_PATH' && e.code !== 'ENOENT') throw e; }
      if (bytes === null) { manifest.files[spec.key] = { present: false, size: 0, sha256: '' }; continue; }
      if (bytes.length > Math.min(spec.limit, MAX_FILE_BYTES)) throw err('SIZE_LIMIT', `private snapshot source exceeds size limit: ${spec.key}`);
      if (isCredentialBearingConfig(spec.key, bytes)) throw err('CREDENTIAL_CONFIG_REJECTED', `credential-shaped configuration is not eligible for recovery snapshot: ${spec.key}`);
      const target = safeChild(filesRoot, spec.key);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await fs.writeFile(target, bytes, { mode: 0o600, flag: 'wx' });
      manifest.files[spec.key] = { present: true, size: bytes.length, sha256: sha256(bytes) };
    }
    await fs.writeFile(safeChild(temp, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    const savedManifest = parseJson(await readRegular(fs, safeChild(temp, 'manifest.json'), 256 * 1024), 'PRIVATE_SNAPSHOT_INVALID', 'private configuration snapshot manifest did not verify');
    if (!savedManifest || savedManifest.version !== 1 || !exactManifestKeys(savedManifest.files)) throw err('PRIVATE_SNAPSHOT_INVALID', 'private configuration snapshot manifest did not verify');
    for (const spec of CHECKPOINT_FILES) {
      const meta = savedManifest.files[spec.key];
      if (!meta || meta.present !== manifest.files[spec.key].present || meta.size !== manifest.files[spec.key].size || meta.sha256 !== manifest.files[spec.key].sha256) throw err('PRIVATE_SNAPSHOT_INVALID', `private snapshot metadata mismatch for ${spec.key}`);
      if (meta.present) {
        const saved = await readRegular(fs, safeChild(temp, path.join('files', spec.key)), Math.min(spec.limit, MAX_FILE_BYTES));
        if (saved.length !== meta.size || sha256(saved) !== meta.sha256) throw err('PRIVATE_SNAPSHOT_INVALID', `private snapshot payload mismatch for ${spec.key}`);
      }
    }
    await fs.rename(temp, backupDir);
    return { ok: true, backupId, backupDir, createdAt: manifest.createdAt, manifest: summarizeManifest({ ...manifest, created: manifest.createdAt, coreVersion: '' }) };
  } catch (e) { await fs.rm(temp, { recursive: true, force: true }).catch(() => {}); throw e; }
}
/** Read fixed failure records and return only bounded, redacted fields. */
async function readFailureStatus(opts = {}) {
  const fs = getFs(opts);
  const recoveryDir = validateAbsolutePath(opts.recoveryDir, 'recoveryDir');
  const result = { marker: null, failures: [], summary: null, quarantine: null, logs: [] };
  const markerRoot = opts.homeDir ? validateAbsolutePath(opts.homeDir, 'homeDir') : recoveryDir;
  const markerNames = [FAILED_MARKER, '.dshm-boot-failed.json', 'failure.json', 'failure-marker.json', 'last-failure.json'];
  for (const name of markerNames) {
    const p = safeChild(markerRoot, name);
    let exists = null;
    try {
      await assertNoSymlinkPath(fs, markerRoot);
      if (!await lstatOrNull(fs, p)) continue;
      exists = true;
      const bytes = await readBoundedMetadata(fs, p, BOOT_DETAIL_LIMIT);
      const text = bytes.toString('utf8').replace(/^\uFEFF/, '').trim();
      let parsed;
      try { parsed = JSON.parse(text); }
      catch (e) {
        if (name !== FAILED_MARKER || text.startsWith('{')) throw err('FAILURE_MARKER_CORRUPT', 'failure marker JSON is malformed');
        parsed = text;
      }
      if (!isRecord(parsed) && typeof parsed !== 'string') throw err('FAILURE_MARKER_CORRUPT', 'failure marker format is unsupported');
      result.marker = { exists: true, ...failureDetail(isRecord(parsed) ? parsed : { reason: parsed }) };
      break;
    } catch (e) {
      const corrupt = exists === true && ['FAILURE_MARKER_CORRUPT', 'INVALID_FILE', 'SIZE_LIMIT', 'SYMLINK_REJECTED', 'ELOOP'].includes(e.code);
      result.marker = { status: corrupt ? 'corrupt' : 'unavailable', exists, code: publicError(e).code };
      break;
    }
  }
  try {
    const homeDir = opts.homeDir ? validateAbsolutePath(opts.homeDir, 'homeDir') : recoveryDir;
    await assertNoSymlinkPath(fs, homeDir);
    const names = (await fs.readdir(homeDir)).filter((n) => /^boot-fail-[A-Za-z0-9._+-]{1,120}\.json$/.test(n)).sort().slice(-10).reverse();
    for (const name of names) {
      try {
        const parsed = parseJson(await readBoundedMetadata(fs, safeChild(homeDir, name), BOOT_DETAIL_LIMIT), 'BOOT_FAILURE_CORRUPT', 'boot failure record is malformed');
        if (!isRecord(parsed)) throw err('BOOT_FAILURE_CORRUPT', 'boot failure record is not an object');
        result.failures.push({ name: boundedDiagnosticText(name, 128), ...failureDetail(parsed) });
      } catch (e) { result.failures.push({ name: boundedDiagnosticText(name, 128), status: e.code === 'BOOT_FAILURE_CORRUPT' ? 'corrupt' : 'unavailable' }); }
    }
  } catch (_) { /* bounded directory list unavailable */ }
  try {
    const homeDir = opts.homeDir ? validateAbsolutePath(opts.homeDir, 'homeDir') : recoveryDir;
    const parsed = parseJson(await readBoundedMetadata(fs, safeChild(homeDir, 'boot-summary.json'), BOOT_DETAIL_LIMIT), 'BOOT_SUMMARY_CORRUPT', 'boot summary is malformed');
    if (!isRecord(parsed)) throw err('BOOT_SUMMARY_CORRUPT', 'boot summary is not an object');
    result.summary = failureDetail(parsed);
  } catch (e) { result.summary = { status: e.code === 'MISSING_PATH' ? 'missing' : 'corrupt', code: failureCode(e.code) }; }
  try {
    const homeDir = opts.homeDir ? validateAbsolutePath(opts.homeDir, 'homeDir') : recoveryDir;
    const logPath = safeChild(homeDir, 'profile-quarantine.log');
    await assertNoSymlinkPath(fs, logPath);
    const logStat = await fs.lstat(logPath);
    result.quarantineLog = logStat.isFile() ? { status: 'present', bytes: logStat.size } : { status: 'unavailable' };
  } catch (e) { result.quarantineLog = { status: e.code === 'MISSING_PATH' ? 'missing' : 'unavailable' }; }
  const quarantineDir = safeChild(recoveryDir, 'quarantine');
  try {
    const qst = await fs.lstat(quarantineDir);
    if (!qst.isDirectory() || qst.isSymbolicLink()) result.quarantine = { status: 'invalid' };
    else {
      const names = (await fs.readdir(quarantineDir)).filter((n) => n === 'summary.json' || n === 'manifest.json').slice(0, 4);
      let summary = null;
      for (const name of names) {
        try {
          const p = safeChild(quarantineDir, name);
          const parsed = parseJson(await readRegular(fs, p, 64 * 1024), 'QUARANTINE_CORRUPT', 'quarantine metadata is malformed');
          summary = { code: failureCode(parsed.code || parsed.reason), createdAt: validIso(parsed.createdAt || parsed.timestamp), summary: boundedDiagnosticText(parsed.summary || parsed.message, 480) };
          break;
        } catch (_e) { /* only report bounded metadata, not raw file contents */ }
      }
      result.quarantine = { status: names.length ? 'present' : 'empty', entries: names.length, summary };
    }
  } catch (e) { result.quarantine = { status: e.code === 'ENOENT' ? 'empty' : 'unavailable' }; }
  const logsDir = opts.homeDir ? validateAbsolutePath(opts.homeDir, 'homeDir') : recoveryDir;
  try {
    const lst = await fs.lstat(logsDir);
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      const logPath = safeChild(logsDir, 'dshm-host.log');
      await assertNoSymlinkPath(fs, logPath);
      const logStat = await fs.lstat(logPath);
      if (logStat.isFile()) result.logs.push({ name: 'dshm-host.log', status: 'present', bytes: logStat.size });
    }
  } catch (_e) { /* absence is normal */ }
  return result;
}
function failureDetail(parsed) {
  const createdAt = [parsed.at, parsed.createdAt, parsed.timestamp, parsed.updatedAt]
    .map((value) => typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 8.64e15 ? new Date(value).toISOString() : validIso(value)).find(Boolean) || null;
  const code = failureCode(parsed.code || parsed.reason);
  return {
    status: 'present', createdAt, stage: boundedDiagnosticText(parsed.stage, 120),
    code,
    reason: boundedDiagnosticText(parsed.reason, 480) || boundedDiagnosticText(parsed.message, 480) || boundedDiagnosticText(parsed.code, 120),
    message: boundedDiagnosticText(parsed.message, 480),
  };
}
function boundedDiagnosticText(value, limit) {
  if (typeof value !== 'string') return null;
  // Keep the diagnostic headline, never an appended stack trace or multiline log.
  const text = scrubDiagnosticText(value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').trim())
    .split(/[\r\n\u2028\u2029]/, 1)[0].trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : (text || null);
}
function failureCode(value) {
  const allowed = new Set(['startup','profile','config','core','recovery','permission','timeout','unknown','ENOENT','EACCES','EINVAL','EIO']);
  const raw = typeof value === 'string' ? value : '';
  return allowed.has(raw) ? raw : 'unknown';
}
function scrubDiagnosticText(value) {
  return String(value || '').replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_TOKEN]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[REDACTED_TOKEN]')
    .replace(/(\b(?:authorization|(?:set[-_ ]?)?cookie)\b["']?[\t ]*[:=])[ \t]*[^\r\n]*/gi, '$1 [REDACTED]')
    .replace(/\bBearer\s+[^\s,;"']+/gi, 'Bearer [REDACTED]')
    .replace(/(\b[\w-]*(?:api[-_ ]?key|token|secret|password|credential|private[-_ ]?key)[\w-]*\b["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}\]]+)/gi, '$1[REDACTED]')
    .replace(/([?&](?:token|code|key|secret)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/\bhttps?:\/\/[^\s/@]+:[^\s/@]+@/gi, '[REDACTED_URL_AUTH]@')
    .replace(/(?:\bfile:\/\/|\b[A-Z]:[\\/]|\\\\)[^\s"'<>]+|(?<![\w/])\/(?!\/)[^\s"'<>]+/gi, '[LOCAL_PATH]');
}
function validIso(v) { return typeof v === 'string' && Number.isFinite(Date.parse(v)) ? new Date(v).toISOString() : null; }
function cleanLabel(v) { return typeof v === 'string' ? v.replace(/[^a-zA-Z0-9._:-]/g, '').slice(0, 100) : null; }

function exactManifestKeys(files) {
  if (!files || typeof files !== 'object' || Array.isArray(files)) return false;
  const keys = Object.keys(files).sort();
  const expected = CHECKPOINT_FILES.map((x) => x.key).sort();
  return keys.length === expected.length && keys.every((key, i) => key === expected[i]);
}
const CHECKPOINT_STATE_MISSING_MESSAGE = '快照未含 state.json，无法证明启动核心为目标版本；已在写入前拒绝。';
const CHECKPOINT_STATE_INVALID_MESSAGE = '快照 state.json 无法解析或 current 不是有效的核心版本；已在写入前拒绝。';
function assertStrictCheckpointCoreState(checked) {
  const version = checked.manifest.coreVersion;
  if (!safeCoreVersion(version)) throw err('CHECKPOINT_CORE_VERSION_INVALID', '检查点中的核心版本标识无效，无法恢复。');
  const bytes = checked.files.get('state.json');
  if (!Buffer.isBuffer(bytes)) throw err('CHECKPOINT_STATE_MISSING', CHECKPOINT_STATE_MISSING_MESSAGE);
  const state = parseJson(bytes, 'CHECKPOINT_STATE_INVALID', CHECKPOINT_STATE_INVALID_MESSAGE);
  if (!state || typeof state !== 'object' || Array.isArray(state) || !safeCoreVersion(state.current)) {
    throw err('CHECKPOINT_STATE_INVALID', CHECKPOINT_STATE_INVALID_MESSAGE);
  }
  if (state.current !== version) {
    throw err('CHECKPOINT_CORE_MISMATCH', `快照 state.json.current（${boundedDiagnosticText(state.current, 64)}）与清单核心版本（${boundedDiagnosticText(version, 64)}）不一致；已在写入前拒绝。`);
  }
}
/** Validate manifest and all checkpoint bytes without writing any state. */
async function validateCheckpoint(opts = {}) {
  const fs = getFs(opts);
  const checkpointDir = validateAbsolutePath(opts.checkpointDir, 'checkpointDir');
  await assertNoSymlinkPath(fs, checkpointDir);
  const rootStat = await fs.lstat(checkpointDir);
  if (!rootStat.isDirectory()) throw err('INVALID_CHECKPOINT', 'checkpoint root is not a directory');
  const manifestPath = safeChild(checkpointDir, 'manifest.json');
  const manifestBytes = await readRegular(fs, manifestPath, 256 * 1024);
  const manifest = parseJson(manifestBytes, 'MANIFEST_CORRUPT', 'checkpoint manifest is invalid JSON');
  if (!manifest || manifest.version !== CHECKPOINT_VERSION) throw err('UNSUPPORTED_VERSION', 'checkpoint version is unsupported');
  if (Object.keys(manifest).some((key) => !['version', 'coreVersion', 'files', 'slot', 'reason', 'created'].includes(key))) throw err('INVALID_MANIFEST', 'checkpoint manifest contains unexpected fields');
  if (!exactManifestKeys(manifest.files)) throw err('INVALID_MANIFEST', 'checkpoint manifest file map is not the fixed six-file map');
  const verified = new Map();
  for (const spec of CHECKPOINT_FILES) {
    const meta = manifest.files[spec.key];
    if (!meta || typeof meta !== 'object' || typeof meta.present !== 'boolean') throw err('INVALID_MANIFEST', `invalid metadata for ${spec.key}`);
    if (Object.keys(meta).some((key) => !['present', 'size', 'sha256'].includes(key))) throw err('INVALID_MANIFEST', `unexpected metadata fields for ${spec.key}`);
    if (!meta.present) {
      if (meta.size !== 0 || meta.sha256 !== '') throw err('INVALID_MANIFEST', `absent file metadata is invalid for ${spec.key}`);
      verified.set(spec.key, null);
      continue;
    }
    if (!Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size > Math.min(spec.limit, MAX_FILE_BYTES) || !/^[a-f0-9]{64}$/.test(meta.sha256)) {
      throw err(meta.size > MAX_FILE_BYTES ? 'SIZE_LIMIT' : 'INVALID_MANIFEST', `invalid file bounds or digest metadata for ${spec.key}`);
    }
    const p = safeChild(checkpointDir, path.join('files', spec.key), spec.key);
    const bytes = await readRegular(fs, p, Math.min(spec.limit, MAX_FILE_BYTES));
    if (isCredentialBearingConfig(spec.key, bytes)) throw err('CREDENTIAL_CONFIG_REJECTED', `checkpoint contains credential-shaped configuration: ${spec.key}`);
    if (bytes.length !== meta.size) throw err('SIZE_MISMATCH', `checkpoint size mismatch for ${spec.key}`);
    if (sha256(bytes) !== meta.sha256) throw err('HASH_MISMATCH', `checkpoint digest mismatch for ${spec.key}`);
    verified.set(spec.key, bytes);
  }
  // Reject unexpected top-level or files-tree entries; checkpoints are closed sets.
  await assertOnlyEntries(fs, checkpointDir, new Set(['manifest.json', 'files']));
  const filesDir = safeChild(checkpointDir, 'files');
  await assertAllowedEntries(fs, filesDir, new Set(['state.json', 'profile', 'home']));
  await assertExpectedTree(fs, filesDir, verified);
  const checked = { manifest, manifestSha256: sha256(manifestBytes), files: verified };
  if (opts.strictCoreIdentity === true) assertStrictCheckpointCoreState(checked);
  return checked;
}
async function assertOnlyEntries(fs, dir, expected) {
  const st = await fs.lstat(dir);
  if (!st.isDirectory()) throw err('INVALID_CHECKPOINT', 'checkpoint structure contains a non-directory');
  const names = await fs.readdir(dir);
  if (names.length !== expected.size || names.some((n) => !expected.has(n))) throw err('INVALID_CHECKPOINT', 'checkpoint contains unexpected or missing entries');
}
async function assertAllowedEntries(fs, dir, allowed) {
  const st = await fs.lstat(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw err('INVALID_CHECKPOINT', 'checkpoint structure contains a non-directory');
  const names = await fs.readdir(dir);
  if (names.some((n) => !allowed.has(n))) throw err('INVALID_CHECKPOINT', 'checkpoint contains unexpected entries');
}
async function assertExpectedTree(fs, filesDir, verified) {
  const expectedProfile = CHECKPOINT_FILES.filter((x) => x.base === 'profile' && verified.get(x.key) !== null).map((x) => x.rel);
  const expectedHome = CHECKPOINT_FILES.filter((x) => x.base === 'home' && verified.get(x.key) !== null).map((x) => x.rel);
  await checkTree(fs, filesDir, 'profile', expectedProfile);
  await checkTree(fs, filesDir, 'home', expectedHome);
  const state = verified.get('state.json');
  const statePath = safeChild(filesDir, 'state.json');
  if (state === null) {
    if (await lstatOrNull(fs, statePath)) throw err('INVALID_CHECKPOINT', 'unexpected state.json payload');
  } else if (!await lstatOrNull(fs, statePath)) throw err('INVALID_CHECKPOINT', 'missing state.json payload');
}
async function checkTree(fs, filesDir, subtree, expectedFiles) {
  const root = safeChild(filesDir, subtree);
  const st = await lstatOrNull(fs, root);
  if (!expectedFiles.length) { if (st) throw err('INVALID_CHECKPOINT', `unexpected ${subtree} payload`); return; }
  if (!st || !st.isDirectory() || st.isSymbolicLink()) throw err('INVALID_CHECKPOINT', `invalid ${subtree} payload directory`);
  const all = [];
  async function walk(dir, prefix) {
    for (const name of await fs.readdir(dir)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (name === '.' || name === '..' || name.includes('/') || name.includes('\\')) throw err('INVALID_CHECKPOINT', 'invalid checkpoint entry name');
      const p = safeChild(filesDir, `${subtree}/${rel}`);
      const s = await fs.lstat(p);
      if (s.isSymbolicLink()) throw err('SYMLINK_REJECTED', 'checkpoint contains a symbolic link');
      if (s.isDirectory()) await walk(p, rel);
      else if (s.isFile()) all.push(rel);
      else throw err('INVALID_CHECKPOINT', 'checkpoint contains a special file');
    }
  }
  await walk(root, '');
  const got = all.sort(); const wanted = expectedFiles.sort();
  if (got.length !== wanted.length || got.some((v, i) => v !== wanted[i])) throw err('INVALID_CHECKPOINT', `unexpected ${subtree} checkpoint file set`);
}

/**
 * Transactionally restore a validated native checkpoint. Before the first
 * mutation, every target is snapshotted beneath caller-owned stateDir. On any
 * write failure, all six target states (including absent files) are restored.
 */
async function restoreCheckpoint(opts = {}) {
  const fs = getFs(opts);
  const checked = await validateCheckpoint({ ...opts, fs });
  if (opts.previewDigest && checkpointDigest(checked) !== opts.previewDigest) throw err('PREVIEW_STALE', '检查点在预览后已改变，请重新预览。');
  const roots = opts.strictCoreIdentity === true ? await assertCheckpointTarget(fs, opts, checked.manifest) : rootsFrom(opts);
  const stateDir = validateAbsolutePath(opts.stateDir, 'stateDir');
  const recoveryDir = validateAbsolutePath(opts.recoveryDir || path.dirname(opts.checkpointDir), 'recoveryDir');
  await assertNoSymlinkPath(fs, recoveryDir);
  await assertNoSymlinkPath(fs, stateDir, { allowMissingLeaf: true });
  await fs.mkdir(stateDir, { recursive: true, mode: 0o700 });
  await assertNoSymlinkPath(fs, stateDir);
  const txDir = safeChild(stateDir, `.recovery-transaction-${process.pid}-${crypto.randomBytes(8).toString('hex')}`);
  await fs.mkdir(txDir, { mode: 0o700 });
  const before = new Map();
  const markerBefore = new Map();
  const attempted = new Set();
  const attemptedMarkers = new Set();
  try {
    for (const spec of CHECKPOINT_FILES) {
      const target = targetFor(roots, spec);
      await assertNoSymlinkPath(fs, target, { allowMissingLeaf: true });
      const st = await lstatOrNull(fs, target);
      if (st && (!st.isFile() || st.isSymbolicLink())) throw err('INVALID_TARGET', `restore target is not a regular file: ${spec.key}`);
      if (st && st.size > Math.min(spec.limit, MAX_FILE_BYTES)) throw err('SIZE_LIMIT', `restore target exceeds its size limit: ${spec.key}`);
      const previousBytes = st ? await fs.readFile(target) : null;
      if (previousBytes && isCredentialBearingConfig(spec.key, previousBytes)) throw err('CREDENTIAL_CONFIG_REJECTED', `credential-shaped target config cannot be snapshotted: ${spec.key}`);
      before.set(spec.key, previousBytes);
    }
    const markerSpecs = [
      { marker: 'skip-next-healthy.json', root: recoveryDir },
      { marker: '.dshm-boot-failed', root: opts.homeDir ? validateAbsolutePath(opts.homeDir, 'homeDir') : recoveryDir },
    ];
    for (const { marker, root } of markerSpecs) {
      const p = safeChild(root, marker);
      await assertNoSymlinkPath(fs, p, { allowMissingLeaf: true });
      const st = await lstatOrNull(fs, p);
      if (st && (!st.isFile() || st.isSymbolicLink() || st.size > 64 * 1024)) throw err('MARKER_INVALID', `recovery marker is not a safe regular file: ${marker}`);
      markerBefore.set(marker, { root, bytes: st ? await fs.readFile(p) : null });
    }
    // Persist a private pre-image first, so callers may retain it for recovery/audit.
    const preimage = { version: 1, createdAt: new Date().toISOString(), files: {} };
    for (const spec of CHECKPOINT_FILES) {
      const bytes = before.get(spec.key);
      preimage.files[spec.key] = bytes === null ? { present: false, size: 0, sha256: '' } : { present: true, size: bytes.length, sha256: sha256(bytes) };
      if (bytes !== null) {
        const p = safeChild(txDir, path.join('files', spec.key));
        await fs.mkdir(path.dirname(p), { recursive: true, mode: 0o700 });
        await fs.writeFile(p, bytes, { mode: 0o600, flag: 'wx' });
      }
    }
    await fs.writeFile(safeChild(txDir, 'manifest.json'), `${JSON.stringify(preimage, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    // The private pre-image is a hard gate, not a best-effort artifact: read
    // back its manifest and every copied file before touching live config.
    const storedManifest = parseJson(await readRegular(fs, safeChild(txDir, 'manifest.json'), 256 * 1024), 'PRIVATE_SNAPSHOT_INVALID', 'private snapshot manifest did not verify');
    if (!storedManifest || storedManifest.version !== 1 || !exactManifestKeys(storedManifest.files)) throw err('PRIVATE_SNAPSHOT_INVALID', 'private snapshot manifest did not verify');
    for (const spec of CHECKPOINT_FILES) {
      const meta = storedManifest.files[spec.key];
      const expected = before.get(spec.key);
      if (!meta || meta.present !== (expected !== null) || meta.size !== (expected === null ? 0 : expected.length) || meta.sha256 !== (expected === null ? '' : sha256(expected))) throw err('PRIVATE_SNAPSHOT_INVALID', `private snapshot metadata mismatch for ${spec.key}`);
      if (expected !== null) {
        const saved = await readRegular(fs, safeChild(txDir, path.join('files', spec.key)), Math.min(spec.limit, MAX_FILE_BYTES));
        if (saved.length !== expected.length || sha256(saved) !== meta.sha256) throw err('PRIVATE_SNAPSHOT_INVALID', `private snapshot payload mismatch for ${spec.key}`);
      }
    }
    if (opts.onPrivateBackup) await opts.onPrivateBackup({ directory: txDir, manifest: preimage });
    // Commit only the exact bytes read above, and recheck the installed core after staging the pre-image.
    if (opts.strictCoreIdentity === true) await assertCheckpointTarget(fs, opts, checked.manifest);
    if (opts.previewExpiresAt !== undefined && opts.previewExpiresAt <= Date.now()) throw err('PREVIEW_EXPIRED', '恢复预览已过期，请重新预览。');
    for (const spec of CHECKPOINT_FILES) {
      const target = targetFor(roots, spec);
      await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      const bytes = checked.files.get(spec.key);
      attempted.add(spec.key);
      if (bytes === null) await fs.rm(target, { force: true });
      else await atomicWrite(fs, target, bytes);
    }
    const skipMarker = {
      version: 1,
      reason: 'external-boot-rescue-checkpoint-restore',
      createdAt: new Date().toISOString(),
    };
    attemptedMarkers.add('skip-next-healthy.json');
    await atomicWrite(fs, safeChild(recoveryDir, 'skip-next-healthy.json'), Buffer.from(`${JSON.stringify(skipMarker, null, 2)}\n`, 'utf8'));
    attemptedMarkers.add('.dshm-boot-failed');
    const failureRoot = opts.homeDir ? validateAbsolutePath(opts.homeDir, 'homeDir') : recoveryDir;
    await fs.rm(safeChild(failureRoot, '.dshm-boot-failed'), { force: true });
    return { ok: true, manifest: checked.manifest, privateBackupDir: txDir };
  } catch (failure) {
    if (!attempted.size && !attemptedMarkers.size && ['CHECKPOINT_CORE_NOT_INSTALLED', 'CHECKPOINT_CORE_INCOMPLETE', 'CHECKPOINT_CORE_VERSION_INVALID', 'RECOVERY_TARGET_LAYOUT_UNSUPPORTED', 'PREVIEW_EXPIRED'].includes(failure.code)) throw failure;
    const rollbackErrors = [];
    for (const spec of CHECKPOINT_FILES) {
      if (!attempted.has(spec.key)) continue;
      try {
        const target = targetFor(roots, spec);
        const bytes = before.get(spec.key);
        if (bytes === null) await fs.rm(target, { force: true });
        else { await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 }); await atomicWrite(fs, target, bytes); }
      } catch (e) { rollbackErrors.push(e.code || 'filesystem-error'); }
    }
    for (const [marker, saved] of markerBefore) {
      if (!attemptedMarkers.has(marker)) continue;
      try {
        const p = safeChild(saved.root, marker);
        const bytes = saved.bytes;
        if (bytes === null) await fs.rm(p, { force: true });
        else await atomicWrite(fs, p, bytes);
      } catch (e) { rollbackErrors.push(e.code || 'marker-rollback-failed'); }
    }
    const out = { ok: false, error: publicError(failure), rollbackComplete: rollbackErrors.length === 0, rollbackErrors };
    throw Object.assign(err('RESTORE_FAILED', 'checkpoint restore failed', failure), out);
  }
}
async function assertCheckpointTarget(fs, opts, manifest) {
  let coreRoot, roots;
  try {
    roots = rootsFrom(opts);
    coreRoot = validateAbsolutePath(opts.coreRoot, 'coreRoot');
    const dshDir = path.dirname(coreRoot);
    const runtime = opts.runtimePaths || {};
    if (path.basename(dshDir) !== 'dsh' || coreRoot !== path.join(dshDir, 'cores') || roots.core !== dshDir ||
        roots.home !== path.join(dshDir, 'home') || roots.profile !== path.join(roots.home, 'profiles', 'ondevice') ||
        validateAbsolutePath(opts.recoveryDir || opts.expectedRecoveryDir) !== path.join(dshDir, 'recovery') ||
        (opts.statePath && validateAbsolutePath(opts.statePath) !== path.join(dshDir, 'state.json')) ||
        (runtime.home && validateAbsolutePath(runtime.home) !== roots.home) ||
        (runtime.profileDir && validateAbsolutePath(runtime.profileDir) !== roots.profile) ||
        (opts.env || process.env).DSHM_SAFE_MODE === '1') throw err('INVALID_PATH', 'not the normal ondevice instance');
    for (const dir of [roots.home, roots.profile]) {
      await assertNoSymlinkPath(fs, dir);
      if (!(await fs.lstat(dir)).isDirectory()) throw err('INVALID_PATH', 'not a directory');
    }
    await assertNoSymlinkPath(fs, coreRoot, { allowMissingLeaf: true });
    const installedRoot = await lstatOrNull(fs, coreRoot);
    if (installedRoot && !installedRoot.isDirectory()) throw err('INVALID_PATH', 'not a directory');
  } catch (e) {
    throw err('RECOVERY_TARGET_LAYOUT_UNSUPPORTED', '目标布局不支持：仅可恢复到 DSHM 正常 home 的 ondevice 实例。', e);
  }
  const version = manifest.coreVersion;
  if (version === '' || version === undefined) return roots;
  if (!safeCoreVersion(version)) {
    throw err('CHECKPOINT_CORE_VERSION_INVALID', '检查点中的核心版本标识无效，无法恢复。');
  }
  const label = boundedDiagnosticText(version, 64);
  const installed = safeChild(coreRoot, version);
  let present;
  try { present = await lstatOrNull(fs, installed); }
  catch (e) { throw err('CHECKPOINT_CORE_INCOMPLETE', `无法核实核心 ${label} 的安装目录，请修复或重新安装该核心后再恢复。`, e); }
  if (!present) throw err('CHECKPOINT_CORE_NOT_INSTALLED', `未安装检查点对应的核心 ${label}，请安装该版本后再恢复。`);
  const info = await inspectCoreDir(fs, installed);
  if (!info.valid || info.version !== version || info.path !== installed) {
    throw err('CHECKPOINT_CORE_INCOMPLETE', `检查点对应的核心 ${label} 安装目录不完整或不安全，请修复或重新安装该版本后再恢复。`);
  }
  return roots;
}
async function atomicWrite(fs, target, bytes) {
  const temp = `${target}.recovery-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`;
  let handle;
  try {
    handle = await fs.open(temp, 'wx', 0o600);
    await handle.writeFile(bytes);
    await handle.sync();
    await handle.close(); handle = null;
    await fs.rename(temp, target);
    await syncDirectory(fs, path.dirname(target));
    const readback = await readRegular(fs, target, Math.max(bytes.length, CORE_STATE_LIMIT));
    if (!readback.equals(bytes)) throw err('ATOMIC_READBACK_FAILED', 'atomic recovery write readback mismatch');
  } catch (e) {
    if (handle) await handle.close().catch(() => {});
    await fs.rm(temp, { force: true }).catch(() => {});
    throw e;
  }
}
async function syncDirectory(fs, directory) {
  try {
    const handle = await fs.open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  } catch (_) { /* some mobile filesystems do not support directory fsync */ }
}
function publicError(e) {
  const allowed = new Set(['INVALID_PATH','MISSING_PATH','SYMLINK_REJECTED','SIZE_LIMIT','SIZE_MISMATCH','HASH_MISMATCH','MANIFEST_CORRUPT','UNSUPPORTED_VERSION','INVALID_MANIFEST','INVALID_CHECKPOINT','INVALID_FILE','INVALID_TARGET','SAFE_FLAG_CORRUPT','CHECKPOINT_STATE_MISSING','CHECKPOINT_STATE_INVALID','CHECKPOINT_CORE_MISMATCH']);
  const code = allowed.has(e && e.code) ? e.code : 'FILESYSTEM_ERROR';
  const messages = { INVALID_PATH: 'Recovery path invalid.', MISSING_PATH: 'Required recovery path missing.', SYMLINK_REJECTED: 'Symbolic link rejected.', SIZE_LIMIT: 'Recovery file exceeds size limit.', SIZE_MISMATCH: 'Recovery file size mismatch.', HASH_MISMATCH: 'Recovery file digest mismatch.', MANIFEST_CORRUPT: 'Recovery manifest invalid.', UNSUPPORTED_VERSION: 'Recovery format unsupported.', INVALID_MANIFEST: 'Recovery manifest structure invalid.', INVALID_CHECKPOINT: 'Recovery checkpoint structure invalid.', INVALID_FILE: 'Recovery entry is not a regular file.', INVALID_TARGET: 'Recovery target invalid.', SAFE_FLAG_CORRUPT: 'Safe-mode marker invalid.', CHECKPOINT_STATE_MISSING: CHECKPOINT_STATE_MISSING_MESSAGE, CHECKPOINT_STATE_INVALID: CHECKPOINT_STATE_INVALID_MESSAGE, CHECKPOINT_CORE_MISMATCH: '快照 state.json.current 与清单核心版本不一致；已在写入前拒绝。', FILESYSTEM_ERROR: 'Filesystem operation failed.' };
  return { code, message: messages[code] };
}

// Short-lived in-process preview capabilities. They bind execute to the exact
// verified manifest/payload digest and are deliberately not persisted.
const PREVIEWS = new Map();
const PREVIEW_TTL_MS = 5 * 60 * 1000;
function checkpointPath(recoveryDir, slot) {
  if (String(slot) === 'last-good') return safeChild(validateAbsolutePath(recoveryDir, 'recoveryDir'), 'last-good');
  if (!/^slot-[1-3]$/.test(String(slot))) throw err('INVALID_SLOT', 'checkpoint slot must be slot-1, slot-2, or slot-3');
  return safeChild(validateAbsolutePath(recoveryDir, 'recoveryDir'), path.join('checkpoints', slot));
}
function checkpointDigest(checked) {
  const h = crypto.createHash('sha256');
  h.update(checked.manifestSha256);
  for (const spec of CHECKPOINT_FILES) {
    h.update('\0'); h.update(spec.key); h.update('\0');
    const bytes = checked.files.get(spec.key);
    h.update(bytes === null ? 'absent' : sha256(bytes));
  }
  return h.digest('hex');
}
function summarizeManifest(manifest) {
  const files = {};
  for (const spec of CHECKPOINT_FILES) {
    const meta = manifest.files[spec.key];
    files[spec.key] = { present: meta.present, size: meta.size };
  }
  return { version: manifest.version, coreVersion: boundedDiagnosticText(manifest.coreVersion, 64), created: validIso(manifest.created), reason: cleanLabel(manifest.reason), slot: cleanLabel(manifest.slot), files };
}

/** GET-state aggregate for a Host route; never returns file contents or secrets. */
async function getRecoveryState(opts = {}) {
  const env = opts.env || process.env;
  const runtimeCoreDir = opts.runtimePaths && opts.runtimePaths.coreDir;
  const derivedDshDir = runtimeCoreDir && isAbs(runtimeCoreDir) ? path.dirname(path.dirname(validateAbsolutePath(runtimeCoreDir))) : null;
  const recoveryDir = opts.recoveryDir || (typeof env.DSHM_RECOVERY_DIR === 'string' ? env.DSHM_RECOVERY_DIR : null);
  const expectedRecoveryDir = opts.expectedRecoveryDir || (derivedDshDir ? path.join(derivedDshDir, 'recovery') : null);
  const coreRoot = opts.coreRoot || (derivedDshDir ? path.join(derivedDshDir, 'cores') : null);
  const coreDirFor = opts.coreDirFor || (coreRoot ? ((version) => safeChild(validateAbsolutePath(coreRoot), version)) : null);
  const homeDir = opts.homeDir || (opts.runtimePaths && opts.runtimePaths.home);
  const enriched = { ...opts, env: { ...env, ...(recoveryDir ? { DSHM_RECOVERY_DIR: recoveryDir } : {}) }, recoveryDir, expectedRecoveryDir, coreRoot, coreDirFor, homeDir };
  const support = await probeSupport(enriched);
  const home = homeDir ? await readHomeStatus({ ...enriched, homeDir }) : { status: 'unsupported' };
  const safeMode = await readSafeModeStatus({ ...enriched, recoveryDir: support.recoveryDir,
    hostReadyRuntime: enriched.hostReadyRuntime?.ready === true && enriched.hostReadyRuntime.safeMode === true ? enriched.hostReadyRuntime : home });
  let core = { status: 'unsupported' };
  if (coreRoot && typeof coreDirFor === 'function') {
    try { core = await readCoreState({ ...enriched, coreRoot, coreDirFor }); }
    catch (e) { core = { status: 'unavailable', error: publicError(e) }; }
  }
  const config = coreRoot && opts.profileDir && homeDir ? await readConfigurationStatus({ ...enriched, coreDir: opts.coreDir || (core && core.selected ? coreDirFor(core.selected) : coreRoot), profileDir: opts.profileDir, homeDir }) : { status: 'unsupported', files: {} };
  const failures = support.supported ? await readFailureStatus({ ...enriched, recoveryDir: support.recoveryDir, homeDir }) : { marker: null, quarantine: null, logs: [] };
  const checkpoints = [];
  if (support.supported) {
    const fs = getFs(opts);
    try {
      const lastGood = await validateCheckpoint({ ...enriched, fs, checkpointDir: safeChild(support.recoveryDir, 'last-good') });
      checkpoints.push({ slot: 'last-good', available: true, readOnly: true, manifest: summarizeManifest(lastGood.manifest) });
    } catch (e) {
      checkpoints.push({ slot: 'last-good', available: false, readOnly: true, reason: e.code === 'MISSING_PATH' ? 'empty' : publicError(e).code });
    }
    for (let i = 1; i <= 3; i += 1) {
      const slot = `slot-${i}`;
      try {
        const checked = await validateCheckpoint({ ...enriched, fs, checkpointDir: checkpointPath(support.recoveryDir, slot) });
        checkpoints.push({ slot, available: true, manifest: summarizeManifest(checked.manifest) });
      } catch (e) {
        checkpoints.push({ slot, available: false, reason: e.code === 'MISSING_PATH' ? 'empty' : publicError(e).code });
      }
    }
  }
  return { supported: support.supported, supportReason: support.reason || null, safeMode, core, home, config, failures, checkpoints };
}

/** Validate and mint a five-minute preview capability for one native slot. */
async function previewRecovery(opts = {}) {
  const slot = String(opts.slot || '');
  const support = await probeSupport(opts);
  if (!support.supported) throw err('UNSUPPORTED', 'native recovery is not supported by this Host layout');
  const checked = await validateCheckpoint({ ...opts, checkpointDir: checkpointPath(support.recoveryDir, slot) });
  const strictCoreIdentity = opts.strictCoreIdentity === true;
  if (strictCoreIdentity) await assertCheckpointTarget(getFs(opts), { ...opts, recoveryDir: support.recoveryDir }, checked.manifest);
  const digest = checkpointDigest(checked);
  const previewId = crypto.randomBytes(24).toString('base64url');
  PREVIEWS.set(previewId, { digest, slot, strictCoreIdentity, recoveryDir: support.recoveryDir, expiresAt: Date.now() + PREVIEW_TTL_MS });
  return { previewId, slot, manifest: summarizeManifest(checked.manifest), warnings: [], requiresConfirm: true, expiresInMs: PREVIEW_TTL_MS };
}

/** Execute only the exact recently-previewed slot after explicit confirmation. */
async function executeRecovery(opts = {}) {
  if (opts.confirm !== true) throw err('CONFIRMATION_REQUIRED', 'explicit confirmation is required to restore a checkpoint');
  if (typeof opts.previewId !== 'string') throw err('PREVIEW_REQUIRED', 'a valid previewId is required');
  const preview = PREVIEWS.get(opts.previewId);
  if (!preview || preview.expiresAt <= Date.now()) { PREVIEWS.delete(opts.previewId); throw err('PREVIEW_EXPIRED', 'preview is missing or expired'); }
  if (preview.slot !== String(opts.slot || '') || (opts.strictCoreIdentity === true) !== preview.strictCoreIdentity) throw err('PREVIEW_MISMATCH', 'preview does not match this recovery operation');
  PREVIEWS.delete(opts.previewId);
  const support = await probeSupport(opts);
  if (!support.supported || preview.recoveryDir !== support.recoveryDir) throw err('PREVIEW_MISMATCH', 'preview does not match this recovery operation');
  return restoreCheckpoint({ ...opts, recoveryDir: support.recoveryDir, checkpointDir: checkpointPath(support.recoveryDir, preview.slot), previewDigest: preview.digest, previewExpiresAt: preview.expiresAt });
}

/** DSHM Naming.ets total ordering (not standard node-semver build semantics). */
function parseSemver(v) {
  if (typeof v !== 'string' || !v || v.length > 64 || v !== v.trim() || /[\/\\:*?"<>|]|\.\.|[\u0000-\u001f\u007f]/.test(v)) return null;
  const parts = v.split(/[.\-+]/).filter(Boolean);
  if (!parts.length || parts.some((part) => !/^[A-Za-z0-9_]+$/.test(part))) return null;
  return { parts };
}
function safeCoreVersion(v) { return typeof v === 'string' && v.length > 0 && v.length <= 64 && v !== '.' && v === v.trim() && !/[\/\\:*?"<>|]|\.\.|[\u0000-\u001f\u007f]/.test(v); }
function namingRank(value) {
  const s = String(value).toLowerCase();
  if (s === 'release' || s === 'final' || s === 'stable') return 4;
  if (s === 'rc') return 3;
  if (s === 'beta') return 2;
  if (s === 'alpha') return 1;
  return 0;
}
function canonicalNumber(value) {
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== value) return null;
  return value;
}
function compareSemver(a, b) {
  const aa = parseSemver(a); const bb = parseSemver(b);
  if (!aa || !bb) return null;
  const n = Math.max(aa.parts.length, bb.parts.length);
  for (let i = 0; i < n; i += 1) {
    const av = aa.parts[i]; const bv = bb.parts[i];
    if (av === undefined && bv === undefined) continue;
    if (av === undefined || bv === undefined) {
      const present = av === undefined ? bv : av;
      const rank = namingRank(present);
      const missingCompared = rank > 0 ? 1 : -1;
      return av === undefined ? missingCompared : -missingCompared;
    }
    const an = canonicalNumber(av); const bn = canonicalNumber(bv);
    if (an !== null && bn !== null) { if (an.length !== bn.length) return an.length < bn.length ? -1 : 1; if (an !== bn) return an < bn ? -1 : 1; continue; }
    const ar = namingRank(av); const br = namingRank(bv);
    if (ar !== br) return ar < br ? -1 : 1;
    if (ar === 0 && av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}
async function inspectCoreDir(fs, dir) {
  try {
    const abs = validateAbsolutePath(dir);
    await assertNoSymlinkPath(fs, abs);
    const st = await fs.lstat(abs);
    if (!st.isDirectory()) return { valid: false, reason: 'not-directory' };
    const version = path.basename(abs);
    if (!safeCoreVersion(version)) return { valid: false, reason: 'unsafe-version' };
    // CoreStore.commitStaged renames the archive's top directory to cores/<version>.
    const info = parseJson(await readRegular(fs, safeChild(abs, 'dshm-core.json'), CORE_STATE_LIMIT), 'CORE_INVALID', 'core tree metadata is invalid');
    if (!info || typeof info !== 'object' || info.profile !== 'ondevice' || info.coreVersion !== version) return { valid: false, reason: 'tree-metadata-invalid' };
    const anchors = ['node_modules/@deepseek-ai/dsh/package.json', 'profiles/ondevice/cordis.patch.yml'];
    for (const rel of anchors) {
      const p = safeChild(abs, rel);
      await assertNoSymlinkPath(fs, p);
      const anchor = await fs.lstat(p);
      if (!anchor.isFile()) return { valid: false, reason: 'runtime-anchor-missing' };
    }
    let koffiFound = false;
    for (const abi of ['openharmony_arm64', 'linux_arm64']) {
      const binary = safeChild(abs, `node_modules/koffi/build/koffi/${abi}/koffi.node`);
      await assertNoSymlinkPath(fs, binary, { allowMissingLeaf: true });
      if ((await lstatOrNull(fs, binary))?.isFile()) { koffiFound = true; break; }
    }
    if (!koffiFound) return { valid: false, reason: 'native-anchor-missing' };
    return { valid: true, version: info.coreVersion, path: abs };
  } catch (e) { return { valid: false, reason: e.code || 'core-invalid' }; }
}
/** Read core current/previous and resolve current when empty by highest valid SemVer. */
async function readCoreState(opts = {}) {
  const fs = getFs(opts); const coreRoot = validateAbsolutePath(opts.coreRoot, 'coreRoot');
  await assertNoSymlinkPath(fs, coreRoot);
  // DSHM CoreStore owns <dsh>/state.json; installed core trees live separately
  // under <dsh>/cores/<version>. Do not infer state.json inside cores/.
  const statePath = validateAbsolutePath(opts.statePath || path.join(path.dirname(coreRoot), 'state.json'), 'statePath');
  let state;
  try { state = parseJson(await readRegular(fs, statePath, CORE_STATE_LIMIT), 'STATE_CORRUPT', 'core state is invalid JSON'); }
  catch (e) { return { status: e.code === 'MISSING_PATH' ? 'missing' : 'corrupt', error: publicError(e) }; }
  if (!state || typeof state !== 'object' || Array.isArray(state) || !Object.hasOwn(state, 'current') || !Object.hasOwn(state, 'previous') || (state.current !== '' && typeof state.current !== 'string') || (state.previous !== '' && typeof state.previous !== 'string') || (state.history !== undefined && !Array.isArray(state.history))) return { status: 'corrupt', error: { code: 'STATE_CORRUPT', message: 'core state shape is invalid' } };
  const current = typeof state.current === 'string' ? state.current : '';
  const previous = typeof state.previous === 'string' ? state.previous : '';
  if ((current && !safeCoreVersion(current)) || (previous && !safeCoreVersion(previous))) return { status: 'corrupt', error: { code: 'STATE_CORRUPT', message: 'core version identity is invalid' }, current, previous };
  const coreDirFor = opts.coreDirFor;
  if (typeof coreDirFor !== 'function') return { status: 'unsupported', error: { code: 'CALLBACK_REQUIRED', message: 'coreDirFor callback required' }, current, previous };
  const currentInfo = current ? await inspectCoreDir(fs, safeChild(coreRoot, current)) : null;
  const previousInfo = previous ? await inspectCoreDir(fs, safeChild(coreRoot, previous)) : null;
  if (previous && (!previousInfo || !previousInfo.valid)) return { status: 'corrupt', error: { code: 'PREVIOUS_CORE_INVALID', message: 'previous core directory is not structurally valid' }, current, previous, currentInfo, previousInfo };
  let selected = currentInfo && currentInfo.valid ? current : '';
  if (!selected) {
    const versions = [];
    for (const name of await fs.readdir(coreRoot)) {
      if (name === 'state.json') continue;
      if (!safeCoreVersion(name)) continue;
      const sem = parseSemver(name);
      if (!sem) continue;
      const info = await inspectCoreDir(fs, safeChild(coreRoot, name));
      if (info.valid && info.version === name) versions.push(name);
    }
    versions.sort((a, b) => compareSemver(b, a));
    selected = versions[0] || '';
  }
  return { status: current && (!currentInfo || !currentInfo.valid) ? 'corrupt' : 'ok', current, previous, selected, currentInfo, previousInfo };
}
/** Swap state.current and state.previous, preserving history and writing atomically. */
async function rollbackCore(opts = {}) {
  const fs = getFs(opts); const state = await readCoreState(opts);
  if (state.status !== 'ok') throw err(state.status === 'unsupported' ? 'UNSUPPORTED_STATE' : 'STATE_CORRUPT', 'core state cannot be safely rolled back');
  if (!state.previous || !state.previousInfo || !state.previousInfo.valid) throw err('NO_VALID_PREVIOUS', 'no structurally valid previous core is available');
  const effectiveCurrent = state.current || state.selected || '';
  if (!effectiveCurrent) throw err('CURRENT_CORE_UNKNOWN', 'effective current core cannot be resolved safely');
  if (state.previous === effectiveCurrent) throw err('CURRENT_AND_PREVIOUS_SAME', 'current and previous core are identical');
  const coreRoot = validateAbsolutePath(opts.coreRoot, 'coreRoot');
  const statePath = validateAbsolutePath(opts.statePath || path.join(path.dirname(coreRoot), 'state.json'), 'statePath');
  await assertNoSymlinkPath(fs, statePath);
  const original = await readRegular(fs, statePath, CORE_STATE_LIMIT);
  const parsed = parseJson(original, 'STATE_CORRUPT', 'core state is invalid JSON');
  if (!isRecord(parsed) || (parsed.current || '') !== state.current || (parsed.previous || '') !== state.previous) throw err('PREVIEW_STALE', 'core state changed before rollback');
  const next = { ...parsed, current: state.previous, previous: effectiveCurrent };
  const nextBytes = Buffer.from(`${JSON.stringify(next, null, 2)}\n`, 'utf8');
  try {
    await atomicWrite(fs, statePath, nextBytes);
    const readback = await readRegular(fs, statePath, CORE_STATE_LIMIT);
    if (!readback.equals(nextBytes)) throw err('CORE_STATE_READBACK_FAILED', 'core state readback did not match rollback payload');
  } catch (failure) {
    try {
      await atomicWrite(fs, statePath, original);
      const restored = await readRegular(fs, statePath, CORE_STATE_LIMIT);
      if (!restored.equals(original)) throw err('CORE_STATE_ROLLBACK_FAILED', 'state rollback readback mismatch');
    } catch (rollbackError) {
      throw Object.assign(err('CORE_STATE_ROLLBACK_FAILED', 'core state update failed and rollback could not be verified', failure), { rollbackError: publicError(rollbackError) });
    }
    throw err('CORE_STATE_WRITE_FAILED', 'core state update failed; original state was restored', failure);
  }
  const failedMarkerCleanup = await clearOldFailedMarker(fs, opts, coreRoot, statePath);
  return { ok: true, coreRolledBack: true, current: next.current, previous: next.previous, history: Array.isArray(next.history) ? next.history : [], failedMarkerCleanup };
}

async function clearOldFailedMarker(fs, opts, coreRoot, statePath) {
  let existed = null;
  try {
    const dshDir = path.dirname(coreRoot);
    const home = path.join(dshDir, 'home');
    if (path.basename(dshDir) !== 'dsh' || coreRoot !== path.join(dshDir, 'cores') || statePath !== path.join(dshDir, 'state.json') ||
        (opts.homeDir && validateAbsolutePath(opts.homeDir) !== home)) {
      return { existed, cleared: false, status: 'failed', reason: '无法核实 DSHM 正常 home 的失败标记路径，未删除。' };
    }
    await assertNoSymlinkPath(fs, home, { allowMissingLeaf: true });
    const file = safeChild(home, FAILED_MARKER);
    const st = await lstatOrNull(fs, file);
    if (!st) return { existed: false, cleared: false, status: 'not-needed', reason: null };
    existed = true;
    if (!st.isFile() || st.isSymbolicLink()) return { existed, cleared: false, status: 'failed', reason: '旧失败标记不是普通文件或是符号链接，未删除。' };
    const latest = await lstatOrNull(fs, file);
    if (!latest) return { existed, cleared: false, status: 'not-needed', reason: null };
    if (!latest.isFile() || latest.dev !== st.dev || latest.ino !== st.ino || latest.ctimeMs !== st.ctimeMs) {
      return { existed, cleared: false, status: 'failed', reason: '旧失败标记发生变化，未删除。' };
    }
    try { await fs.unlink(file); }
    catch (e) { if (e.code === 'ENOENT') return { existed, cleared: false, status: 'not-needed', reason: null }; throw e; }
    const remaining = await lstatOrNull(fs, file);
    return remaining ? { existed, cleared: false, status: 'failed', reason: '旧失败标记路径仍有文件，无法确认已清除。' }
      : { existed, cleared: true, status: 'cleared', reason: null };
  } catch (e) {
    return { existed, cleared: false, status: 'failed', reason: e.code === 'SYMLINK_REJECTED' ? '正常 home 路径包含符号链接，未删除。'
      : (e.code === 'EACCES' || e.code === 'EPERM' ? '无权读取或删除旧失败标记。' : '无法清除或回读确认旧失败标记。') };
  }
}

/** Persist external-boot-rescue intent; does not start or restart Host. */
async function scheduleSafeMode(opts = {}) {
  const fs = getFs(opts); const recoveryDir = validateAbsolutePath(opts.recoveryDir, 'recoveryDir');
  await assertNoSymlinkPath(fs, recoveryDir);
  const st = await fs.lstat(recoveryDir);
  if (!st.isDirectory() || path.basename(recoveryDir) !== 'recovery' || path.basename(path.dirname(recoveryDir)) !== 'dsh') throw err('UNSUPPORTED_LAYOUT', 'recovery directory layout is unsupported');
  const createdAt = new Date().toISOString();
  const backup = opts.backup;
  if (!(await verifyPrivateSnapshotDigest(fs, opts, backup))) throw err('INVALID_BACKUP', '安全模式的私有配置快照未通过验证。');
  const flag = { version: 1, createdAt, source: 'external-boot-rescue', backup };
  const flagPath = safeChild(recoveryDir, 'safe-mode.flag');
  const status = await readSafeModeStatus(opts);
  assertSafeModeCanBeScheduled(status);
  const bytes = Buffer.from(`${JSON.stringify(flag, null, 2)}\n`, 'utf8');
  const temp = safeChild(recoveryDir, `.safe-mode-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
  try {
    await atomicWrite(fs, temp, bytes);
    // Publish atomically without ever replacing a marker concurrently created by native recovery.
    await assertNoSymlinkPath(fs, recoveryDir);
    try { await fs.link(temp, flagPath); }
    catch (e) {
      if (e.code === 'EEXIST') throw err('SAFE_FLAG_CONFLICT', '预览后已有安全模式标记，未覆盖；请刷新状态。');
      if (['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EPERM'].includes(e.code)) throw err('SAFE_FLAG_PUBLISH_UNSUPPORTED', '无法安全创建标记且保证不覆盖原生安排，请使用原生恢复页。', e);
      throw e;
    }
    await syncDirectory(fs, recoveryDir);
    const readback = await readBoundedMetadata(fs, flagPath, SAFE_FLAG_LIMIT);
    if (!readback.equals(bytes)) throw err('SAFE_FLAG_WRITE_UNVERIFIED', '安全模式标记写入后未通过回读验证，请刷新状态。');
  } finally { await fs.unlink(temp).catch(() => {}); }
  return { scheduled: true, flag: { ...flag }, restartRequired: true };
}
function assertSafeModeCanBeScheduled(current) {
  if (current.active) throw err('SAFE_MODE_ACTIVE', '当前已处于 safe-home，外装插件不能再次安排安全模式。');
  if (current.pending) throw err('SAFE_FLAG_CONFLICT', current.owned ? '本插件已安排安全模式，请勿重复进入。' : '已有原生或其他来源的安全模式安排，或其所有权无法证明；请使用原生恢复页处理。');
  if (current.flagStatus !== 'missing') throw err('SAFE_FLAG_CONFLICT', '安全模式标记损坏或无法读取，不能覆盖；请使用原生恢复页检查。');
}
async function previewSafeMode(opts = {}) {
  const support = await probeSupport(opts);
  if (!support.supported) throw err('UNSUPPORTED', 'safe mode is not supported by this Host layout');
  const current = await readSafeModeStatus({ ...opts, recoveryDir: support.recoveryDir });
  assertSafeModeCanBeScheduled(current);
  const config = await readConfigurationStatus(opts);
  if (config.status !== 'ok') throw err('CONFIG_NOT_SNAPSHOTABLE', 'configuration cannot be snapshotted safely');
  return { recoveryDir: support.recoveryDir, config, requiresPrivateBackup: true, requiresConfirm: true, action: 'schedule-safe-mode' };
}
async function enterSafeMode(opts = {}) {
  if (opts.confirm !== true) throw err('CONFIRMATION_REQUIRED', 'explicit confirmation is required to schedule safe mode');
  const preview = await previewSafeMode(opts);
  const backup = await createPrivateConfigSnapshot(opts);
  try {
    const scheduled = await scheduleSafeMode({ ...opts, recoveryDir: preview.recoveryDir, backup: backup.backupId });
    return { ok: true, backup, ...scheduled };
  } catch (e) {
    // Private backup is retained intentionally for audit/recovery; no flag is
    // removed unless scheduleSafeMode successfully wrote this exact flag.
    throw e;
  }
}
/** Generic single-use preview capability for route-dispatched recovery actions. */
async function previewRecoveryAction(opts = {}) {
  const action = normalizeAction(opts.targetAction || opts.action);
  let details;
  let privateSnapshotDigest = null;
  if (action === 'restore-checkpoint') {
    const support = await probeSupport(opts);
    if (!support.supported) throw err('UNSUPPORTED', 'native recovery is not supported by this Host layout');
    const checked = await validateCheckpoint({ ...opts, checkpointDir: checkpointPath(support.recoveryDir, opts.slot) });
    const strictCoreIdentity = opts.strictCoreIdentity === true;
    if (strictCoreIdentity) await assertCheckpointTarget(getFs(opts), { ...opts, recoveryDir: support.recoveryDir }, checked.manifest);
    details = { slot: String(opts.slot), strictCoreIdentity, recoveryDir: support.recoveryDir, manifest: summarizeManifest(checked.manifest), digest: checkpointDigest(checked), requiresConfirm: true };
  } else if (action === 'rollback-core') {
    const state = await readCoreState(opts);
    const effectiveCurrent = state.current || state.selected || '';
    if (state.status !== 'ok' || !state.previous || !state.previousInfo?.valid) throw err('NO_VALID_PREVIOUS', 'no structurally valid previous core is available');
    if (!effectiveCurrent) throw err('CURRENT_CORE_UNKNOWN', 'effective current core cannot be resolved safely');
    if (state.previous === effectiveCurrent) throw err('CURRENT_AND_PREVIOUS_SAME', 'current and previous core are identical');
    details = { current: state.current, previous: state.previous, target: state.previous, requiresConfirm: true };
  } else if (action === 'enter-safe-mode') {
    details = await previewSafeMode(opts);
  } else if (action === 'cancel-safe-mode') {
    const support = await probeSupport(opts);
    if (!support.supported) throw err('UNSUPPORTED', '当前布局不支持安全模式操作。');
    const markerOpts = { ...opts, recoveryDir: support.recoveryDir };
    const inspected = await inspectSafeFlag(getFs(opts), markerOpts);
    const { status, snapshotDigest } = await safeModeEvidenceFor(markerOpts, inspected);
    if (!status.canCancel) {
      throw err('OWNERSHIP_UNPROVEN', '仅可取消本插件拥有且快照完整的待生效安排；其他标记请使用原生恢复页处理。');
    }
    privateSnapshotDigest = snapshotDigest;
    details = { flag: { version: 1, source: inspected.flag.source, createdAt: inspected.flag.createdAt, backup: inspected.flag.backup }, flagDigest: inspected.digest, recoveryDir: support.recoveryDir, requiresConfirm: true };
  } else {
    throw err('INVALID_ACTION', 'unsupported recovery action');
  }
  const previewId = crypto.randomBytes(24).toString('base64url');
  const binding = crypto.createHash('sha256').update(JSON.stringify({ action, details })).digest('hex');
  PREVIEWS.set(previewId, { action, binding, details, privateSnapshotDigest, expiresAt: Date.now() + PREVIEW_TTL_MS });
  return { ...details, targetAction: action, previewId, expiresInMs: PREVIEW_TTL_MS };
}
/** Execute a generic action only after exact preview confirmation and revalidation. */
async function executeRecoveryAction(opts = {}) {
  if (opts.confirm !== true) throw err('CONFIRMATION_REQUIRED', 'explicit confirmation is required');
  const entry = PREVIEWS.get(opts.previewId);
  if (!entry || entry.expiresAt <= Date.now()) { PREVIEWS.delete(opts.previewId); throw err('PREVIEW_EXPIRED', 'preview is missing or expired'); }
  const action = normalizeAction(opts.targetAction || opts.action);
  if (action !== entry.action) throw err('PREVIEW_MISMATCH', 'preview does not match this action');
  PREVIEWS.delete(opts.previewId);
  if (action === 'restore-checkpoint') {
    const support = await probeSupport(opts);
    if (!support.supported || support.recoveryDir !== entry.details.recoveryDir || String(opts.slot) !== entry.details.slot ||
        (opts.strictCoreIdentity === true) !== entry.details.strictCoreIdentity) throw err('PREVIEW_MISMATCH', 'preview does not match this checkpoint');
    const checkpointDir = checkpointPath(support.recoveryDir, opts.slot);
    return restoreCheckpoint({ ...opts, recoveryDir: support.recoveryDir, checkpointDir, previewDigest: entry.details.digest, previewExpiresAt: entry.expiresAt });
  }
  if (action === 'rollback-core') {
    const state = await readCoreState(opts);
    const binding = crypto.createHash('sha256').update(JSON.stringify({ action, details: { current: state.current, previous: state.previous, target: state.previous, requiresConfirm: true } })).digest('hex');
    if (binding !== entry.binding) throw err('PREVIEW_STALE', 'core state changed after preview');
    return rollbackCore(opts);
  }
  if (action === 'enter-safe-mode') return enterSafeMode(opts);
  if (action === 'cancel-safe-mode') {
    const support = await probeSupport(opts);
    if (!support.supported || support.recoveryDir !== entry.details.recoveryDir) throw err('PREVIEW_MISMATCH', '安全模式标记路径已改变，请重新预览。');
    if (!entry.privateSnapshotDigest) throw err('OWNERSHIP_UNPROVEN', '取消预览未绑定私有快照，请重新预览。');
    const result = await cancelOwnedSafeMode({ ...opts, recoveryDir: support.recoveryDir, expected: entry.details.flag, expectedDigest: entry.details.flagDigest, expectedSnapshotDigest: entry.privateSnapshotDigest });
    if (result.reason === 'snapshot-changed') throw err('OWNERSHIP_UNPROVEN', '安全模式的私有快照与取消预览不一致，未取消。请重新预览。');
    if (!result.cancelled) throw err('OWNERSHIP_UNPROVEN', '安全模式标记已改变、已生效或私有快照无法验证，未取消。请刷新状态。');
    return result;
  }
  throw err('INVALID_ACTION', 'unsupported recovery action');
}
function normalizeAction(value) {
  const action = String(value || '');
  const aliases = new Map([
    ['restore', 'restore-checkpoint'], ['checkpoint-restore', 'restore-checkpoint'],
    ['rollback', 'rollback-core'], ['core-rollback', 'rollback-core'],
    ['safe-mode-enter', 'enter-safe-mode'], ['enter-safe-mode', 'enter-safe-mode'],
    ['safe-mode-cancel', 'cancel-safe-mode'], ['cancel-safe-mode', 'cancel-safe-mode'],
  ]);
  return aliases.get(action) || action;
}
/** Only remove this module's own flag when the complete ownership marker matches. */
async function cancelOwnedSafeMode(opts = {}) {
  const fs = getFs(opts); const recoveryDir = validateAbsolutePath(opts.recoveryDir, 'recoveryDir');
  const expected = opts.expected;
  if (!isOwnedFlagShape(expected)) return { cancelled: false, reason: 'ownership-proof-missing' };
  const flagPath = safeChild(recoveryDir, 'safe-mode.flag');
  try {
    const inspected = await inspectSafeFlag(fs, opts);
    const { flag: actual, digest } = inspected;
    if (!isOwnedFlagShape(actual) || actual.createdAt !== expected.createdAt || actual.backup !== expected.backup || (opts.expectedDigest && opts.expectedDigest !== digest)) return { cancelled: false, reason: 'ownership-mismatch' };
    const { status, snapshotDigest } = await safeModeEvidenceFor(opts, inspected);
    if (opts.expectedSnapshotDigest !== undefined && snapshotDigest !== opts.expectedSnapshotDigest) return { cancelled: false, reason: 'snapshot-changed' };
    if (!status.canCancel) return { cancelled: false, reason: 'ownership-proof-missing' };
    if ((await inspectSafeFlag(fs, opts)).digest !== digest) return { cancelled: false, reason: 'flag-changed' };
    await fs.unlink(flagPath);
    return { cancelled: true };
  } catch (e) { if (e.code === 'MISSING_PATH' || e.code === 'ENOENT') return { cancelled: false, reason: 'flag-absent' }; throw e; }
}

/** Export bounded diagnostic JSON with secret/path redaction; no raw env or tokens. */
async function exportDiagnostics(opts = {}) {
  const fs = getFs(opts); const maxBytes = Math.min(Number.isSafeInteger(opts.maxBytes) ? opts.maxBytes : 256 * 1024, 1024 * 1024);
  const input = opts.diagnostics || {};
  const scrub = (value, key = '', depth = 0) => {
    if (depth > 8) return '[depth-limited]';
    if (/token|secret|password|authorization|cookie|credential|private.?key/i.test(key)) return '[REDACTED]';
    if (typeof value === 'string') return redactString(value).slice(0, 4096);
    if (value === null || typeof value === 'boolean' || typeof value === 'number') return value;
    if (Array.isArray(value)) return value.slice(0, 200).map((x) => scrub(x, key, depth + 1));
    if (typeof value === 'object') {
      const out = {};
      for (const k of Object.keys(value).slice(0, 200)) out[k] = scrub(value[k], k, depth + 1);
      return out;
    }
    return String(value).slice(0, 256);
  };
  function redactString(s) {
    return s
      .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_TOKEN]')
      .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [REDACTED]')
      .replace(/([?&](?:token|code|key|secret)=)[^&\s]+/gi, '$1[REDACTED]')
      .replace(/\b[A-Z]:\\[^\s"']+|\/(?:storage|data|Users)\/[^\s"']+/g, '[LOCAL_PATH]');
  }
  const report = {
    schemaVersion: 1,
    createdAt: new Date().toISOString(),
    appVersion: cleanLabel(opts.appVersion),
    safeMode: opts.safeMode === true,
    status: cleanLabel(opts.status),
    diagnostics: scrub(input),
  };
  let bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
  if (bytes.length > maxBytes) {
    report.diagnostics = { truncated: true, summary: 'diagnostic export exceeded configured size limit' };
    bytes = Buffer.from(`${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }
  if (!opts.outputPath) return { bytes, report };
  const output = validateAbsolutePath(opts.outputPath, 'outputPath');
  await assertNoSymlinkPath(fs, output, { allowMissingLeaf: true });
  await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
  await atomicWrite(fs, output, bytes);
  return { path: output, bytesWritten: bytes.length, report };
}

export {
  CHECKPOINT_VERSION,
  MAX_FILE_BYTES,
  CHECKPOINT_FILES,
  RecoveryError,
  probeSupport,
  readSafeModeStatus,
  readHomeStatus,
  readConfigurationStatus,
  readFailureStatus,
  createCheckpoint,
  createPrivateConfigSnapshot,
  validateCheckpoint,
  restoreCheckpoint,
  getRecoveryState,
  previewRecovery,
  executeRecovery,
  readCoreState,
  rollbackCore,
  scheduleSafeMode,
  previewSafeMode,
  enterSafeMode,
  previewRecoveryAction,
  executeRecoveryAction,
  cancelOwnedSafeMode,
  exportDiagnostics,
  parseSemver,
  compareSemver,
};
