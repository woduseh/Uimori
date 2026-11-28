const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();

function cachedFormat<Format>(
  formats: Map<string, Format>,
  options: object | undefined,
  create: () => Format
): Format {
  const key = JSON.stringify(options) ?? '';
  let format = formats.get(key);
  if (!format) {
    format = create();
    formats.set(key, format);
  }
  return format;
}

export function formatNumber(value: number, options?: Intl.NumberFormatOptions): string {
  return cachedFormat(numberFormats, options, () => new Intl.NumberFormat('ko-KR', options)).format(
    value
  );
}

export function formatDate(
  value: string | number | Date,
  options?: Intl.DateTimeFormatOptions
): string {
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  const resolved = options ?? { dateStyle: 'medium', timeStyle: 'short' };
  return cachedFormat(
    dateFormats,
    resolved,
    () => new Intl.DateTimeFormat('ko-KR', resolved)
  ).format(date);
}
