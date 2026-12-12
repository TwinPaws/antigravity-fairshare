import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_LOCK_STALE_TTL_MS = 5 * 60 * 1000; // 5 minutes

export class LockBusyError extends Error {
  constructor(message, existingLock = null) {
    super(message);
    this.name = 'LockBusyError';
    this.code = 'LOCK_BUSY';
    this.existingLock = existingLock;
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true; // Process exists, no signal permission
    return false; // ESRCH or invalid PID
  }
}

function readLockMetadata(lockPath) {
  try {
    const raw = fs.readFileSync(lockPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        pid: Number(parsed.pid) || null,
        startedAtMs: Number(parsed.startedAtMs) || 0,
      };
    }
  } catch {
    // Corrupt or half-written lockfile
  }
  try {
    const st = fs.statSync(lockPath);
    return { pid: null, startedAtMs: st.mtimeMs };
  } catch {
    return null;
  }
}

export function acquireLock(
  lockPath,
  {
    staleTtlMs = DEFAULT_LOCK_STALE_TTL_MS,
    nowMs = Date.now(),
    pid = process.pid,
  } = {}
) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  const tryCreate = () => {
    const fd = fs.openSync(lockPath, 'wx');
    try {
      const payload = JSON.stringify({ pid, startedAtMs: nowMs });
      fs.writeFileSync(fd, `${payload}\n`, 'utf8');
    } finally {
      fs.closeSync(fd);
    }
  };

  try {
    tryCreate();
  } catch (err) {
    if (!err || err.code !== 'EEXIST') throw err;

    const existing = readLockMetadata(lockPath);
    const isExpired = existing ? nowMs - existing.startedAtMs > staleTtlMs : true;
    const isDead = existing?.pid ? !isProcessAlive(existing.pid) : true;

    if (isExpired || isDead) {
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkErr) {
        if (unlinkErr?.code !== 'ENOENT') throw unlinkErr;
      }
      try {
        tryCreate();
      } catch (retryErr) {
        if (retryErr?.code === 'EEXIST') {
          throw new LockBusyError(
            `Collector lock is held by another active process (${lockPath})`,
            readLockMetadata(lockPath)
          );
        }
        throw retryErr;
      }
    } else {
      throw new LockBusyError(
        `Collector lock is active (pid=${existing.pid}, startedAtMs=${existing.startedAtMs})`,
        existing
      );
    }
  }

  let released = false;
  return {
    lockPath,
    pid,
    release() {
      if (released) return;
      released = true;
      try {
        const current = readLockMetadata(lockPath);
        if (!current || current.pid === pid || current.pid === null) {
          fs.unlinkSync(lockPath);
        }
      } catch {
        // Best-effort unlock
      }
    },
  };
}

export function readState(statePath) {
  if (!statePath || !fs.existsSync(statePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}.tmp`;

  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (renameErr) {
      // Windows can occasionally throw EPERM/EACCES on atomic replace when AV scans target
      if (renameErr && (renameErr.code === 'EPERM' || renameErr.code === 'EACCES' || renameErr.code === 'EBUSY')) {
        fs.copyFileSync(tmpPath, filePath);
        fs.unlinkSync(tmpPath);
      } else {
        throw renameErr;
      }
    }
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup error
    }
    throw err;
  }
}

export function writeStateAtomic(statePath, state) {
  const serialized = `${JSON.stringify({ schemaVersion: 1, ...state }, null, 2)}\n`;
  writeFileAtomic(statePath, serialized);
}
