import path from 'node:path';

export function getConfig(options = {}) {
  const root = path.resolve(options.root ?? process.env.PAPERPLANE_ROOT ?? process.cwd());
  const port = Number(options.port ?? process.env.PORT ?? 3000) || 3000;
  const host = options.host ?? process.env.HOST ?? '0.0.0.0';
  const filesDir = path.resolve(options.filesDir ?? process.env.PAPERPLANE_FILES_DIR ?? path.join(root, 'files'));
  const dataDir = path.resolve(options.dataDir ?? process.env.PAPERPLANE_DATA_DIR ?? path.join(root, 'data'));
  const publicBaseUrl = String(
    options.publicBaseUrl ?? process.env.PAPERPLANE_BASE_URL ?? `http://localhost:${port}`,
  ).replace(/\/+$/, '');
  const smsTo = options.smsTo ?? process.env.PAPERPLANE_SMS_TO;
  const textbeltKey = options.textbeltKey ?? process.env.TEXTBELT_KEY ?? 'textbelt';

  return {
    root,
    port,
    host,
    filesDir,
    dataDir,
    linksFile: path.join(dataDir, 'links.json'),
    authFile: path.join(dataDir, 'auth.json'),
    publicBaseUrl,
    smsTo,
    textbeltKey,
  };
}
