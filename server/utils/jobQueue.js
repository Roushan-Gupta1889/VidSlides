/**
 * Shared concurrency gate for CPU/disk-heavy work (yt-dlp downloads + ffmpeg scans).
 * A free-tier container with 2 vCPUs runs one job at a time and queues the rest fairly,
 * instead of thrashing every job at once.
 */

const os = require('os');

const cpuCount = os.cpus()?.length || 2;
// Locally, parallel jobs mostly split the user's own bandwidth, so two is plenty.
const DEFAULT_MAX = process.env.NODE_ENV === 'production'
  ? Math.max(1, Math.floor(cpuCount / 2))
  : 2;

class JobLimiter {
  constructor(max) {
    this.max = Math.max(1, max);
    this.active = 0;
    this.queue = [];
  }

  /**
   * Resolves when a slot is free. `onPosition(n)` is called with the 1-based queue position
   * while waiting. Returns a release function.
   */
  async acquire(onPosition) {
    if (this.active < this.max) {
      this.active++;
    } else {
      await new Promise((resolve) => {
        this.queue.push({ resolve, onPosition });
        this.notifyPositions();
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) {
        next.resolve();
      } else {
        this.active--;
      }
      this.notifyPositions();
    };
  }

  notifyPositions() {
    this.queue.forEach((entry, i) => {
      try { entry.onPosition?.(i + 1); } catch { /* ignore */ }
    });
  }

  stats() {
    return { max: this.max, active: this.active, queued: this.queue.length };
  }
}

const heavyJobs = new JobLimiter(Number(process.env.MAX_CONCURRENT_JOBS) || DEFAULT_MAX);

module.exports = { JobLimiter, heavyJobs };
