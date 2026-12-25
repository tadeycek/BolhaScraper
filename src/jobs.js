// In-memory background jobs (load-all listings, export). One process, local app.

import crypto from 'node:crypto';
import fs from 'node:fs';

const jobs = new Map();
const JOB_TTL_MS = 60 * 60 * 1000; // keep finished jobs 1h
const FILE_TTL_MS = 30 * 60 * 1000; // delete generated files after 30 min

export function createJob(kind) {
  const id = crypto.randomUUID();
  const job = {
    id,
    kind,
    status: 'running',
    phase: 'starting',
    message: '',
    done: 0,
    total: 0,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    cancelled: false,
    result: null,
    error: null,
    filePath: null,
    fileName: null,
    fileSize: 0,
    mime: null,
  };
  jobs.set(id, job);
  return job;
}

export function getJob(id) {
  return jobs.get(id) || null;
}

export function updateJob(id, patch) {
  const job = jobs.get(id);
  if (!job) return null;
  Object.assign(job, patch, { updatedAt: Date.now() });
  return job;
}

export function isCancelled(id) {
  const job = jobs.get(id);
  return !job || job.cancelled;
}

export function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === 'running') {
    job.cancelled = true;
    job.status = 'cancelled';
    job.phase = 'cancelled';
    job.message = 'Cancelled';
    job.updatedAt = Date.now();
  }
  return true;
}

export function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    kind: job.kind,
    status: job.status,
    phase: job.phase,
    message: job.message,
    done: job.done,
    total: job.total,
    error: job.error,
    result: job.status === 'done' ? job.result : null,
    downloadUrl: job.filePath && job.status === 'done' ? `/api/download/${job.id}` : null,
    fileName: job.fileName,
    fileSize: job.fileSize,
  };
}

export function pruneJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.filePath && now - job.updatedAt > FILE_TTL_MS) {
      try {
        fs.unlinkSync(job.filePath);
      } catch {}
      job.filePath = null;
    }
    if (now - job.createdAt > JOB_TTL_MS) jobs.delete(id);
  }
}

const timer = setInterval(pruneJobs, 5 * 60 * 1000);
timer.unref();
