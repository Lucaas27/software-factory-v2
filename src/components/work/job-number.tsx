/** A job's short number, set before its title. Nothing until the job has one. */
export function JobNumber({ number }: { number?: number }) {
  return number ? <span className="mr-1.5 font-mono text-xs font-normal text-muted-foreground">#{number}</span> : null;
}
