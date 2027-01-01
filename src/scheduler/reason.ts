/**
 * Why an item waits. A reason that names other work, or the figures of a GitHub owner, is
 * `restricted`: a reader who cannot see every one of its `projects` reads `redacted` instead.
 */
export interface Reason {
  text: string;
  restricted: { projects: readonly string[]; redacted: string } | null;
}

export function reason(text: string): Reason {
  return { text, restricted: null };
}

export function restricted(text: string, projects: readonly string[], redacted: string): Reason {
  return { text, restricted: { projects, redacted } };
}

export function prefixed(prefix: string, r: Reason): Reason {
  return {
    text: `${prefix}${r.text}`,
    restricted: r.restricted && { ...r.restricted, redacted: `${prefix}${r.restricted.redacted}` },
  };
}

/** The reasons as a reader who sees only the projects `canSee` accepts may read them. */
export function redact(
  reasons: readonly Reason[],
  canSee: (projectId: string) => boolean,
): Reason[] {
  return reasons.map((r) =>
    r.restricted === null || r.restricted.projects.every(canSee)
      ? r
      : reason(r.restricted.redacted),
  );
}

export const texts = (reasons: readonly Reason[]): string[] => reasons.map((r) => r.text);
