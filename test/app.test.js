const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { newDb, DataType } = require('pg-mem');
const { createApp } = require('../app');

test('質問・回答・検索・削除連動とエラー処理', async t => {
  let pool;
  if (process.env.TEST_DATABASE_URL) {
    const { Pool } = require('pg');
    const admin = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    const schema = `qa_test_${Date.now()}_${process.pid}`;
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, options: `-c search_path=${schema}` });
    t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  } else {
  const db = newDb();
  // pg-memに未実装のPostgreSQL標準関数を補う。
  db.public.registerFunction({ name: 'trim', args: [DataType.text], returns: DataType.text, implementation: value => value.trim() });
  db.public.registerFunction({ name: 'length', args: [DataType.text], returns: DataType.integer, implementation: value => [...value].length });
  db.public.none(fs.readFileSync(path.join(__dirname, '../db/schema.sql'), 'utf8'));
  const { Pool } = db.adapters.createPg();
  pool = new Pool();
  t.after(() => pool.end());
  }
  const server = createApp(pool).listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const previousOrigin = process.env.APP_ORIGIN;
  process.env.APP_ORIGIN = base;
  t.after(() => { if (previousOrigin === undefined) delete process.env.APP_ORIGIN; else process.env.APP_ORIGIN = previousOrigin; });
  t.after(async () => { await new Promise(resolve => server.close(resolve)); });
  let cookie = '', csrf = '';
  const get = url => fetch(base + url, { headers: { cookie }, redirect: 'manual' });
  const post = (url, data, headers = {}) => fetch(base + url, { method: 'POST', body: new URLSearchParams({ _csrf: csrf, ...data }), redirect: 'manual', headers: { cookie, origin: base, ...headers } });
  async function adopt(response) {
    cookie = response.headers.get('set-cookie').split(';')[0];
    csrf = (await (await get('/questions')).text()).match(/name="_csrf" value="([a-f0-9]+)"/)[1];
  }
  let response = await get('/questions');
  assert.equal(response.status, 200);
  assert.match(await response.text(), /まだ質問がありません/);
  assert.equal((await post('/questions', { title: '未認証' })).status, 401);
  assert.equal((await post('/questions/1/best-answer', { answer_id: '1' })).status, 401);
  assert.equal((await post('/questions/1/answers/1/like', { action: 'add' })).status, 401);
  assert.equal((await get('/notifications')).status, 303);
  assert.equal((await post('/notifications/read-all', {})).status, 401);
  assert.equal((await get('/questions/new')).status, 303);
  assert.equal((await fetch(base + '/login', { method: 'POST', body: new URLSearchParams({}) })).status, 403);
  response = await post('/register', { login_id: 'tester_a', display_name: 'テスト', password: 'Test-password-123!', password_confirm: 'Test-password-123!' });
  assert.equal(response.status, 303);
  assert.match(response.headers.get('set-cookie'), /HttpOnly/);
  assert.match(response.headers.get('set-cookie'), /SameSite=Lax/);
  await adopt(response);
  const accountA = { cookie, csrf };
  const user = (await pool.query('SELECT * FROM users')).rows[0];
  assert.equal(user.email, null);
  assert.match(user.password_hash, /^scrypt\$/);
  assert.ok(!user.password_hash.includes('Test-password-123!'));
  const token = cookie.split('=')[1];
  assert.notEqual((await pool.query('SELECT * FROM user_sessions')).rows[0].token_hash, token);
  response = await post('/register', { login_id: 'tester_a', display_name: '重複', password: 'Test-password-123!', password_confirm: 'Test-password-123!' });
  assert.equal(response.status, 422);
  response = await post('/questions', { title: ' ', content: ' ', category: '不正' });
  assert.equal(response.status, 422);
  assert.equal((await pool.query('SELECT * FROM questions')).rows.length, 0);
  response = await post('/questions', { title: '<script>alert(1)</script>', content: 'Expressの質問', author_name: 'テスト', category: '授業', status: 'resolved' });
  assert.equal(response.status, 303);
  const url = response.headers.get('location');
  assert.equal((await pool.query('SELECT status FROM questions WHERE id=$1', [url.split('/').pop()])).rows[0].status, 'unresolved');
  response = await get(url);
  const html = await response.text();
  assert.match(html, /&lt;script&gt;/);
  assert.doesNotMatch(html, /<script>alert/);
  response = await get(url + '/edit'); assert.equal(response.status, 200);
  assert.match(await response.text(), /name="_method" value="PATCH"/);
  assert.equal((await post(url, { _method: 'PATCH', _csrf: 'invalid' })).status, 403);
  response = await post(url, { _method: 'PATCH', title: 'DBの質問', content: '更新内容', category: 'その他' });
  assert.equal(response.status, 303);
  assert.equal((await pool.query('SELECT * FROM questions')).rows[0].title, 'DBの質問');
  for (const content of ['回答その1', '回答その2']) {
    response = await post(url + '/answers', { author_name: '回答者', content });
    assert.equal(response.status, 303);
  }
  response = await post(url + '/answers', { author_name: '回答者', content: '' });
  assert.equal(response.status, 422);
  response = await post('/questions', { title: '別の質問', content: '別内容', author_name: '別の人', category: '課外活動' });
  const other = response.headers.get('location');
  const otherId = Number(other.split('/').pop());
  const listedIds = html => [...html.matchAll(/data-question-id="(\d+)"/g)].map(match => Number(match[1]));
  assert.deepEqual(listedIds(await (await get('/questions?sort=answers')).text()), [Number(url.split('/').pop()), otherId]);
  await pool.query("INSERT INTO answers(question_id,author_name,content) VALUES ($1,'比較用','比較回答1'),($1,'比較用','比較回答2')", [otherId]);
  assert.deepEqual(listedIds(await (await get('/questions?sort=answers')).text()), [otherId, Number(url.split('/').pop())]);
  await pool.query('DELETE FROM answers WHERE question_id=$1', [otherId]);
  assert.deepEqual(listedIds(await (await get('/questions?sort=invalid')).text()), [otherId, Number(url.split('/').pop())]);
  assert.equal((await post(url + '/status', { _method: 'PATCH', status: 'resolved' })).status, 303);
  assert.equal((await pool.query('SELECT status FROM questions WHERE id=$1', [url.split('/').pop()])).rows[0].status, 'resolved');
  assert.match(await (await get(url)).text(), /未解決に戻す/);
  assert.deepEqual(listedIds(await (await get('/questions?status=resolved&sort=answers')).text()), [Number(url.split('/').pop())]);
  assert.deepEqual(listedIds(await (await get('/questions?status=unresolved')).text()), [otherId]);
  assert.deepEqual(listedIds(await (await get('/questions?q=DB&category=' + encodeURIComponent('その他') + '&status=resolved&sort=answers')).text()), [Number(url.split('/').pop())]);
  assert.equal((await post(url + '/status', { _method: 'PATCH', status: 'unresolved' })).status, 303);
  assert.match(await (await get(url)).text(), /解決済みにする/);
  assert.equal((await post(url + '/status', { _method: 'PATCH', status: 'invalid' })).status, 422);
  assert.equal((await pool.query('SELECT status FROM questions WHERE id=$1', [url.split('/').pop()])).rows[0].status, 'unresolved');
  response = await get(other); assert.doesNotMatch(await response.text(), /回答その1/);
  response = await get('/questions?q=DB&category=' + encodeURIComponent('その他'));
  assert.equal(response.status, 200);
  const search = await response.text(); assert.match(search, /DBの質問/); assert.doesNotMatch(search, /別の質問/);
  response = await get('/questions?q=見つからない'); assert.match(await response.text(), /条件に合う質問が見つかりませんでした/);
  if (process.env.TEST_DATABASE_URL) {
    for (const literal of ['%', '_', '\\']) {
      response = await get('/questions?q=' + encodeURIComponent(literal));
      assert.equal(response.status, 200);
      assert.match(await response.text(), /条件に合う質問が見つかりませんでした/);
    }
  }
  response = await get('/questions');
  const listing = await response.text(); assert.ok(listing.indexOf('別の質問') < listing.indexOf('DBの質問'));
  const answers = (await pool.query('SELECT * FROM answers ORDER BY id')).rows;
  assert.equal((await pool.query('SELECT * FROM notifications')).rows.length, 0);
  const likePath = url + '/answers/' + answers[0].id + '/like';
  const countLikes = async answerId => (await pool.query('SELECT * FROM answer_likes WHERE answer_id=$1', [answerId])).rows.length;
  const likesView = (html, id, count, liked) => html.includes(`data-like-answer-id="${id}" data-like-count="${count}" data-liked="${liked}"`);
  assert.ok(likesView(await (await get(url)).text(), answers[0].id, 0, false));
  assert.equal((await post(likePath, { action: 'add', user_id: '99999' })).status, 303);
  const retries = await Promise.all([post(likePath, { action: 'add' }), post(likePath, { action: 'add' })]);
  assert.ok(retries.every(result => result.status === 303));
  assert.equal(await countLikes(answers[0].id), 1);
  assert.equal((await pool.query('SELECT user_id FROM answer_likes')).rows[0].user_id, user.id);
  assert.ok(likesView(await (await get(url)).text(), answers[0].id, 1, true));
  assert.equal((await post(other + '/answers/' + answers[0].id + '/like', { action: 'add' })).status, 404);
  assert.equal((await post(likePath, { action: 'invalid' })).status, 422);
  assert.equal((await post(likePath, { action: 'remove', _csrf: 'invalid' })).status, 403);
  assert.equal((await post(likePath, { action: 'remove' })).status, 303);
  assert.equal((await post(likePath, { action: 'remove' })).status, 303);
  assert.equal(await countLikes(answers[0].id), 0);
  assert.equal((await post(likePath, { action: 'add' })).status, 303);
  cookie = ''; csrf = '';
  assert.ok(likesView(await (await get(url)).text(), answers[0].id, 1, false));
  cookie = accountA.cookie; csrf = accountA.csrf;
  assert.equal((await post(url + '/best-answer', { answer_id: answers[0].id })).status, 303);
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows[0].answer_id, answers[0].id);
  assert.equal((await (await get(url)).text()).match(/class="panel answer best-answer"/g).length, 1);
  assert.equal((await post(url + '/best-answer', { answer_id: answers[1].id })).status, 303);
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows.length, 1);
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows[0].answer_id, answers[1].id);
  assert.equal((await post(other + '/best-answer', { answer_id: answers[0].id })).status, 404);
  assert.equal((await post(url + '/best-answer', { answer_id: '999999' })).status, 404);
  assert.equal((await post(url + '/best-answer', { answer_id: 'invalid' })).status, 422);
  assert.equal((await post(url + '/best-answer', { answer_id: answers[0].id, _csrf: 'invalid' })).status, 403);
  assert.equal((await post(url + '/best-answer', { answer_id: '' })).status, 303);
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows.length, 0);
  const simultaneous = await Promise.all(answers.map(answer => post(url + '/best-answer', { answer_id: answer.id })));
  assert.ok(simultaneous.every(result => result.status === 303));
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows.length, 1);
  assert.equal((await post(url + '/best-answer', { answer_id: answers[0].id })).status, 303);
  assert.equal((await post(url + '/answers', { content: '' })).status, 422);
  assert.equal((await (await get(url)).text()).match(/class="panel answer best-answer"/g).length, 1);
  assert.equal((await pool.query('SELECT status FROM questions WHERE id=$1', [answers[0].question_id])).rows[0].status, 'unresolved');
  if (process.env.TEST_DATABASE_URL) await assert.rejects(pool.query('INSERT INTO best_answers(question_id,answer_id) VALUES ($1,$2)', [otherId, answers[0].id]), error => error.code === '23503');
  // 別ユーザーは画面にも操作ボタンが出ず、直接POSTしても変更できない。
  cookie = ''; csrf = '';
  response = await post('/register', { login_id: 'tester_b', display_name: '別ユーザー', password: 'Other-password-456!', password_confirm: 'Other-password-456!' });
  assert.equal(response.status, 303); await adopt(response);
  const accountB = { cookie, csrf };
  assert.equal((await post(likePath, { action: 'add' })).status, 303);
  assert.equal(await countLikes(answers[0].id), 2);
  assert.ok(likesView(await (await get(url)).text(), answers[0].id, 2, true));
  assert.equal((await post(likePath, { action: 'remove', user_id: user.id })).status, 303);
  assert.equal(await countLikes(answers[0].id), 1);
  assert.equal((await pool.query('SELECT user_id FROM answer_likes')).rows[0].user_id, user.id);
  assert.equal((await post(likePath, { action: 'add' })).status, 303);
  const strangerPage = await (await get(url)).text();
  assert.doesNotMatch(strangerPage, /編集する|この回答を削除/);
  assert.doesNotMatch(strangerPage, /解決済みにする/);
  assert.match(strangerPage, /質問者が選んだ回答/);
  assert.doesNotMatch(strangerPage, /ベストアンサーに選ぶ|ベストアンサーを解除/);
  assert.equal((await post(url + '/best-answer', { answer_id: answers[1].id })).status, 403);
  assert.equal((await post(url + '/best-answer', { answer_id: '' })).status, 403);
  assert.equal((await post(url + '/status', { _method: 'PATCH', status: 'resolved' })).status, 403);
  assert.equal((await pool.query('SELECT status FROM questions WHERE id=$1', [url.split('/').pop()])).rows[0].status, 'unresolved');
  for (const suffix of ['/edit', '/delete']) {
    assert.equal((await get(url + suffix)).status, 403);
  }
  assert.equal((await post(url, { _method: 'PATCH', title: '不正な変更', content: '内容', category: '授業', user_id: user.id })).status, 403);
  assert.equal((await post(url, { _method: 'DELETE' })).status, 403);
  assert.equal((await post(url + '/answers/' + answers[0].id, { _method: 'DELETE' })).status, 403);
  assert.equal((await pool.query('SELECT * FROM answers')).rows.length, 2);
  assert.equal((await post('/questions', { title: 'CSRF', _csrf: 'invalid' })).status, 403);
  cookie = accountA.cookie; csrf = accountA.csrf;
  response = await post(other + '/answers/' + answers[0].id, { _method: 'DELETE' });
  assert.equal(response.status, 404);
  assert.equal((await pool.query('SELECT * FROM answers')).rows.length, 2);
  response = await post(url + '/answers/' + answers[0].id, { _method: 'DELETE' });
  assert.equal(response.status, 303);
  assert.equal(await countLikes(answers[0].id), 0);
  assert.equal((await post(likePath, { action: 'add' })).status, 404);
  assert.equal((await post(url + '/answers/' + answers[1].id + '/like', { action: 'add' })).status, 303);
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows.length, 0);
  assert.equal((await post(url + '/best-answer', { answer_id: answers[1].id })).status, 303);
  response = await get(url + '/delete');
  const deletePage = await response.text();
  assert.match(deletePage, /この操作は取り消せません/);
  assert.match(deletePage, /name="_method" value="DELETE"/);
  response = await post(url, { _method: 'DELETE' }); assert.equal(response.status, 303);
  assert.equal((await pool.query('SELECT * FROM answers')).rows.length, 0);
  assert.equal((await pool.query('SELECT * FROM answer_likes')).rows.length, 0);
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows.length, 0);
  assert.equal((await pool.query('SELECT * FROM questions')).rows[0].id, otherId);
  cookie = accountB.cookie; csrf = accountB.csrf;
  assert.equal((await post(other + '/answers', { content: '別ユーザーの回答' })).status, 303);
  const thirdPartyAnswer = (await pool.query('SELECT id FROM answers WHERE question_id=$1', [otherId])).rows[0];
  cookie = accountA.cookie; csrf = accountA.csrf;
  assert.equal((await post(other + '/best-answer', { answer_id: thirdPartyAnswer.id })).status, 303);
  assert.equal((await post(other + '/answers', { content: '退会後も残す回答' })).status, 303);
  const keptAnswer = (await pool.query('SELECT id FROM answers WHERE question_id=$1 AND user_id=$2', [otherId, user.id])).rows[0];
  assert.equal((await post(other + '/answers/' + keptAnswer.id + '/like', { action: 'add' })).status, 303);
  cookie = accountB.cookie; csrf = accountB.csrf;
  assert.equal((await post(other + '/answers/' + keptAnswer.id + '/like', { action: 'add' })).status, 303);
  assert.equal(await countLikes(keptAnswer.id), 2);
  cookie = accountA.cookie; csrf = accountA.csrf;
  // 他人からの回答を質問者だけに通知する。自分の回答やいいねでは増えない。
  let notices = (await pool.query('SELECT * FROM notifications')).rows;
  assert.equal(notices.length, 1);
  const noticeId = notices[0].id;
  assert.equal(notices[0].recipient_id, user.id);
  assert.equal(notices[0].answer_id, thirdPartyAnswer.id);
  assert.equal(notices[0].is_read, false);
  assert.match(await (await get('/questions')).text(), /通知（未読1件）/);
  assert.match(await (await get('/notifications')).text(), /別ユーザーの回答/);
  assert.equal((await post('/notifications/' + noticeId + '/open', {})).headers.get('location'), other + '#answer-' + thirdPartyAnswer.id);
  assert.equal((await pool.query('SELECT is_read FROM notifications WHERE id=$1', [noticeId])).rows[0].is_read, true);
  assert.match(await (await get('/notifications?filter=unread')).text(), /未読の通知はありません/);
  assert.equal((await post('/notifications/' + noticeId + '/read', { state: 'unread' })).status, 303);
  assert.equal((await post('/notifications/' + noticeId + '/read', { state: 'invalid' })).status, 422);
  assert.equal((await post('/notifications/read-all', { _csrf: 'invalid' })).status, 403);
  cookie = accountB.cookie; csrf = accountB.csrf;
  assert.doesNotMatch(await (await get('/notifications')).text(), /別ユーザーの回答/);
  assert.equal((await post('/notifications/' + noticeId + '/read', { state: 'read', recipient_id: user.id })).status, 404);
  assert.equal((await post('/notifications/' + noticeId + '/open', {})).status, 404);
  assert.equal((await post('/notifications/read-all', {})).status, 303);
  assert.equal((await pool.query('SELECT is_read FROM notifications WHERE id=$1', [noticeId])).rows[0].is_read, false);
  assert.equal((await post(other + '/answers', { content: '通知の追加<script>例</script>' })).status, 303);
  response = await post('/questions', { title: 'Bだけの通知先', content: '別の質問', category: 'その他' });
  const questionB = response.headers.get('location');
  cookie = accountA.cookie; csrf = accountA.csrf;
  assert.match(await (await get('/notifications')).text(), /&lt;script&gt;/);
  assert.match(await (await get('/questions')).text(), /通知（未読2件）/);
  assert.equal((await post(questionB + '/answers', { content: 'Bへの通知内容' })).status, 303);
  assert.equal((await post('/notifications/read-all', {})).status, 303);
  const userB = (await pool.query("SELECT id FROM users WHERE login_id='tester_b'")).rows[0];
  assert.ok((await pool.query('SELECT is_read FROM notifications WHERE recipient_id=$1', [user.id])).rows.every(row => row.is_read));
  assert.equal((await pool.query('SELECT is_read FROM notifications WHERE recipient_id=$1', [userB.id])).rows[0].is_read, false);
  assert.doesNotMatch(await (await get('/notifications')).text(), /Bへの通知内容/);
  if (process.env.TEST_DATABASE_URL) {
    // 通知保存が失敗したとき、回答だけが残らないことを確認する。
    const countBefore = (await pool.query('SELECT count(*) AS count FROM answers')).rows[0].count;
    const failingApp = createApp({ query: pool.query.bind(pool), connect: async () => {
      const client = await pool.connect();
      return { query: (sql, args) => { if (sql.startsWith('INSERT INTO notifications')) throw Object.assign(new Error('test'), { code: 'TEST_NOTIFICATION_FAILURE' }); return client.query(sql, args); }, release: () => client.release() };
    } });
    const failingServer = failingApp.listen(0, '127.0.0.1');
    await new Promise(resolve => failingServer.once('listening', resolve));
    try {
      const failed = await fetch(`http://127.0.0.1:${failingServer.address().port}${other}/answers`, { method: 'POST', headers: { origin: base, cookie: accountB.cookie }, body: new URLSearchParams({ _csrf: accountB.csrf, content: 'ロールバック検証' }) });
      assert.equal(failed.status, 500);
      assert.equal((await pool.query('SELECT count(*) AS count FROM answers')).rows[0].count, countBefore);
    } finally { await new Promise(resolve => failingServer.close(resolve)); }
  }
  for (const target of [url, '/questions/abc', '/questions/999999999999999999999', '/missing']) {
    assert.equal((await get(target)).status, 404);
  }
  response = await post(other, { _method: 'DELETE' }, { origin: 'https://example.com' }); assert.equal(response.status, 403);
  assert.equal((await get(other)).status, 200);
  // ログアウト後は盗まれた古いCookieを再送しても利用できない。
  assert.equal((await post('/logout', {})).status, 303);
  assert.equal((await post('/questions', { title: '旧Session' })).status, 401);
  cookie = ''; csrf = '';
  response = await post('/login', { login_id: 'tester_a', password: 'wrong' });
  assert.equal(response.status, 422);
  response = await post('/login', { login_id: 'TESTER_A', password: 'Test-password-123!' });
  assert.equal(response.status, 303); await adopt(response);
  assert.notEqual(cookie, accountA.cookie);
  assert.equal((await get(other + '/edit')).status, 200);
  // 有効期限を過ぎたSessionは拒否する。
  await pool.query('UPDATE user_sessions SET expires_at=$1 WHERE user_id=$2', [new Date(0), user.id]);
  assert.equal((await post('/questions', { title: '期限切れ' })).status, 401);
  cookie = ''; csrf = '';
  for (let i = 0; i < 10; i++) assert.equal((await post('/login', { login_id: 'unknown_user', password: 'bad' })).status, 422);
  assert.equal((await post('/login', { login_id: 'unknown_user', password: 'bad' })).status, 429);
  // 既存の匿名投稿は本人を推測して紐付けない。
  cookie = accountB.cookie; csrf = accountB.csrf;
  const legacy = (await pool.query("INSERT INTO questions(title,content,author_name,category) VALUES ('旧投稿','旧内容','旧ニックネーム','その他') RETURNING id")).rows[0];
  assert.equal((await post('/questions/' + legacy.id, { _method: 'DELETE' })).status, 403);
  assert.equal((await post('/account/delete', { confirm: 'delete', password: 'incorrect' })).status, 422);
  assert.equal((await post('/account/delete', { confirm: 'delete', password: 'Other-password-456!' })).status, 303);
  assert.equal((await post('/questions', { title: '削除済みユーザー' })).status, 401);
  assert.equal((await pool.query("SELECT * FROM users WHERE login_id='tester_b'")).rows.length, 0);
  assert.equal((await pool.query("SELECT * FROM users WHERE login_id='tester_a'")).rows.length, 1);
  assert.equal((await pool.query('SELECT * FROM best_answers')).rows.length, 0);
  assert.equal((await pool.query('SELECT * FROM questions WHERE id=$1', [otherId])).rows.length, 1);
  assert.equal(await countLikes(keptAnswer.id), 1);
  assert.equal((await pool.query('SELECT * FROM notifications')).rows.length, 0);
  if (process.env.TEST_DATABASE_URL) {
    // 旧スキーマからの追加変更でも、既存の質問内容・所有者を保持する。
    const before = (await pool.query('SELECT id,title,user_id FROM questions ORDER BY id')).rows;
    await pool.query('ALTER TABLE questions DROP COLUMN status');
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/status-migration.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/status-migration.sql'), 'utf8'));
    assert.deepEqual((await pool.query('SELECT id,title,user_id FROM questions ORDER BY id')).rows, before);
    assert.ok((await pool.query('SELECT status FROM questions')).rows.every(row => row.status === 'unresolved'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/best-answer-migration.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/best-answer-migration.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/likes-migration.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/likes-migration.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/notifications-migration.sql'), 'utf8'));
    await pool.query(fs.readFileSync(path.join(__dirname, '../db/notifications-migration.sql'), 'utf8'));
    assert.deepEqual((await pool.query('SELECT id,title,user_id FROM questions ORDER BY id')).rows, before);
  }
});
