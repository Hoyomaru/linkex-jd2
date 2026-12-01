/**
 * アカウントの一覧（CSV）を読んで、Web版の保存場所に足す形にする。
 * 列は見出しの名前で探す（uid と refresh_token は必須。token・email・status・created はあれば使う。password は読まない）。
 */

/** Web版の保存場所に足す1アカウント分 */
export interface ImportAccount {
  uid: string;
  email: string;
  token: string;
  refreshToken: string;
  /** 期限（20日）の起点。refresh_token の発行時刻 */
  stampAt: number;
}

export interface ParsedAccounts {
  accounts: ImportAccount[];
  /** 足さなかった行（行番号は見出しを1行目として数える） */
  skipped: { line: number; reason: string }[];
}

/** CSVを行と値に分ける。値の中の `,`・`"`・改行は、`"` で囲んであれば値の一部として読む */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let value = '';
  let quoted = false;
  const s = text.replace(/^﻿/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        value += '"';
        i++;
      } else if (c === '"') quoted = false;
      else value += c;
    } else if (c === '"' && value === '') quoted = true;
    else if (c === ',') {
      row.push(value);
      value = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(value);
      rows.push(row);
      row = [];
      value = '';
    } else value += c;
  }
  if (value !== '' || row.length > 0) {
    row.push(value);
    rows.push(row);
  }
  return rows;
}

/** JWT の中身（署名は確かめない。発行時刻と期限と持ち主を読むだけ） */
function jwtClaims(token: string): { iat?: number; exp?: number; sub?: string } | null {
  const part = token.split('.')[1];
  if (!part) return null;
  try {
    const json = atob(
      part
        .replace(/-/g, '+')
        .replace(/_/g, '/')
        .padEnd(Math.ceil(part.length / 4) * 4, '='),
    );
    const v = JSON.parse(json);
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

const COLUMN_NAMES: Record<keyof Omit<ImportAccount, 'stampAt'> | 'status' | 'created', string[]> = {
  uid: ['uid', 'user_id'],
  email: ['email', 'mail'],
  token: ['token', 'access_token'],
  refreshToken: ['refresh_token', 'refreshtoken'],
  status: ['status'],
  created: ['created', 'created_at'],
};

export function parseAccountCsv(text: string, now: number = Date.now()): ParsedAccounts {
  const rows = parseCsv(text).filter((r) => r.some((v) => v.trim() !== ''));
  const result: ParsedAccounts = { accounts: [], skipped: [] };
  if (rows.length === 0) return result;
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (key: keyof typeof COLUMN_NAMES) => head.findIndex((h) => COLUMN_NAMES[key].includes(h));
  const idx = {
    uid: col('uid'),
    email: col('email'),
    token: col('token'),
    refreshToken: col('refreshToken'),
    status: col('status'),
    created: col('created'),
  };
  if (idx.uid < 0 || idx.refreshToken < 0) {
    result.skipped.push({ line: 1, reason: '見出しに uid と refresh_token の列がありません' });
    return result;
  }
  const seen = new Set<string>();
  rows.slice(1).forEach((r, i) => {
    const line = i + 2;
    const get = (k: number) => (k >= 0 ? (r[k] ?? '').trim() : '');
    const status = get(idx.status);
    if (idx.status >= 0 && status !== '' && status.toLowerCase() !== 'success') {
      result.skipped.push({ line, reason: '作成に失敗した行' });
      return;
    }
    const uid = get(idx.uid);
    const refreshToken = get(idx.refreshToken);
    if (!uid || !refreshToken) {
      result.skipped.push({ line, reason: 'uid か refresh_token が空です' });
      return;
    }
    const claims = jwtClaims(refreshToken);
    if (claims?.sub !== undefined && String(claims.sub) !== uid) {
      result.skipped.push({ line, reason: `refresh_token が別のアカウント（${claims.sub}）のものです` });
      return;
    }
    if (typeof claims?.exp === 'number' && claims.exp * 1000 <= now) {
      result.skipped.push({ line, reason: 'refresh_token の期限が切れています' });
      return;
    }
    if (seen.has(uid)) {
      result.skipped.push({ line, reason: '同じ uid が前の行にあります' });
      return;
    }
    seen.add(uid);
    // 期限の起点は refresh_token の発行時刻。読めなければ作った時刻、それも無ければ今（先の時刻にはしない）
    const created = Date.parse(get(idx.created));
    const issued = typeof claims?.iat === 'number' ? claims.iat * 1000 : Number.isFinite(created) ? created : now;
    result.accounts.push({ uid, email: get(idx.email), token: get(idx.token), refreshToken, stampAt: Math.min(issued, now) });
  });
  return result;
}
