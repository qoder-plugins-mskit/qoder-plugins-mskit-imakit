/**
 * 上传预检规则（与 skills/mskit-ima-knowledge-base/scripts/preflight-check.cjs 保持一致）。
 * 这里对内存中的 Buffer 执行同样的大小、类型、图片签名校验，并负责同名文件重命名。
 */

const MB = 1024 * 1024;

export const MAX_UPLOAD_BYTES = 50 * MB;

const EXT_MAP = {
  pdf: { media_type: 1, content_type: 'application/pdf' },
  doc: { media_type: 3, content_type: 'application/msword' },
  docx: { media_type: 3, content_type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  ppt: { media_type: 4, content_type: 'application/vnd.ms-powerpoint' },
  pptx: { media_type: 4, content_type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' },
  xls: { media_type: 5, content_type: 'application/vnd.ms-excel' },
  xlsx: { media_type: 5, content_type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' },
  csv: { media_type: 5, content_type: 'text/csv' },
  md: { media_type: 7, content_type: 'text/markdown' },
  markdown: { media_type: 7, content_type: 'text/markdown' },
  png: { media_type: 9, content_type: 'image/png' },
  jpg: { media_type: 9, content_type: 'image/jpeg' },
  jpeg: { media_type: 9, content_type: 'image/jpeg' },
  webp: { media_type: 9, content_type: 'image/webp' },
  txt: { media_type: 13, content_type: 'text/plain' },
  xmind: { media_type: 14, content_type: 'application/x-xmind' },
  mp3: { media_type: 15, content_type: 'audio/mpeg' },
  m4a: { media_type: 15, content_type: 'audio/x-m4a' },
  wav: { media_type: 15, content_type: 'audio/wav' },
  aac: { media_type: 15, content_type: 'audio/aac' },
  html: { media_type: 20, content_type: 'text/html' },
  epub: { media_type: 21, content_type: 'application/epub+zip' },
};

const CONTENT_TYPE_MAP = {};
for (const [, value] of Object.entries(EXT_MAP)) {
  if (!CONTENT_TYPE_MAP[value.content_type]) CONTENT_TYPE_MAP[value.content_type] = value.media_type;
}
Object.assign(CONTENT_TYPE_MAP, {
  'text/x-markdown': 7,
  'application/md': 7,
  'application/markdown': 7,
  'application/vnd.xmind.workbook': 14,
  'application/zip': 14,
});

const SIZE_LIMITS = {
  5: 10 * MB,
  7: 10 * MB,
  13: 10 * MB,
  14: 10 * MB,
  20: 10 * MB,
  9: 30 * MB,
  21: 50 * MB,
};
const DEFAULT_SIZE_LIMIT = 200 * MB;

const UNSUPPORTED_VIDEO_EXT = new Set(['mp4', 'avi', 'mov', 'mkv', 'wmv', 'flv', 'webm', 'm4v', 'rmvb', 'rm', '3gp']);
const UNSUPPORTED_VIDEO_CT = new Set([
  'video/mp4', 'video/x-msvideo', 'video/quicktime', 'video/x-matroska',
  'video/x-ms-wmv', 'video/x-flv', 'video/webm',
]);
const NON_FILE_EXT = {
  mhtml: { hint: '网页请用「添加链接」导入，而不是作为文件上传。' },
};
const NON_FILE_CT = {
  'application/xhtml+xml': { hint: '网页请用「添加链接」导入，而不是作为文件上传。' },
};

function extFromContentType(contentType) {
  for (const [ext, value] of Object.entries(EXT_MAP)) {
    if (value.content_type === contentType) return ext;
  }
  return '';
}

function detectImageType(buffer) {
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}

function formatSize(bytes) {
  if (bytes < MB) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / MB).toFixed(1)} MB`;
}

/**
 * @param {{ name: string, buffer: Buffer, contentType?: string }} input
 * @returns {{ pass: true, file_name: string, file_ext: string, file_size: number, media_type: number, content_type: string }
 *          | { pass: false, reason: string, file_name: string, file_ext: string, file_size: number }}
 */
export function preflightFile({ name, buffer, contentType = '' }) {
  const fileName = String(name || '');
  const match = fileName.match(/\.([^.]+)$/);
  const ext = match ? match[1].toLowerCase() : '';
  const inputCt = String(contentType || '').trim().toLowerCase();
  const base = { file_name: fileName, file_ext: ext, file_size: buffer.length };
  const fail = (reason) => ({ pass: false, ...base, reason });

  if (UNSUPPORTED_VIDEO_EXT.has(ext)) {
    return fail(`不支持上传视频文件（.${ext}）。视频网页需在 ima 桌面客户端内添加。`);
  }
  if (UNSUPPORTED_VIDEO_CT.has(inputCt)) {
    return fail(`不支持上传视频文件（${inputCt}）。视频网页需在 ima 桌面客户端内添加。`);
  }
  if (ext && NON_FILE_EXT[ext]) return fail(NON_FILE_EXT[ext].hint);
  if (inputCt && NON_FILE_CT[inputCt]) return fail(NON_FILE_CT[inputCt].hint);

  let mediaType = null;
  let ct = null;
  const ctMediaType = inputCt ? CONTENT_TYPE_MAP[inputCt] : undefined;
  const extMapping = ext ? EXT_MAP[ext] : undefined;
  if (ctMediaType != null) {
    mediaType = ctMediaType;
    ct = inputCt;
  } else if (inputCt) {
    if (extMapping) {
      mediaType = extMapping.media_type;
      ct = extMapping.content_type;
    } else {
      return fail(`不支持的文件类型（${inputCt}${ext ? ` / .${ext}` : ''}）。`);
    }
  } else if (extMapping) {
    mediaType = extMapping.media_type;
    ct = extMapping.content_type;
  } else if (ext) {
    return fail(`不支持的文件类型（.${ext}）。`);
  } else {
    return fail('文件没有扩展名，也没有可识别的 Content-Type，无法判断类型。');
  }

  const sizeLimit = SIZE_LIMITS[mediaType] || DEFAULT_SIZE_LIMIT;
  if (buffer.length > sizeLimit) {
    return fail(`文件大小 ${formatSize(buffer.length)} 超过该类型上限 ${formatSize(sizeLimit)}。`);
  }

  if (mediaType === 9) {
    const detected = detectImageType(buffer);
    if (!detected) return fail('图片签名无效：仅支持 PNG、JPEG、WebP。');
    if (detected !== ct) return fail(`图片类型 ${ct} 与文件实际签名（${detected}）不一致。`);
    if (ext && extMapping && (extMapping.media_type !== 9 || extMapping.content_type !== detected)) {
      return fail(`图片扩展名 .${ext} 与文件实际签名（${detected}）不一致。`);
    }
  }

  const resolvedExt = ext || extFromContentType(ct);
  return { pass: true, ...base, file_ext: resolvedExt, media_type: mediaType, content_type: ct };
}

/** 同名文件「保留两者」时的重命名：在扩展名前追加 _YYYYMMDDHHmmss。 */
export function timestampedName(name, date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? `${name.slice(0, dot)}_${stamp}${name.slice(dot)}` : `${name}_${stamp}`;
}

export const MEDIA_TYPE_LABELS = {
  1: 'PDF', 2: '网页', 3: 'Word', 4: 'PPT', 5: 'Excel / CSV', 6: '公众号文章', 7: 'Markdown',
  9: '图片', 11: '笔记', 12: 'AI 会话', 13: 'TXT', 14: 'XMind', 15: '音频', 16: '视频',
  19: '播客', 20: 'HTML', 21: 'EPUB', 98: 'Code', 99: '文件夹',
};
