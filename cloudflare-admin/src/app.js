/**
 * ミクチャの管理画面。監視本体と同じwatchlist.jsonを読み書きします。
 * 個人の名前、認証情報、GitHubの返答本文はログへ出しません。
 */
import { authorize } from './auth.js';
import { emptyHistory, parseFilters, summarize } from './ranking.js';
const REPOSITORY = 'nekoromme/mixch-archive-monitor-public';
const CONTENTS_URL = 'https://api.github.com/repos/' + REPOSITORY + '/contents/watchlist.json';
const BRANCH = 'main';
const VERSION = 'dormant-v1';
const AUTO_NAME = '__AUTO_NAME__:';
const CONFLICT = '一覧が別の画面や監視処理で更新されました。戻って「再読み込み」してからやり直してください。';

class UserError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

function secureResponse(response, requestId) {
  const copy = new Response(response.body, response);
  copy.headers.set('Cache-Control', 'no-store');
  copy.headers.set('X-Content-Type-Options', 'nosniff');
  copy.headers.set('X-Frame-Options', 'DENY');
  copy.headers.set('Referrer-Policy', 'no-referrer');
  copy.headers.set('X-Request-Id', requestId);
  copy.headers.set('X-App-Version', VERSION);
  // 既存画面のonclickとstyleを引き継ぐためinlineを許可。
  // 外部サイトへの通信や、他サイトからの埋め込みは許可しません。
  copy.headers.set('Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
    "connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  return copy;
}

// 日本語や絵文字を壊さないよう、UTF-8のバイト列をBase64へ変換します。
function encodeContent(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeContent(text) {
  return new TextDecoder('utf-8', { fatal: true }).decode(
    Uint8Array.from(atob(text.replace(/\s/g, '')), c => c.charCodeAt(0)));
}

// 端末の時差や時計ではなく、サーバーの日本時間で登録月を決めます。
export function monthEndJst(now = new Date()) {
  const jst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return new Date(Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth() + 1, 0))
    .toISOString().slice(0, 10);
}

function todayJst(now = new Date()) {
  return new Date(now.getTime() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function validExceptionDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value &&
    monthEndJst(date) === value;
}

function normalize(raw) {
  if (!Array.isArray(raw)) throw new UserError(502, '保存先の一覧形式が不正です。');
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || !/^\d+$/.test(String(entry.id)) ||
        typeof entry.name !== 'string') {
      throw new UserError(502, '保存先の一覧に不正な項目があります。');
    }
    if (entry.archive_all_until !== undefined && !validExceptionDate(entry.archive_all_until)) {
      throw new UserError(502, '月末までの全通知設定が不正です。既存の登録は変更していません。');
    }
    return {
      index, id: String(entry.id), name: entry.name,
      archiveEnabled: entry.archive_enabled !== false,
      pendingName: entry.name.startsWith(AUTO_NAME),
      archiveAllUntil: entry.archive_all_until >= todayJst() ? entry.archive_all_until : null,
    };
  });
}

