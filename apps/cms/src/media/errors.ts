/** Only application-generated, credential-free diagnostics may reach CLI reports. */
export class MediaError extends Error {}
export class UncertainMutation extends MediaError {}

export function failureReason(error: unknown) {
  if (error instanceof MediaError) return error.message;
  if (
    error instanceof Error &&
    [
      "NoSuchKey",
      "NotFound",
      "AccessDenied",
      "NoSuchBucket",
      "PreconditionFailed",
    ].includes(error.name)
  )
    return error.name;
  return "Check configuration, storage and database access, and media integrity";
}
