/**
 * How large a values file AlertForge reads: MAX_VALUES_BYTES, in bytes.
 *
 *   unset                      1 MiB (DEFAULT_VALUES_BYTES)
 *   a positive whole number    that many bytes, but never more than Helm's
 *                              own limit for a chart file (5 MiB): larger is
 *                              clamped to it
 *   anything else              the default
 *
 * The server and the command line tools read the same variable, so the app
 * and CI give the same answer for the same repo. A setting that is clamped
 * or not a number is said once, at start (`valuesLimitNote`), never a crash.
 */
export const VALUES_LIMIT_ENV = 'MAX_VALUES_BYTES'
export const DEFAULT_VALUES_BYTES = 1024 * 1024
/** Helm refuses a chart file larger than this (Helm 3.19). */
export const HELM_FILE_BYTES = 5 * 1024 * 1024

/** { bytes, note }: the limit, and what to say about the setting (null when nothing). */
export function valuesLimit(env = process.env) {
  const raw = env[VALUES_LIMIT_ENV]
  if (raw === undefined || raw === '') return { bytes: DEFAULT_VALUES_BYTES, note: null }
  const text = String(raw).trim()
  if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(Number(text))) {
    return { bytes: DEFAULT_VALUES_BYTES, note: `${VALUES_LIMIT_ENV}=${JSON.stringify(raw)} is not a positive whole number of bytes: using the default, ${sizeText(DEFAULT_VALUES_BYTES)}` }
  }
  const n = Number(text)
  if (n > HELM_FILE_BYTES) return { bytes: HELM_FILE_BYTES, note: `${VALUES_LIMIT_ENV}=${text} is more than Helm reads in a chart file: using ${sizeText(HELM_FILE_BYTES)}` }
  return { bytes: n, note: null }
}

export const maxValuesBytes = (env = process.env) => valuesLimit(env).bytes

/** The note about the setting, for a start-up log line; null when there is none. */
export const valuesLimitNote = (env = process.env) => valuesLimit(env).note

/**
 * How large a request body the server takes, in bytes: it follows the values
 * limit, since a page sends a whole values file (as text, or as the rows
 * of the table) in one save, and a Template save sends all its rules files.
 * Twice the values limit (a text in JSON grows: each newline and quote is
 * written as two characters) and 1 MiB more for the rest of the body.
 *
 *   MAX_VALUES_BYTES unset          3 MiB
 *   MAX_VALUES_BYTES=5242880 (max)  11 MiB
 */
export const bodyLimitBytes = (env = process.env) => 2 * valuesLimit(env).bytes + 1024 * 1024

/** 1048576 → "1 MiB (1048576 bytes)", 38000 → "37.1 KiB (38000 bytes)". */
export function sizeText(n) {
  const short = shortSize(n)
  return short === `${n} bytes` ? short : `${short} (${n} bytes)`
}

/** 1048576 → "1 MiB", 1081344 → "1.0 MiB", 38000 → "37.1 KiB", 500 → "500 bytes". */
export function shortSize(n) {
  const unit = n >= 1024 * 1024 ? ['MiB', 1024 * 1024] : n >= 1024 ? ['KiB', 1024] : null
  if (!unit) return `${n} bytes`
  const v = n / unit[1]
  return `${Number.isInteger(v) ? v : v.toFixed(1)} ${unit[0]}`
}

/**
 * What a refusal for size adds when MAX_VALUES_BYTES can still be raised
 * (`valuesBytes`, the limit in use, is under Helm's): the one place that
 * says so, for the values reader, the writer and the request limit.
 *   1048576 → ', or raise MAX_VALUES_BYTES to allow more'
 *   5242880 → ''
 */
export const raiseHint = valuesBytes => (valuesBytes < HELM_FILE_BYTES ? `, or raise ${VALUES_LIMIT_ENV} to allow more` : '')

/** What the values limit is, in a refusal: a values file or a Chart.yaml (helmYaml.js) is read up to it. */
export const VALUES_FILE_MOST = 'the most AlertForge reads in a values file'
/** What Helm's limit is, in a refusal: any other file of the repo is read up to it (readRepoFile.js). */
export const CHART_FILE_MOST = 'the most Helm reads in a chart file'