function validateId(input) {
  if (typeof input !== 'string' || input.length > 500) {
    throw new UserError(400, '数字のIDかミクチャのURLを入力してください。');
  }
  const value = input.trim();
  const match = value.match(/^https:\/\/mixch\.tv\/u\/(\d+)(?:\/(?:live|live_archives))?\/?(?:[?#].*)?$/);
  const id = /^\d+$/.test(value) ? value : match?.[1];
  if (!id || id.length > 30) throw new UserError(400, '数字のIDかミクチャのURLを入力してください。');
  return id;
}

async function readBody(request) {
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new UserError(415, '送信形式が不正です。');
  }
  // 宣言された長さだけを信用せず、実際の受信量にも上限を付けます。
  const reader = request.body?.getReader();
  if (!reader) throw new UserError(400, '入力内容がありません。');
  const chunks = [];
  let size = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16384) {
      await reader.cancel();
      throw new UserError(413, '入力内容が長すぎます。');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  try {
    const body = JSON.parse(new TextDecoder().decode(bytes));
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error();
    return body;
  } catch { throw new UserError(400, '入力内容を読み取れませんでした。'); }
}

async function github(env, fetcher, method, body, filename = 'watchlist.json', { ref = BRANCH, allowMissing = false, raw = false } = {}) {
  // コピー時に付いた前後の改行・空白は除去。鍵そのものは表示・記録しません。
  const token = typeof env.GITHUB_TOKEN === 'string' ? env.GITHUB_TOKEN.trim() : '';
  if (!token) throw new UserError(503, 'GITHUB_TOKENが未設定です。CloudflareのVariables and Secretsを確認してください。');
  if (!/^[A-Za-z0-9_]+$/.test(token)) {
    throw new UserError(503, 'GITHUB_TOKENに鍵として使えない文字が含まれています。値にはGitHubの鍵だけを貼り付けてください。（接続診断: TOKEN_FORMAT）');
  }
  let response;
  try {
    response = await fetcher(CONTENTS_URL.replace('watchlist.json', filename) + (method === 'GET' ? '?ref=' + ref : ''), {
      method,
      headers: {
        Authorization: 'Bearer ' + token,
        // 日数の記録は大きくなっても読めるよう、内容を直接返す形式を使います。
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'mixch-watchlist-admin',
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(15000),
      // 転送先へ秘密の鍵を渡さず、応答を自分で確認します。
      redirect: 'manual',
    });
  } catch (error) {
    // 生の例外文は鍵を含む可能性があるため、固定の診断コードだけを出します。
    const reason = ['TimeoutError', 'AbortError'].includes(error?.name) ? 'TIMEOUT'
      : error?.name === 'TypeError' ? 'REQUEST_ERROR' : 'NETWORK_ERROR';
    throw new UserError(502, (method === 'GET'
      ? '保存先との通信に失敗しました。少し待って再読み込みしてください。'
      : '保存結果を確認できません。連続で保存せず、一度再読み込みして確認してください。') + '（接続診断: ' + reason + '）');
  }
  if (response.status >= 300 && response.status < 400) throw new UserError(502, '保存先から別の接続先へ転送されました。管理者へこの画面を送ってください。（接続診断: REDIRECT）');
  if (response.status === 404 && allowMissing) return null;
  if (response.status === 409 || response.status === 422) throw new UserError(409, CONFLICT);
  if ([401, 403, 404].includes(response.status)) {
    throw new UserError(502, 'GitHubとの接続を確認してください。認証の期限・権限・接続先が原因の可能性があります。');
  }
  if (!response.ok) throw new UserError(502, '保存先が応答できませんでした。再読み込みしてください。');
  try { return await response.json(); }
  catch { throw new UserError(502, '保存先の応答を読み取れませんでした。再読み込みして確認してください。'); }
}

async function getFile(env, fetcher, attempt = 0) {
  const file = await github(env, fetcher, 'GET');
  if (typeof file.sha !== 'string' || typeof file.content !== 'string') {
    throw new UserError(502, '保存先の応答形式が不正です。');
  }
  let raw;
  try { raw = JSON.parse(decodeContent(file.content)); }
  catch { throw new UserError(502, '保存先の一覧を読み取れませんでした。'); }
  const items = normalize(raw);
  // 期限を過ぎた例外だけを除去。配信者の登録や名前・履歴は消しません。
  // 読み込み直後の同時編集は最新データから再判定し、上書きを避けます。
  const expired = raw.filter(entry => entry.archive_all_until && entry.archive_all_until < todayJst());
  if (!expired.length) return { raw, items, sha: file.sha };
  expired.forEach(entry => { delete entry.archive_all_until; });
  try {
    const saved = await github(env, fetcher, 'PUT', {
      message: 'Expire month-end archive notification exceptions',
      content: encodeContent(JSON.stringify(raw, null, 2) + '\n'),
      sha: file.sha, branch: BRANCH,
    });
    if (typeof saved.content?.sha !== 'string' || !saved.content.sha) {
      throw new UserError(502, '期限切れ例外の整理結果を確認できません。再読み込みしてください。');
    }
    console.log(JSON.stringify({ event: 'archive_exceptions_expired', count: expired.length }));
    return { raw, items: normalize(raw), sha: saved.content.sha };
  } catch (error) {
    if (error.status === 409 && attempt < 2) return getFile(env, fetcher, attempt + 1);
    throw error;
  }
}

// 活動履歴は監視側だけが更新。管理画面には登録中の人の配置と予定だけを渡す。
function dateValue(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2}))?$/.test(value)) return null;
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? instant : null;
}

