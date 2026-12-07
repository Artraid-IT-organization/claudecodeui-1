export type FileLocation = {
  line?: number;
  column?: number;
  fragment?: string;
};

export type FileReference = FileLocation & { path: string };

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Interprets an agent's Markdown destination. Consumers pass the path literally to the filesystem API. */
export function parseFileReference(destination: string | undefined, encoded = true): FileReference | null {
  const raw = destination?.trim();
  if (!raw || raw.startsWith('#') || raw.startsWith('//')) return null;
  const fragmentStart = raw.indexOf('#');
  const rawPath = fragmentStart < 0 ? raw : raw.slice(0, fragmentStart);
  const fragment = fragmentStart < 0 ? undefined : decodeComponent(raw.slice(fragmentStart + 1));
  const position = /:(\d+)(?::(\d+))?$/.exec(rawPath);
  const path = position ? rawPath.slice(0, position.index) : rawPath;
  if (/^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path)) return null;
  const decoded = encoded ? decodeComponent(path) : path;
  if (!/[\\/]/.test(decoded) && !/\.[a-z0-9]+$/i.test(decoded)) return null;
  const anchorLine = fragment ? /^L(\d+)(?:C(\d+)|-L\d+)?$/i.exec(fragment) : null;
  const coordinates = position ?? anchorLine;
  const line = coordinates ? Number(coordinates[1]) : undefined;
  const column = coordinates?.[2] ? Number(coordinates[2]) : undefined;
  return {
    path: decoded,
    ...(line && Number.isSafeInteger(line) ? { line } : {}),
    ...(column && Number.isSafeInteger(column) ? { column } : {}),
    ...(fragment && !anchorLine ? { fragment } : {}),
  };
}
