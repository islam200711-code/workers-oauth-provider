// Helpers used only by the unfaded_video_performance_diagnoser tool.

// Uploads on or after this date may be Shorts up to 3 minutes long;
// earlier uploads were limited to 60 seconds.
export const SHORTS_THREE_MINUTE_RULE_DATE = '2024-10-15';
export const SHORTS_LEGACY_MAX_SECONDS = 60;
export const SHORTS_CURRENT_MAX_SECONDS = 180;

export type VideoFormat = 'short' | 'long';
export type FormatConfidence = 'high' | 'medium' | 'low' | 'none';

export interface FormatEstimate {
  estimatedFormat: VideoFormat | 'unknown';
  formatConfidence: FormatConfidence;
  formatReason: string;
}

/**
 * Convert an ISO 8601 duration as returned by the YouTube Data API
 * (for example PT1M5S, PT2H, P1DT3M, PT0S) into whole seconds.
 * Returns null for anything that is not a valid duration.
 */
export function parseIsoDurationToSeconds(
  value: string | null | undefined,
): number | null {
  if (typeof value !== 'string') return null;
  const match = /^P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/.exec(
    value.trim(),
  );
  if (!match) return null;
  const [, weeks, days, hours, minutes, seconds] = match;
  if (
    weeks === undefined &&
    days === undefined &&
    hours === undefined &&
    minutes === undefined &&
    seconds === undefined
  ) {
    return null;
  }
  // "PT" with no components is not valid.
  if (/T$/.test(value.trim())) return null;
  return (
    Number(weeks ?? 0) * 604800 +
    Number(days ?? 0) * 86400 +
    Number(hours ?? 0) * 3600 +
    Number(minutes ?? 0) * 60 +
    Math.round(Number(seconds ?? 0))
  );
}

/**
 * Estimate whether a video is a Short from its duration and upload date.
 * Duration alone cannot prove a Short: YouTube also requires a square or
 * vertical aspect ratio, which the Data API does not expose. The result is
 * therefore always an estimate with a confidence level.
 */
export function estimateVideoFormat(
  durationSeconds: number | null,
  publishedAt: string | null | undefined,
): FormatEstimate {
  if (durationSeconds === null) {
    return {
      estimatedFormat: 'unknown',
      formatConfidence: 'none',
      formatReason: 'Video duration is unavailable, so the format cannot be estimated.',
    };
  }

  if (durationSeconds <= 0) {
    return {
      estimatedFormat: 'unknown',
      formatConfidence: 'none',
      formatReason:
        'YouTube reported a zero duration (typical of live or upcoming streams), so the format cannot be estimated.',
    };
  }

  const publishedDate =
    typeof publishedAt === 'string' && !Number.isNaN(Date.parse(publishedAt))
      ? publishedAt.slice(0, 10)
      : null;

  if (durationSeconds > SHORTS_CURRENT_MAX_SECONDS) {
    return {
      estimatedFormat: 'long',
      formatConfidence: 'high',
      formatReason: `Duration ${durationSeconds}s exceeds the ${SHORTS_CURRENT_MAX_SECONDS}s maximum for Shorts, so it cannot be a Short.`,
    };
  }

  if (durationSeconds <= SHORTS_LEGACY_MAX_SECONDS) {
    return {
      estimatedFormat: 'short',
      formatConfidence: 'medium',
      formatReason: `Duration ${durationSeconds}s is within the Shorts limit for any upload date, but the aspect ratio (square or vertical) cannot be verified through the API, so this is an estimate.`,
    };
  }

  // 61–180 seconds: depends on the upload date.
  if (publishedDate === null) {
    return {
      estimatedFormat: 'unknown',
      formatConfidence: 'none',
      formatReason: `Duration ${durationSeconds}s is only Shorts-eligible for uploads on or after ${SHORTS_THREE_MINUTE_RULE_DATE}, and the publish date is unavailable.`,
    };
  }

  if (publishedDate >= SHORTS_THREE_MINUTE_RULE_DATE) {
    return {
      estimatedFormat: 'short',
      formatConfidence: 'low',
      formatReason: `Duration ${durationSeconds}s and publish date ${publishedDate} (on or after ${SHORTS_THREE_MINUTE_RULE_DATE}) allow a Short of up to ${SHORTS_CURRENT_MAX_SECONDS}s, but a regular horizontal video of this length is equally possible; the aspect ratio cannot be verified through the API.`,
    };
  }

  return {
    estimatedFormat: 'long',
    formatConfidence: 'medium',
    formatReason: `Duration ${durationSeconds}s exceeds the ${SHORTS_LEGACY_MAX_SECONDS}s Shorts limit that applied before ${SHORTS_THREE_MINUTE_RULE_DATE} (published ${publishedDate}).`,
  };
}

export interface GoogleApiErrorDetails {
  httpStatus: number;
  status: string | null;
  message: string | null;
  reasons: string[];
  rawBody: string;
}

/**
 * Parse a Google API error response body. The body returned by Google
 * never contains the caller's access token, so it is kept in full.
 */
export function parseGoogleApiError(
  httpStatus: number,
  body: string,
): GoogleApiErrorDetails {
  let status: string | null = null;
  let message: string | null = null;
  let reasons: string[] = [];
  try {
    const parsed = JSON.parse(body) as {
      error?: {
        status?: string;
        message?: string;
        errors?: Array<{ reason?: string }>;
      };
    };
    status = parsed.error?.status ?? null;
    message = parsed.error?.message ?? null;
    reasons = (parsed.error?.errors ?? [])
      .map((item) => item.reason)
      .filter((reason): reason is string => typeof reason === 'string');
  } catch {
    // Not JSON; the raw body is still returned.
  }
  return { httpStatus, status, message, reasons, rawBody: body };
}

/**
 * True when Google's error says the requested impression metrics are not
 * accepted by the YouTube Analytics API (as opposed to another query error).
 */
export function isUnsupportedImpressionMetricError(
  error: GoogleApiErrorDetails,
): boolean {
  if (error.httpStatus !== 400) return false;
  const text = `${error.message ?? ''} ${error.rawBody}`.toLowerCase();
  return (
    text.includes('impression') &&
    /(unknown|not supported|unsupported|invalid|not valid|not a valid)/.test(text)
  );
}