function attachDormancy(file, history) {
  if (!history || typeof history !== 'object' || Array.isArray(history) ||
      Object.keys(history).some(key => !/^\d+$/.test(key))) throw new Error('activity shape');
  const fields = file.items.map(item => {
    const row = history[item.id];
    if (!row || !row.dormant_since || item.archiveAllUntil) return {};
    const since = dateValue(row.dormant_since);
    if (!since) throw new Error('dormancy timestamp');
    const registered = dateValue(file.raw[item.index].archive_registered_at);
    // 手動削除後、同じIDが登録し直された場合は前の待機状態に戻さない。
    if (registered && registered >= since) return {};
    const due = dateValue(row.dormant_next_check_at);
    const attempt = dateValue(row.dormant_last_attempt_at);
    const retry = attempt && new Date(attempt.getTime() + 86400000);
    const next = retry && (!due || retry > due) ? retry : due;
    return {
      dormantSince: since.toISOString(),
      dormantNextCheckAt: next?.toISOString() ?? null,
    };
  });
  file.items.forEach((item, index) => Object.assign(item, fields[index]));
}

// 全体設定は対象一覧と別ファイルに保存し、配信者の追加・削除と競合させません。
async function monitoringSettings(env, fetcher) {
  const file = await github(env, fetcher, 'GET', undefined, 'monitor_settings.json');
  const settings = JSON.parse(decodeContent(file.content));
  if (typeof settings.enabled !== 'boolean') throw new UserError(502, '全体監視設定の形式が不正です。');
  if (settings.archive_public_only !== undefined && typeof settings.archive_public_only !== 'boolean') {
    throw new UserError(502, '公開範囲の設定が不正です。');
  }
  return { settings, version: file.sha };
}

// 配信者のチェックはIDで管理し、順位記録やアーカイブ一覧とは別に保存します。
async function rankingChecks(env, fetcher) {
  const file = await github(env, fetcher, 'GET', undefined, 'ranking-checks.json');
  try {
    const data = JSON.parse(decodeContent(file.content));
    if (typeof file.sha !== 'string' || !file.sha || data.version !== 1 ||
        !data.checked || typeof data.checked !== 'object' || Array.isArray(data.checked) ||
        Object.entries(data.checked).some(([id, value]) => !/^\d{1,30}$/.test(id) || value !== true)) {
      throw new Error();
    }
    return { checked: data.checked, version: file.sha };
  } catch { throw new UserError(502, '配信者のチェックを読み取れませんでした。既存のチェックは残っています。'); }
}

// 通知側も同じファイルを読みます。読み取れない時は、対象を復活させません。
async function rankingBlocklist(env, fetcher) {
  const file = await github(env, fetcher, 'GET', undefined, 'ranking-blocklist.json');
  try {
    const data = JSON.parse(decodeContent(file.content));
    if (typeof file.sha !== 'string' || !file.sha || data.version !== 1 ||
        !data.blocked || typeof data.blocked !== 'object' || Array.isArray(data.blocked) ||
        Object.entries(data.blocked).some(([id, value]) => !/^\d{1,30}$/.test(id) || value !== true)) {
      throw new Error();
    }
    return { blocked: data.blocked, version: file.sha };
  } catch { throw new UserError(502, 'ブロックリストを読み取れませんでした。削除済みの配信者は復元しません。再読み込みしてください。'); }
}

