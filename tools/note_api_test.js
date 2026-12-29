/* 交易笔记云函数回归测试（Node，不需要浏览器、不连云端）。
 *
 * 用法：node tools/note_api_test.js
 *
 * 用内存版 db / 云存储把 cloudfunctions/api/trade.js 跑起来，验证：
 *   1. 未登录不能读写笔记；
 *   2. 只收 jpeg/png/webp，超过 1.5MB 拒绝；
 *   3. 上传返回的 fileID 只能在本人目录下引用，跨用户 / .. 路径会被丢掉；
 *   4. 新建、列表、详情、更新（删图同步删云存储）、删除整条链路；
 *   5. 300MB 图片配额、笔记条数不设上限与分页、「别人的笔记读不到」。
 *
 * 改 trade.js 的笔记段后跑一遍，比手点浏览器可靠。
 */

'use strict';

let failures = 0;
let checks = 0;

function assert(cond, msg) {
  checks += 1;
  if (!cond) {
    failures += 1;
    console.error('  x ' + msg);
  } else {
    console.log('  + ' + msg);
  }
}

function clone(v) {
  return v == null ? v : JSON.parse(JSON.stringify(v));
}

/** 极简内存版 CloudBase 数据库：只实现笔记/账号/会话用到的那几个方法。 */
function makeDb() {
  const cols = new Map();
  let seq = 0;

  function store(name) {
    if (!cols.has(name)) cols.set(name, new Map());
    return cols.get(name);
  }

  function matchCond(row, cond) {
    return Object.keys(cond || {}).every((k) => {
      const expected = cond[k];
      if (expected && typeof expected === 'object' && expected.__op === 'gt') {
        return Number(row[k]) > Number(expected.v);
      }
      if (expected && typeof expected === 'object' && expected.__op === 'lt') {
        return Number(row[k]) < Number(expected.v);
      }
      return row[k] === expected;
    });
  }

  function query(rows, cond) {
    let list = rows.filter((row) => matchCond(row, cond));
    const q = {
      orderBy(field, dir) {
        list.sort((a, b) => {
          const av = a[field] || 0;
          const bv = b[field] || 0;
          return dir === 'desc' ? bv - av : av - bv;
        });
        return q;
      },
      skip(n) {
        list = list.slice(Math.max(0, n | 0));
        return q;
      },
      limit(n) {
        list = list.slice(0, n);
        return q;
      },
      field() {
        return q;
      },
      async get() {
        return { data: list.map(clone) };
      },
      async count() {
        return { total: list.length };
      },
    };
    return q;
  }

  const db = {
    async createCollection() {},
    command: {
      aggregate: {
        sum: (field) => ({ $sum: field }),
      },
      gt: (v) => ({ __op: 'gt', v }),
      lt: (v) => ({ __op: 'lt', v }),
    },
    collection(name) {
      const rows = store(name);
      return {
        doc(id) {
          return {
            async get() {
              const v = rows.get(id);
              return { data: v ? [clone(v)] : [] };
            },
            async set(data) {
              rows.set(id, clone({ ...data, _id: id }));
              return {};
            },
            async update(patch) {
              const v = rows.get(id);
              if (v) rows.set(id, clone({ ...v, ...patch }));
              return {};
            },
            async remove() {
              rows.delete(id);
              return {};
            },
          };
        },
        where(cond) {
          return query([...rows.values()], cond);
        },
        orderBy(field, dir) {
          return query([...rows.values()], {}).orderBy(field, dir);
        },
        skip(n) {
          return query([...rows.values()], {}).skip(n);
        },
        limit(n) {
          return query([...rows.values()], {}).limit(n);
        },
        aggregate() {
          let match = {};
          let group = null;
          const agg = {
            match(cond) {
              match = cond || {};
              return agg;
            },
            group(spec) {
              group = spec || {};
              return agg;
            },
            async end() {
              const list = [...rows.values()].filter((row) =>
                Object.keys(match).every((k) => row[k] === match[k])
              );
              if (!group) return { list: list.map(clone) };
              const out = { _id: null };
              Object.keys(group).forEach((key) => {
                if (key === '_id') return;
                const spec = group[key];
                if (spec && spec.$sum) {
                  const field = String(spec.$sum).replace(/^\$/, '');
                  out[key] = list.reduce(
                    (sum, row) => sum + (Number(row[field]) || 0),
                    0
                  );
                }
              });
              return { list: list.length ? [out] : [] };
            },
          };
          return agg;
        },
        async add(data) {
          const id = data && data._id ? String(data._id) : 'id_' + (++seq);
          rows.set(id, clone({ ...data, _id: id }));
          return { id };
        },
        async count() {
          return { total: rows.size };
        },
      };
    },
    _seed(name, id, doc) {
      store(name).set(id, clone({ ...doc, _id: id }));
    },
    _all(name) {
      return [...store(name).values()].map(clone);
    },
  };

  return db;
}

