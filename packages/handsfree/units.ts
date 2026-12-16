export const BYTES_PER_MB = 1024 * 1024;

export const toMb = (bytes: number): number => Math.round(bytes / BYTES_PER_MB);

/** Resident set size of this process, in whole MB. */
export const rssMb = (): number => toMb(process.memoryUsage.rss());