async function api(request, env, fetcher) {
  const path = new URL(request.url).pathname;
  if (path === '/api/ranking-blocklist') {
    if (request.method === 'GET') return json(await rankingBlocklist(env, fetcher));
    if (request.method !== 'POST') throw new UserError(405, 'ランキングの削除ボタンを使用してください。');
    if (request.headers.get('Origin') !== new URL(request.url).origin) throw new UserError(403, '送信元を確認できません。');
    const body = await readBody(request);
    if (typeof body.id !== 'string' || !/^\d{1,30}$/.test(body.id)) {
      throw new UserError(400, '削除する配信者が不正です。');
    }
    const current = await rankingBlocklist(env, fetcher);
    // 再送は成功扱い。通信が切れた後でも、二重登録や既存リストの消去を防ぐ。
    if (current.blocked[body.id] === true) return json(current);
    if (body.version !== current.version) throw new UserError(409, 'ブロックリストが更新されました。最新の一覧を取得してからやり直してください。');
    const blocked = { ...current.blocked, [body.id]: true };
    const saved = await github(env, fetcher, 'PUT', {
      message: 'Block ranking streamer from display and notifications',
      content: encodeContent(JSON.stringify({ version: 1, blocked }, null, 2) + '\n'),
      sha: current.version, branch: BRANCH,
    }, 'ranking-blocklist.json');
    if (typeof saved.content?.sha !== 'string' || !saved.content.sha) {
      throw new UserError(502, '削除の保存結果を確認できません。再読み込みしてください。');
    }
    return json({ blocked, version: saved.content.sha });
  }
  if (path === '/api/ranking-checks') {
    if (request.method === 'GET') return json(await rankingChecks(env, fetcher));
    if (request.method !== 'POST') throw new UserError(405, 'チェック欄を使用してください。');
    if (request.headers.get('Origin') !== new URL(request.url).origin) throw new UserError(403, '送信元を確認できません。');
    const body = await readBody(request);
    if (typeof body.id !== 'string' || !/^\d{1,30}$/.test(body.id) || typeof body.checked !== 'boolean') {
      throw new UserError(400, '配信者のチェック設定が不正です。');
    }
    const current = await rankingChecks(env, fetcher);
    if (body.version !== current.version) throw new UserError(409, 'チェックが別の画面で更新されました。最新のチェックを取得してから保存してください。');
    if ((current.checked[body.id] === true) === body.checked) return json(current);
    const checked = { ...current.checked };
    if (body.checked) checked[body.id] = true;
    else delete checked[body.id];
    const saved = await github(env, fetcher, 'PUT', {
      message: 'Update ranking streamer check',
      content: encodeContent(JSON.stringify({ version: 1, checked }, null, 2) + '\n'),
      sha: current.version, branch: BRANCH,
    }, 'ranking-checks.json');
    if (typeof saved.content?.sha !== 'string' || !saved.content.sha) {
      throw new UserError(502, 'チェックの保存結果を確認できません。再読み込みしてください。');
    }
    return json({ checked, version: saved.content.sha });
  }
  if (path === '/api/ranking-days') {
    if (request.method !== 'GET') throw new UserError(405, 'ランキングは読み取り専用です。');
    let filters;
    try { filters = parseFilters(new URL(request.url).searchParams); }
    catch (error) { throw new UserError(400, error.message); }
    const [history, blocklist] = await Promise.all([
      github(env, fetcher, 'GET', undefined, 'ranking-days.json',
        {ref: 'ranking-state', allowMissing: true, raw: true}),
      rankingBlocklist(env, fetcher),
    ]);
    try { return json({ ...summarize(history ?? emptyHistory(), filters, new Set(Object.keys(blocklist.blocked))),
      blocked: blocklist.blocked, blocklistVersion: blocklist.version }); }
    catch { throw new UserError(502, '日別順位記録を読み取れませんでした。既存の記録は残っています。'); }
  }
  if (path === '/api/monitoring') {
    if (request.method === 'GET') {
      const current = await monitoringSettings(env, fetcher);
      return json({ enabled: current.settings.enabled, archivePublicOnly: current.settings.archive_public_only === true, rankingEnabled: current.settings.ranking_enabled === true, rankingRecordingEnabled: current.settings.ranking_recording_enabled === true, rankingReady: current.settings.ranking_ready === true, version: current.version });
    }
    if (request.method !== 'POST') throw new UserError(405, '保存ボタンを使用してください。');
    if (request.headers.get('Origin') !== new URL(request.url).origin) throw new UserError(403, '送信元を確認できません。');
    const body = await readBody(request);
    const kind = body.kind || 'archive';
    if (!['archive', 'publicOnly', 'ranking', 'recording'].includes(kind)) throw new UserError(400, '監視の種類が不正です。');
    if (typeof body.enabled !== 'boolean') throw new UserError(400, '監視設定が不正です。');
    const current = await monitoringSettings(env, fetcher);
    if (body.version !== current.version) throw new UserError(409, CONFLICT);
    const rankingSetting = ['ranking', 'recording'].includes(kind);
    if (rankingSetting && current.settings.ranking_ready !== true) throw new UserError(409, 'ランキング監視は移行準備中です。');
    const key = kind === 'ranking' ? 'ranking_enabled' : kind === 'recording' ? 'ranking_recording_enabled' : kind === 'publicOnly' ? 'archive_public_only' : 'enabled';
    await github(env, fetcher, 'PUT', {
      message: kind === 'publicOnly' ? 'Update archive visibility filter' : (body.enabled ? 'Resume ' : 'Pause ') + kind + ' monitoring',
      content: encodeContent(JSON.stringify({ ...current.settings, [key]: body.enabled,
        ...(rankingSetting ? { ranking_changed_at: new Date().toISOString() } : {}) }, null, 2) + '\n'),
      sha: current.version, branch: BRANCH,
    }, 'monitor_settings.json');
    return json({ ok: true });
  }
  if (request.method === 'GET' && path === '/api/watchlist') {
    const withActivity = new URL(request.url).searchParams.get('activity') === '1';
    const [file, history] = await Promise.all([
      getFile(env, fetcher),
      withActivity ? github(env, fetcher, 'GET', undefined, 'activity_state.json',
        { raw: true }).catch(() => null) : null,
    ]);
    let activityUnavailable = false;
    if (withActivity) {
      try { attachDormancy(file, history); }
      catch { activityUnavailable = true; }
    }
    const counts = new Map();
    file.items.forEach(item => counts.set(item.id, (counts.get(item.id) || 0) + 1));
    return json({
      items: file.items, version: file.sha,
      meta: { count: file.items.length, appVersion: VERSION, activityUnavailable,
        duplicateIds: [...counts].filter(([, count]) => count > 1).map(([id]) => id) },
    });
  }
  if (!['/api/add', '/api/update', '/api/delete', '/api/archive-exception'].includes(path)) {
    throw new UserError(404, '指定された機能はありません。');
  }
  if (request.method !== 'POST') throw new UserError(405, 'この操作には保存ボタンを使用してください。');
  // 他サイトから、ログイン中のブラウザを勝手に操作する送信を拒否します。
  if (request.headers.get('Origin') !== new URL(request.url).origin) {
    throw new UserError(403, '別のページからの保存要求は受け付けません。');
  }
  const body = await readBody(request);
  if (typeof body.version !== 'string' || !body.version) throw new UserError(409, CONFLICT);
  const file = await getFile(env, fetcher);
  if (body.version !== file.sha) throw new UserError(409, CONFLICT);
  if (path === '/api/archive-exception') {
    const id = validateId(body.streamer?.id);
    if (typeof body.enabled !== 'boolean') throw new UserError(400, '例外設定が不正です。');
    const entries = file.raw.filter(entry => String(entry.id) === id);
    if (body.enabled) {
      if (!entries.length) {
        const entry = { id, name: AUTO_NAME + id, archive_registered_at: new Date().toISOString() };
        file.raw.push(entry);
        entries.push(entry);
      }
      // 既に登録済みの人も、重複させずに当月末までの例外へ追加できます。
      entries.forEach(entry => { entry.archive_all_until = monthEndJst(); });
    } else {
      entries.forEach(entry => { delete entry.archive_all_until; });
    }
  } else if (path === '/api/add') {
    const id = validateId(body.streamer?.id);
    if (file.items.some(item => item.id === id)) throw new UserError(400, '同じIDは既に登録されています。');
    const monthEndException = body.streamer?.monthEndException;
    if (monthEndException !== undefined && typeof monthEndException !== 'boolean') {
      throw new UserError(400, '月末までの例外追加のチェックが不正です。');
    }
    const entry = { id, name: AUTO_NAME + id, archive_registered_at: new Date().toISOString() };
    // 通常登録と例外指定を1回の保存で確定し、片方だけ成功する状態を防ぐ。
    // 期限の計算と一覧表示は、既存の例外登録と同じ仕組みを使います。
    if (monthEndException === true) entry.archive_all_until = monthEndJst();
    file.raw.push(entry);
  } else {
    const target = body.target;
    const entry = Number.isInteger(target?.index) && target.index >= 0
      ? file.items[target.index] : null;
    if (!entry || entry.id !== target.id || entry.name !== target.name) {
      throw new UserError(409, CONFLICT);
    }
    if (path === '/api/delete') {
      file.raw.splice(target.index, 1);
    } else {
      const id = validateId(body.streamer?.id);
      const name = body.streamer?.name;
      if (typeof name !== 'string' || !name.trim() || name.length > 200) {
        throw new UserError(400, '配信者名を1～200文字で入力してください。');
      }
      if (file.items.some(item => item.index !== target.index && item.id === id)) {
        throw new UserError(400, '同じIDは既に登録されています。');
      }
      file.raw[target.index] = { ...file.raw[target.index], id, name: name.trim() };
      // 例外は特定のIDに対する指定。IDを別人へ変更した際は引き継ぎません。
      if (entry.id !== id) {
        delete file.raw[target.index].archive_all_until;
        file.raw[target.index].archive_registered_at = new Date().toISOString();
      }
      delete file.raw[target.index].archive_enabled;
    }
  }
  // shaの一致をGitHub側でも検証し、監視処理との同時更新による上書きを防ぎます。
  await github(env, fetcher, 'PUT', {
    message: 'Update watchlist from Cloudflare admin',
    content: encodeContent(JSON.stringify(file.raw, null, 2) + '\n'),
    sha: file.sha, branch: BRANCH,
  });
  return json({ ok: true, message: path === '/api/add'
    ? (body.streamer?.monthEndException === true
      ? '登録しました。今月末まで限定公開も通知します。名前は通常1～2分で自動取得されます。'
      : '登録しました。名前は通常1～2分で自動取得されます。') : '保存しました' });
}

