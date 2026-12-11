/**
 * 30-second grace for a just-rotated refresh token.
 *
 * Two tabs (sharing one cookie) or two parallel requests can present the same refresh token at
 * the same moment. The first rotates it; without a grace the second would look like a stolen,
 * replayed token. Within GRACE_MS of a rotation, the same old token gets back the SAME new token
 * pair the first caller got; it is not treated as reuse and nothing new is issued.
 *
 * Kept in process memory only (never in the DB, which stores hashes): the raw pair lives here for
 * at most GRACE_MS. On a restart the entry is gone and a late duplicate is simply refused (401),
 * which the website treats as "already rotated by another tab" when it has a newer access token.
 * A second API instance would not share this memory; today the API runs as a single instance.
 */
export const GRACE_MS = 30_000;

export interface IssuedPair { accessToken: string; refreshToken: string; tokenType: string }

interface Entry { at: number; newTokenId: Promise<string>; pair: Promise<IssuedPair> }

export class RotationGrace {
  private entries = new Map<string, Entry>();
  constructor(private readonly now: () => number = () => Date.now()) {}

  /** The rotation already started for this token id, if it is still inside the grace window. */
  get(oldTokenId: string): Entry | undefined {
    this.sweep();
    return this.entries.get(oldTokenId);
  }

  /**
   * Record a rotation before awaiting anything, so a parallel call for the same token (in this
   * process) finds it and waits for the same pair instead of rotating a second time.
   */
  start(oldTokenId: string, rotate: () => Promise<{ pair: IssuedPair; newTokenId: string }>): Promise<IssuedPair> {
    const run = rotate();
    const entry: Entry = {
      at: this.now(),
      pair: run.then((r) => r.pair),
      newTokenId: run.then((r) => r.newTokenId),
    };
    // newTokenId is only read by a later grace caller; when the rotation fails nobody awaits it,
    // so mark it handled here (an unhandled rejection would take the whole API process down).
    entry.newTokenId.catch(() => undefined);
    this.entries.set(oldTokenId, entry);
    // A failed rotation must not be replayed to the next caller.
    run.catch(() => { if (this.entries.get(oldTokenId) === entry) this.entries.delete(oldTokenId); });
    return entry.pair;
  }

  private sweep() {
    const cutoff = this.now() - GRACE_MS;
    for (const [k, e] of this.entries) if (e.at < cutoff) this.entries.delete(k);
  }
}
