// Minimal local stand-in for the two Supabase services the API routes use:
//
//   /auth/v1/user   - verifies a JWT (HS256 signature + expiry), like GoTrue
//   /rest/v1/...    - runs the query in a REAL Postgres the way PostgREST does:
//                     inside a transaction with `SET LOCAL ROLE <jwt role>` and
//                     `request.jwt.claims` set, so RLS policies, grants and
//                     auth.uid() are enforced by Postgres itself, not by this file.
//
// Only the subset of the PostgREST API that supabase-js sends from this app is
// implemented. Test-only: values are inlined as SQL literals.

import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

const b64url = (buf) => Buffer.from(buf).toString('base64url');

/** Sign a JWT the same way Supabase does (HS256 with the project JWT secret). */
export function signJwt(claims, secret) {
  const head = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(claims));
  const sig = crypto.createHmac('sha256', secret).update(`${head}.${body}`).digest('base64url');
  return `${head}.${body}.${sig}`;
}

/** Verify signature and expiry. Returns claims or null. */
export function verifyJwt(token, secret) {
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const expected = crypto.createHmac('sha256', secret).update(`${parts[0]}.${parts[1]}`).digest();
  let given;
  try { given = Buffer.from(parts[2], 'base64url'); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let claims;
  try { claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString()); } catch { return null; }
  if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null;
  return claims;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const ident = (s) => {
  if (!IDENT.test(s)) throw Object.assign(new Error(`bad identifier: ${s}`), { status: 400 });
  return `"${s}"`;
};
const lit = (v) => (v === null || v === undefined ? 'NULL' : `'${String(v).replace(/'/g, "''")}'`);

const OPS = { eq: '=', neq: '<>', gt: '>', gte: '>=', lt: '<', lte: '<=' };

function buildWhere(params) {
  const clauses = [];
  for (const [key, raw] of params) {
    if (['select', 'order', 'limit', 'offset', 'on_conflict', 'columns'].includes(key)) continue;
    const dot = raw.indexOf('.');
    const op = raw.slice(0, dot);
    const value = raw.slice(dot + 1);
    if (OPS[op]) clauses.push(`${ident(key)} ${OPS[op]} ${lit(value)}`);
    else if (op === 'is') clauses.push(`${ident(key)} IS ${/^(null|true|false)$/.test(value) ? value.toUpperCase() : 'NULL'}`);
    else if (op === 'in') clauses.push(`${ident(key)} IN (${value.replace(/^\(|\)$/g, '').split(',').map(lit).join(',')})`);
    else throw Object.assign(new Error(`unsupported filter: ${key}=${raw}`), { status: 400 });
  }
  return clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
}

function buildSelectList(select) {
  if (!select || select === '*') return '*';
  return select.split(',').map(c => ident(c.trim())).join(', ');
}

export function createSupabaseStub({ jwtSecret, psqlBin, pgHost, pgPort, pgUser, runAs }) {
  const log = []; // one entry per REST call: { method, path, role, sub }

  /** Run one statement as `role` with the JWT claims set, like PostgREST. */
  function runSql(role, claims, statement) {
    const script = [
      'BEGIN;',
      `SET LOCAL ROLE ${ident(role)};`,
      `SET LOCAL "request.jwt.claims" = ${lit(JSON.stringify(claims))};`,
      `${statement};`,
      'COMMIT;'
    ].join('\n');
    const args = ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose',
      '-h', pgHost, '-p', String(pgPort), '-U', pgUser, '-d', 'postgres'];
    const [cmd, cmdArgs] = runAs ? ['runuser', ['-u', runAs, '--', psqlBin, ...args]] : [psqlBin, args];
    return new Promise((resolve) => {
      const child = execFile(cmd, cmdArgs, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) {
          const m = /ERROR:\s+(\w{5}):\s+(.*)/.exec(stderr) || [];
          resolve({ error: { code: m[1] || 'XX000', message: m[2] || stderr.trim() } });
        } else {
          resolve({ out: stdout.trim() });
        }
      });
      child.stdin.end(script);
    });
  }

  async function handleRest(req, res, url, bodyText) {
    // Role comes from the verified Bearer JWT, exactly like PostgREST.
    const bearer = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    const claims = verifyJwt(bearer, jwtSecret);
    if (!claims) return send(res, 401, { code: 'PGRST301', message: 'JWT expired or invalid' });
    const role = claims.role || 'anon';

    const path = url.pathname.replace('/rest/v1/', '');
    log.push({ method: req.method, path, role, sub: claims.sub || null });

    const prefer = req.headers.prefer || '';
    const wantObject = (req.headers.accept || '').includes('vnd.pgrst.object');
    const body = bodyText ? JSON.parse(bodyText) : null;
    const params = [...url.searchParams];
    const selectList = buildSelectList(url.searchParams.get('select'));

    let statement;
    let isRpc = false;

    if (path.startsWith('rpc/')) {
      isRpc = true;
      const fn = ident(path.slice(4));
      const args = Object.entries(body || {}).map(([k, v]) => `${ident(k)} => ${lit(v)}`).join(', ');
      statement = `SELECT to_json(public.${fn}(${args}))`;
    } else {
      const table = `public.${ident(path)}`;
      const where = buildWhere(params);

      if (req.method === 'GET' || req.method === 'HEAD') {
        const order = url.searchParams.get('order');
        const orderSql = order
          ? 'ORDER BY ' + order.split(',').map(o => { const [c, d] = o.split('.'); return `${ident(c)} ${d === 'desc' ? 'DESC' : 'ASC'}`; }).join(', ')
          : '';
        const limit = url.searchParams.get('limit');
        const offset = url.searchParams.get('offset');
        const page = `${limit ? `LIMIT ${Number(limit)}` : ''} ${offset ? `OFFSET ${Number(offset)}` : ''}`;
        statement = `SELECT json_build_object(
          'rows', (SELECT coalesce(json_agg(t), '[]'::json) FROM (SELECT ${selectList} FROM ${table} ${where} ${orderSql} ${page}) t),
          'count', (SELECT count(*) FROM ${table} ${where}))`;
      } else if (req.method === 'POST') {
        const rows = Array.isArray(body) ? body : [body];
        const cols = [...new Set(rows.flatMap(r => Object.keys(r)))].map(ident).join(', ');
        const conflict = url.searchParams.get('on_conflict');
        const upsert = conflict && prefer.includes('merge-duplicates')
          ? `ON CONFLICT (${conflict.split(',').map(ident).join(', ')}) DO UPDATE SET ${[...new Set(rows.flatMap(r => Object.keys(r)))].map(c => `${ident(c)} = EXCLUDED.${ident(c)}`).join(', ')}`
          : '';
        statement = `WITH m AS (INSERT INTO ${table} (${cols})
            SELECT ${cols} FROM json_populate_recordset(NULL::${table}, ${lit(JSON.stringify(rows))}) ${upsert} RETURNING *)
          SELECT json_build_object('rows', (SELECT coalesce(json_agg(t), '[]'::json) FROM (SELECT ${selectList} FROM m) t), 'count', (SELECT count(*) FROM m))`;
      } else if (req.method === 'PATCH') {
        const sets = Object.keys(body).map(c => `${ident(c)} = (json_populate_record(NULL::${table}, ${lit(JSON.stringify(body))})).${ident(c)}`).join(', ');
        statement = `WITH m AS (UPDATE ${table} SET ${sets} ${where} RETURNING *)
          SELECT json_build_object('rows', (SELECT coalesce(json_agg(t), '[]'::json) FROM (SELECT ${selectList} FROM m) t), 'count', (SELECT count(*) FROM m))`;
      } else if (req.method === 'DELETE') {
        statement = `WITH m AS (DELETE FROM ${table} ${where} RETURNING *)
          SELECT json_build_object('rows', (SELECT coalesce(json_agg(t), '[]'::json) FROM (SELECT ${selectList} FROM m) t), 'count', (SELECT count(*) FROM m))`;
      } else {
        return send(res, 405, { message: 'method not supported by stub' });
      }
    }

    const result = await runSql(role, claims, statement);

    if (result.error) {
      const { code } = result.error;
      // Same mapping PostgREST uses for the cases that matter here
      const status = code === '42501' ? (role === 'anon' ? 401 : 403) : code === '23505' ? 409 : 400;
      return send(res, status, { code, message: result.error.message, details: null, hint: null });
    }

    if (isRpc) {
      const value = result.out === '' ? null : JSON.parse(result.out);
      return value === null ? send(res, 204) : send(res, 200, value);
    }

    const { rows, count } = JSON.parse(result.out);
    const headers = {};
    if (prefer.includes('count=exact')) {
      headers['Content-Range'] = `${rows.length ? `0-${rows.length - 1}` : '*'}/${count}`;
    }
    if (wantObject) {
      if (rows.length !== 1) {
        return send(res, 406, { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned', details: `The result contains ${rows.length} rows`, hint: null });
      }
      return send(res, req.method === 'POST' ? 201 : 200, rows[0], headers);
    }
    const mutation = req.method !== 'GET' && req.method !== 'HEAD';
    if (mutation && !prefer.includes('return=representation')) return send(res, req.method === 'POST' ? 201 : 204, undefined, headers);
    return send(res, req.method === 'POST' ? 201 : 200, req.method === 'HEAD' ? undefined : rows, headers);
  }

  function send(res, status, body, headers = {}) {
    res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
    res.end(body === undefined ? '' : JSON.stringify(body));
  }

  const server = http.createServer((req, res) => {
    let bodyText = '';
    req.on('data', c => { bodyText += c; });
    req.on('end', async () => {
      const url = new URL(req.url, 'http://stub');
      try {
        if (url.pathname === '/auth/v1/user') {
          const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
          const claims = verifyJwt(token, jwtSecret);
          // GoTrue only returns a user for a valid, unexpired user token
          if (!claims || !claims.sub || claims.role !== 'authenticated') {
            return send(res, 401, { code: 401, error_code: 'bad_jwt', msg: 'invalid JWT' });
          }
          return send(res, 200, {
            id: claims.sub, aud: 'authenticated', role: 'authenticated', email: claims.email,
            app_metadata: {}, user_metadata: {}, created_at: new Date(0).toISOString()
          });
        }
        if (url.pathname === '/auth/v1/token') {
          // No refresh in tests: an expired cookie session must fail, not renew
          return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
        }
        if (url.pathname.startsWith('/rest/v1/')) return await handleRest(req, res, url, bodyText);
        return send(res, 200, {}); // analytics etc.
      } catch (err) {
        return send(res, err.status || 500, { message: err.message });
      }
    });
  });

  return { server, log };
}
