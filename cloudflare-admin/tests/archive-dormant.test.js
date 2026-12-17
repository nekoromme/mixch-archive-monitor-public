import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createApp } from '../src/app.js';

const origin = 'https://admin.example.test';
const env = { GITHUB_TOKEN: 'test_only', ADMIN_PASSWORD: 'test-only',
  LOGIN_LIMITER: { limit: async () => ({ success: true }) } };

async function fixture(activity) {
  const rows = [
    {id:'100', name:'通常'},
    {id:'200', name:'長期A'},
    {id:'300', name:'長期B', archive_all_until:'2099-12-31'},
    {id:'400', name:'再登録', archive_registered_at:'2026-12-17T02:00:00Z'},
    {id:'500', name:'長期C'},
  ];
  const app = createApp('', async (url, options) => {
    if (url.includes('/activity_state.json?ref=main')) {
      if (options.method !== 'GET' || options.headers.Accept !== 'application/vnd.github.raw+json') {
        return Response.json({}, {status:400});
      }
      if (activity === null) return Response.json({}, {status:503});
      return Response.json(activity);
    }
    if (options.method === 'GET') return Response.json({
      sha:'version', content:Buffer.from(JSON.stringify(rows)).toString('base64'),
    });
    const body = JSON.parse(options.body);
    rows.splice(0, rows.length, ...JSON.parse(Buffer.from(body.content, 'base64').toString()));
    return Response.json({ content: {sha:'saved'} });
  });
  const login = await app.fetch(new Request(origin + '/api/login', {method:'POST',
    headers:{ Origin:origin, 'Content-Type':'application/json' },
    body:JSON.stringify({password:env.ADMIN_PASSWORD})}),env,{});
  const cookie = login.headers.get('Set-Cookie').split(';')[0];
  const send = (path = '/api/watchlist?activity=1', body) => app.fetch(new Request(origin + path,{
    method:body?'POST':'GET', headers:{Cookie:cookie, Origin:origin, 'Content-Type':'application/json'},
    ...(body?{body:JSON.stringify({version:'version',...body})}:{}),
  }),env,{});
  return { rows, send };
}

test('長期対象はIDで結合し、再登録・指定中の例外・削除済みID・非表示履歴は引き継がない', async () => {
  const row = {dormant_since:'2026-12-17T02:00:00+00:00', dormant_next_check_at:'2026-12-22T09:00:00Z',
    dormant_last_attempt_at:'2026-12-22T10:00:00Z', seen_archive_ids:['private-history']};
  const f = await fixture({200:row,300:row,400:row,500:{...row,dormant_last_attempt_at:null},600:row});
  const response = await f.send();
  assert.equal(response.headers.get('X-App-Version'),'dormant-v1');
  const data = await response.json();
  assert.equal(data.meta.activityUnavailable, false);
  assert.deepEqual(data.items.filter(x=>x.dormantSince).map(x=>x.id), ['200','500']);
  assert.equal(data.items[1].dormantNextCheckAt, '2026-12-23T10:00:00.000Z');
  assert.equal(data.items[4].dormantNextCheckAt, '2026-12-22T09:00:00.000Z');
  assert.ok(!JSON.stringify(data).includes('private-history'));
  assert.equal((await f.send('/api/delete',{target:data.items[4]})).status,200);
  assert.deepEqual(f.rows.map(r=>r.id),['100','200','300','400']);
  assert.equal((await f.send('/api/update',{target:data.items[1],streamer:{id:'900',name:'別人'}})).status,200);
  assert.ok(Number.isFinite(Date.parse(f.rows[1].archive_registered_at)));
});

test('履歴が読めない場合は全員を保持して分類不能と明示する', async () => {
  for (const bad of [null, [], {200:{dormant_since:'broken'}}]) {
    const f = await fixture(bad);
    const data = await (await f.send()).json();
    assert.equal(data.meta.activityUnavailable, true);
    assert.equal(data.items.length,5);
    assert.ok(data.items.every(item=>!item.dormantSince));
  }
});

test('長期タブは通常と分離、再読み込み・復帰・並べ替え後も元IDの操作を維持する', () => {
  const html = readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  const nodes = new Map();
  const node = id => {
    if (!nodes.has(id)) nodes.set(id,{ textContent:'', innerHTML:'', hidden:true,
      querySelectorAll:()=>[], addEventListener(){}, setAttribute(k,v){this[k]=v;} });
    return nodes.get(id);
  };
  const ctx = vm.createContext({console,Response,AbortSignal,URLSearchParams,
    document:{getElementById:node,addEventListener(){},querySelectorAll:()=>[]},
    window:{addEventListener(){}},localStorage:{getItem:()=>null,setItem(){}},confirm:()=>true});
  const run = code => vm.runInContext(code,ctx);
  new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]).runInContext(ctx);
  run(`items=[
    {index:0,id:'100',name:'通常'},
    {index:1,id:'200',name:'A',dormantSince:'2026-10-01',dormantNextCheckAt:'2026-12-20T15:00:00Z'},
    {index:2,id:'300',name:'B<test>',dormantSince:'2026-10-02',dormantNextCheckAt:'2026-12-19T15:00:00Z'}];
    renderList({}); switchView('dormant');`);
  assert.equal(node('count').textContent,'2件');
  assert.equal(node('dormantPanel').hidden,false);
  assert.equal(node('archivePanel').hidden,true);
  assert.doesNotMatch(node('list').innerHTML,/deleteItem\(2\)/);
  assert.match(node('dormantList').innerHTML,/B&lt;test&gt;[\s\S]*2026\/12\/20[\s\S]*deleteItem\(2\)[\s\S]*deleteItem\(1\)/);
  run(`loadList=()=>{delete items[2].dormantSince;renderList({})};reloadCurrentView()`);
  assert.equal(node('count').textContent,'1件');
  assert.match(node('list').innerHTML,/deleteItem\(2\)/);
  assert.doesNotMatch(node('dormantList').innerHTML,/deleteItem\(2\)/);
  run("switchView('archive')");
  assert.equal(node('count').textContent,'2件');
});
