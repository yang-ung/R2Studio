const REDACTED = "[REDACTED]";

const sensitiveEnvironmentName = /(?:^|_)(?:token|secret|password|pass|api_key|key|private_key|database_url|connection_string)(?:$|_)/i;
const sensitiveObjectKey = /(?:authorization|authentication|password|passwd|secret|token|api[_-]?key|private[_-]?key|database[_-]?url|connection[_-]?string|credential)/i;
const queryParameterPattern = /([?&])([^=?&#\s]+)=([^&#\s]*)/giu;

export interface RedactionOptions {
  secretValues?: readonly string[];
}

export function redactedValue(): string {
  return REDACTED;
}

export function secretValuesFromEnvironment(environment: NodeJS.ProcessEnv = process.env): string[] {
  return Object.entries(environment)
    .filter(([name, value]) => sensitiveEnvironmentName.test(name) && typeof value === "string" && value.length >= 4)
    .map(([, value]) => value!)
    .filter((value, index, values) => values.indexOf(value) === index)
    .sort((left, right) => right.length - left.length);
}

export function redactText(value: string, options: RedactionOptions = {}): string {
  let redacted = value;
  for (const secret of options.secretValues ?? secretValuesFromEnvironment()) {
    redacted = redacted.replaceAll(secret, REDACTED);
  }

  return redacted
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, `Bearer ${REDACTED}`)
    .replace(/\bsk-(?:[A-Za-z0-9_-]{8,})/giu, REDACTED)
    .replace(/\b(postgres(?:ql)?):\/\/[^\s/@:]+(?::[^\s/@]+)?@/giu, "$1://[REDACTED]@")
    .replace(/\b(https?):\/\/[^\s/@:]+(?::[^\s/@]+)?@/giu, "$1://[REDACTED]@")
    .replace(queryParameterPattern, redactSensitiveQueryParameter)
    .replace(/(authorization\s*[:=]\s*)(?:Bearer\s+)?[^\s,;]+/giu, `$1${REDACTED}`);
}

function redactSensitiveQueryParameter(match: string, separator: string, rawName: string): string {
  const name = decodeQueryParameterName(rawName);
  return sensitiveObjectKey.test(name) || sensitiveEnvironmentName.test(name) ? `${separator}${rawName}=${REDACTED}` : match;
}

function decodeQueryParameterName(rawName: string): string {
  try {
    return decodeURIComponent(rawName.replace(/\+/gu, " "));
  } catch {
    // Malformed percent encoding도 원문을 보존한 채 알려진 이름 패턴만 검사한다.
    return rawName;
  }
}

export function redactValue(value: unknown, options: RedactionOptions = {}): unknown {
  return redactUnknown(value, options, new WeakSet<object>());
}

function redactUnknown(value: unknown, options: RedactionOptions, seen: WeakSet<object>): unknown {
  if (typeof value === "string") return redactText(value, options);
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "undefined") return undefined;
  if (Buffer.isBuffer(value)) return `[binary ${value.byteLength} bytes]`;
  if (value instanceof Date) return value.toISOString();
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message, options),
      stack: value.stack ? redactText(value.stack, options) : undefined
    };
  }
  if (typeof value !== "object") return redactText(String(value), options);
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  if (Array.isArray(value)) return value.map((item) => redactUnknown(item, options, seen));

  const copy: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    copy[key] = sensitiveObjectKey.test(key) ? REDACTED : redactUnknown(item, options, seen);
  }
  return copy;
}
