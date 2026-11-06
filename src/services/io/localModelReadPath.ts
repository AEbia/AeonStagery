/** Preserve canonical model references; only the I/O path decodes local runtime URLs. */
export function localModelReadPath(reference: string): string {
  let path = reference;
  if (path.startsWith('asset://localhost/')) path = path.slice('asset://localhost/'.length);
  else if (path.startsWith('asset:///')) path = path.slice('asset:///'.length);
  else if (path.startsWith('asset://')) path = path.slice('asset://'.length).replace(/^\/+/, '');
  else if (path.startsWith('file://')) path = path.slice('file://'.length);
  else return reference;

  if (/^\/[a-zA-Z]:\//.test(path)) path = path.slice(1);
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