// fetcherだけ差し替え可能にし、テストから本物のGitHubへ書き込まない構造です。
export function createApp(html, fetcher = (...args) => fetch(...args), loginHtml = '<title>ログイン</title>') {
  return {
    async fetch(request, env, ctx) {
      const requestId = crypto.randomUUID();
      const start = Date.now();
      let response;
      try {
        const authResponse = await authorize(request, env, loginHtml, readBody);
        const path = new URL(request.url).pathname;
        if (authResponse) {
          response = authResponse;
        } else if (path.startsWith('/api/')) {
          response = await api(request, env, fetcher);
        } else if ((path === '/' || path === '/index.html') && request.method === 'GET') {
          response = new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        } else {
          throw new UserError(404, 'ページが見つかりません。');
        }
      } catch (error) {
        const status = error instanceof UserError ? error.status : 500;
        const message = error instanceof UserError ? error.message : '処理に失敗しました。開き直してください。';
        response = json({ error: message, requestId }, status);
      }
      // 問い合わせ時は画面の確認番号から追跡できます。秘密情報は記録しません。
      console.log(JSON.stringify({ event: 'admin_request', requestId,
        method: request.method, status: response.status, elapsedMs: Date.now() - start }));
      return secureResponse(response, requestId);
    },
  };
}
