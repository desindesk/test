import { Injectable } from '@nestjs/common';
import { DomainError } from '@cwos/domain';

interface WindowCounter {
  timestamps: number[];
}

/**
 * In-process sliding-window rate limiter protecting public authentication, password reset,
 * verification resend, and invitation preview endpoints against brute force and enumeration.
 */
@Injectable()
export class AuthRateLimiterService {
  private readonly buckets = new Map<string, WindowCounter>();

  public checkOrThrow(params: {
    readonly key: string;
    readonly maxRequests: number;
    readonly windowMs: number;
    readonly nowMs?: number;
  }): void {
    const now = params.nowMs ?? Date.now();
    const cutoff = now - params.windowMs;
    const entry = this.buckets.get(params.key) ?? { timestamps: [] };
    entry.timestamps = entry.timestamps.filter((ts) => ts > cutoff);

    if (entry.timestamps.length >= params.maxRequests) {
      this.buckets.set(params.key, entry);
      throw new DomainError(
        'RATE_LIMITED',
        'Too many attempts. Please wait briefly before trying again.',
        429,
      );
    }

    entry.timestamps.push(now);
    this.buckets.set(params.key, entry);

    if (this.buckets.size > 5000) {
      for (const [k, v] of this.buckets.entries()) {
        if (v.timestamps.length === 0 || (v.timestamps[v.timestamps.length - 1] ?? 0) <= cutoff) {
          this.buckets.delete(k);
        }
      }
    }
  }

  public clearAllForTests(): void {
    this.buckets.clear();
  }
}
