/** have a time in Seconds to make it easier to read for tokens or wait time */
export function durationToSeconds(value: string): number {
  const match = /^(\d+)([smhd])$/.exec(value);
  if (!match) {
    throw new Error(`Not a duration: ${value}`);
  }
  const amount = Number.parseInt(match[1] as string, 10);
  const unit = match[2];
  const multiplier = unit === 's' ? 1 : unit === 'm' ? 60 : unit === 'h' ? 3600 : 86_400;
  return amount * multiplier;
}