function makeStorage() {
  const uploaded = [];
  const deleted = [];
  return {
    uploaded,
    deleted,
    async uploadFile({ cloudPath, fileContent }) {
      uploaded.push(cloudPath);
      return {
        fileID: 'cloud://test-env.bucket/' + cloudPath,
        size: fileContent.length,
      };
    },
    async getTempFileURL({ fileList }) {
      return {
        fileList: fileList.map((fileID) => ({
          fileID,
          tempFileURL: 'https://cdn.test/' + encodeURIComponent(fileID),
        })),
      };
    },
    async deleteFile({ fileList }) {
      deleted.push(...fileList);
      return {};
    },
  };
}

const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]),
  Buffer.alloc(2048, 1),
]);

async function main() {
  const db = makeDb();
  const storage = makeStorage();
  const createTrade = require('../cloudfunctions/api/trade.js');
  const createQuestions = require('../cloudfunctions/api/questions.js');

  const ok = (data) => ({ ok: true, ...(data || {}) });
  const fail = (code) => ({ ok: false, error: code });

  const handle = createTrade({
    db,
    app: storage,
    ok,
    fail,
    hashPassword: (pw, salt) => 'h:' + salt + ':' + pw,
    normalizeUsername: (u) =>
      String(u || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_]/g, '')
      .slice(0, 20),
  });
  const qaHandle = createQuestions({ db, ok, fail });

  const uid = 'note_test_uid_1';
  db._seed('userAccounts', 'note_test_account_1', {
    username: 'notetest1',
    usernameKey: 'notetest1',
    uid,
    member: true,
    salt: 'note-salt-1',
    passwordHash: 'h:note-salt-1:secret1',
    hasPassword: true,
    createdAt: Date.now() - 100000,
  });
  const reg = await handle(
    'tradeLogin',
    { username: 'notetest1', password: 'secret1' },
    ''
  );
  assert(reg.ok && reg.token, '种子成员账号登录并拿到 token');
  const token = reg.token;

  // ---------------------------------------------------------------- 鉴权
  let r = await handle('tradeNoteList', {}, '');
  assert(!r.ok && r.error === 'unauthorized', '未登录不能列笔记');
  r = await handle('tradeNoteSave', { title: 'x', content: 'y' }, '');
  assert(!r.ok && r.error === 'unauthorized', '未登录不能写笔记');

  // ---------------------------------------------------------------- 上传校验
  r = await handle(
    'tradeNoteUpload',
    { token, data: Buffer.from('not an image').toString('base64') },
    ''
  );
  assert(!r.ok && r.error === 'bad_image', '非图片字节被拒绝');

  r = await handle(
    'tradeNoteUpload',
    { token, data: Buffer.alloc(1.6 * 1024 * 1024, 1).toString('base64') },
    ''
  );
  assert(!r.ok && r.error === 'image_too_large', '超过 1.5MB 被拒绝');

  const up1 = await handle(
    'tradeNoteUpload',
    { token, data: JPEG.toString('base64') },
    ''
  );
  assert(up1.ok && up1.fileId.indexOf('/tradeNotes/' + uid + '/') > 0, '上传成功且路径带 uid');
  assert(up1.size === JPEG.length, '上传返回真实字节数');

  const up2 = await handle(
    'tradeNoteUpload',
    { token, data: JPEG.toString('base64') },
    ''
  );
  assert(up2.ok && up2.fileId !== up1.fileId, '两次上传生成不同 fileID');

  const up3 = await handle(
    'tradeNoteUpload',
    { token, data: JPEG.toString('base64') },
    ''
  );

  // ---------------------------------------------------------------- 新建 / 列表 / 详情
  const inline =
    '<p>回踩 68k 接多，<br>止损 67.2k。</p>' +
    '<img data-file-id="' + up1.fileId + '" alt="">' +
    '<img data-file-id="' + up2.fileId + '" alt="">';
  r = await handle(
    'tradeNoteSave',
    {
      token,
      title: '  11/4 复盘  ',
      content: inline,
      images: [
        { fileId: up1.fileId, size: up1.size },
        { fileId: up2.fileId, size: up2.size },
      ],
    },
    ''
  );
  assert(r.ok && r.noteId, '新建笔记成功');
  const noteId = r.noteId;

  r = await handle('tradeNoteList', { token }, '');
  assert(r.ok && r.notes.length === 1, '列表返回 1 条');
  assert(r.notes[0].title === '11/4 复盘', '标题两端空格被去掉');
  assert(r.notes[0].imageCount === 2, '列表带图片数量');
  assert(
    r.notes[0].preview.indexOf('<') < 0 && r.notes[0].preview.indexOf('\n') < 0,
    '列表预览是纯文字且压掉换行'
  );
  assert(
    r.usage.count === 1 && r.usage.bytes === up1.size + up2.size + up3.size,
    '未保存图片也立即计入配额：笔记保存后仍统计 pending 的 up3'
  );
  assert(r.usage.images === 3, '用量里的图片数量包含已保存 2 张 + 未保存 1 张');
  const pendingAfterSave = db._all('tradeNoteUploads').filter((x) => x.ownerUserId === uid);
  assert(
    pendingAfterSave.length === 1 && pendingAfterSave[0].fileId === up3.fileId,
    '保存笔记时把它引用的 uploaded 记录结算掉，只留下未保存的 up3'
  );

  // 超过 24 小时未保存的上传，在下一次打开笔记列表时自动删文件 + 清账本
  for (const rec of db._all('tradeNoteUploads')) {
    if (rec.ownerUserId === uid && rec.fileId === up3.fileId) {
      db._seed('tradeNoteUploads', rec._id, {
        ...rec,
        createdAt: Date.now() - 24 * 60 * 60 * 1000 - 1,
      });
    }
  }
  storage.deleted.length = 0;
  r = await handle('tradeNoteList', { token }, '');
  assert(r.ok, '清理孤儿上传后列表仍可读');
  assert(storage.deleted.indexOf(up3.fileId) >= 0, '过期未保存上传的云文件被自动清理');
  assert(
    db._all('tradeNoteUploads').filter((x) => x.ownerUserId === uid).length === 0,
    '过期 pending 账本记录也被清理'
  );
  assert(
    r.usage.bytes === up1.size + up2.size,
    '清理孤儿后配额恢复为已保存用量'
  );

  // ---------------------------------------------------------------- 更严格的限流
  const uid3 = 'note_test_uid_3';
  db._seed('userAccounts', 'note_test_account_3', {
    username: 'notetest3',
    usernameKey: 'notetest3',
    uid: uid3,
    member: true,
    salt: 'note-salt-3',
    passwordHash: 'h:note-salt-3:secret3',
    hasPassword: true,
    createdAt: Date.now() - 100000,
  });
  const reg3 = await handle(
    'tradeLogin',
    { username: 'notetest3', password: 'secret3' },
    ''
  );
  const token3 = reg3.token;
  let uploadsOk = 0;
  let uploadDenied = '';
  for (let i = 0; i < 61; i += 1) {
    const u = await handle(
      'tradeNoteUpload',
      { token: token3, data: JPEG.toString('base64') },
      ''
    );
    if (u.ok) uploadsOk += 1;
    else {
      uploadDenied = u.error || 'unknown';
      break;
    }
  }
  assert(uploadsOk === 60 && uploadDenied === 'rate_limited', '图片上传收紧为每分钟最多 60 张');
  let savesOk = 0;
  let saveDenied = '';
  for (let i = 0; i < 31; i += 1) {
    const sv = await handle(
      'tradeNoteSave',
      { token: token3, title: '限流测试 ' + i, content: 'x' },
      ''
    );
    if (sv.ok) savesOk += 1;
    else {
      saveDenied = sv.error || 'unknown';
      break;
    }
  }
  assert(savesOk === 30 && saveDenied === 'rate_limited', '笔记保存收紧为每分钟最多 30 次');

  r = await handle('tradeNoteGet', { token, noteId }, '');
  assert(r.ok && r.note.images.length === 2, '详情返回 2 张图');
  assert(
    r.note.content.indexOf('src="https://cdn.test/') > 0,
    '正文内联图片换成了临时链接'
  );

  // ---------------------------------------------------------------- 跨用户 / 越权
  db._seed('userAccounts', 'note_test_account_2', {
    username: 'notetest2',
    usernameKey: 'notetest2',
    uid: 'note_test_uid_2',
    member: true,
    salt: 'note-salt-2',
    passwordHash: 'h:note-salt-2:secret2',
    hasPassword: true,
    createdAt: Date.now() - 100000,
  });
  const reg2 = await handle(
    'tradeLogin',
    { username: 'notetest2', password: 'secret2' },
    ''
  );
  const token2 = reg2.token;

  r = await handle('tradeNoteGet', { token: token2, noteId }, '');
  assert(!r.ok && r.error === 'not_found', '别人的笔记读不到');

  r = await handle(
    'tradeNoteSave',
    {
      token: token2,
      title: '想引用别人的图',
      content:
        '<p>x</p><img data-file-id="' + up1.fileId + '" alt="">' +
        '<img data-file-id="cloud://test-env.bucket/tradeNotes/' + uid + '/../x.jpg" alt="">',
      images: [
        { fileId: up1.fileId, size: 1 },
        { fileId: 'cloud://test-env.bucket/tradeNotes/' + uid + '/../x.jpg', size: 1 },
      ],
    },
    ''
  );
  assert(r.ok && r.imageCount === 0, '别人的 fileID / .. 路径被丢掉');

  // ---------------------------------------------------------------- 更新：删掉的图同步删云存储
  storage.deleted.length = 0;
  r = await handle(
    'tradeNoteSave',
    {
      token,
      noteId,
      title: '11/4 复盘',
      content: '<p>只留一张图。</p><img data-file-id="' + up2.fileId + '" alt="">',
      images: [{ fileId: up2.fileId, size: up2.size }],
    },
    ''
  );
  assert(r.ok && r.imageCount === 1, '更新为 1 张图');
  assert(
    storage.deleted.length === 1 && storage.deleted[0] === up1.fileId,
    '被移除的图片同步删除'
  );

  // ---------------------------------------------------------------- 富文本清洗
  r = await handle(
    'tradeNoteSave',
    {
      token,
      title: '富文本清洗',
      content:
        '<p onclick="alert(1)">A<script>alert(2)</script>' +
        '<span style="color:#305c38;position:absolute">B</span>' +
        '<a href="javascript:alert(3)">C</a></p>',
      lineHeight: 2
    },
    ''
  );
  assert(r.ok && r.noteId, '富文本笔记保存成功');
  const richId = r.noteId;
  r = await handle('tradeNoteGet', { token, noteId: richId }, '');
  assert(r.ok && r.note.contentFormat === 'html', '正文按 HTML 格式存储');
  assert(r.ok && Number(r.note.lineHeight) === 2, '行距字段保存/返回一致');
  const rich = r.note.content;
  assert(rich.indexOf('script') < 0, 'script 标签被清掉');
  assert(rich.indexOf('onclick') < 0, '事件属性被清掉');
  assert(rich.indexOf('javascript:') < 0, 'javascript: 链接被清掉');
  assert(rich.indexOf('position') < 0, '危险样式被清掉');
  assert(rich.indexOf('#305c38') >= 0, '安全的字色保留');
  await handle('tradeNoteDelete', { token, noteId: richId }, '');

  // ---------------------------------------------------------------- 空笔记
  r = await handle('tradeNoteSave', { token, title: '   ', content: '' }, '');
  assert(!r.ok && r.error === 'empty_note', '空笔记被拒绝');

  // ---------------------------------------------------------------- 图片配额
  db._seed('tradeNotes', 'seed_full', {
    ownerUserId: uid,
    title: '占位',
    content: '',
    images: [{ fileId: 'cloud://x/tradeNotes/' + uid + '/a.jpg', size: 300 * 1024 * 1024 }],
    imageBytes: 300 * 1024 * 1024,
    imageCount: 1,
    createdAt: 1,
    updatedAt: 1,
    deletedAt: 0,
  });
  r = await handle(
    'tradeNoteUpload',
    { token, data: JPEG.toString('base64') },
    ''
  );
  assert(!r.ok && r.error === 'storage_quota', '300MB 图片配额满后拒绝上传');

  // ---------------------------------------------------------------- 条数不设上限 + 分页
  for (let i = 0; i < 120; i += 1) {
    db._seed('tradeNotes', 'seed_' + i, {
      ownerUserId: uid,
      title: 't' + i,
      content: '',
      images: [],
      imageBytes: 0,
      imageCount: 0,
      createdAt: i,
      updatedAt: i,
      deletedAt: 0,
    });
  }
  r = await handle(
    'tradeNoteSave',
    { token, title: '第 123 条（不设上限）', content: 'x' },
    ''
  );
  assert(r.ok && r.noteId, '笔记条数不设上限：超过 300 条仍可新建');

  const total = 1 + 1 + 120 + 1; // 原笔记 + seed_full + 120 条种子 + 刚新建
  r = await handle('tradeNoteList', { token, pageSize: 50, offset: 0 }, '');
  assert(r.ok && r.notes.length === 50 && r.nextOffset === 50, '第一页 50 条，游标 50');
  assert(r.usage.count === total, 'usage.count 返回真实总数，不受分页影响');
  const page1 = r.notes.map((n) => n.noteId);
  r = await handle('tradeNoteList', { token, pageSize: 50, offset: 50 }, '');
  assert(r.ok && r.notes.length === 50 && r.nextOffset === 100, '第二页 50 条，游标 100');
  const page2 = r.notes.map((n) => n.noteId);
  r = await handle('tradeNoteList', { token, pageSize: 50, offset: 100 }, '');
  assert(r.ok && r.notes.length === total - 100 && r.nextOffset === null, '最后一页取完，游标置空');
  const all = page1.concat(page2).concat(r.notes.map((n) => n.noteId));
  assert(new Set(all).size === total, '三页拼起来不重不漏');

  // 清掉配额占位和分页种子，避免影响后面的删除测试
  for (const n of db._all('tradeNotes')) {
    if (n._id.indexOf('seed_') === 0) {
      await db.collection('tradeNotes').doc(n._id).remove();
    }
  }

  // ---------------------------------------------------------------- 分享到缠学社区 + 标签聚合
  const communityNote = await handle(
    'tradeNoteSave',
    {
      token,
      title: '社区分享测试',
      content: '<p>' + '一'.repeat(130) + ' $贵州茅台 #缠论</p>',
    },
    ''
  );
  assert(communityNote.ok && communityNote.noteId, '创建一篇带标签的测试笔记');
  const communityNoteId = communityNote.noteId;
  const communityShare = await handle(
    'tradeNoteShareCommunity',
    { token, noteId: communityNoteId },
    ''
  );
  assert(
    communityShare.ok &&
      communityShare.communityId &&
      communityShare.communityUrl.indexOf('/questions/detail.html?id=') > 0,
    '笔记可以分享到缠学社区'
  );
  assert(
    communityShare.shareId &&
      communityShare.url.indexOf('/note.html?s=' + communityShare.shareId) > 0,
    '分享到社区同时生成可在微信打开的外链'
  );
  let publicShared = await handle(
    'tradeNotePublicGet',
    { shareId: communityShare.shareId },
    ''
  );
  assert(
    publicShared.ok && publicShared.note.content.indexOf('$贵州茅台') >= 0,
    '公开笔记页能看到正文和标签'
  );
  let qaListed = await qaHandle('qaList', { token, stock: '贵州茅台' });
  let sharedItem =
    (qaListed.items || []).find((x) => x.id === communityShare.communityId) || null;
  assert(qaListed.ok && !!sharedItem, '$股票筛选页也显示分享的笔记');
  assert(
    sharedItem.sourceType === 'tradeNote' &&
      sharedItem.noteId === communityNoteId &&
      sharedItem.noteShareId === communityShare.shareId &&
      sharedItem.noteTitle === '社区分享测试',
    '社区列表带笔记来源、标题和公开分享 ID'
  );
  assert(
    sharedItem.noteExcerpt.indexOf('贵州茅台') < 0,
    '摘要放不下的后半段标签仍能筛到这篇笔记'
  );
  qaListed = await qaHandle('qaList', { token, topic: '缠论' });
  assert(
    (qaListed.items || []).some((x) => x.id === communityShare.communityId),
    '#话题筛选页也显示分享的笔记'
  );
  const qaHot = await qaHandle('qaHot', { token });
  assert(
    qaHot.ok &&
      qaHot.stocks.some((x) => x.name === '贵州茅台') &&
      qaHot.topics.some((x) => x.name === '缠论'),
    '笔记里的 $股票 / #话题进入社区热度标签'
  );
  let qaDetail = await qaHandle('qaGet', { token, id: communityShare.communityId });
  assert(
    qaDetail.ok && qaDetail.question.sourceType === 'tradeNote',
    '社区详情接口保留笔记分享信息'
  );
  assert(
    !(await handle('tradeNoteShareCommunity', { token: token2, noteId: communityNoteId }, '')).ok,
    '不能把别人的笔记分享到社区'
  );
  const communityShareAgain = await handle(
    'tradeNoteShareCommunity',
    { token, noteId: communityNoteId },
    ''
  );
  assert(
    communityShareAgain.communityId === communityShare.communityId &&
      db._all('qaQuestions').filter((q) => q.noteId === communityNoteId).length === 1,
    '重复分享复用同一条社区内容，不重复创建'
  );

  r = await handle(
    'tradeNoteSave',
    {
      token,
      noteId: communityNoteId,
      title: '社区分享测试',
      content: '<p>换成 $宁德时代 和 #新话题</p>',
    },
    ''
  );
  assert(r.ok, '编辑已分享到社区的笔记');
  qaListed = await qaHandle('qaList', { token, stock: '贵州茅台' });
  assert(
    !(qaListed.items || []).some((x) => x.id === communityShare.communityId),
    '笔记改标签后旧 $股票 筛选不再显示'
  );
  qaListed = await qaHandle('qaList', { token, stock: '宁德时代' });
  assert(
    (qaListed.items || []).some((x) => x.id === communityShare.communityId && x.noteExcerpt.indexOf('宁德时代') >= 0),
    '编辑笔记后新 $股票 和摘要同步到社区'
  );
  qaListed = await qaHandle('qaList', { token, topic: '新话题' });
  assert(
    (qaListed.items || []).some((x) => x.id === communityShare.communityId),
    '编辑笔记后新 #话题 筛选同步'
  );

  await handle('tradeNoteDelete', { token, noteId: communityNoteId }, '');
  qaListed = await qaHandle('qaList', { token, stock: '宁德时代' });
  assert(
    !(qaListed.items || []).some((x) => x.id === communityShare.communityId),
    '笔记进回收站后社区和标签页同步隐藏'
  );
  await handle('tradeNoteRestore', { token, noteId: communityNoteId }, '');
  qaListed = await qaHandle('qaList', { token, stock: '宁德时代' });
  assert(
    (qaListed.items || []).some((x) => x.id === communityShare.communityId),
    '恢复笔记后社区分享重新出现'
  );
  await handle('tradeNoteDelete', { token, noteId: communityNoteId }, '');
  await handle('tradeNotePurge', { token, noteId: communityNoteId }, '');
  qaListed = await qaHandle('qaList', { token, stock: '宁德时代' });
  assert(
    !(qaListed.items || []).some((x) => x.id === communityShare.communityId),
    '彻底删除笔记后社区分享同步隐藏'
  );

  // ---------------------------------------------------------------- 我的帖子 / @提醒 / 回复消息
  const adminUid = 'note_test_admin_uid';
  db._seed('userAccounts', 'note_test_admin_account', {
    username: 'noteadmin',
    usernameKey: 'noteadmin',
    uid: adminUid,
    member: false,
    salt: 'note-salt-admin',
    passwordHash: 'h:note-salt-admin:secretadmin',
    hasPassword: true,
    createdAt: Date.now() - 100000,
  });
  db._seed('admins', adminUid, { uid: adminUid, createdAt: Date.now() - 100000 });
  const adminLogin = await handle(
    'tradeLogin',
    { username: 'noteadmin', password: 'secretadmin' },
    ''
  );
  assert(adminLogin.ok && adminLogin.token, '管理员测试账号可以登录');
  const adminToken = adminLogin.token;

  const postText = '测试帖子 @notetest2 @noteadmin @notetest1 请看';
  const myPost = await qaHandle('qaAsk', {
    token,
    content: postText,
    kind: 'post',
  });
  assert(myPost.ok && myPost.id, '成员可以发布带 @用户名的帖子');
  const myPostId = myPost.id;
  let inbox2 = await qaHandle('qaInbox', { token: token2 });
  let mention2 =
    (inbox2.items || []).find((x) => x.questionId === myPostId && x.type === 'mention') ||
    null;
  assert(
    mention2 && mention2.targetType === 'post' && mention2.actorName === 'notetest1',
    '被 @ 的学员在消息里收到 @ 提醒'
  );
  let adminInbox = await qaHandle('qaInbox', { token: adminToken });
  assert(
    (adminInbox.items || []).some((x) => x.questionId === myPostId && x.type === 'mention'),
    '被 @ 的管理员在消息里收到 @ 提醒'
  );
  let inbox1 = await qaHandle('qaInbox', { token });
  assert(
    !(inbox1.items || []).some((x) => x.questionId === myPostId && x.type === 'mention'),
    '自己 @ 自己不产生提醒'
  );

  const myReply = await qaHandle('qaReply', {
    token: token2,
    questionId: myPostId,
    content: '回复 @notetest3 @notetest1 看看这条',
  });
  assert(myReply.ok && myReply.id, '可以回复带 @ 的帖子');
  let inbox3 = await qaHandle('qaInbox', { token: token3 });
  const mention3 =
    (inbox3.items || []).find(
      (x) => x.type === 'mention' && x.questionId === myPostId && x.replyId === myReply.id
    ) || null;
  assert(!!mention3, '回复里的 @用户名 也会给被 @ 的学员发提醒');
  inbox1 = await qaHandle('qaInbox', { token });
  const replies1 = (inbox1.items || []).filter(
    (x) => x.type === 'reply' && x.questionId === myPostId
  );
  assert(
    replies1.length === 1 && replies1[0].targetType === 'post',
    '帖子作者只收到一条「回复了你的帖子」消息，不与 @ 重复'
  );

  const notifyNote = await handle(
    'tradeNoteSave',
    { token, title: '回复通知测试笔记', content: '<p>笔记回复通知</p>' },
    ''
  );
  const notifyShare = await handle(
    'tradeNoteShareCommunity',
    { token, noteId: notifyNote.noteId },
    ''
  );
  assert(notifyShare.ok && notifyShare.communityId, '创建用于回复测试的社区笔记帖');
  const noteReply = await qaHandle('qaReply', {
    token: token2,
    questionId: notifyShare.communityId,
    content: '回复这篇笔记',
  });
  assert(noteReply.ok && noteReply.id, '可以回复社区里的笔记帖');
  inbox1 = await qaHandle('qaInbox', { token });
  const noteNotice =
    (inbox1.items || []).find(
      (x) =>
        x.type === 'reply' &&
        x.questionId === notifyShare.communityId &&
        x.targetType === 'note'
    ) || null;
  assert(
    noteNotice &&
      noteNotice.targetTitle === '回复通知测试笔记' &&
      noteNotice.content === '回复这篇笔记',
    '消息里能区分「回复了你的笔记」并带笔记标题'
  );

  const mine = await qaHandle('qaMyPosts', { token });
  assert(mine.ok && mine.total === 1 && mine.items.length === 1, '我的帖子只列普通帖子，不含笔记分享帖');
  assert(
    mine.items[0].id === myPostId &&
      mine.items[0].replyCount === 1 &&
      mine.items[0].recentReplies.length === 1 &&
      mine.items[0].recentReplies[0].authorName === 'notetest2',
    '我的帖子带回复互动内容和最近一条回复'
  );
  assert(
    mine.stats && mine.stats.posts === 1 && mine.stats.replies === 1,
    '我的帖子统计帖子数和回复数'
  );
  assert(
    mine.items.every((x) => x.id !== notifyShare.communityId && !x.noteShareId),
    '分享到社区的笔记不会混进我的帖子'
  );
  const others = await qaHandle('qaMyPosts', { token: token2 });
  assert(others.ok && others.total === 0, '别人的帖子不出现在我的帖子里');

  // ---------------------------------------------------------------- 删除帖子 / 笔记：社区与消息一起隐藏
  let blockedDelete = await qaHandle('qaDelete', { token: token2, id: myPostId });
  assert(!blockedDelete.ok && blockedDelete.error === 'not_found', '不能删除别人的帖子');
  let sharedDelete = await qaHandle('qaDelete', { token, id: notifyShare.communityId });
  assert(!sharedDelete.ok && sharedDelete.error === 'bad_request', '笔记分享帖不能走普通帖子删除接口');
  let beforeDeleteUnread = await qaHandle('qaUnread', { token });
  assert(beforeDeleteUnread.ok && beforeDeleteUnread.count === 2, '删除前作者有帖子和笔记的未读回复消息');

  let deletedPost = await qaHandle('qaDelete', { token, id: myPostId });
  assert(deletedPost.ok && deletedPost.deleted === true, '帖子作者可以删除自己的帖子');
  let afterDeleteList = await qaHandle('qaList', { token });
  assert(
    !(afterDeleteList.items || []).some((x) => x.id === myPostId),
    '删除帖子后缠学社区列表不再显示'
  );
  let deletedDetail = await qaHandle('qaGet', { token, id: myPostId });
  assert(!deletedDetail.ok && deletedDetail.error === 'question_not_found', '删除后帖子详情和回复都打不开');
  let afterDeleteMine = await qaHandle('qaMyPosts', { token });
  assert(afterDeleteMine.ok && afterDeleteMine.total === 0, '删除后我的帖子列表也不再显示');
  let afterDeleteInbox = await qaHandle('qaInbox', { token });
  assert(
    !(afterDeleteInbox.items || []).some((x) => x.questionId === myPostId),
    '删除帖子后它的回复和 @ 消息不再显示'
  );
  let mentionGone = await qaHandle('qaInbox', { token: token3 });
  assert(
    !(mentionGone.items || []).some((x) => x.questionId === myPostId),
    '其他用户的 @ 提醒也不指向已删除的帖子'
  );
  let afterDeleteUnread = await qaHandle('qaUnread', { token });
  assert(
    afterDeleteUnread.ok && afterDeleteUnread.count === 1,
    '删除帖子后未读消息数同步排除它的旧回复'
  );

  let deletedNote = await handle('tradeNoteDelete', { token, noteId: notifyNote.noteId }, '');
  assert(deletedNote.ok && deletedNote.trashed === true, '笔记可以从笔记列表删除到回收站');
  let afterNoteDeleteList = await qaHandle('qaList', { token });
  assert(
    !(afterNoteDeleteList.items || []).some((x) => x.id === notifyShare.communityId),
    '删除笔记后已分享到缠学社区的笔记不再显示'
  );
  let deletedNoteDetail = await qaHandle('qaGet', { token, id: notifyShare.communityId });
  assert(!deletedNoteDetail.ok && deletedNoteDetail.error === 'question_not_found', '删除笔记后笔记回复也不显示');
  let afterNoteDeleteInbox = await qaHandle('qaInbox', { token });
  assert(
    !(afterNoteDeleteInbox.items || []).some((x) => x.questionId === notifyShare.communityId),
    '删除笔记后关于它的回复 / @ 消息不再显示'
  );
  let afterNoteDeleteUnread = await qaHandle('qaUnread', { token });
  assert(afterNoteDeleteUnread.ok && afterNoteDeleteUnread.count === 0, '删除笔记后相关未读消息数归零');

  // ---------------------------------------------------------------- 分享 / 头像
  r = await handle('tradeNoteShare', { token, noteId }, '');
  assert(r.ok && r.shareId && r.url.indexOf('/note.html?s=') > 0, '生成分享链接');
  const shareId = r.shareId;
  r = await handle('tradeNotePublicGet', { shareId }, '');
  assert(r.ok && r.note.title === '11/4 复盘', '未登录可以打开分享页');
  assert(r.note.content.indexOf('src="https://cdn.test/') > 0, '分享页图片也换临时链接');

  r = await handle('tradeAvatarSet', { token, avatar: 'data:image/jpeg;base64,AAAA' }, '');
  assert(r.ok, '头像缩略图保存成功');
  r = await handle('tradeAvatarGet', { token }, '');
  assert(r.ok && r.avatar.indexOf('data:image/jpeg') === 0, '头像读取成功');
  r = await handle('tradeAvatarSet', { token, avatar: 'not-a-data-url' }, '');
  assert(!r.ok && r.error === 'bad_image', '非图片头像被拒绝');

  // ---------------------------------------------------------------- 回收站 / 彻底删除
  storage.deleted.length = 0;
  r = await handle('tradeNoteDelete', { token, noteId }, '');
  assert(r.ok && r.trashed, '删除笔记进入回收站');
  assert(storage.deleted.length === 0, '软删除不删云存储图片');
  r = await handle('tradeNoteGet', { token, noteId }, '');
  assert(!r.ok && r.error === 'not_found', '回收站里的笔记详情 404');
  r = await handle('tradeNoteList', { token }, '');
  assert(r.ok && r.notes.every((n) => n.noteId !== noteId), '删除后不在正常列表里');
  r = await handle('tradeNoteTrashList', { token }, '');
  assert(r.ok && r.notes.some((n) => n.noteId === noteId), '回收站列表能看到');
  r = await handle('tradeNotePublicGet', { shareId }, '');
  assert(!r.ok && r.error === 'not_found', '删除后分享链接失效');

  r = await handle('tradeNoteRestore', { token, noteId }, '');
  assert(r.ok && r.restored, '从回收站恢复');
  r = await handle('tradeNoteGet', { token, noteId }, '');
  assert(r.ok, '恢复后详情可读');
  r = await handle('tradeNotePublicGet', { shareId }, '');
  assert(r.ok, '恢复后分享链接又能打开');

  await handle('tradeNoteDelete', { token, noteId }, '');
  r = await handle('tradeNotePurge', { token, noteId }, '');
  assert(r.ok && r.purged, '彻底删除');
  assert(storage.deleted.indexOf(up2.fileId) >= 0, '彻底删除同步删图');
  r = await handle('tradeNoteGet', { token, noteId }, '');
  assert(!r.ok && r.error === 'not_found', '彻底删除后详情 404');
  r = await handle('tradeNotePublicGet', { shareId }, '');
  assert(!r.ok, '彻底删除后分享链接失效');

  console.log('');
  console.log(`  ${checks - failures}/${checks} 通过`);
  if (failures > 0) process.exit(1);
}

main().catch((e) => {
  console.error(e && e.stack ? e.stack : e);
  process.exit(1);
});
